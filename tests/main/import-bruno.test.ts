/**
 * Issue #355 — Bruno collections through the Import dialog's Bruno card:
 * a Bru lang folder, an OpenCollection YAML folder, a .zip of either, the
 * Bruno JSON export and the OpenCollection single file. The same collection
 * written each way (`tests/fixtures/bruno/`) must give the same rows.
 *
 * Fail-before: there was no Bruno import — `import:bruno:pick` / `import:bruno`
 * did not exist and a Bruno folder could not be imported at all.
 *
 * Real production schema (`initDatabase` in a temp userData dir) and the real
 * IPC handlers; only the native file dialog is stubbed. Zips are built here
 * (`tests/fixtures/raw-zip.ts`).
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { rawZip, unixMode, type RawZipEntry } from '../fixtures/raw-zip'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-bruno-'))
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
import { readSharedProjectSettings } from '../../src/main/lib/project-settings'
import { openSecret } from '../../src/main/lib/secret-at-rest'
import { readPickedBruno } from '../../src/main/import/bruno'
import {
  BRUNO_PART_MESSAGE,
  NOT_BRUNO_FILE_MESSAGE,
  NOT_BRUNO_FOLDER_MESSAGE,
  NOT_BRUNO_ZIP_MESSAGE,
} from '../../src/main/import/bruno/source'
import { SOURCE_LIMITS } from '../../src/main/import/archive/limits'
import { PRE_VARS_BEGIN, POST_VARS_BEGIN } from '../../src/main/import/bruno/scripts'
import { BRUNO_ASSERTIONS_BEGIN } from '../../src/main/import/bruno/assertions'
import { BRUNO_GET_USER_POST_SCRIPT } from '../fixtures/script-parity'

const FIX = path.join(__dirname, '..', 'fixtures', 'bruno')
const BRU = path.join(FIX, 'bru')
const YML = path.join(FIX, 'yml')

let workspaceId = ''
let seq = 0
function newProject(description: string | null = null): string {
  const id = `bruno-${++seq}`
  const now = Date.now()
  getDb()
    .prepare(
      `INSERT INTO projects (id, workspace_id, name, description, type, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'http', 0, ?, ?)`,
    )
    .run(id, workspaceId, id, description, now, now)
  return id
}

interface Coded {
  code: string
  params: Record<string, string>
  text: string
}
interface ImportData {
  success?: boolean
  error?: string
  endpointCount?: number
  folderCount?: number
  environmentCount?: number
  projectVariableCount?: number
  warnings?: string[]
  importWarnings?: Coded[]
}
interface PickData {
  handle: string
  name: string
  source: string
  format: string
  collectionName: string
  requestCount: number
  folderCount: number
  environmentCount: number
}
interface Envelope<T> {
  success: boolean
  data?: T | null
  error?: string
}

async function pick(target: string, kind: 'file' | 'folder'): Promise<Envelope<PickData>> {
  dialogState.pick = target
  try {
    return (await ipcHandlers.get('import:bruno:pick')!({}, { kind })) as Envelope<PickData>
  } finally {
    dialogState.pick = null
  }
}

async function importInto(
  projectId: string,
  handle: string,
  folderId: string | null = null,
): Promise<ImportData> {
  const res = (await ipcHandlers.get('import:bruno')!(
    {},
    { projectId, handle, folderId },
  )) as Envelope<ImportData>
  expect(res.success, res.error).toBe(true)
  return res.data!
}

async function importSource(
  target: string,
  kind: 'file' | 'folder',
  projectId = newProject(),
  folderId: string | null = null,
): Promise<{ projectId: string; result: ImportData; picked: PickData }> {
  const picked = await pick(target, kind)
  expect(picked.success, picked.error).toBe(true)
  const result = await importInto(projectId, picked.data!.handle, folderId)
  expect(result.success, result.error).toBe(true)
  return { projectId, result, picked: picked.data! }
}

let fileSeq = 0
function writeTemp(data: Buffer | string, name = `pick-${++fileSeq}`): string {
  const file = path.join(tmpDir, name)
  fs.writeFileSync(file, data)
  return file
}

/** A fixture folder as zip entries under one top folder (what zipping a folder writes). */
function zipOf(folder: string, top = 'Bruno Shop'): Buffer {
  const entries: RawZipEntry[] = []
  const walk = (rel: string): void => {
    for (const d of fs.readdirSync(path.join(folder, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) {
        entries.push({ name: `${top}/${r}/` })
        walk(r)
      } else {
        entries.push({ name: `${top}/${r}`, data: fs.readFileSync(path.join(folder, r)) })
      }
    }
  }
  walk('')
  return rawZip(entries)
}

/** A copy of a fixture folder the test can change. */
function copyFolder(src: string): string {
  const dst = fs.mkdtempSync(path.join(tmpDir, 'copy-'))
  fs.cpSync(src, dst, { recursive: true })
  return dst
}

// ─── Reading back what an import wrote ──────────────────────────────────

/** Drop generated row ids (`genKvId` / uuid) so two imports compare. */
function withoutIds(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutIds)
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) if (k !== 'id') out[k] = withoutIds(x)
    return out
  }
  return v
}

interface Snapshot {
  folders: Array<Record<string, unknown>>
  endpoints: Array<Record<string, unknown>>
  environments: Array<Record<string, unknown>>
  globals: Array<Record<string, unknown>>
  project: Record<string, unknown>
}

function snapshot(projectId: string): Snapshot {
  const db = getDb()
  const folderRows = db
    .prepare(
      'SELECT id, parent_id, name, sort_order, auth, pre_script, post_script FROM folders WHERE project_id = ?',
    )
    .all(projectId) as Array<{
    id: string
    parent_id: string | null
    name: string
    sort_order: number
    auth: string | null
    pre_script: string | null
    post_script: string | null
  }>
  const byId = new Map(folderRows.map((f) => [f.id, f]))
  const pathOf = (id: string | null): string => {
    const parts: string[] = []
    for (
      let f = id ? byId.get(id) : undefined;
      f;
      f = f.parent_id ? byId.get(f.parent_id) : undefined
    ) {
      parts.unshift(f.name)
    }
    return parts.join('/')
  }
  const rank = <T extends { sort_order: number }>(
    rows: T[],
    row: T,
    sameLevel: (o: T) => boolean,
  ): number => rows.filter(sameLevel).filter((o) => o.sort_order < row.sort_order).length
  const folders = folderRows
    .map((f) => ({
      path: pathOf(f.id),
      rank: rank(folderRows, f, (o) => o.parent_id === f.parent_id),
      auth: f.auth ? JSON.parse(f.auth) : null,
      pre: f.pre_script,
      post: f.post_script,
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
  const epRows = db
    .prepare(
      'SELECT folder_id, name, description, protocol, method, path, request_schema, sort_order FROM endpoints WHERE project_id = ?',
    )
    .all(projectId) as Array<{
    folder_id: string | null
    name: string
    description: string | null
    protocol: string
    method: string
    path: string
    request_schema: string
    sort_order: number
  }>
  const endpoints = epRows
    .map((e) => ({
      folder: pathOf(e.folder_id),
      rank: rank(epRows, e, (o) => o.folder_id === e.folder_id),
      name: e.name,
      description: e.description,
      protocol: e.protocol,
      method: e.method,
      path: e.path,
      schema: withoutIds(JSON.parse(e.request_schema)),
    }))
    .sort((a, b) => `${a.folder}/${a.name}`.localeCompare(`${b.folder}/${b.name}`))
  const envs = db
    .prepare('SELECT id, name, is_active FROM environments WHERE project_id = ? ORDER BY name')
    .all(projectId) as Array<{ id: string; name: string; is_active: number }>
  const environments = envs.map((env) => ({
    name: env.name,
    vars: (
      db
        .prepare(
          'SELECT key, value, initial_value, enabled, secret FROM environment_variables WHERE environment_id = ? ORDER BY key',
        )
        .all(env.id) as Array<{
        key: string
        value: string
        initial_value: string
        enabled: number
        secret: number
      }>
    ).map((v) => ({
      key: v.key,
      value: openSecret(v.value).value,
      initial: openSecret(v.initial_value).value,
      enabled: v.enabled,
      secret: v.secret,
    })),
  }))
  const globals = (
    db
      .prepare(
        'SELECT key, value, enabled, secret FROM global_variables WHERE project_id = ? ORDER BY key',
      )
      .all(projectId) as Array<{ key: string; value: string; enabled: number; secret: number }>
  ).map((g) => ({ ...g, value: openSecret(g.value).value }))
  const project = db.prepare('SELECT description FROM projects WHERE id = ?').get(projectId) as {
    description: string | null
  }
  return {
    folders,
    endpoints,
    environments,
    globals,
    project: { description: project.description, shared: readSharedProjectSettings(projectId) },
  }
}

const endpoint = (
  s: Snapshot,
  name: string,
): Record<string, unknown> & { schema: Record<string, unknown> } => {
  const e = s.endpoints.find((x) => x.name === name)
  expect(e, `endpoint "${name}"`).toBeDefined()
  return e as Record<string, unknown> & { schema: Record<string, unknown> }
}
const codes = (r: ImportData): string[] => (r.importWarnings ?? []).map((w) => w.code)
const coded = (r: ImportData, code: string): Coded[] =>
  (r.importWarnings ?? []).filter((w) => w.code === code)

beforeAll(() => {
  initDatabase()
  registerImportExportHandlers()
  workspaceId = (getDb().prepare('SELECT id FROM workspaces LIMIT 1').get() as { id: string }).id
})

// ─── The mapping, on the Bru lang folder ────────────────────────────────

describe('a Bru lang collection folder', () => {
  let s: Snapshot
  let result: ImportData
  let picked: PickData
  beforeAll(async () => {
    const r = await importSource(BRU, 'folder')
    s = snapshot(r.projectId)
    result = r.result
    picked = r.picked
  })

  it('the pick summary names the collection and counts what will be imported', () => {
    expect(picked).toMatchObject({
      name: 'bru',
      source: 'folder',
      format: 'bru',
      collectionName: 'Bruno Shop',
      folderCount: 4,
      environmentCount: 2,
    })
    // 13 request files (the ignored `drafts/` one is not read); gRPC counts here, is skipped on import.
    expect(picked.requestCount).toBe(13)
    expect(result.endpointCount).toBe(12)
    expect(result.folderCount).toBe(4)
  })

  it('folders keep their names, order (seq), auth and scripts; ignored folders are left out', () => {
    expect(s.folders.map((f) => f.path)).toEqual(['Bodies', 'Realtime', 'Users', 'Users/Admin'])
    const users = s.folders.find((f) => f.path === 'Users')!
    expect(users.auth).toEqual({
      type: 'basic',
      basic: { username: '{{user}}', password: '{{pass}}' },
    })
    expect(users.pre).toBe(
      `${PRE_VARS_BEGIN}\npm.variables.set("folderVar", "f1");\n// --- end Bruno pre-request variables ---\n\nbru.setVar("folderPre", "1");`,
    )
    expect(users.post).toContain('test("users folder test"')
    // `auth { mode: inherit }` → no folder auth (Testnizer: inherit).
    expect(s.folders.find((f) => f.path === 'Users/Admin')!.auth).toBeNull()
    expect(s.endpoints.find((e) => e.name === 'Draft')).toBeUndefined()
    // Folder order is seq: Users (2), Bodies (3), Realtime (5).
    const rankOf = (p: string): unknown => s.folders.find((f) => f.path === p)!.rank
    expect([rankOf('Users'), rankOf('Bodies'), rankOf('Realtime')]).toEqual([0, 1, 2])
  })

  it('collection auth, scripts, docs and variables land on the project', () => {
    expect(s.project.description).toBe(
      '# Bruno Shop\n\nThe fixture collection of the Bruno import tests.',
    )
    const shared = s.project.shared as Record<string, unknown>
    // `{{var}}`-only bearer and a project without auth → project auth; requests inherit.
    expect(shared.auth).toEqual({ type: 'bearer', bearerToken: '{{token}}' })
    expect(shared.preScript).toBe('bru.setVar("collectionPre", "1");')
    expect(shared.testScript).toContain(POST_VARS_BEGIN)
    expect(shared.testScript).toContain('pm.variables.set("lastStatus", res.status)')
    expect(shared.testScript).toContain('test("collection test"')
    expect(s.globals).toEqual([{ key: 'apiVersion', value: 'v2', enabled: 1, secret: 0 }])
  })

  it('environments: values as written, a secret empty and marked secret', () => {
    expect(s.environments.map((e) => e.name)).toEqual(['Local', 'Prod'])
    expect(s.environments[0].vars).toEqual([
      { key: 'apiSecret', value: '', initial: '', enabled: 1, secret: 1 },
      {
        key: 'baseUrl',
        value: 'http://localhost:3000',
        initial: 'http://localhost:3000',
        enabled: 1,
        secret: 0,
      },
      {
        key: 'token',
        value: '{{process.env.SHOP_TOKEN}}',
        initial: '{{process.env.SHOP_TOKEN}}',
        enabled: 1,
        secret: 0,
      },
      { key: 'unused', value: 'off', initial: 'off', enabled: 0, secret: 0 },
    ])
  })

  it('an HTTP request: params, headers (collection + folder copied in), vars, scripts, settings', () => {
    const e = endpoint(s, 'List users')
    // `path` is the tree's label (`extractPath`, the Postman importer's rule).
    expect(e).toMatchObject({
      folder: 'Users',
      protocol: 'http',
      method: 'GET',
      path: '/users?limit=10',
    })
    expect(e.schema.url).toBe('{{baseUrl}}/users?limit=10')
    expect(e.schema.params).toEqual([
      { key: 'limit', value: '10', enabled: true },
      { key: 'offset', value: '0', enabled: false },
    ])
    expect(e.schema.headers).toEqual([
      { key: 'X-Client', value: 'testnizer-fixture', enabled: true },
      { key: 'X-Folder', value: 'users', enabled: true },
      { key: 'Accept', value: 'application/json', enabled: true },
      { key: 'X-Trace', value: 'on', enabled: false },
    ])
    expect(e.schema.auth).toEqual({ type: 'inherit' })
    expect(e.schema.preScript).toMatch(
      new RegExp(
        `^${PRE_VARS_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\npm\\.variables\\.set\\("page", "1"\\);`,
      ),
    )
    expect(e.schema.preScript).toContain("const util = require('./lib/util.js');")
    expect(e.schema.postScript).toContain('pm.variables.set("firstId", res.body[0].id)')
    expect(e.schema.postScript).toContain('bru.setEnvVar("lastList"')
    expect(e.schema.assertions).toEqual([
      { name: 'res.status eq 200', enabled: true, type: 'status_equals', expected: '200' },
    ])
    expect(e.schema).toMatchObject({ timeout: 5000, followRedirects: false, maxRedirects: 3 })
  })

  it('path params → path variables; assertions → Tests-tab rows where equivalent, else a test() block', () => {
    const e = endpoint(s, 'Get user')
    expect(e.schema.pathVariables).toEqual([{ key: 'id', value: '42' }])
    expect(e.schema.auth).toEqual({
      type: 'api-key',
      apiKey: { key: 'X-Api-Key', value: '{{apiKey}}', in: 'header' },
    })
    expect(e.schema.assertions).toEqual([
      {
        name: `res.headers['content-type'] contains "json"`,
        enabled: true,
        type: 'header_contains',
        headerName: 'content-type',
        expected: 'json',
      },
      {
        name: 'res.body.id isDefined',
        enabled: true,
        type: 'body_jsonpath',
        jsonPath: '$.id',
        expected: '',
      },
      {
        name: 'res.responseTime lt 2000',
        enabled: true,
        type: 'response_time_under',
        expected: '2000',
      },
      {
        name: 'res.status between 200, 299',
        enabled: true,
        type: 'status_in_range',
        rangeMin: 200,
        rangeMax: 299,
      },
      // Disabled in Bruno → an unticked row.
      {
        name: 'res.body.email isDefined',
        enabled: false,
        type: 'body_jsonpath',
        jsonPath: '$.email',
        expected: '',
      },
    ])
    // The generated block is the one the Send≡Run parity fixture runs.
    expect(e.schema.postScript).toBe(BRUNO_GET_USER_POST_SCRIPT)
  })

  it('auth modes map onto their Testnizer types', () => {
    expect(endpoint(s, 'Delete user').schema.auth).toEqual({
      type: 'digest',
      digest: { username: 'admin', password: '{{adminPass}}' },
    })
    expect(endpoint(s, 'JSON body').schema.auth).toEqual({
      type: 'aws-signature',
      awsSignature: {
        accessKey: '{{awsKey}}',
        secretKey: '{{awsSecret}}',
        region: 'eu-west-1',
        service: 'execute-api',
      },
    })
    expect(endpoint(s, 'XML body').schema.auth).toEqual({
      type: 'ntlm',
      ntlm: { username: '{{ntUser}}', password: '{{ntPass}}', domain: 'CORP', workstation: '' },
    })
    expect(endpoint(s, 'Text body').schema.auth).toEqual({
      type: 'oauth2',
      oauth2: {
        grantType: 'client_credentials',
        tokenUrl: '{{authUrl}}/token',
        authUrl: '',
        clientId: '{{clientId}}',
        clientSecret: '{{clientSecret}}',
        scope: 'notes:write',
        token: '',
        clientAuth: 'header',
      },
    })
    expect(endpoint(s, 'Form body').schema.auth).toMatchObject({
      type: 'oauth2',
      oauth2: {
        grantType: 'password',
        username: '{{user}}',
        password: '{{pass}}',
        clientAuth: 'body',
      },
    })
    expect(endpoint(s, 'Multipart body').schema.auth).toMatchObject({
      type: 'oauth2',
      oauth2: { grantType: 'authorization_code', authUrl: '{{authUrl}}/authorize' },
    })
    // X-WSSE header auth has no Testnizer counterpart (Testnizer WS-Security is SOAP's).
    expect(endpoint(s, 'File body').schema.auth).toEqual({ type: 'none' })
    expect(endpoint(s, 'Ping').schema.auth).toEqual({ type: 'none' })
  })

  it('bodies: raw types, form rows, a file part per file, the selected file, SPARQL as text', () => {
    expect(endpoint(s, 'JSON body').schema.body).toEqual({
      type: 'json',
      content: '{\n  "name": "Widget",\n  "price": 9.5\n}',
    })
    expect(endpoint(s, 'XML body').schema.body).toEqual({
      type: 'xml',
      content: '<item><name>Widget</name></item>',
    })
    expect(endpoint(s, 'Text body').schema.body).toEqual({ type: 'text', content: 'hello notes' })
    expect(endpoint(s, 'Form body').schema.body).toEqual({
      type: 'urlencoded',
      urlEncoded: [
        { key: 'user', value: '{{user}}', enabled: true },
        { key: 'remember', value: 'true', enabled: false },
      ],
    })
    expect(endpoint(s, 'Multipart body').schema.body).toEqual({
      type: 'form-data',
      formData: [
        { key: 'title', value: 'Avatar', enabled: true, type: 'text' },
        {
          key: 'avatar',
          value: 'avatar.png',
          enabled: true,
          type: 'file',
          filePath: 'files/avatar.png',
        },
        {
          key: 'avatar',
          value: 'avatar-2x.png',
          enabled: true,
          type: 'file',
          filePath: 'files/avatar-2x.png',
        },
        { key: 'old', value: 'old.png', enabled: false, type: 'file', filePath: 'files/old.png' },
      ],
    })
    const file = endpoint(s, 'File body').schema
    expect(file.body).toEqual({ type: 'binary', binaryPath: 'files/avatar.png' })
    expect(file.headers).toContainEqual({ key: 'Content-Type', value: 'image/png', enabled: true })
    const sparql = endpoint(s, 'SPARQL body').schema
    expect(sparql.body).toEqual({ type: 'text', content: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1' })
    expect(sparql.headers).toContainEqual({
      key: 'Content-Type',
      value: 'application/sparql-query',
      enabled: true,
    })
  })

  it('a GraphQL request → a GraphQL row; the inherited bearer goes in as a header', () => {
    const e = endpoint(s, 'Products query')
    expect(e).toMatchObject({ folder: '', protocol: 'graphql', method: 'POST' })
    const headers = [
      { key: 'X-Client', value: 'testnizer-fixture', enabled: true },
      { key: 'Authorization', value: 'Bearer {{token}}', enabled: true },
    ]
    expect(e.schema).toMatchObject({
      url: '{{baseUrl}}/graphql',
      method: 'POST',
      params: [],
      headers,
      body: { type: 'graphql', content: expect.stringContaining('query Products($first: Int)') },
      metadata: {
        graphql: {
          url: '{{baseUrl}}/graphql',
          query: expect.stringContaining('products(first: $first)'),
          variables: '{\n  "first": 5\n}',
          headers,
        },
      },
      assertions: [
        { name: 'res.status eq 200', enabled: true, type: 'status_equals', expected: '200' },
      ],
    })
  })

  it('reports every value it could not carry, one line each', () => {
    const at = (code: string): Array<Record<string, string>> =>
      coded(result, code).map((w) => w.params)
    expect(at('brunoRequestSkipped')).toEqual([{ name: 'Realtime / Say hello', kind: 'gRPC' }])
    expect(at('brunoAuthUnsupported')).toEqual([{ name: 'Bodies / File body', type: 'WSSE' }])
    expect(at('brunoAuthNotCarried')).toEqual([
      { name: 'Bodies / JSON body', type: 'AWS Signature', fields: 'session token' },
      { name: 'Bodies / Multipart body', type: 'OAuth 2.0', fields: 'PKCE' },
    ])
    expect(at('brunoOauth2Browser')).toEqual([
      { name: 'Bodies / Multipart body', grant: 'authorization code' },
    ])
    expect(at('brunoBodyFiles')).toEqual([
      {
        name: 'Bodies / Multipart body',
        files: 'files/avatar.png, files/avatar-2x.png, files/old.png',
      },
      { name: 'Bodies / File body', files: 'files/avatar.png' },
    ])
    expect(at('brunoFileBodyChoice')).toEqual([
      { name: 'Bodies / File body', count: '2', file: 'files/avatar.png' },
    ])
    expect(at('brunoPartContentType')).toEqual([
      { name: 'Bodies / Multipart body', fields: 'avatar' },
    ])
    expect(at('brunoSparql')).toEqual([{ name: 'Bodies / SPARQL body' }])
    expect(at('brunoAssertionsScript')).toEqual([{ name: 'Users / Get user', count: '4' }])
    expect(at('brunoPreVars')).toEqual([
      { name: 'Users', names: 'folderVar' },
      { name: 'Users / List users', names: 'page' },
    ])
    expect(at('brunoPostVars')).toEqual([
      { name: 'Collection "Bruno Shop"', names: 'lastStatus' },
      { name: 'Users / List users', names: 'firstId' },
    ])
    expect(at('brunoScriptApi')).toEqual([{ name: 'Users / List users', calls: 'bru.runRequest' }])
    expect(at('brunoLocalRequire')).toEqual([
      { name: 'Users / List users', modules: './lib/util.js' },
    ])
    expect(at('brunoCollectionHeaders')).toEqual([{ names: 'X-Client' }])
    expect(at('brunoFolderHeaders')).toEqual([{ name: 'Users', names: 'X-Folder' }])
    expect(at('brunoDocsNotImported')).toEqual([{ names: 'Users' }])
    expect(at('brunoTags')).toEqual([{ tags: 'smoke, users' }])
    expect(at('brunoScriptOrder')).toEqual([{}])
    expect(at('brunoGraphqlAuthHeader')).toEqual([{ names: 'Products query' }])
    expect(at('brunoSecretsEmpty')).toEqual([{ name: 'Local', names: 'apiSecret' }])
    expect(at('brunoProcessEnv')).toEqual([{ names: 'SHOP_TOKEN' }])
    expect(at('brunoProxy')).toEqual([{}])
    expect(at('brunoClientCerts')).toEqual([{ domains: 'secure.shop.test' }])
    expect(at('brunoConfigNotCarried')).toEqual([{ keys: 'presets, scripts.moduleWhitelist' }])
    expect(at('brunoNotImported')).toEqual([{ files: 'files/avatar.png, lib/util.js' }])
    // Every coded line is also an English line in `warnings` (other consumers, logs).
    for (const w of result.importWarnings ?? []) expect(result.warnings).toContain(w.text)
  })
})

// ─── Every input form gives the same rows ───────────────────────────────

describe('the same collection in every Bruno form', () => {
  let reference: Snapshot
  beforeAll(async () => {
    reference = snapshot((await importSource(BRU, 'folder')).projectId)
  })

  const forms: Array<
    [string, () => Promise<{ projectId: string; result: ImportData; picked: PickData }>, string]
  > = [
    ['an OpenCollection YAML folder', () => importSource(YML, 'folder'), 'yml'],
    [
      'a .zip of the Bru folder',
      () => importSource(writeTemp(zipOf(BRU), 'bru.zip'), 'file'),
      'bru',
    ],
    [
      'a .zip of the YAML folder',
      () => importSource(writeTemp(zipOf(YML), 'yml.zip'), 'file'),
      'yml',
    ],
    [
      'the Bruno JSON export',
      () => importSource(path.join(FIX, 'bruno-shop.bruno.json'), 'file'),
      'json',
    ],
    [
      'the OpenCollection single file',
      () => importSource(path.join(FIX, 'bruno-shop.opencollection.yml'), 'file'),
      'yaml',
    ],
  ]
  for (const [label, run, format] of forms) {
    it(`${label} → identical folders, endpoints, environments, variables and project settings`, async () => {
      const { projectId, picked, result } = await run()
      expect(picked.format).toBe(format)
      expect(picked.collectionName).toBe('Bruno Shop')
      const s = snapshot(projectId)
      expect(s.folders).toEqual(reference.folders)
      expect(s.endpoints).toEqual(reference.endpoints)
      expect(s.environments).toEqual(reference.environments)
      expect(s.globals).toEqual(reference.globals)
      expect(s.project).toEqual(reference.project)
      expect(codes(result)).toEqual(
        expect.arrayContaining(['brunoRequestSkipped', 'brunoSecretsEmpty', 'brunoProxy']),
      )
    })
  }
})

// ─── Destination ────────────────────────────────────────────────────────

describe('destination', () => {
  function insertFolder(projectId: string, name: string): string {
    const id = `folder-${++seq}`
    getDb()
      .prepare(
        'INSERT INTO folders (id, project_id, parent_id, name, sort_order) VALUES (?, ?, NULL, ?, 0)',
      )
      .run(id, projectId, name)
    return id
  }

  it('a new (empty) folder takes the collection auth and scripts; requests inherit', async () => {
    const projectId = newProject()
    const folderId = insertFolder(projectId, 'Bruno Shop')
    await importSource(BRU, 'folder', projectId, folderId)
    const s = snapshot(projectId)
    const root = s.folders.find((f) => f.path === 'Bruno Shop')!
    expect(root.auth).toEqual({ type: 'bearer', bearer: { token: '{{token}}', prefix: 'Bearer' } })
    expect(root.pre).toBe('bru.setVar("collectionPre", "1");')
    expect(root.post).toContain('test("collection test"')
    expect(s.project.shared).toBeNull()
    expect(endpoint(s, 'Ping').folder).toBe('Bruno Shop')
    expect(endpoint(s, 'List users').schema.auth).toEqual({ type: 'inherit' })
    // At a folder the collection docs have nowhere to go.
    expect(s.project.description).toBeNull()
  })

  it('a folder with content: the collection auth is copied onto requests, scripts are reported', async () => {
    const projectId = newProject()
    const folderId = insertFolder(projectId, 'Existing')
    getDb()
      .prepare(
        `INSERT INTO endpoints (id, project_id, folder_id, name, protocol, method, path, created_at, updated_at)
         VALUES (?, ?, ?, 'Old', 'http', 'GET', '/old', 1, 1)`,
      )
      .run(`ep-${++seq}`, projectId, folderId)
    const { result } = await importSource(BRU, 'folder', projectId, folderId)
    const s = snapshot(projectId)
    expect(s.folders.find((f) => f.path === 'Existing')!.auth).toBeNull()
    expect(endpoint(s, 'Ping').schema.auth).toEqual({ type: 'none' })
    // Under Users (basic) the request inherits; directly under the collection it gets the bearer.
    expect(endpoint(s, 'List users').schema.auth).toEqual({ type: 'inherit' })
    expect(endpoint(s, 'Products query').schema.headers).toContainEqual({
      key: 'Authorization',
      value: 'Bearer {{token}}',
      enabled: true,
    })
    expect(
      (result.warnings ?? []).some((w) =>
        /collection-level pre-request script was not imported/.test(w),
      ),
    ).toBe(true)
  })

  it('a project with a description keeps it, and says so', async () => {
    const projectId = newProject('Ours')
    const { result } = await importSource(BRU, 'folder', projectId)
    expect(snapshot(projectId).project.description).toBe('Ours')
    expect(codes(result)).toContain('brunoCollectionDocsKept')
  })
})

// ─── Secrets ────────────────────────────────────────────────────────────

describe('secrets', () => {
  it('a secret value written in a file is not imported', async () => {
    const dir = copyFolder(YML)
    fs.writeFileSync(
      path.join(dir, 'environments', 'Local.yml'),
      'name: Local\nvariables:\n  - name: apiSecret\n    value: leaked-in-file\n    secret: true\n',
    )
    const { projectId } = await importSource(dir, 'folder')
    const local = snapshot(projectId).environments.find((e) => e.name === 'Local')!
    expect(local.vars).toEqual([
      { key: 'apiSecret', value: '', initial: '', enabled: 1, secret: 1 },
    ])
    const raw = getDb()
      .prepare(
        `SELECT v.value FROM environment_variables v JOIN environments e ON e.id = v.environment_id
          WHERE e.project_id = ?`,
      )
      .all(projectId) as Array<{ value: string }>
    expect(JSON.stringify(raw)).not.toContain('leaked-in-file')
  })

  it("a re-import keeps this machine's secret value, sealed at rest", async () => {
    const { projectId } = await importSource(BRU, 'folder')
    const db = getDb()
    const env = db
      .prepare(`SELECT id FROM environments WHERE project_id = ? AND name = 'Local'`)
      .get(projectId) as { id: string }
    const { sealSecret } = await import('../../src/main/lib/secret-at-rest')
    db.prepare(
      `UPDATE environment_variables SET value = ?, initial_value = ? WHERE environment_id = ? AND key = 'apiSecret'`,
    ).run(sealSecret('local-s3cret'), sealSecret('local-s3cret'), env.id)
    await importSource(BRU, 'folder', projectId)
    const row = db
      .prepare(
        `SELECT v.value, v.secret FROM environment_variables v JOIN environments e ON e.id = v.environment_id
          WHERE e.project_id = ? AND e.name = 'Local' AND v.key = 'apiSecret'`,
      )
      .get(projectId) as { value: string; secret: number }
    expect(row.secret).toBe(1)
    expect(row.value.startsWith('enc:v1:')).toBe(true)
    expect(openSecret(row.value).value).toBe('local-s3cret')
  })
})

// ─── Untrusted input: refused whole, or reported — never half-imported ──

describe('bad input', () => {
  const rowCount = (projectId: string): number =>
    (['folders', 'endpoints', 'environments', 'global_variables'] as const).reduce(
      (n, t) =>
        n +
        (
          getDb().prepare(`SELECT COUNT(*) AS c FROM ${t} WHERE project_id = ?`).get(projectId) as {
            c: number
          }
        ).c,
      0,
    )

  async function refused(target: string, kind: 'file' | 'folder'): Promise<string> {
    const r = await pick(target, kind)
    expect(r.success).toBe(false)
    return r.error ?? ''
  }

  it('a folder without bruno.json / opencollection.yml', async () => {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'plain-'))
    fs.copyFileSync(path.join(BRU, 'ping.bru'), path.join(dir, 'ping.bru'))
    expect(await refused(dir, 'folder')).toBe(NOT_BRUNO_FOLDER_MESSAGE)
  })

  it('a zip without a collection', async () => {
    const zip = writeTemp(
      rawZip([{ name: 'x/ping.bru', data: fs.readFileSync(path.join(BRU, 'ping.bru')) }]),
    )
    expect(await refused(zip, 'file')).toBe(NOT_BRUNO_ZIP_MESSAGE)
  })

  it('one .bru file, a request YAML or bruno.json alone point at the folder', async () => {
    expect(await refused(path.join(BRU, 'ping.bru'), 'file')).toBe(BRUNO_PART_MESSAGE)
    expect(await refused(path.join(YML, 'ping.yml'), 'file')).toBe(BRUNO_PART_MESSAGE)
    expect(await refused(path.join(YML, 'opencollection.yml'), 'file')).toBe(BRUNO_PART_MESSAGE)
    expect(await refused(path.join(BRU, 'bruno.json'), 'file')).toBe(BRUNO_PART_MESSAGE)
  })

  it('a JSON file that is not a Bruno export (a Postman collection)', async () => {
    const postman = path.join(__dirname, '..', 'fixtures', 'import-export', 'postman-v2.1.json')
    expect(await refused(postman, 'file')).toBe(NOT_BRUNO_FILE_MESSAGE)
  })

  it('a zip entry that climbs out with ".." is refused by the shared zip reader', async () => {
    const zip = writeTemp(
      rawZip([
        { name: 'c/bruno.json', data: '{"version":"1","name":"x","type":"collection"}' },
        { name: 'c/../../evil.bru', data: 'meta {\n  name: e\n}\n' },
      ]),
    )
    expect(await refused(zip, 'file')).toMatch(/climbs out of the archive/)
  })

  it('a zip symbolic link entry is refused', async () => {
    const zip = writeTemp(
      rawZip([
        { name: 'c/bruno.json', data: '{"version":"1","name":"x","type":"collection"}' },
        { name: 'c/link.bru', data: '/etc/passwd', externalAttr: unixMode(0o120777) },
      ]),
    )
    expect(await refused(zip, 'file')).toMatch(/refused/)
  })

  it('a symbolic link in a folder is reported and not followed', async () => {
    const dir = copyFolder(BRU)
    const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-'))
    fs.writeFileSync(
      path.join(outside, 'secret.bru'),
      'meta {\n  name: Outside\n  type: http\n  seq: 1\n}\n\nget {\n  url: http://outside\n  body: none\n  auth: none\n}\n',
    )
    fs.symlinkSync(path.join(outside, 'secret.bru'), path.join(dir, 'linked.bru'))
    fs.symlinkSync(outside, path.join(dir, 'linked-dir'))
    const { projectId, result } = await importSource(dir, 'folder')
    expect(
      coded(result, 'brunoSymlink')
        .map((w) => w.params.path)
        .sort(),
    ).toEqual(['linked-dir', 'linked.bru'])
    expect(snapshot(projectId).endpoints.find((e) => e.name === 'Outside')).toBeUndefined()
  })

  it('a .env file is never opened: reported, its values nowhere', async () => {
    const dir = copyFolder(BRU)
    fs.writeFileSync(path.join(dir, '.env'), 'SHOP_TOKEN=dotenv-canary-value\n')
    const { projectId, result } = await importSource(dir, 'folder')
    expect(coded(result, 'brunoDotEnv').map((w) => w.params.path)).toEqual(['.env'])
    expect(JSON.stringify(snapshot(projectId))).not.toContain('dotenv-canary-value')
    expect(JSON.stringify(result)).not.toContain('dotenv-canary-value')
  })

  it('a request file that does not parse is skipped and reported; the rest is imported', async () => {
    const dir = copyFolder(BRU)
    fs.writeFileSync(
      path.join(dir, 'broken.bru'),
      'meta {\n  name: Broken\n  type: http\n\nget {\n  url\n}\n',
    )
    fs.writeFileSync(path.join(dir, 'users', 'broken.yml'), 'not: [valid')
    const { result } = await importSource(dir, 'folder')
    expect(coded(result, 'brunoUnreadable').map((w) => w.params.path)).toEqual(['broken.bru'])
    // A .yml in a Bru collection is the other format: skipped, never parsed.
    expect(coded(result, 'brunoOtherFormat')[0].params).toMatchObject({ files: 'users/broken.yml' })
    expect(result.endpointCount).toBe(12)
  })

  it('a collection settings file that does not parse refuses the whole pick', async () => {
    const dir = copyFolder(BRU)
    fs.writeFileSync(path.join(dir, 'collection.bru'), 'headers {\n  X: 1\n\nauth {\n')
    expect(await refused(dir, 'folder')).toMatch(/^The collection settings file could not be read/)
    const bad = copyFolder(BRU)
    fs.writeFileSync(path.join(bad, 'bruno.json'), '{ not json')
    expect(await refused(bad, 'folder')).toMatch(/not JSON/)
  })

  it('limits: a file too large or too many entries refuses the whole pick', async () => {
    await expect(
      readPickedBruno(BRU, 'folder', { ...SOURCE_LIMITS, maxFileBytes: 64 }),
    ).rejects.toThrow(/larger than/)
    await expect(
      readPickedBruno(BRU, 'folder', { ...SOURCE_LIMITS, maxEntries: 5 }),
    ).rejects.toThrow(/more than 5 files and folders/)
    await expect(
      readPickedBruno(BRU, 'folder', { ...SOURCE_LIMITS, maxTotalBytes: 2000 }),
    ).rejects.toThrow(/more than/)
  })

  it('a handle is used once; an unknown one imports nothing', async () => {
    const projectId = newProject()
    const picked = await pick(BRU, 'folder')
    const handle = picked.data!.handle
    expect((await importInto(projectId, handle)).success).toBe(true)
    const before = rowCount(projectId)
    const again = await importInto(projectId, handle)
    expect(again).toMatchObject({ success: false, error: expect.stringMatching(/expired/) })
    expect(rowCount(projectId)).toBe(before)
  })

  it('a failure while writing rolls the whole import back', async () => {
    const projectId = newProject()
    const picked = await pick(BRU, 'folder')
    const db = getDb()
    db.exec(`CREATE TRIGGER bruno_fail BEFORE INSERT ON endpoints WHEN NEW.name = 'SPARQL body'
             BEGIN SELECT RAISE(ABORT, 'boom'); END`)
    try {
      const res = (await ipcHandlers.get('import:bruno')!(
        {},
        { projectId, handle: picked.data!.handle, folderId: null },
      )) as Envelope<ImportData>
      expect(res.success).toBe(false)
    } finally {
      db.exec('DROP TRIGGER bruno_fail')
    }
    expect(rowCount(projectId)).toBe(0)
    expect(snapshot(projectId).project.shared).toBeNull()
  })
})
