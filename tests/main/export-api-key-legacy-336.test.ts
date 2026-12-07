/**
 * Issue #336 — rows the 1.6.0 OpenAPI importer wrote carry the auth type
 * `'apiKey'` (the app's type is `'api-key'`). The exports read such a row as
 * API Key: cURL, Postman v2.1 / v3, Insomnia and OpenAPI all carry the key.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'testnizer-336-exp-'))
type Handler = (event: unknown, ...args: unknown[]) => unknown
const ipcHandlers = new Map<string, Handler>()

vi.mock('electron', () => ({
  app: { getPath: (): string => tmpDir },
  ipcMain: {
    handle: (channel: string, fn: Handler): void => {
      ipcHandlers.set(channel, fn)
    },
  },
  dialog: {},
  safeStorage: {
    isEncryptionAvailable: (): boolean => true,
    encryptString: (s: string): Buffer => Buffer.from(`k1|${s}`, 'utf-8').reverse(),
    decryptString: (b: Buffer): string => {
      const text = Buffer.from(b).reverse().toString('utf-8')
      return text.slice(text.indexOf('|') + 1)
    },
  },
}))
vi.mock('../../src/main/protocols/grpc.engine', () => ({ loadProto: () => Promise.resolve({}) }))
class FakeStore {
  get(): unknown {
    return undefined
  }
  set(): void {}
}
vi.mock('electron-store', () => ({ default: FakeStore }))

import { initDatabase, getDb } from '../../src/main/db/database'
import { registerImportExportHandlers } from '../../src/main/ipc/import-export.handler'
import { authToPostmanParts } from '../../src/main/export/postman-v3/auth'

let workspaceId = ''
let seq = 0

const LEGACY = {
  type: 'apiKey',
  apiKey: { key: 'X-API-Key', value: '{{apiKey}}', in: 'header' },
}

function projectWithLegacyRow(): string {
  const id = `exp336-${++seq}`
  const now = Date.now()
  const db = getDb()
  db.prepare(
    `INSERT INTO projects (id, workspace_id, name, description, type, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, NULL, 'http', 0, ?, ?)`,
  ).run(id, workspaceId, id, now, now)
  const schema = { method: 'GET', url: 'https://httpbin.org/headers', auth: LEGACY }
  db.prepare(
    `INSERT INTO endpoints (id, project_id, folder_id, name, protocol, method, path, status, request_schema, sort_order, created_at, updated_at)
     VALUES (?, ?, NULL, 'Headers', 'http', 'GET', ?, 'developing', ?, 0, ?, ?)`,
  ).run(`ep-${id}`, id, schema.url, JSON.stringify(schema), now, now)
  return id
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const res = (await ipcHandlers.get(channel)!({}, ...args)) as {
    success: boolean
    data?: T
    error?: string
  }
  expect(res.error).toBeUndefined()
  expect(res.success).toBe(true)
  return res.data as T
}

beforeAll(() => {
  initDatabase()
  registerImportExportHandlers()
  workspaceId = (getDb().prepare('SELECT id FROM workspaces LIMIT 1').get() as { id: string }).id
})

describe("issue #336 — exports read an old `'apiKey'` row as API Key", () => {
  it('cURL: the key header is printed', async () => {
    const out = await invoke<string>('export:curl', {
      method: 'GET',
      url: 'https://httpbin.org/headers',
      auth: LEGACY,
    })
    expect(out).toContain('X-API-Key: {{apiKey}}')
  })

  it('Postman v2.1: apikey auth', async () => {
    const pid = projectWithLegacyRow()
    const coll = JSON.parse(await invoke<string>('export:postman', pid)) as {
      item: Array<{ request: { auth?: { type: string; apikey?: unknown[] } } }>
    }
    expect(coll.item[0].request.auth?.type).toBe('apikey')
    expect(coll.item[0].request.auth?.apikey).toContainEqual(
      expect.objectContaining({ key: 'key', value: 'X-API-Key' }),
    )
  })

  it('Postman v3: apikey auth', () => {
    expect(authToPostmanParts(LEGACY)?.type).toBe('apikey')
  })

  it('Insomnia: apikey authentication', async () => {
    const pid = projectWithLegacyRow()
    const out = await invoke<string>('export:insomnia', pid)
    const resources = (JSON.parse(out) as { resources: Array<Record<string, unknown>> }).resources
    const req = resources.find((r) => r._type === 'request' && r.name === 'Headers')!
    expect(req.authentication).toMatchObject({ type: 'apikey', key: 'X-API-Key', addTo: 'header' })
  })

  it('OpenAPI: an apiKey security scheme', async () => {
    const pid = projectWithLegacyRow()
    const doc = JSON.parse(await invoke<string>('export:openApi', pid)) as {
      components?: { securitySchemes?: Record<string, unknown> }
    }
    expect(Object.values(doc.components?.securitySchemes ?? {})).toContainEqual({
      type: 'apiKey',
      in: 'header',
      name: 'X-API-Key',
    })
  })
})
