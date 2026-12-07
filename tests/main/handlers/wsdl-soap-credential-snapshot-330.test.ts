/**
 * Issue #330 review (349-A) — opening a WSDL-imported SOAP request must not
 * write the WSDL's `soap:address` credentials into localStorage.
 *
 * The opener rebuilds a WSDL from the row (`soap.store.loadFromEndpoint`):
 * its service / port carry the endpoint URL again. The tab snapshot withheld
 * only the root `endpointUrl` / `wsdlUrl` (issue #247), so
 * `parsedWsdl.services[].ports[].endpointUrl` kept `user:pass@` on disk.
 *
 * Real import (an offline WSDL whose address carries `alice:CANARY@`), real
 * opener, real snapshot writer (`persist-helpers` → `window.localStorage`),
 * then a simulated restart from that snapshot: Send reloads the withheld URL
 * from the row and, like Run, still reaches the server with the credentials.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

const { registerImportExportHandlers } = await import('../../../src/main/ipc/import-export.handler')
const { registerSoapHandlers } = await import('../../../src/main/ipc/soap.handler')
const electron = await import('electron')
const { registerRequestHandlers } = await import('../../../src/main/ipc/request.handler')
const { registerRunnerHandlers } = await import('../../../src/main/ipc/runner.handler')
const { registerEndpointHandlers } = await import('../../../src/main/ipc/endpoint.handler')
const { openEndpointTab } = await import('../../../src/renderer/lib/open-endpoint-tab')
const { useSoapStore } = await import('../../../src/renderer/stores/soap.store')
const { useRequestStore } = await import('../../../src/renderer/stores/request.store')
const { useEnvironmentStore } = await import('../../../src/renderer/stores/environment.store')
const { useResponseStore } = await import('../../../src/renderer/stores/response.store')
const { useTabsStore } = await import('../../../src/renderer/stores/tabs.store')
const { useWorkspaceStore } = await import('../../../src/renderer/stores/workspace.store')

const FIXTURES = join(__dirname, '../../fixtures/importer-matrix')
const CANARY = `CANARY-${crypto.randomUUID()}`
const WSDL_URL = 'https://svc.example.test/calc?wsdl'

let received: Array<{ url: string; headers: Record<string, string> }> = []
let server: Server
let host = ''

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      received.push({ url: req.url ?? '', headers: { ...req.headers } as Record<string, string> })
      res.writeHead(200, { 'Content-Type': 'text/xml' })
      res.end('<ok/>')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const ok = (data: unknown): { success: true; data: unknown } => ({ success: true, data })

/** `localStorage` behind `window`: what the snapshot writer reaches. */
const storage = new Map<string, string>()
const localStorageStub = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, String(v)),
  removeItem: (k: string) => void storage.delete(k),
  clear: () => storage.clear(),
  key: (i: number) => [...storage.keys()][i] ?? null,
  get length() {
    return storage.size
  },
}

let workspaceId = ''
let projectId = ''

beforeEach(() => {
  harness.reset()
  received = []
  storage.clear()
  testDb = createTestDb()
  workspaceId = seedWorkspace(testDb)
  projectId = seedProject(testDb, workspaceId)
  registerImportExportHandlers()
  registerSoapHandlers()
  registerRequestHandlers()
  registerRunnerHandlers()
  registerEndpointHandlers()
  const rowApi = (table: string, channel: string): Record<string, unknown> => ({
    get: async (id: string) => ok(testDb.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)),
    update: (id: string, data: unknown) => harness.invoke(`${channel}:update`, id, data),
  })
  ;(globalThis as unknown as { window: unknown }).window = {
    dispatchEvent: () => true,
    localStorage: localStorageStub,
    api: {
      request: {
        send: (payload: unknown) => harness.invoke('request:send', payload),
        cancel: vi.fn(),
      },
      endpoint: rowApi('endpoints', 'endpoint'),
      savedRequest: rowApi('saved_requests', 'savedRequest'),
      folder: { list: async () => ok([]) },
      settings: { get: async () => ok(undefined) },
    },
  }
  useEnvironmentStore.setState({
    ...useEnvironmentStore.getState(),
    globalVariables: [],
    environments: [],
    activeEnvironmentId: null,
  })
  useResponseStore.setState({ response: null, isLoading: false })
  useWorkspaceStore.setState({ activeWorkspaceId: workspaceId, activeProjectId: projectId })
  for (const t of useTabsStore.getState().tabs) {
    useRequestStore.getState().removeTabState(t.id)
    useSoapStore.getState().removeTabState(t.id)
  }
  useTabsStore.setState({ tabs: [], activeTabId: null })
  useRequestStore.getState().switchToTab('tab-scratch')
  useSoapStore.getState().switchToTab('tab-scratch')
})
afterEach(() => {
  testDb.close()
})

/**
 * A WSDL document as the SOAP editor's resolver parses it (issue #339): a
 * file picked in main's dialog, then `wsdl:parseFile` — the parse the URL
 * flow returns too.
 */
async function parseWsdlText(content: string): Promise<{ error?: string; data: unknown }> {
  const dir = mkdtempSync(join(tmpdir(), 'testnizer-330-cred-'))
  try {
    const file = join(dir, 'service.wsdl')
    writeFileSync(file, content)
    vi.mocked(electron.dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: [file],
    })
    const picked = (await harness.invoke('import:wsdl:pick', { kind: 'file' })) as {
      data?: { handle: string }
      error?: string
    }
    expect(picked.error).toBeUndefined()
    return (await harness.invoke('wsdl:parseFile', {
      projectId,
      handle: picked.data?.handle,
    })) as { error?: string; data: unknown }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The real WSDL import of a document whose `soap:address` carries `alice:CANARY@`. */
async function importCredentialedWsdl(): Promise<string> {
  const content = readFileSync(join(FIXTURES, 'service.wsdl'), 'utf-8').replaceAll(
    '__BASE__',
    `http://alice:${CANARY}@${host}`,
  )
  const parsed = await parseWsdlText(content)
  expect(parsed.error).toBeUndefined()
  const res = (await harness.invoke('import:wsdl', {
    projectId,
    wsdlUrl: WSDL_URL,
    parsedWsdl: parsed.data,
  })) as { success: boolean; error?: string }
  expect(res.error).toBeUndefined()
  const row = testDb
    .prepare(`SELECT id FROM endpoints WHERE project_id = ? AND name = 'Add'`)
    .get(projectId) as { id: string }
  return row.id
}

const expectedBasic = `Basic ${Buffer.from(`alice:${CANARY}`).toString('base64')}`

describe('issue #330 review — imported SOAP request: no WSDL address credential in localStorage', () => {
  it('opening the row keeps the canary out of every snapshot; Send after a restart and Run still authenticate', async () => {
    const id = await importCredentialedWsdl()
    await openEndpointTab(id)
    // The live editor still has the full URL — this session's Send needs it.
    expect(useSoapStore.getState().endpointUrl).toContain(CANARY)

    const snapshot = storage.get('testnizer-soap')
    expect(snapshot).toBeDefined()
    for (const [key, value] of storage) {
      expect(value.includes(CANARY), `localStorage[${key}] holds the canary`).toBe(false)
    }

    // Restart: the SOAP tab comes back from the snapshot alone.
    const persisted = JSON.parse(snapshot!) as { current: Record<string, unknown> }
    useSoapStore.setState({ ...persisted.current })
    expect(JSON.stringify(useSoapStore.getState().parsedWsdl)).not.toContain(CANARY)

    await useSoapStore.getState().sendSoap()
    expect(useResponseStore.getState().response?.error).toBeUndefined()
    const sent = received[received.length - 1]
    expect(sent.url).toBe('/svc')
    expect(sent.headers.authorization).toBe(expectedBasic)

    const run = (await harness.invoke('runner:execute', {
      projectId,
      workspaceId,
      endpointIds: [id],
    })) as { success: boolean; data?: { results: Array<Record<string, unknown>> } }
    expect(run.data?.results[0].error).toBeUndefined()
    const ran = received[received.length - 1]
    expect(ran.url).toBe('/svc')
    expect(ran.headers.authorization).toBe(expectedBasic)
  })

  it('a WSDL loaded in the editor keeps its address in memory, not in the snapshot', async () => {
    const content = readFileSync(join(FIXTURES, 'service.wsdl'), 'utf-8').replaceAll(
      '__BASE__',
      `http://alice:${CANARY}@${host}`,
    )
    const parsed = (await parseWsdlText(content)) as {
      data: { services: Array<{ ports: Array<{ endpointUrl: string }> }>; rawWsdl: string }
    }
    // The parse result `soap.store.parseWsdl` stores: URL on the port, the text.
    expect(parsed.data.services[0].ports[0].endpointUrl).toContain(CANARY)
    useSoapStore.setState({ parsedWsdl: parsed.data as never })
    expect(JSON.stringify(useSoapStore.getState().parsedWsdl)).toContain(CANARY)
    expect(storage.get('testnizer-soap')).toBeDefined()
    expect(storage.get('testnizer-soap')).not.toContain(CANARY)
  })
})
