/**
 * The two warning families this import work added — Insomnia templates kept
 * as written (issue #337) and an OpenAPI API key sent in a cookie (issue #336)
 * — reach the Import result panel in the UI language. Main keeps the English
 * line in `warnings` (logs, other consumers) and also returns it as a coded
 * entry in `importWarnings` (`{ code, params, text }`, codes in
 * `src/shared/import-warnings.ts`); the panel words a known code with
 * `t('importWarning.<code>', params)` and shows `text` otherwise.
 *
 * This file pins the main side: real importers on a real migrated database,
 * and every code's English text is the renderer's EN text (the dynamic
 * `importWarning.<code>` keys escape the literal-key coverage test).
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'testnizer-import-warning-codes-'))

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()

vi.mock('electron', () => ({
  app: { getPath: (_: string): string => tmpDir },
  ipcMain: {
    handle: (channel: string, fn: Handler): void => {
      handlers.set(channel, fn)
    },
    removeHandler: (channel: string): void => {
      handlers.delete(channel)
    },
  },
  dialog: {},
  safeStorage: { isEncryptionAvailable: (): boolean => false },
  BrowserWindow: { getAllWindows: (): unknown[] => [], getFocusedWindow: (): null => null },
}))

import { initDatabase, getDb } from '../../src/main/db/database'
import {
  importInsomnia,
  registerImportExportHandlers,
} from '../../src/main/ipc/import-export.handler'

interface Coded {
  code: string
  params: Record<string, string>
  text: string
}
interface Result {
  success: boolean
  warnings?: string[]
  importWarnings?: Coded[]
}

let projectId: string

beforeAll(() => {
  initDatabase()
  registerImportExportHandlers()
})

beforeEach(() => {
  const db = getDb()
  projectId = randomUUID()
  const ws = db.prepare('SELECT id FROM workspaces LIMIT 1').get() as { id: string }
  const now = Date.now()
  db.prepare(
    `INSERT INTO projects (id, workspace_id, name, description, type, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(projectId, ws.id, 'WarningCodes', null, 'http', 0, now, now)
})

async function importOpenApi(spec: unknown): Promise<Result> {
  const handler = handlers.get('import:openApi')
  expect(handler, 'import:openApi handler').toBeDefined()
  const r = (await handler!(
    {},
    { projectId, content: JSON.stringify(spec), format: 'openapi' },
  )) as { success: boolean; data?: Result }
  expect(r.success, JSON.stringify(r)).toBe(true)
  return r.data!
}

/** Each coded entry's text is one of the plain warning lines (the panel's fallback). */
function expectCodedLinesListed(r: Result): void {
  for (const c of r.importWarnings ?? []) expect(r.warnings ?? []).toContain(c.text)
}

describe('OpenAPI: an API key sent in a cookie (issue #336)', () => {
  it('is returned as a coded entry with the scheme and the cookie name', async () => {
    const r = await importOpenApi({
      openapi: '3.0.0',
      info: { title: 'c', version: '1' },
      components: { securitySchemes: { c: { type: 'apiKey', in: 'cookie', name: 'session' } } },
      security: [{ c: [] }],
      paths: { '/a': { get: { summary: 'A', responses: { '200': { description: 'OK' } } } } },
    })
    const cookie = (r.warnings ?? []).filter((w) => w.includes('session'))
    expect(cookie).toHaveLength(1)
    expect(r.importWarnings).toEqual([
      { code: 'openApiCookieApiKey', params: { scheme: 'c', name: 'session' }, text: cookie[0] },
    ])
    expectCodedLinesListed(r)
  })
})

describe('Insomnia: templates kept as written (issue #337)', () => {
  const v4Doc = {
    _type: 'export',
    __export_format: 4,
    resources: [
      { _id: 'wrk_1', _type: 'workspace', name: 'WS' },
      {
        _id: 'env_base',
        _type: 'environment',
        parentId: 'wrk_1',
        name: 'Base Environment',
        data: { stamp: '{% now %}' },
      },
      {
        _id: 'env_dev',
        _type: 'environment',
        parentId: 'env_base',
        name: 'Dev',
        data: { id: "{% uuid 'v4' %}" },
      },
      {
        _id: 'req_tags',
        _type: 'request',
        parentId: 'wrk_1',
        name: 'Chained',
        method: 'GET',
        url: 'https://h.test/{{ _.user.id }}',
        headers: [{ name: 'X-Id', value: "{% uuid 'v4' %}" }],
      },
      {
        _id: 'req_ok',
        _type: 'request',
        parentId: 'wrk_1',
        name: 'Clean',
        method: 'GET',
        url: '{{ _.baseUrl }}/get',
      },
    ],
  }

  it('a request, a sub-environment and the base environment each get their own code', async () => {
    const r = (await importInsomnia(projectId, JSON.stringify(v4Doc))) as Result
    expect(r.success).toBe(true)
    const coded = r.importWarnings ?? []
    expect(coded.map((c) => c.code).sort()).toEqual([
      'insomniaBaseEnvTemplatesKept',
      'insomniaEnvTemplatesKept',
      'insomniaTemplatesKept',
    ])
    expect(coded.find((c) => c.code === 'insomniaTemplatesKept')?.params).toEqual({
      name: 'Chained',
      templates: '{{ _.user.id }}, {% uuid %}',
    })
    expect(coded.find((c) => c.code === 'insomniaEnvTemplatesKept')?.params).toEqual({
      name: 'Dev',
      templates: '{% uuid %}',
    })
    expect(coded.find((c) => c.code === 'insomniaBaseEnvTemplatesKept')?.params).toEqual({
      name: 'Base Environment',
      templates: '{% now %}',
    })
    expectCodedLinesListed(r)
    // The English line is unchanged for every other consumer.
    expect(r.warnings).toContain(
      '"Chained": kept as written, Testnizer cannot evaluate these Insomnia templates: ' +
        '{{ _.user.id }}, {% uuid %}. Replace them with a value or a pre-request script.',
    )
  })
})

describe('every import warning code is worded in both locales', () => {
  it("EN is main's English text; TR is its own translation", async () => {
    const { IMPORT_WARNING_TEXT } = await import('../../src/shared/import-warnings')
    const { setLocale, t } = await import('../../src/renderer/lib/i18n')
    const codes = Object.keys(IMPORT_WARNING_TEXT) as Array<keyof typeof IMPORT_WARNING_TEXT>
    expect(codes.length).toBeGreaterThan(0)
    try {
      for (const code of codes) {
        setLocale('en')
        expect(t(`importWarning.${code}`), code).toBe(IMPORT_WARNING_TEXT[code])
        setLocale('tr')
        const tr = t(`importWarning.${code}`)
        expect(tr, code).not.toBe(`importWarning.${code}`)
        expect(tr, code).not.toBe(IMPORT_WARNING_TEXT[code])
      }
    } finally {
      setLocale('en')
    }
  })
})
