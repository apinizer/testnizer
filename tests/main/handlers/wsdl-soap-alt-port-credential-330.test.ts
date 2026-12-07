/**
 * Issue #330 review, third round — a WSDL with a default port A and an
 * alternate port B whose `soap:address` carries `alice:CANARY@`.
 *
 * The tab snapshot must not hold the canary, but it must keep WHERE port B
 * points: the earlier fix blanked B's whole address, so after a restart
 * selecting B left the endpoint on A (`selectPort` skips an empty address) and
 * `soapSendTarget` fell back to the default port — Send and Run went to the
 * wrong host. Now only the credential part is withheld: B is still B, and the
 * credential comes back from the saved row when the row has it.
 *
 * Real WSDL parse, real editor actions, real snapshot writer
 * (`persist-helpers` → `window.localStorage`), real Send and Run against two
 * local servers (A and B are different hosts).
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
const { saveActiveRequestInPlace } = await import('../../../src/renderer/lib/save-active-request')
const { useSoapStore, soapSendTarget } = await import('../../../src/renderer/stores/soap.store')
const { useRequestStore } = await import('../../../src/renderer/stores/request.store')
const { useEnvironmentStore } = await import('../../../src/renderer/stores/environment.store')
const { useResponseStore } = await import('../../../src/renderer/stores/response.store')
const { useTabsStore } = await import('../../../src/renderer/stores/tabs.store')
const { useWorkspaceStore } = await import('../../../src/renderer/stores/workspace.store')

const FIXTURES = join(__dirname, '../../fixtures/importer-matrix')
const CANARY = `CANARY-${crypto.randomUUID()}`
const WSDL_URL = 'https://svc.example.test/calc?wsdl'

interface Hit {
  server: 'A' | 'B'
  url: string
  headers: Record<string, string>
}
let received: Hit[] = []
const servers: Server[] = []
let hostA = ''
let hostB = ''

async function listen(name: 'A' | 'B'): Promise<string> {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      received.push({
        server: name,
        url: req.url ?? '',
        headers: { ...req.headers } as Record<string, string>,
      })
      res.writeHead(200, { 'Content-Type': 'text/xml' })
      res.end('<ok/>')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  servers.push(server)
  return `127.0.0.1:${(server.address() as AddressInfo).port}`
}

beforeAll(async () => {
  hostA = await listen('A')
  hostB = await listen('B')
})
afterAll(async () => {
  for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()))
})

const ok = (data: unknown): { success: true; data: unknown } => ({ success: true, data })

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
let parsedTwoPorts: unknown = null

/**
 * The fixture's service with a default port A and an alternate port B
 * (credentials on B), and a second service whose only port is on B too.
 */
function twoPortWsdl(): string {
  return readFileSync(join(FIXTURES, 'service.wsdl'), 'utf-8')
    .replace(
      /<wsdl:port name="CalcPort"[\s\S]*?<\/wsdl:port>/,
      `<wsdl:port name="PortA" binding="tns:CalcBinding"><soap:address location="http://${hostA}/soap"/></wsdl:port>
    <wsdl:port name="PortB" binding="tns:CalcBinding"><soap:address location="http://alice:${CANARY}@${hostB}/soap"/></wsdl:port>`,
    )
    .replace(
      '</wsdl:definitions>',
      `<wsdl:service name="Other">
    <wsdl:port name="PortC" binding="tns:CalcBinding"><soap:address location="http://${hostB}/other"/></wsdl:port>
  </wsdl:service>
</wsdl:definitions>`,
    )
}

beforeEach(async () => {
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
      soap: { parseWsdl: async () => ok(parsedTwoPorts) },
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

  const parsed = (await parseWsdlText(twoPortWsdl())) as {
    error?: string
    data: { services: Array<{ ports: Array<{ name: string; endpointUrl: string }> }> }
  }
  expect(parsed.error).toBeUndefined()
  expect(parsed.data.services[0].ports.map((p) => p.name)).toEqual(['PortA', 'PortB'])
  parsedTwoPorts = parsed.data
})
afterEach(() => {
  testDb.close()
})

/**
 * A WSDL document as the resolver parses it (issue #339): a file picked in
 * main's dialog, then `wsdl:parseFile` — the parse the URL flow returns too.
 */
async function parseWsdlText(content: string): Promise<{ error?: string; data: unknown }> {
  const dir = mkdtempSync(join(tmpdir(), 'testnizer-330-ports-'))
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

/** An imported row (port A's Add), opened, with the full two-port WSDL loaded in the editor. */
async function openWithTwoPorts(): Promise<string> {
  const res = (await harness.invoke('import:wsdl', {
    projectId,
    wsdlUrl: WSDL_URL,
    parsedWsdl: parsedTwoPorts,
  })) as { success: boolean; error?: string }
  expect(res.error).toBeUndefined()
  const row = testDb
    .prepare(
      `SELECT e.id FROM endpoints e JOIN folders f ON f.id = e.folder_id
       WHERE e.project_id = ? AND e.name = 'Add' AND f.name = 'PortA'`,
    )
    .get(projectId) as { id: string }
  await openEndpointTab(row.id)
  useSoapStore.getState().setWsdlUrl(WSDL_URL)
  await useSoapStore.getState().parseWsdl()
  expect(useSoapStore.getState().selectedPort).toBe('PortA')
  return row.id
}

/** Restart: the SOAP tab comes back from its localStorage snapshot alone. */
function restart(): void {
  const snapshot = storage.get('testnizer-soap')
  expect(snapshot).toBeDefined()
  for (const [key, value] of storage) {
    expect(value.includes(CANARY), `localStorage[${key}] holds the canary`).toBe(false)
  }
  // The destination of port B is kept — only its credential is withheld.
  expect(snapshot).toContain(`"endpointUrl":"http://alice:@${hostB}/soap"`)
  const persisted = JSON.parse(snapshot!) as { current: Record<string, unknown> }
  useSoapStore.setState({ ...persisted.current })
}

async function send(): Promise<Hit> {
  const before = received.length
  await useSoapStore.getState().sendSoap()
  expect(useResponseStore.getState().response?.error).toBeUndefined()
  expect(received.length).toBe(before + 1)
  return received[received.length - 1]
}

async function run(id: string): Promise<Hit> {
  const before = received.length
  const res = (await harness.invoke('runner:execute', {
    projectId,
    workspaceId,
    endpointIds: [id],
  })) as { success: boolean; data?: { results: Array<Record<string, unknown>> } }
  expect(res.data?.results[0].error).toBeUndefined()
  expect(received.length).toBe(before + 1)
  return received[received.length - 1]
}

const basic = (cred: string): string => `Basic ${Buffer.from(cred).toString('base64')}`

describe('issue #330 review — alternate WSDL port after a restart', () => {
  it('saved on A: after a restart, selecting B sends and runs to B (never A), without the withheld credential', async () => {
    const id = await openWithTwoPorts()
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    restart()

    useSoapStore.getState().selectPort('PortB')
    expect(soapSendTarget(useSoapStore.getState()).endpointUrl).toContain(hostB)
    const sent = await send()
    expect(sent.server).toBe('B')
    expect(sent.url).toBe('/soap')
    expect(JSON.stringify(sent.headers)).not.toContain(CANARY)

    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    const ran = await run(id)
    expect(ran.server).toBe('B')

    // A still works.
    useSoapStore.getState().selectPort('PortA')
    expect((await send()).server).toBe('A')
  })

  it('saved on B: after a restart the row reload restores B’s credential; A and back to B keep it', async () => {
    const id = await openWithTwoPorts()
    useSoapStore.getState().selectPort('PortB')
    expect(useSoapStore.getState().endpointUrl).toContain(CANARY)
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    restart()

    const first = await send()
    expect(first.server).toBe('B')
    expect(first.headers.authorization).toBe(basic(`alice:${CANARY}`))

    useSoapStore.getState().selectPort('PortA')
    const onA = await send()
    expect(onA.server).toBe('A')
    expect(onA.headers.authorization).toBeUndefined()

    useSoapStore.getState().selectPort('PortB')
    const back = await send()
    expect(back.server).toBe('B')
    expect(back.headers.authorization).toBe(basic(`alice:${CANARY}`))

    // Ctrl+S on B keeps the credential on the row; Run authenticates on B.
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    const ran = await run(id)
    expect(ran.server).toBe('B')
    expect(ran.headers.authorization).toBe(basic(`alice:${CANARY}`))
  })

  it('selecting another service moves the endpoint with it: Send and Run both reach that service', async () => {
    const id = await openWithTwoPorts()
    useSoapStore.getState().selectService('Other')
    expect(useSoapStore.getState().selectedPort).toBe('PortC')
    const sent = await send()
    expect(sent.server).toBe('B')
    expect(sent.url).toBe('/other')

    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    const ran = await run(id)
    expect(ran.server).toBe('B')
    expect(ran.url).toBe('/other')
  })
})
