/**
 * Issue #355 — files Bruno itself writes and tests against
 * (`tests/fixtures/bruno/upstream/`, MIT, see its README) go through the Bruno
 * card: every file is read, every request imported, every script it writes
 * is valid JavaScript.
 *
 * Our own fixtures are written to exercise the mapping; these keep the
 * importer honest about the real file shapes (Bru lang and OpenCollection
 * YAML) of Bruno's own repository.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-bruno-upstream-'))
type Handler = (event: unknown, ...args: unknown[]) => unknown
const ipcHandlers = new Map<string, Handler>()
const dialogState: { pick: string | null } = { pick: null }

vi.mock('electron', () => ({
  app: { getPath: (): string => tmpDir },
  ipcMain: {
    handle: (channel: string, fn: Handler): void => {
      ipcHandlers.set(channel, fn)
    },
  },
  dialog: {
    showOpenDialog: async (): Promise<{ canceled: boolean; filePaths: string[] }> =>
      dialogState.pick
        ? { canceled: false, filePaths: [dialogState.pick] }
        : { canceled: true, filePaths: [] },
  },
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

import { initDatabase, getDb } from '../../src/main/db/database'
import { registerImportExportHandlers } from '../../src/main/ipc/import-export.handler'
import { compiles } from '../../src/main/import/bruno/scripts'

const UPSTREAM = path.join(__dirname, '..', 'fixtures', 'bruno', 'upstream')

let workspaceId = ''
let seq = 0

beforeAll(() => {
  initDatabase()
  registerImportExportHandlers()
  workspaceId = (getDb().prepare('SELECT id FROM workspaces LIMIT 1').get() as { id: string }).id
})

function newProject(): string {
  const id = `upstream-${++seq}`
  const now = Date.now()
  getDb()
    .prepare(
      `INSERT INTO projects (id, workspace_id, name, type, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, 'http', 0, ?, ?)`,
    )
    .run(id, workspaceId, id, now, now)
  return id
}

interface Coded {
  code: string
  params: Record<string, string>
}
interface Envelope<T> {
  success: boolean
  data?: T | null
  error?: string
}

async function importFolder(folder: string): Promise<{
  projectId: string
  picked: { format: string; requestCount: number; collectionName: string }
  result: { success?: boolean; error?: string; endpointCount?: number; importWarnings?: Coded[] }
}> {
  dialogState.pick = folder
  const picked = (await ipcHandlers.get('import:bruno:pick')!({}, { kind: 'folder' })) as Envelope<{
    handle: string
    format: string
    requestCount: number
    collectionName: string
  }>
  dialogState.pick = null
  expect(picked.success, picked.error).toBe(true)
  const projectId = newProject()
  const res = (await ipcHandlers.get('import:bruno')!(
    {},
    { projectId, handle: picked.data!.handle, folderId: null },
  )) as Envelope<{
    success?: boolean
    error?: string
    endpointCount?: number
    importWarnings?: Coded[]
  }>
  expect(res.success, res.error).toBe(true)
  expect(res.data?.success, res.data?.error).toBe(true)
  return { projectId, picked: picked.data!, result: res.data! }
}

interface EndpointRow {
  name: string
  protocol: string
  method: string
  request_schema: string
}

function endpoints(projectId: string): EndpointRow[] {
  return getDb()
    .prepare('SELECT name, protocol, method, request_schema FROM endpoints WHERE project_id = ?')
    .all(projectId) as EndpointRow[]
}

/** Every script the import wrote — requests, folders, project — is valid JavaScript. */
function expectScriptsCompile(projectId: string): void {
  const scripts: Array<[string, string]> = []
  for (const e of endpoints(projectId)) {
    const s = JSON.parse(e.request_schema) as { preScript?: string; postScript?: string }
    scripts.push([`${e.name} pre`, s.preScript ?? ''], [`${e.name} post`, s.postScript ?? ''])
  }
  const folders = getDb()
    .prepare('SELECT name, pre_script, post_script FROM folders WHERE project_id = ?')
    .all(projectId) as Array<{
    name: string
    pre_script: string | null
    post_script: string | null
  }>
  for (const f of folders) {
    scripts.push([`${f.name} pre`, f.pre_script ?? ''], [`${f.name} post`, f.post_script ?? ''])
  }
  for (const [where, code] of scripts) expect(compiles(code), where).toBe(true)
}

describe('Bruno’s own Bru lang collection', () => {
  it('reads every file and imports every request', async () => {
    const { projectId, picked, result } = await importFolder(path.join(UPSTREAM, 'bru'))
    expect(picked.format).toBe('bru')
    expect(picked.collectionName).toBe('bruno-testbench')
    expect(picked.requestCount).toBe(6)
    expect(result.endpointCount).toBe(6)
    const codes = (result.importWarnings ?? []).map((w) => w.code)
    expect(codes).not.toContain('brunoUnreadable')
    expect(codes).not.toContain('brunoRequestSkipped')

    const rows = endpoints(projectId)
    expect(rows.find((r) => r.name === 'spacex')?.protocol).toBe('graphql')
    for (const r of rows.filter((x) => x.protocol === 'http')) expect(r.method).toMatch(/^[A-Z]+$/)
    expectScriptsCompile(projectId)
  })

  it('the assertion-combination file: every assertion becomes a row or a test()', async () => {
    const { projectId } = await importFolder(path.join(UPSTREAM, 'bru'))
    const file = fs.readFileSync(
      path.join(UPSTREAM, 'bru', 'asserts', 'test-assert-combinations.bru'),
      'utf-8',
    )
    const block = /\nassert \{\n([\s\S]*?)\n\}/.exec(file)?.[1] ?? ''
    const written = block.split('\n').filter((l) => l.trim() !== '').length
    expect(written).toBeGreaterThan(5)

    const row = endpoints(projectId).find((r) => r.name === 'test-assert-combinations')
    const schema = JSON.parse(row!.request_schema) as {
      assertions?: unknown[]
      postScript?: string
    }
    const scripted = (schema.postScript ?? '').match(/^\/{0,2} ?test\(/gm) ?? []
    expect((schema.assertions ?? []).length + scripted.length).toBe(written)
  })
})

describe('Bruno’s own OpenCollection YAML collection', () => {
  it('reads every file and imports every request', async () => {
    const { projectId, picked, result } = await importFolder(path.join(UPSTREAM, 'yml'))
    expect(picked.format).toBe('yml')
    expect(picked.requestCount).toBe(4)
    expect(result.endpointCount).toBe(4)
    const codes = (result.importWarnings ?? []).map((w) => w.code)
    expect(codes).not.toContain('brunoUnreadable')
    expectScriptsCompile(projectId)

    const envs = getDb()
      .prepare('SELECT name FROM environments WHERE project_id = ? ORDER BY name')
      .all(projectId) as Array<{ name: string }>
    expect(envs.map((e) => e.name)).toEqual(['Local', 'Prod'])
  })
})
