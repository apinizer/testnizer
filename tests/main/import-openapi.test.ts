/**
 * End-to-end tests for OpenAPI / Swagger import + export.
 *
 * Strategy: mock `electron` so that `ipcMain.handle` captures handlers into a
 * map, then mock `../../src/main/db/database` to expose a real in-memory
 * better-sqlite3 instance with the schema we care about. The actual
 * `importOpenApi` and `exportProjectAsOpenApi` functions are exercised through
 * their registered IPC handlers.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const ipcHandlers = new Map<string, Handler>()

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => {
      ipcHandlers.set(channel, fn)
    },
    removeHandler: (channel: string) => {
      ipcHandlers.delete(channel)
    },
  },
  dialog: {
    showSaveDialog: () => Promise.resolve({ canceled: true }),
    showOpenDialog: () => Promise.resolve({ canceled: true }),
  },
  BrowserWindow: class {
    static getAllWindows() {
      return []
    }
  },
}))

let memDb: Database.Database

vi.mock('../../src/main/db/database', () => ({
  getDb: () => memDb,
  initDatabase: () => {},
}))

// Stub the gRPC engine so loading it doesn't pull in @grpc/grpc-js native bits
// in a Vitest environment. We don't exercise gRPC import here.
vi.mock('../../src/main/protocols/grpc.engine', () => ({
  loadProto: () => Promise.resolve({}),
}))

// Import after mocks so the module captures the mocked electron + db.
import { registerImportExportHandlers } from '../../src/main/ipc/import-export.handler'
import { requestUrlToMockPath } from '../../src/shared/mock-path'

interface ImportResult {
  success: boolean
  collectionId?: string
  endpointCount?: number
  folderCount?: number
  suggestedEnvVars?: Record<string, string>
  warnings?: string[]
  error?: string
}

interface IpcResponse<T> {
  success: boolean
  data?: T
  error?: string
}

beforeAll(() => {
  registerImportExportHandlers()
})

function freshDb(): Database.Database {
  const d = new Database(':memory:')
  d.pragma('foreign_keys = ON')
  d.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      color TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      type TEXT NOT NULL DEFAULT 'http',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE TABLE folders (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE CASCADE
    );
    CREATE TABLE endpoints (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      folder_id TEXT,
      name TEXT NOT NULL,
      description TEXT,
      protocol TEXT NOT NULL DEFAULT 'http',
      method TEXT,
      path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'developing',
      request_schema TEXT,
      response_schemas TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE SET NULL
    );
    -- Issue #197: collection exports read Ctrl+S-saved requests too.
    CREATE TABLE saved_requests (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      folder_id TEXT,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'http',
      method TEXT,
      url TEXT NOT NULL,
      params TEXT NOT NULL DEFAULT '[]',
      headers TEXT NOT NULL DEFAULT '[]',
      body TEXT,
      auth TEXT,
      pre_script TEXT,
      post_script TEXT,
      assertions TEXT NOT NULL DEFAULT '[]',
      metadata TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
  return d
}

function seedProject(id: string, name = 'Test Project', description: string | null = null) {
  const wsId = randomUUID()
  const now = Date.now()
  memDb
    .prepare('INSERT INTO workspaces (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(wsId, 'Default', now, now)
  memDb
    .prepare(
      'INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(id, wsId, name, description, now, now)
}

async function importOpenApi(
  projectId: string,
  content: string,
  folderId: string | null = null,
  sourceUrl?: string,
): Promise<IpcResponse<ImportResult>> {
  const handler = ipcHandlers.get('import:openApi')!
  return handler({}, { projectId, content, format: 'openapi', folderId, sourceUrl }) as Promise<
    IpcResponse<ImportResult>
  >
}

async function exportOpenApi(projectId: string): Promise<IpcResponse<string>> {
  const handler = ipcHandlers.get('export:openApi')!
  return (await handler({}, projectId)) as IpcResponse<string>
}

beforeEach(() => {
  memDb = freshDb()
})

// ─── Realistic Petstore-style OpenAPI 3.0.3 ───────────────────

const petstoreSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Petstore API',
    description: 'Sample Petstore for testing',
    version: '1.0.0',
  },
  servers: [{ url: 'https://petstore.example.com/api/v1' }],
  tags: [
    { name: 'pets', description: 'Pet operations' },
    { name: 'store', description: 'Store operations' },
  ],
  components: {
    schemas: {
      Pet: {
        type: 'object',
        required: ['id', 'name'],
        properties: {
          id: { type: 'integer', format: 'int64' },
          name: { type: 'string', example: 'doggie' },
          status: { type: 'string', enum: ['available', 'pending', 'sold'] },
        },
      },
      NewPet: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string' },
          tag: { type: 'string' },
        },
      },
      Error: {
        type: 'object',
        properties: { code: { type: 'integer' }, message: { type: 'string' } },
      },
    },
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      basicAuth: { type: 'http', scheme: 'basic' },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/pets': {
      get: {
        tags: ['pets'],
        summary: 'List all pets',
        operationId: 'listPets',
        description: 'Returns paginated pet list',
        parameters: [
          {
            name: 'limit',
            in: 'query',
            description: 'How many to return',
            required: false,
            schema: { type: 'integer', default: 20 },
          },
          {
            name: 'X-Trace-Id',
            in: 'header',
            description: 'Trace identifier',
            required: false,
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'A list of pets',
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/Pet' } },
              },
            },
          },
        },
      },
      post: {
        tags: ['pets'],
        summary: 'Create a pet',
        operationId: 'createPet',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/NewPet' },
              example: { name: 'fluffy', tag: 'cat' },
            },
          },
        },
        responses: {
          '201': { description: 'Created' },
          default: {
            description: 'unexpected error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
    '/pets/{petId}': {
      get: {
        tags: ['pets'],
        summary: 'Get pet by id',
        operationId: 'getPet',
        parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/Pet' } },
            },
          },
          '404': { description: 'Not Found' },
        },
        security: [{ apiKey: [] }],
      },
      delete: {
        tags: ['pets'],
        summary: 'Delete pet',
        operationId: 'deletePet',
        parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '204': { description: 'No Content' } },
        security: [{ basicAuth: [] }],
      },
    },
    '/store/inventory': {
      get: {
        tags: ['store'],
        summary: 'Inventory by status',
        operationId: 'getInventory',
        responses: { '200': { description: 'OK' } },
      },
    },
  },
}

const swaggerSpec = {
  swagger: '2.0',
  info: { title: 'Legacy API', version: '1.0.0', description: 'Swagger 2.0 sample' },
  host: 'legacy.example.com',
  basePath: '/api/v1',
  schemes: ['https'],
  consumes: ['application/json'],
  produces: ['application/json'],
  tags: [{ name: 'users' }, { name: 'orders' }],
  securityDefinitions: {
    apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
  },
  paths: {
    '/users': {
      get: {
        tags: ['users'],
        summary: 'List users',
        parameters: [
          { name: 'page', in: 'query', required: false, type: 'integer', default: 1 },
          { name: 'pageSize', in: 'query', required: false, type: 'integer', default: 50 },
        ],
        responses: { '200': { description: 'OK' } },
      },
      post: {
        tags: ['users'],
        summary: 'Create user',
        parameters: [
          {
            name: 'body',
            in: 'body',
            required: true,
            schema: { type: 'object', properties: { name: { type: 'string' } } },
          },
        ],
        responses: { '201': { description: 'Created' } },
      },
    },
    '/orders/{orderId}': {
      get: {
        tags: ['orders'],
        summary: 'Get order',
        parameters: [{ name: 'orderId', in: 'path', required: true, type: 'string' }],
        responses: { '200': { description: 'OK' } },
      },
    },
  },
}

// ─── Tests ─────────────────────────────────────────────────────

describe('OpenAPI 3.0.3 import — Petstore', () => {
  it('creates one endpoint per path/method', async () => {
    const projectId = randomUUID()
    seedProject(projectId)

    const r = await importOpenApi(projectId, JSON.stringify(petstoreSpec))
    expect(r.success).toBe(true)
    expect(r.data?.endpointCount).toBe(5)

    const rows = memDb
      .prepare(
        'SELECT method, path, name, description FROM endpoints WHERE project_id = ? ORDER BY sort_order',
      )
      .all(projectId) as Array<{
      method: string
      path: string
      name: string
      description: string | null
    }>
    const methods = rows.map((r) => `${r.method} ${r.path}`)
    expect(methods).toContain('GET https://petstore.example.com/api/v1/pets')
    expect(methods).toContain('POST https://petstore.example.com/api/v1/pets')
    expect(methods).toContain('GET https://petstore.example.com/api/v1/pets/:petId')
    expect(methods).toContain('DELETE https://petstore.example.com/api/v1/pets/:petId')
  })

  it('a mock made from these rows binds the path — `endpoints.path` is the full URL', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))

    const rows = memDb
      .prepare('SELECT path FROM endpoints WHERE project_id = ?')
      .all(projectId) as Array<{ path: string }>
    const bound = rows.map((r) => requestUrlToMockPath(r.path))

    expect(bound).toContainEqual({ path: '/api/v1/pets', mode: 'exact' })
    expect(bound).toContainEqual({ path: '/api/v1/pets/:petId', mode: 'param' })
  })

  it('extracts baseUrl into suggestedEnvVars', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const r = await importOpenApi(projectId, JSON.stringify(petstoreSpec))
    expect(r.data?.suggestedEnvVars?.baseUrl).toBe('https://petstore.example.com/api/v1')
  })

  it('creates folders from tags', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))

    const folders = memDb
      .prepare('SELECT name FROM folders WHERE project_id = ?')
      .all(projectId) as Array<{ name: string }>
    const names = folders.map((f) => f.name).sort()
    expect(names).toEqual(['pets', 'store'])
  })

  it('maps query and header parameters; path params become :name in the URL', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))

    const listPets = memDb
      .prepare('SELECT request_schema FROM endpoints WHERE name = ?')
      .get('List all pets') as { request_schema: string } | undefined
    expect(listPets).toBeDefined()
    const schema = JSON.parse(listPets!.request_schema)
    expect(schema.method).toBe('GET')
    expect(schema.params).toHaveLength(1)
    // value is the string "20", not the number 20 — importer now coerces
    // schema.default to string so renderer KeyValueTable's string-only
    // APIs (isInsideVariableExpression, suggestion filter) don't crash
    // on a numeric default and unmount the whole React tree
    // (v1.4.4 white-screen hotfix).
    expect(schema.params[0]).toMatchObject({
      key: 'limit',
      value: '20',
      description: 'How many to return',
    })
    expect(schema.headers).toHaveLength(1)
    expect(schema.headers[0]).toMatchObject({ key: 'X-Trace-Id', description: 'Trace identifier' })
  })

  it('persists request body when JSON content is present', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))

    const createPet = memDb
      .prepare('SELECT request_schema FROM endpoints WHERE name = ?')
      .get('Create a pet') as { request_schema: string }
    const schema = JSON.parse(createPet.request_schema)
    expect(schema.body.type).toBe('json')
    expect(typeof schema.body.content).toBe('string')
    // The body content is JSON-stringified schema (with $ref preserved or resolved)
    expect(schema.body.content.length).toBeGreaterThan(0)
  })

  it('persists responses object as response_schemas', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))

    const row = memDb
      .prepare('SELECT response_schemas FROM endpoints WHERE name = ?')
      .get('List all pets') as { response_schemas: string }
    const responses = JSON.parse(row.response_schemas)
    expect(responses['200']).toBeDefined()
    expect(responses['200'].description).toBe('A list of pets')
  })

  it('preserves operation description on the endpoint row', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))

    const row = memDb
      .prepare('SELECT description FROM endpoints WHERE name = ?')
      .get('List all pets') as { description: string | null }
    expect(row.description).toBe('Returns paginated pet list')
  })

  it('returns success even when no endpoints (empty paths)', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const r = await importOpenApi(
      projectId,
      JSON.stringify({ openapi: '3.0.3', info: { title: 'Empty', version: '1' }, paths: {} }),
    )
    expect(r.success).toBe(true)
    expect(r.data?.endpointCount).toBe(0)
    expect(r.data?.warnings).toContain('No endpoints found in the document')
  })
})

// ─── Swagger 2.0 ───────────────────────────────────────────────

describe('Swagger 2.0 import', () => {
  it('parses host/basePath/schemes into baseUrl', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const r = await importOpenApi(projectId, JSON.stringify(swaggerSpec))
    expect(r.success).toBe(true)
    expect(r.data?.suggestedEnvVars?.baseUrl).toBe('https://legacy.example.com/api/v1')
  })

  it('creates endpoints for all paths/methods', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    await importOpenApi(projectId, JSON.stringify(swaggerSpec))
    const rows = memDb
      .prepare('SELECT method, path FROM endpoints WHERE project_id = ?')
      .all(projectId) as Array<{ method: string; path: string }>
    expect(rows).toHaveLength(3)
    expect(rows.map((r) => r.method).sort()).toEqual(['GET', 'GET', 'POST'])
    expect(rows.find((r) => r.path.endsWith('/orders/:orderId'))).toBeDefined()
  })
})

// ─── servers[] handling ────────────────────────────────────────

describe('servers[] handling', () => {
  it('uses absolute server URL', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.0.0',
      info: { title: 'X', version: '1' },
      servers: [{ url: 'https://api.example.com/v2' }],
      paths: { '/ping': { get: { responses: { '200': { description: 'OK' } } } } },
    }
    const r = await importOpenApi(projectId, JSON.stringify(spec))
    expect(r.data?.suggestedEnvVars?.baseUrl).toBe('https://api.example.com/v2')
    const row = memDb.prepare('SELECT path FROM endpoints WHERE project_id = ?').get(projectId) as
      | { path: string }
      | undefined
    expect(row?.path).toBe('https://api.example.com/v2/ping')
  })

  it('resolves relative server URL against sourceUrl', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.0.0',
      info: { title: 'X', version: '1' },
      servers: [{ url: '/api/v3' }],
      paths: { '/ping': { get: { responses: { '200': { description: 'OK' } } } } },
    }
    const r = await importOpenApi(
      projectId,
      JSON.stringify(spec),
      null,
      'https://docs.example.com/openapi.json',
    )
    expect(r.data?.suggestedEnvVars?.baseUrl).toBe('https://docs.example.com/api/v3')
  })

  it('keeps relative server URL when no sourceUrl supplied', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.0.0',
      info: { title: 'X', version: '1' },
      servers: [{ url: '/api/v3' }],
      paths: { '/ping': { get: { responses: { '200': { description: 'OK' } } } } },
    }
    const r = await importOpenApi(projectId, JSON.stringify(spec))
    expect(r.data?.suggestedEnvVars?.baseUrl).toBe('/api/v3')
  })
})

// ─── Auth / security schemes ───────────────────────────────────

describe('OpenAPI security schemes', () => {
  it('maps operation-level + global security to AuthConfig (bearer/apiKey/basic)', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const r = await importOpenApi(projectId, JSON.stringify(petstoreSpec))
    expect(r.success).toBe(true)
    const rows = memDb
      .prepare('SELECT name, request_schema FROM endpoints WHERE project_id = ?')
      .all(projectId) as Array<{ name: string; request_schema: string }>
    // At least one endpoint should have a non-none auth resolved from
    // components.securitySchemes (the spec uses bearerAuth + apiKey on
    // various operations).
    const authsByName = Object.fromEntries(
      rows.map((row) => [row.name, JSON.parse(row.request_schema).auth as { type: string }]),
    )
    const distinct = new Set(Object.values(authsByName).map((a) => a.type))
    expect(distinct.size).toBeGreaterThan(1) // not every endpoint is 'none'
    expect([...distinct]).toEqual(expect.arrayContaining(['bearer']))
  })
})

// ─── Examples ──────────────────────────────────────────────────

describe('OpenAPI examples', () => {
  it('prefers content[mt].example over schema when both are present', async () => {
    // Importer now uses the operation's example when supplied — far more
    // useful as a starter body than a JSON-Schema dump.
    const projectId = randomUUID()
    seedProject(projectId)
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))

    const createPet = memDb
      .prepare('SELECT request_schema FROM endpoints WHERE name = ?')
      .get('Create a pet') as { request_schema: string }
    const schema = JSON.parse(createPet.request_schema)
    expect(schema.body.type).toBe('json')
    expect(schema.body.content).toContain('fluffy')
  })

  it('preserves ALL named plural examples through an export round-trip (B-08)', async () => {
    // A requestBody with multiple named `examples` (not a singular `example`).
    // The body editor can only surface one, but the rest must survive export
    // instead of being silently dropped.
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.0.3',
      info: { title: 'MultiExample', version: '1' },
      servers: [{ url: 'https://multi.example.com' }],
      paths: {
        '/orders': {
          post: {
            summary: 'Create order',
            requestBody: {
              content: {
                'application/json': {
                  examples: {
                    minimal: { value: { sku: 'A1' } },
                    full: { value: { sku: 'A1', qty: 5, gift: true } },
                    bulk: { value: { sku: 'A1', qty: 100 } },
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    const importR = await importOpenApi(projectId, JSON.stringify(spec))
    expect(importR.success).toBe(true)

    // Body editor is seeded from the FIRST example.
    const created = memDb
      .prepare('SELECT request_schema FROM endpoints WHERE name = ?')
      .get('Create order') as { request_schema: string }
    const reqSchema = JSON.parse(created.request_schema)
    expect(reqSchema.body.type).toBe('json')
    expect(reqSchema.body.content).toContain('A1')
    // All three named examples are stashed in the round-trip metadata.
    expect(Object.keys(reqSchema.openApi.requestBodyExamples['application/json'])).toEqual([
      'minimal',
      'full',
      'bulk',
    ])

    // Export must round-trip the full `examples` map, not collapse to one.
    const exportR = await exportOpenApi(projectId)
    expect(exportR.success).toBe(true)
    const exported = JSON.parse(exportR.data!)
    const pathKey = Object.keys(exported.paths).find((k) => k.includes('/orders'))!
    const exportedExamples =
      exported.paths[pathKey].post.requestBody.content['application/json'].examples
    expect(Object.keys(exportedExamples)).toEqual(['minimal', 'full', 'bulk'])
    expect(exportedExamples.full.value).toMatchObject({ sku: 'A1', qty: 5, gift: true })
    expect(exportedExamples.bulk.value).toMatchObject({ sku: 'A1', qty: 100 })
  })
})

// ─── $ref schemas ──────────────────────────────────────────────

describe('OpenAPI $ref handling', () => {
  it('falls back to a generated JSON example when no example is provided', async () => {
    // Spec without an `example` field — body should contain a sample value
    // generated from the dereferenced schema (no raw $ref dump). This behavior
    // landed in v1.0.5 because raw schema JSON is unhelpful as a starter body.
    const projectId = randomUUID()
    seedProject(projectId)
    const noExampleSpec = {
      openapi: '3.0.3',
      info: { title: 'NoExample', version: '1.0.0' },
      paths: {
        '/widgets': {
          post: {
            summary: 'Create widget',
            requestBody: {
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Widget' },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
      components: {
        schemas: {
          Widget: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      },
    }
    await importOpenApi(projectId, JSON.stringify(noExampleSpec))

    const createWidget = memDb
      .prepare('SELECT request_schema FROM endpoints WHERE name = ?')
      .get('Create widget') as { request_schema: string }
    const schema = JSON.parse(createWidget.request_schema)
    // Body content must be valid JSON (parseable) — not a raw schema dump.
    const body = JSON.parse(schema.body.content)
    expect(body).toHaveProperty('id')
    expect(typeof body.id).toBe('number')
    // $ref should be dereferenced, not echoed.
    expect(schema.body.content).not.toContain('$ref')
  })

  it('does not crash on deeply nested $refs / circular schemas', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.0.3',
      info: { title: 'Circular', version: '1' },
      components: {
        schemas: {
          Tree: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              children: { type: 'array', items: { $ref: '#/components/schemas/Tree' } },
            },
          },
        },
      },
      paths: {
        '/tree': {
          post: {
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Tree' } } },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    const r = await importOpenApi(projectId, JSON.stringify(spec))
    expect(r.success).toBe(true)
    expect(r.data?.endpointCount).toBe(1)
  })
})

// ─── OpenAPI 3.1 with anyOf/oneOf ──────────────────────────────

describe('OpenAPI 3.1 + anyOf/oneOf', () => {
  it('handles anyOf/oneOf without crashing', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.1.0',
      info: { title: 'Polymorphic', version: '1' },
      paths: {
        '/items': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    oneOf: [
                      { type: 'object', properties: { kind: { const: 'a' } } },
                      { type: 'object', properties: { kind: { const: 'b' } } },
                    ],
                  },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    const r = await importOpenApi(projectId, JSON.stringify(spec))
    expect(r.success).toBe(true)
    expect(r.data?.endpointCount).toBe(1)
  })
})

// ─── YAML parsing ──────────────────────────────────────────────

describe('YAML input', () => {
  it('parses YAML-formatted OpenAPI spec', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const yaml = [
      'openapi: 3.0.3',
      'info:',
      '  title: YAML API',
      '  version: 1.0.0',
      'servers:',
      '  - url: https://yaml.example.com',
      'paths:',
      '  /ping:',
      '    get:',
      '      summary: Ping',
      '      responses:',
      "        '200': { description: OK }",
    ].join('\n')

    const r = await importOpenApi(projectId, yaml)
    expect(r.success).toBe(true)
    expect(r.data?.endpointCount).toBe(1)
    expect(r.data?.suggestedEnvVars?.baseUrl).toBe('https://yaml.example.com')
  })
})

// ─── Round-trip: import → export → re-import ──────────────────

describe('Round-trip import → export → re-import', () => {
  it('preserves paths, methods, and parameters', async () => {
    const projectIdA = randomUUID()
    seedProject(projectIdA, 'RT Source')
    const importR = await importOpenApi(projectIdA, JSON.stringify(petstoreSpec))
    expect(importR.success).toBe(true)

    const exportR = await exportOpenApi(projectIdA)
    expect(exportR.success).toBe(true)
    const exported = JSON.parse(exportR.data!)
    expect(exported.openapi).toBe('3.0.3')
    expect(exported.info.title).toBe('RT Source')

    // Exporter uses the absolute URL stored on the endpoint as the path key —
    // bug: the exported spec keys paths by full URL instead of just the
    // relative path. Pin behavior so we notice if it ever changes.
    const exportedPathKeys = Object.keys(exported.paths)
    expect(exportedPathKeys.length).toBeGreaterThan(0)
    expect(exportedPathKeys.some((k) => k.includes('/pets'))).toBe(true)

    // Re-import into a fresh project and assert endpoint count matches.
    const projectIdB = randomUUID()
    seedProject(projectIdB, 'RT Destination')
    const reimport = await importOpenApi(projectIdB, exportR.data!)
    expect(reimport.success).toBe(true)
    // Same number of endpoints survives the round-trip.
    expect(reimport.data?.endpointCount).toBe(importR.data?.endpointCount)
  })

  it('round-trip preserves request body media type', async () => {
    const projectIdA = randomUUID()
    seedProject(projectIdA)
    const spec = {
      openapi: '3.0.3',
      info: { title: 'BodyTest', version: '1' },
      servers: [{ url: 'https://a.example.com' }],
      paths: {
        '/items': {
          post: {
            summary: 'Create item',
            requestBody: {
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { name: { type: 'string' } } },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    await importOpenApi(projectIdA, JSON.stringify(spec))
    const exported = JSON.parse((await exportOpenApi(projectIdA)).data!)

    // Find the operation regardless of how the path was keyed.
    const ops: Array<Record<string, unknown>> = []
    for (const pathKey of Object.keys(exported.paths)) {
      for (const method of Object.keys(exported.paths[pathKey])) {
        ops.push(exported.paths[pathKey][method])
      }
    }
    expect(ops).toHaveLength(1)
    const op = ops[0] as { requestBody?: { content?: Record<string, unknown> } }
    expect(op.requestBody?.content?.['application/json']).toBeDefined()
  })

  it('exports project with no endpoints as a valid (empty paths) doc', async () => {
    const projectId = randomUUID()
    seedProject(projectId, 'EmptyProj')
    const r = await exportOpenApi(projectId)
    expect(r.success).toBe(true)
    const doc = JSON.parse(r.data!)
    expect(doc.openapi).toBe('3.0.3')
    expect(doc.info.title).toBe('EmptyProj')
    expect(doc.paths).toEqual({})
  })

  it('round-trip preserves tags on operations', async () => {
    const projectId = randomUUID()
    seedProject(projectId, 'TagProj')
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))
    const exported = JSON.parse((await exportOpenApi(projectId)).data!)

    // Walk every operation and assert each one carries a tag (the petstore
    // spec puts every op into either 'pets' or 'store').
    const tagsSeen = new Set<string>()
    for (const pathKey of Object.keys(exported.paths)) {
      for (const method of Object.keys(exported.paths[pathKey])) {
        const op = exported.paths[pathKey][method]
        expect(op.tags).toBeDefined()
        expect(Array.isArray(op.tags)).toBe(true)
        for (const t of op.tags) tagsSeen.add(t)
      }
    }
    expect([...tagsSeen].sort()).toEqual(['pets', 'store'])
  })

  it('round-trip preserves operationId', async () => {
    const projectId = randomUUID()
    seedProject(projectId, 'OpIdProj')
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))
    const exported = JSON.parse((await exportOpenApi(projectId)).data!)

    const operationIds: string[] = []
    for (const pathKey of Object.keys(exported.paths)) {
      for (const method of Object.keys(exported.paths[pathKey])) {
        operationIds.push(exported.paths[pathKey][method].operationId)
      }
    }
    // Petstore spec defines listPets, createPet, getPet, deletePet, getInventory.
    expect(operationIds).toEqual(
      expect.arrayContaining(['listPets', 'createPet', 'getPet', 'deletePet', 'getInventory']),
    )
  })

  it('round-trip preserves security and emits components.securitySchemes', async () => {
    const projectId = randomUUID()
    seedProject(projectId, 'SecProj')
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))
    const exported = JSON.parse((await exportOpenApi(projectId)).data!)

    // Top-level securitySchemes must contain the schemes referenced by ops.
    expect(exported.components?.securitySchemes).toBeDefined()
    const schemeNames = Object.keys(exported.components.securitySchemes)
    expect(schemeNames.length).toBeGreaterThan(0)

    // Find at least one op that has security[] referencing a known scheme.
    let foundOpWithSec = false
    for (const pathKey of Object.keys(exported.paths)) {
      for (const method of Object.keys(exported.paths[pathKey])) {
        const op = exported.paths[pathKey][method]
        if (Array.isArray(op.security) && op.security.length > 0) {
          foundOpWithSec = true
          // Each entry's key should be in the top-level schemes.
          for (const alt of op.security) {
            for (const k of Object.keys(alt)) {
              expect(schemeNames).toContain(k)
            }
          }
        }
      }
    }
    expect(foundOpWithSec).toBe(true)
  })

  it('round-trip honours parameter required flag for path params', async () => {
    const projectId = randomUUID()
    seedProject(projectId, 'ReqProj')
    await importOpenApi(projectId, JSON.stringify(petstoreSpec))
    const exported = JSON.parse((await exportOpenApi(projectId)).data!)

    // Locate the GET op whose path includes /pets/{petId} — path param
    // must round-trip with required:true.
    let petIdParam: { name: string; in: string; required: boolean } | undefined
    for (const pathKey of Object.keys(exported.paths)) {
      if (!pathKey.includes('/pets/{petId}')) continue
      const op = exported.paths[pathKey].get
      if (!op?.parameters) continue
      petIdParam = op.parameters.find((p: { name: string }) => p.name === 'petId')
      if (petIdParam) break
    }
    expect(petIdParam).toBeDefined()
    expect(petIdParam!.in).toBe('path')
    expect(petIdParam!.required).toBe(true)
  })

  it('round-trip preserves XML body content', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const xmlPayload = '<?xml version="1.0"?><Pet><name>Rex</name></Pet>'
    const spec = {
      openapi: '3.0.3',
      info: { title: 'XmlBody', version: '1' },
      servers: [{ url: 'https://x.example.com' }],
      paths: {
        '/pets': {
          post: {
            summary: 'Create pet (xml)',
            operationId: 'createPetXml',
            requestBody: {
              content: {
                'application/xml': {
                  schema: { type: 'string' },
                  example: xmlPayload,
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    }
    await importOpenApi(projectId, JSON.stringify(spec))
    const exported = JSON.parse((await exportOpenApi(projectId)).data!)

    let xmlEntry: { example?: string } | undefined
    for (const pathKey of Object.keys(exported.paths)) {
      const op = exported.paths[pathKey].post
      if (op?.requestBody?.content?.['application/xml']) {
        xmlEntry = op.requestBody.content['application/xml']
      }
    }
    expect(xmlEntry).toBeDefined()
    // Either the original payload survived, or at least a non-empty example
    // is emitted (never the legacy empty string).
    expect(typeof xmlEntry!.example).toBe('string')
    expect(xmlEntry!.example!.length).toBeGreaterThan(0)
    expect(xmlEntry!.example).toContain('Rex')
  })
})

// ─── Edge: invalid input ───────────────────────────────────────

describe('Edge cases', () => {
  it('returns error for non-OpenAPI document', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const r = await importOpenApi(projectId, JSON.stringify({ random: 'doc' }))
    expect(r.success).toBe(true)
    // The IPC wrapper returns success:true with a nested ImportResult that
    // carries success:false on parse errors.
    expect(r.data?.success).toBe(false)
    expect(r.data?.error).toMatch(/Not a valid OpenAPI/)
  })

  it('returns error for unparseable input', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const r = await importOpenApi(projectId, '<<not json or yaml>>: : :')
    expect(r.data?.success === false || r.success === false).toBe(true)
  })

  it('handles operation without summary or operationId', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.0.3',
      info: { title: 'X', version: '1' },
      paths: {
        '/anon': {
          get: { responses: { '200': { description: 'OK' } } },
        },
      },
    }
    await importOpenApi(projectId, JSON.stringify(spec))
    const row = memDb.prepare('SELECT name FROM endpoints WHERE project_id = ?').get(projectId) as {
      name: string
    }
    expect(row.name).toBe('GET /anon')
  })
})

// ─── Issue #336 — API Key security schemes ────────────────────

describe('issue #336 — API Key auth from securitySchemes / securityDefinitions', () => {
  const ok = { '200': { description: 'OK' } }
  const authByName = (projectId: string): Record<string, unknown> =>
    Object.fromEntries(
      (
        memDb
          .prepare('SELECT name, request_schema FROM endpoints WHERE project_id = ?')
          .all(projectId) as Array<{ name: string; request_schema: string }>
      ).map((row) => [row.name, JSON.parse(row.request_schema).auth]),
    )

  it('OpenAPI 3: apiKey in header / query is stored as the app type `api-key`; bearer unchanged', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.0.0',
      info: { title: 'httpbin', version: '1' },
      servers: [{ url: 'https://httpbin.org' }],
      components: {
        securitySchemes: {
          k: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
          q: { type: 'apiKey', in: 'query', name: 'api_key' },
          b: { type: 'http', scheme: 'bearer' },
        },
      },
      paths: {
        '/headers': { get: { summary: 'Headers', security: [{ k: [] }], responses: ok } },
        '/query': { get: { summary: 'Query', security: [{ q: [] }], responses: ok } },
        '/bearer': { get: { summary: 'Bearer', security: [{ b: [] }], responses: ok } },
      },
    }
    const r = await importOpenApi(projectId, JSON.stringify(spec))
    expect(r.success).toBe(true)
    const auth = authByName(projectId)
    expect(auth.Headers).toEqual({
      type: 'api-key',
      apiKey: { key: 'X-API-Key', value: '', in: 'header' },
    })
    expect(auth.Query).toEqual({
      type: 'api-key',
      apiKey: { key: 'api_key', value: '', in: 'query' },
    })
    expect(auth.Bearer).toEqual({ type: 'bearer', bearer: { token: '' } })
  })

  it('an apiKey sent in a cookie is reported, not moved to a header', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.0.0',
      info: { title: 'c', version: '1' },
      components: {
        securitySchemes: { c: { type: 'apiKey', in: 'cookie', name: 'session' } },
      },
      security: [{ c: [] }],
      paths: {
        '/a': { get: { summary: 'A', responses: ok } },
        '/b': { get: { summary: 'B', responses: ok } },
      },
    }
    const r = await importOpenApi(projectId, JSON.stringify(spec))
    expect(r.success).toBe(true)
    const auth = authByName(projectId)
    expect(auth.A).toEqual({ type: 'none' })
    expect(auth.B).toEqual({ type: 'none' })
    const cookieNotes = (r.data?.warnings ?? []).filter((w) => w.includes('session'))
    // One line for the scheme, not one per request.
    expect(cookieNotes).toHaveLength(1)
    expect(cookieNotes[0]).toMatch(/cookie/i)
  })

  it('Swagger 2: securityDefinitions apiKey → `api-key`, basic → basic', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      swagger: '2.0',
      info: { title: 'legacy', version: '1' },
      host: 'httpbin.org',
      basePath: '/',
      schemes: ['https'],
      securityDefinitions: {
        k: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
        q: { type: 'apiKey', in: 'query', name: 'api_key' },
        basicAuth: { type: 'basic' },
      },
      paths: {
        '/headers': { get: { summary: 'Headers', security: [{ k: [] }], responses: ok } },
        '/query': { get: { summary: 'Query', security: [{ q: [] }], responses: ok } },
        '/basic': { get: { summary: 'Basic', security: [{ basicAuth: [] }], responses: ok } },
      },
    }
    const r = await importOpenApi(projectId, JSON.stringify(spec))
    expect(r.success).toBe(true)
    const auth = authByName(projectId)
    expect(auth.Headers).toEqual({
      type: 'api-key',
      apiKey: { key: 'X-API-Key', value: '', in: 'header' },
    })
    expect(auth.Query).toEqual({
      type: 'api-key',
      apiKey: { key: 'api_key', value: '', in: 'query' },
    })
    expect(auth.Basic).toEqual({ type: 'basic', basic: { username: '', password: '' } })
  })
})

describe('issue #336 — a cookie API key scheme on OpenAPI export', () => {
  const ok = { '200': { description: 'OK' } }
  type Doc = {
    paths: Record<string, Record<string, { security?: unknown }>>
    components?: { securitySchemes?: Record<string, unknown> }
  }

  it('round-trips as {type: apiKey, in: cookie, name}, never as a bearer', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.0.0',
      info: { title: 'c', version: '1' },
      components: {
        securitySchemes: { c: { type: 'apiKey', in: 'cookie', name: 'session' } },
      },
      paths: { '/a': { get: { summary: 'A', security: [{ c: [] }], responses: ok } } },
    }
    await importOpenApi(projectId, JSON.stringify(spec))
    const doc = JSON.parse((await exportOpenApi(projectId)).data!) as Doc
    expect(doc.components?.securitySchemes?.c).toEqual({
      type: 'apiKey',
      in: 'cookie',
      name: 'session',
    })
    expect(doc.paths['/a'].get.security).toEqual([{ c: [] }])
  })

  it('an auth the user set after import is exported next to the cookie scheme', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const spec = {
      openapi: '3.0.0',
      info: { title: 'c', version: '1' },
      components: {
        securitySchemes: { c: { type: 'apiKey', in: 'cookie', name: 'session' } },
      },
      paths: { '/a': { get: { summary: 'A', security: [{ c: [] }], responses: ok } } },
    }
    await importOpenApi(projectId, JSON.stringify(spec))
    const row = memDb
      .prepare('SELECT id, request_schema FROM endpoints WHERE project_id = ?')
      .get(projectId) as { id: string; request_schema: string }
    const schema = JSON.parse(row.request_schema) as Record<string, unknown>
    schema.auth = { type: 'bearer', bearer: { token: '{{t}}' } }
    memDb
      .prepare('UPDATE endpoints SET request_schema = ? WHERE id = ?')
      .run(JSON.stringify(schema), row.id)
    const doc = JSON.parse((await exportOpenApi(projectId)).data!) as Doc
    expect(doc.paths['/a'].get.security).toEqual([{ c: [] }, { bearerAuth: [] }])
    expect(doc.components?.securitySchemes?.c).toEqual({
      type: 'apiKey',
      in: 'cookie',
      name: 'session',
    })
    expect(doc.components?.securitySchemes?.bearerAuth).toEqual({ type: 'http', scheme: 'bearer' })
  })

  it('a row whose scheme cannot be recovered gets no security requirement', async () => {
    const projectId = randomUUID()
    seedProject(projectId)
    const now = Date.now()
    // As this branch's first build stored it: the scheme name only, no auth.
    const schema = {
      method: 'GET',
      url: 'https://h.test/a',
      auth: { type: 'none' },
      openApi: { securitySchemeNames: ['c'] },
    }
    memDb
      .prepare(
        `INSERT INTO endpoints (id, project_id, folder_id, name, protocol, method, path, status, request_schema, sort_order, created_at, updated_at)
         VALUES (?, ?, NULL, 'A', 'http', 'GET', ?, 'developing', ?, 0, ?, ?)`,
      )
      .run(randomUUID(), projectId, schema.url, JSON.stringify(schema), now, now)
    const doc = JSON.parse((await exportOpenApi(projectId)).data!) as Doc
    expect(doc.paths['/a'].get.security).toBeUndefined()
    expect(doc.components?.securitySchemes?.c).toBeUndefined()
  })
})
