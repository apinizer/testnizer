/**
 * Issue #337 — Insomnia `{{ _.variable }}` references are converted on import.
 *
 * Insomnia renders request text with Nunjucks: an environment variable is
 * `{{ _.name }}` (also `{{_.name}}`, `{{ name }}`, `{{ _['odd name'] }}`).
 * Testnizer resolves `{{name}}` only, so an imported URL kept
 * `{{ _.baseUrl }}` and Send failed. Template tags (`{% response %}`,
 * `{% uuid %}`, `{% faker %}` …) and expressions that are not a plain name
 * (nested `_.a.b`) have no Testnizer equivalent: left as written, one report
 * line per request. Scripts are not touched (they use `insomnia.environment`).
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'testnizer-insomnia-337-'))

vi.mock('electron', () => ({
  app: { getPath: (_: string): string => tmpDir },
  ipcMain: { handle: (): void => {} },
  dialog: {},
  safeStorage: { isEncryptionAvailable: (): boolean => false },
}))

import { initDatabase, getDb } from '../../src/main/db/database'
import { importInsomnia } from '../../src/main/ipc/import-export.handler'

let projectId: string

beforeAll(() => {
  initDatabase()
})

beforeEach(() => {
  const db = getDb()
  projectId = randomUUID()
  const wsRow = db.prepare('SELECT id FROM workspaces LIMIT 1').get() as { id: string }
  const now = Date.now()
  db.prepare(
    `INSERT INTO projects (id, workspace_id, name, description, type, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(projectId, wsRow.id, 'Insomnia337', null, 'http', 0, now, now)
})

type Schema = {
  url: string
  params: Array<{ key: string; value: string }>
  headers: Array<{ key: string; value: string }>
  body: {
    type: string
    content?: string
    urlEncoded?: Array<{ key: string; value: string }>
    formData?: Array<{ key: string; value: string }>
  }
  auth?: Record<string, unknown>
  preScript?: string
}

function schemas(pid: string): Record<string, Schema> {
  const rows = getDb()
    .prepare('SELECT name, request_schema FROM endpoints WHERE project_id = ?')
    .all(pid) as Array<{ name: string; request_schema: string }>
  return Object.fromEntries(rows.map((r) => [r.name, JSON.parse(r.request_schema) as Schema]))
}

function folderAuth(pid: string, name: string): unknown {
  const row = getDb()
    .prepare('SELECT auth FROM folders WHERE project_id = ? AND name = ?')
    .get(pid, name) as { auth: string | null }
  return row.auth ? JSON.parse(row.auth) : null
}

function projectVarsOf(pid: string): Record<string, string> {
  const rows = getDb()
    .prepare('SELECT key, value FROM global_variables WHERE project_id = ?')
    .all(pid) as Array<{ key: string; value: string }>
  return Object.fromEntries(rows.map((r) => [r.key, r.value]))
}

function envVarsByName(pid: string, name: string): Record<string, string> {
  const env = getDb()
    .prepare('SELECT id FROM environments WHERE project_id = ? AND name = ?')
    .get(pid, name) as { id: string }
  const rows = getDb()
    .prepare('SELECT key, value FROM environment_variables WHERE environment_id = ?')
    .all(env.id) as Array<{ key: string; value: string }>
  return Object.fromEntries(rows.map((r) => [r.key, r.value]))
}

const GQL_TEXT = JSON.stringify({
  query: 'query { user(id: "{{ _.userId }}") { name } }',
  variables: { token: '{{ _.token }}' },
})

/** The issue's export (v4), plus every place a template can sit. */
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
      data: { baseUrl: 'https://httpbin.org', anything: '{{ _.baseUrl }}/anything' },
    },
    {
      _id: 'env_dev',
      _type: 'environment',
      parentId: 'env_base',
      name: 'Dev',
      data: { token: 'dev-token-123', authHeader: 'Bearer {{_.token}}' },
    },
    {
      _id: 'fld_1',
      _type: 'request_group',
      parentId: 'wrk_1',
      name: 'Secured',
      authentication: { type: 'bearer', token: '{{ _.token }}' },
    },
    {
      _id: 'req_get',
      _type: 'request',
      parentId: 'wrk_1',
      name: 'Get',
      method: 'GET',
      url: '{{ _.baseUrl }}/get?token={{ _.token }}',
    },
    {
      _id: 'req_post',
      _type: 'request',
      parentId: 'fld_1',
      name: 'Post',
      method: 'POST',
      url: '{{_.baseUrl}}/post',
      headers: [
        { name: 'X-Token', value: '{{ _.token }}' },
        { name: '{{ _.headerName }}', value: '{{ token }}' },
      ],
      parameters: [{ name: 'q', value: "{{ _['my var'] }}" }],
      body: { mimeType: 'application/json', text: '{"token":"{{ _.token }}","n":{{ _.count }}}' },
      authentication: { type: 'basic', username: '{{ _.user }}', password: '{{ _.pass }}' },
      preRequestScript: "const raw = '{{ _.token }}'; insomnia.environment.get('token')",
    },
    {
      _id: 'req_form',
      _type: 'request',
      parentId: 'wrk_1',
      name: 'Form',
      method: 'POST',
      url: '{{ _.baseUrl }}/post',
      body: {
        mimeType: 'application/x-www-form-urlencoded',
        params: [{ name: 'user', value: '{{ _.user }}' }],
      },
    },
    {
      _id: 'req_gql',
      _type: 'request',
      parentId: 'wrk_1',
      name: 'GraphQL',
      method: 'POST',
      url: '{{ _.baseUrl }}/graphql',
      body: { mimeType: 'application/graphql', text: GQL_TEXT },
    },
    {
      _id: 'req_tags',
      _type: 'request',
      parentId: 'wrk_1',
      name: 'Chained',
      method: 'GET',
      url: "{{ _.baseUrl }}/anything/{% response 'body', 'req_get', 'b64::JC5pZA==::46b', 'never', 60 %}",
      headers: [
        { name: 'X-Id', value: "{% uuid 'v4' %}" },
        { name: 'X-Nested', value: '{{ _.user.id }}' },
      ],
    },
  ],
}

describe('issue #337 — Insomnia v4: `{{ _.x }}` → `{{x}}`', () => {
  it("the issue's request: URL becomes {{baseUrl}}/get?token={{token}}", async () => {
    const r = await importInsomnia(projectId, JSON.stringify(v4Doc))
    expect(r.success).toBe(true)
    expect(schemas(projectId).Get.url).toBe('{{baseUrl}}/get?token={{token}}')
  })

  it('headers, params, JSON body, basic auth and folder auth are converted', async () => {
    await importInsomnia(projectId, JSON.stringify(v4Doc))
    const post = schemas(projectId).Post
    // Insomnia keeps the query in `parameters`; the import folds it into the URL.
    expect(post.url).toBe('{{baseUrl}}/post?q={{my var}}')
    expect(post.headers.map((h) => [h.key, h.value])).toEqual([
      ['X-Token', '{{token}}'],
      ['{{headerName}}', '{{token}}'],
    ])
    expect(post.params.map((p) => [p.key, p.value])).toEqual([['q', '{{my var}}']])
    expect(post.body.content).toBe('{"token":"{{token}}","n":{{count}}}')
    expect(post.auth).toEqual({
      type: 'basic',
      basic: { username: '{{user}}', password: '{{pass}}' },
    })
    expect(folderAuth(projectId, 'Secured')).toEqual({
      type: 'bearer',
      bearer: { token: '{{token}}', prefix: 'Bearer' },
    })
  })

  it('form fields and GraphQL query / variables are converted', async () => {
    await importInsomnia(projectId, JSON.stringify(v4Doc))
    const all = schemas(projectId)
    expect(all.Form.body.urlEncoded?.map((p) => [p.key, p.value])).toEqual([['user', '{{user}}']])
    const gql = JSON.parse(all.GraphQL.body.content ?? '{}') as {
      query: string
      variables: { token: string }
    }
    expect(gql.query).toBe('query { user(id: "{{userId}}") { name } }')
    expect(gql.variables.token).toBe('{{token}}')
  })

  it('scripts are left as written', async () => {
    await importInsomnia(projectId, JSON.stringify(v4Doc))
    expect(schemas(projectId).Post.preScript).toContain("'{{ _.token }}'")
  })

  it('base- and sub-environment values are converted', async () => {
    await importInsomnia(projectId, JSON.stringify(v4Doc))
    expect(projectVarsOf(projectId).anything).toBe('{{baseUrl}}/anything')
    expect(envVarsByName(projectId, 'Dev').authHeader).toBe('Bearer {{token}}')
  })

  it('template tags and nested names are left as written, one report line per request', async () => {
    const r = await importInsomnia(projectId, JSON.stringify(v4Doc))
    const chained = schemas(projectId).Chained
    expect(chained.url).toBe(
      "{{baseUrl}}/anything/{% response 'body', 'req_get', 'b64::JC5pZA==::46b', 'never', 60 %}",
    )
    expect(chained.headers.map((h) => h.value)).toEqual(["{% uuid 'v4' %}", '{{ _.user.id }}'])

    const lines = (r.warnings ?? []).filter((w) => w.includes('"Chained"'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('{% response %}')
    expect(lines[0]).toContain('{% uuid %}')
    expect(lines[0]).toContain('_.user.id')
    // Nothing to say about requests that converted cleanly.
    expect((r.warnings ?? []).some((w) => w.includes('"Get"') || w.includes('"Post"'))).toBe(false)
  })
})

describe('issue #337 — Insomnia v5', () => {
  const v5Doc = {
    type: 'collection.insomnia.rest/5.0',
    name: 'httpbin',
    authentication: { type: 'bearer', token: '{{ _.token }}' },
    collection: [
      {
        name: 'Get',
        method: 'GET',
        url: '{{ _.baseUrl }}/get?token={{ _.token }}',
        headers: [{ name: 'X-Req', value: "{{ _['request id'] }}" }],
      },
      {
        name: 'Folder',
        authentication: { type: 'apikey', key: 'X-API-Key', value: '{{ _.apiKey }}' },
        children: [
          {
            name: 'Upload',
            method: 'POST',
            url: '{{ _.baseUrl }}/post',
            body: {
              mimeType: 'multipart/form-data',
              params: [{ name: 'email', value: "{% faker 'randomEmail' %}" }],
            },
          },
        ],
      },
    ],
    environments: {
      name: 'Base Environment',
      data: { baseUrl: 'https://httpbin.org', home: '{{ _.baseUrl }}/home' },
      subEnvironments: [
        { name: 'Dev', data: { token: 'dev-token-123', bearer: 'Bearer {{ _.token }}' } },
      ],
    },
  }

  it('URL, header, inherited auth, folder auth and environments are converted', async () => {
    const r = await importInsomnia(projectId, JSON.stringify(v5Doc))
    expect(r.success).toBe(true)
    const all = schemas(projectId)
    expect(all.Get.url).toBe('{{baseUrl}}/get?token={{token}}')
    expect(all.Get.headers.map((h) => h.value)).toEqual(['{{request id}}'])
    expect(all.Get.auth).toEqual({
      type: 'bearer',
      bearer: { token: '{{token}}', prefix: 'Bearer' },
    })
    expect(folderAuth(projectId, 'Folder')).toEqual({
      type: 'api-key',
      apiKey: { key: 'X-API-Key', value: '{{apiKey}}', in: 'header' },
    })
    expect(projectVarsOf(projectId).home).toBe('{{baseUrl}}/home')
    expect(envVarsByName(projectId, 'Dev').bearer).toBe('Bearer {{token}}')
  })

  it('a {% faker %} form field is left as written and reported', async () => {
    const r = await importInsomnia(projectId, JSON.stringify(v5Doc))
    expect(schemas(projectId).Upload.body.formData?.map((f) => f.value)).toEqual([
      "{% faker 'randomEmail' %}",
    ])
    const lines = (r.warnings ?? []).filter((w) => w.includes('"Upload"'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('{% faker %}')
  })
})
