/**
 * Issue #336 — rows the 1.6.0 OpenAPI importer wrote carry the auth type
 * `'apiKey'`; the app's type is `'api-key'`. Run must send such a row as API
 * Key: the key goes out as the header (or query parameter) the row names, with
 * the value the user entered.
 *
 * Real `runner:execute` against a local server that echoes what it received.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  createTestDb,
  makeElectronMock,
  seedProject,
  seedWorkspace,
  setupHandlerHarness,
} from './helpers'

const harness = setupHandlerHarness()
vi.mock('electron', () => ({
  ...makeElectronMock(),
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => [],
    fromWebContents: () => null,
    fromId: () => null,
  },
}))

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

class FakeStore {
  get(): unknown {
    return undefined
  }
  set(): void {}
}
vi.mock('electron-store', () => ({ default: FakeStore }))

const { registerRunnerHandlers } = await import('../../../src/main/ipc/runner.handler')

let server: Server
let base = ''
let received: { url: string; headers: IncomingHttpHeaders } | null = null

beforeAll(
  () =>
    new Promise<void>((resolve) => {
      server = createServer((req, res) => {
        received = { url: req.url ?? '', headers: req.headers }
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('ok')
      })
      server.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        resolve()
      })
    }),
)

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

let workspaceId: string
let projectId: string

beforeEach(() => {
  harness.reset()
  testDb = createTestDb()
  workspaceId = seedWorkspace(testDb)
  projectId = seedProject(testDb, workspaceId)
  received = null
  registerRunnerHandlers()
})

afterEach(() => {
  testDb.close()
})

/** An endpoint row exactly as the 1.6.0 OpenAPI importer stored it. */
function seedLegacyApiKeyEndpoint(where: 'header' | 'query', value: string): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  const schema = JSON.stringify({
    method: 'GET',
    url: `${base}/headers`,
    params: [],
    headers: [],
    body: { type: 'none' },
    auth: {
      type: 'apiKey',
      apiKey: { key: where === 'header' ? 'X-API-Key' : 'api_key', value, in: where },
    },
  })
  testDb
    .prepare(
      `INSERT INTO endpoints
        (id, project_id, folder_id, name, protocol, method, path, status,
         request_schema, sort_order, created_at, updated_at)
       VALUES (?, ?, NULL, 'Headers', 'http', 'GET', ?, 'developing', ?, 0, ?, ?)`,
    )
    .run(id, projectId, `${base}/headers`, schema, now, now)
  return id
}

async function runOne(id: string): Promise<{ status: number | null }> {
  const res = (await harness.invoke('runner:execute', {
    projectId,
    workspaceId,
    endpointIds: [id],
  })) as { success: boolean; data?: { results: Array<{ status: number | null }> } }
  expect(res.success).toBe(true)
  return res.data!.results[0]
}

describe("issue #336 — Run sends an old `'apiKey'` row as API Key", () => {
  it('header: the key goes out with the entered value', async () => {
    const row = await runOne(seedLegacyApiKeyEndpoint('header', 'user-entered-key'))
    expect(row.status).toBe(200)
    expect(received?.headers['x-api-key']).toBe('user-entered-key')
  })

  it('query: the key goes out as a query parameter', async () => {
    const row = await runOne(seedLegacyApiKeyEndpoint('query', 'q-value'))
    expect(row.status).toBe(200)
    expect(received?.url).toContain('api_key=q-value')
    expect(received?.headers['api_key']).toBeUndefined()
  })
})
