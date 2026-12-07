/**
 * The OpenAPI importer keeps what the editor cannot show — the operationId,
 * every tag, the original security scheme names and a cookie API key scheme
 * (issue #336) — under `request_schema.openApi`, and the OpenAPI export reads
 * it back. Ctrl+S rebuilds `request_schema` from the editor, so an opened and
 * saved request used to export without it: the cookie scheme and its
 * requirement disappeared, operationIds turned into slugs, extra tags were lost.
 *
 * Every row here goes through the real importer, the real open path
 * (`openEndpointTab`), the real save (`saveActiveRequestInPlace` → the
 * `endpoint:update` handler) and the real OpenAPI export.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

const { registerEndpointHandlers } = await import('../../../src/main/ipc/endpoint.handler')
const { registerImportExportHandlers, buildOpenApiProjectExport } =
  await import('../../../src/main/ipc/import-export.handler')
const { saveActiveRequestInPlace } = await import('../../../src/renderer/lib/save-active-request')
const { openEndpointTab } = await import('../../../src/renderer/lib/open-endpoint-tab')
const { useRequestStore } = await import('../../../src/renderer/stores/request.store')
const { useTabsStore } = await import('../../../src/renderer/stores/tabs.store')
const { useWorkspaceStore } = await import('../../../src/renderer/stores/workspace.store')

const ok = (data: unknown): { success: true; data: unknown } => ({ success: true, data })
const OK = { '200': { description: 'OK' } }

let projectId = ''

beforeEach(() => {
  harness.reset()
  testDb = createTestDb()
  const workspaceId = seedWorkspace(testDb)
  projectId = seedProject(testDb, workspaceId)
  registerEndpointHandlers()
  registerImportExportHandlers()
  ;(globalThis as unknown as { window: unknown }).window = {
    dispatchEvent: () => true,
    api: {
      // Not a saved request: `openEndpointTab` falls through to the endpoint.
      savedRequest: { get: async () => ok(null) },
      endpoint: {
        get: async (id: string) =>
          ok(testDb.prepare('SELECT * FROM endpoints WHERE id = ?').get(id)),
        update: (id: string, data: unknown) => harness.invoke('endpoint:update', id, data),
      },
      folder: { list: async () => ok([]) },
      settings: { get: async () => ok(undefined) },
    },
  }
  useTabsStore.setState({ tabs: [], activeTabId: null })
  useRequestStore.setState({ _tabStates: new Map(), _currentTabId: null })
  useWorkspaceStore.setState({ activeWorkspaceId: workspaceId, activeProjectId: projectId })
})
afterEach(() => {
  testDb.close()
})

async function importSpec(spec: unknown): Promise<void> {
  const r = (await harness.invoke('import:openApi', {
    projectId,
    content: JSON.stringify(spec),
    format: 'openapi',
  })) as { success: boolean; data?: { success: boolean; error?: string } }
  expect(r.success, JSON.stringify(r)).toBe(true)
  expect(r.data?.success, JSON.stringify(r.data)).toBe(true)
}

function endpointIdByName(name: string): string {
  const row = testDb
    .prepare('SELECT id FROM endpoints WHERE project_id = ? AND name = ?')
    .get(projectId, name) as { id: string } | undefined
  expect(row, `endpoint "${name}"`).toBeDefined()
  return row!.id
}

/** Open the row as the APIs tree does, optionally edit it, press Ctrl+S. */
async function openAndSave(name: string, edit?: () => void): Promise<void> {
  const id = endpointIdByName(name)
  await openEndpointTab(id)
  expect(useTabsStore.getState().tabs.find((t) => t.endpointId === id)).toBeDefined()
  edit?.()
  expect(await saveActiveRequestInPlace()).toEqual({ success: true })
}

type Operation = {
  operationId?: string
  tags?: string[]
  security?: unknown
  requestBody?: { content?: Record<string, { example?: unknown }> }
}
type Doc = {
  paths: Record<string, Record<string, Operation>>
  components?: { securitySchemes?: Record<string, unknown> }
}
const exported = (): Doc => JSON.parse(buildOpenApiProjectExport(projectId).content) as Doc

describe('issue #336 — request_schema.openApi survives Ctrl+S', () => {
  it('a cookie API key scheme and its requirement are still exported after a save', async () => {
    await importSpec({
      openapi: '3.0.0',
      info: { title: 'c', version: '1' },
      servers: [{ url: 'https://h.test' }],
      components: {
        securitySchemes: { c: { type: 'apiKey', in: 'cookie', name: 'session' } },
      },
      paths: { '/a': { get: { summary: 'A', security: [{ c: [] }], responses: OK } } },
    })
    // Control: straight after import the export has it.
    expect(exported().paths['/a'].get.security).toEqual([{ c: [] }])

    await openAndSave('A')

    const doc = exported()
    expect(doc.components?.securitySchemes?.c).toEqual({
      type: 'apiKey',
      in: 'cookie',
      name: 'session',
    })
    expect(doc.paths['/a'].get.security).toEqual([{ c: [] }])
  })

  it('operationId, every tag and the original scheme name are still exported after a save', async () => {
    await importSpec({
      openapi: '3.0.0',
      info: { title: 't', version: '1' },
      servers: [{ url: 'https://h.test' }],
      tags: [{ name: 'Things' }, { name: 'Extra' }],
      components: {
        securitySchemes: { myKey: { type: 'apiKey', in: 'header', name: 'X-Key' } },
      },
      paths: {
        '/things': {
          get: {
            summary: 'List things',
            operationId: 'listThingsV2',
            tags: ['Things', 'Extra'],
            security: [{ myKey: [] }],
            responses: OK,
          },
        },
      },
    })

    await openAndSave('List things')

    const op = exported().paths['/things'].get
    expect(op.operationId).toBe('listThingsV2')
    expect(op.tags).toEqual(['Things', 'Extra'])
    expect(op.security).toEqual([{ myKey: [] }])
  })

  it('an edited XML body is exported as edited, not as the imported example', async () => {
    await importSpec({
      openapi: '3.0.0',
      info: { title: 'x', version: '1' },
      servers: [{ url: 'https://h.test' }],
      paths: {
        '/pets': {
          post: {
            summary: 'Create pet',
            requestBody: {
              content: { 'application/xml': { example: '<Pet><name>Rex</name></Pet>' } },
            },
            responses: OK,
          },
        },
      },
    })

    await openAndSave('Create pet', () =>
      useRequestStore.getState().setBody({ type: 'xml', content: '<Pet><name>Max</name></Pet>' }),
    )

    expect(exported().paths['/pets'].post.requestBody?.content?.['application/xml']?.example).toBe(
      '<Pet><name>Max</name></Pet>',
    )
  })

  it('a cleared XML body stays empty after a save — the imported example does not come back', async () => {
    await importSpec({
      openapi: '3.0.0',
      info: { title: 'x', version: '1' },
      servers: [{ url: 'https://h.test' }],
      paths: {
        '/pets': {
          post: {
            summary: 'Create pet',
            requestBody: {
              content: { 'application/xml': { example: '<Pet><name>Rex</name></Pet>' } },
            },
            responses: OK,
          },
        },
      },
    })
    // Control: straight after import the example is exported.
    expect(exported().paths['/pets'].post.requestBody?.content?.['application/xml']?.example).toBe(
      '<Pet><name>Rex</name></Pet>',
    )

    await openAndSave('Create pet', () =>
      useRequestStore.getState().setBody({ type: 'xml', content: '' }),
    )

    const saved = JSON.parse(
      (
        testDb
          .prepare('SELECT request_schema FROM endpoints WHERE id = ?')
          .get(endpointIdByName('Create pet')) as { request_schema: string }
      ).request_schema,
    ) as { body?: { type?: string; content?: string } }
    expect(saved.body).toMatchObject({ type: 'xml', content: '' })

    const xml = exported().paths['/pets'].post.requestBody?.content?.['application/xml']
    expect(JSON.stringify(xml)).not.toContain('Rex')
    // Empty is exported the way any empty XML body is: the exporter's placeholder.
    expect(xml?.example).toBe('<!-- payload -->')
  })
})
