/**
 * Issue #330 — a WSDL-imported SOAP operation opens in the SOAP editor with
 * its WSDL service / port / operation, keeps them through Ctrl+S, and runs as
 * that operation.
 *
 * The importer wrote its SOAP block at the top of `request_schema` (`soap`,
 * `serviceName/portName/operationName`, no `mode`) while the editor reads and
 * writes `request_schema.metadata.soap` — so the opened editor had no WSDL
 * link, and a Ctrl+S from the HTTP editor the tree fell back to dropped the
 * block for good. Rows a 1.6.0 import wrote are still in users' databases:
 * every case runs on a fresh import AND on such a row.
 *
 * Real import handlers (an offline WSDL fixture), the real opener
 * (`openEndpointTab`), the real save (`saveActiveRequestInPlace` through
 * `endpoint:update`), the real Send (`sendSoap` → `request:send`) and the real
 * Run (`runner:execute`), all hitting one local server.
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
const { useSoapStore } = await import('../../../src/renderer/stores/soap.store')
const { useRequestStore } = await import('../../../src/renderer/stores/request.store')
const { useEnvironmentStore } = await import('../../../src/renderer/stores/environment.store')
const { useResponseStore } = await import('../../../src/renderer/stores/response.store')
const { useTabsStore } = await import('../../../src/renderer/stores/tabs.store')
const { useWorkspaceStore } = await import('../../../src/renderer/stores/workspace.store')

const FIXTURES = join(__dirname, '../../fixtures/importer-matrix')
const WSDL_URL = 'https://svc.example.test/calc?wsdl'
const ADD_ACTION = 'http://example.test/calc/Add'
const CALC_NS = 'http://example.test/calc'

interface Wire {
  method: string
  url: string
  headers: Record<string, string>
  body: string
}

let received: Wire[] = []
let server: Server
let base = ''

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += String(c)))
    req.on('end', () => {
      received.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: { ...req.headers } as Record<string, string>,
        body,
      })
      res.writeHead(200, { 'Content-Type': 'text/xml' })
      res.end('<ok/>')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const ok = (data: unknown): { success: true; data: unknown } => ({ success: true, data })
const fixture = (name: string): string =>
  readFileSync(join(FIXTURES, name), 'utf-8').replaceAll('__BASE__', base)

let workspaceId = ''
let projectId = ''

beforeEach(() => {
  harness.reset()
  received = []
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
  closeAllTabs()
})
afterEach(() => {
  testDb.close()
})

// ─── Rows ────────────────────────────────────────────────────────

interface EndpointRow {
  id: string
  name: string
  protocol: string
  request_schema: string
}

const rowsOf = (): EndpointRow[] =>
  testDb
    .prepare('SELECT * FROM endpoints WHERE project_id = ? ORDER BY sort_order')
    .all(projectId) as EndpointRow[]
const rowById = (id: string): EndpointRow =>
  testDb.prepare('SELECT * FROM endpoints WHERE id = ?').get(id) as EndpointRow
const schemaOf = (id: string): Record<string, unknown> =>
  JSON.parse(rowById(id).request_schema) as Record<string, unknown>
const soapBlockOf = (id: string): Record<string, unknown> | undefined =>
  (schemaOf(id).metadata as { soap?: Record<string, unknown> } | undefined)?.soap

interface ParsedOp {
  name: string
  soapAction: string
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
  exampleRequest: string
  exampleResponse: string
}

async function parseFixture(): Promise<{
  data: {
    services: Array<{ name: string; ports: Array<{ name: string; operations: ParsedOp[] }> }>
  }
}> {
  // The fixture as a file picked in main's dialog, parsed by the SOAP
  // editor's resolver (issue #339) — the same parse the URL flow returns.
  const dir = mkdtempSync(join(tmpdir(), 'testnizer-330-'))
  try {
    const file = join(dir, 'service.wsdl')
    writeFileSync(file, fixture('service.wsdl'))
    vi.mocked(electron.dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: [file],
    })
    const picked = (await harness.invoke('import:wsdl:pick', { kind: 'file' })) as {
      data?: { handle: string }
      error?: string
    }
    expect(picked.error).toBeUndefined()
    const parsed = (await harness.invoke('wsdl:parseFile', {
      projectId,
      handle: picked.data?.handle,
    })) as {
      success: boolean
      error?: string
      data: {
        services: Array<{ name: string; ports: Array<{ name: string; operations: ParsedOp[] }> }>
      }
    }
    expect(parsed.error).toBeUndefined()
    return parsed
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The Import modal's URL path: the parse result plus the URL it came from. */
async function importFixture(): Promise<string> {
  const parsed = await parseFixture()
  const res = (await harness.invoke('import:wsdl', {
    projectId,
    wsdlUrl: WSDL_URL,
    parsedWsdl: parsed.data,
  })) as { success: boolean; error?: string; data?: { endpointCount?: number } }
  expect(res.error).toBeUndefined()
  expect(res.data?.endpointCount).toBe(2)
  const add = rowsOf().find((r) => r.name === 'Add')
  expect(add).toBeDefined()
  return add!.id
}

/**
 * A row exactly as the 1.6.0 WSDL importer wrote it: transport headers in the
 * column, the SOAP block at the top of `request_schema`.
 */
async function legacyRow(): Promise<string> {
  const parsed = await parseFixture()
  const service = parsed.data.services[0]
  const port = service.ports[0]
  const op = port.operations.find((o) => o.name === 'Add')!
  const endpointUrl = `${base}/svc`
  const id = crypto.randomUUID()
  const now = Date.now()
  const requestSchema = JSON.stringify({
    method: 'POST',
    url: endpointUrl,
    headers: [
      { id: 'h1', key: 'Content-Type', value: 'text/xml; charset=utf-8', enabled: true },
      { id: 'h2', key: 'SOAPAction', value: op.soapAction, enabled: true },
    ],
    body: { type: 'xml', content: op.exampleRequest },
    soap: {
      wsdlUrl: WSDL_URL,
      serviceName: service.name,
      portName: port.name,
      operationName: op.name,
      soapAction: op.soapAction,
      soapVersion: 'soap11',
      endpointUrl,
      inputSchema: op.inputSchema,
      outputSchema: op.outputSchema,
      exampleRequest: op.exampleRequest,
      exampleResponse: op.exampleResponse,
    },
  })
  testDb
    .prepare(
      `INSERT INTO endpoints
        (id, project_id, folder_id, name, protocol, method, path, status,
         request_schema, sort_order, created_at, updated_at)
       VALUES (?, ?, NULL, 'Add', 'soap', 'POST', ?, 'developing', ?, 0, ?, ?)`,
    )
    .run(id, projectId, endpointUrl, requestSchema, now, now)
  return id
}

// ─── Editor ──────────────────────────────────────────────────────

/** Close every tab and drop its cached state — a reopen starts from scratch. */
function closeAllTabs(): void {
  for (const t of useTabsStore.getState().tabs) {
    useRequestStore.getState().removeTabState(t.id)
    useSoapStore.getState().removeTabState(t.id)
  }
  useTabsStore.setState({ tabs: [], activeTabId: null })
  useRequestStore.getState().switchToTab('tab-scratch')
  useSoapStore.getState().switchToTab('tab-scratch')
}

/** The SOAP editor shows the imported operation, in WSDL mode. */
function expectAddOperation(id: string): void {
  const tab = useTabsStore.getState().tabs.find((t) => t.endpointId === id)
  expect(tab?.protocol).toBe('soap')
  const soap = useSoapStore.getState()
  expect(soap.mode).toBe('wsdl')
  expect(soap.wsdlUrl).toBe(WSDL_URL)
  expect(soap.selectedService).toBe('Calc')
  expect(soap.selectedPort).toBe('CalcPort')
  expect(soap.selectedOperation).toBe('Add')
  expect(soap.getSelectedOperation()?.soapAction).toBe(ADD_ACTION)
  expect(soap.endpointUrl).toBe(`${base}/svc`)
  // Manual's "Generate Envelope" builds this operation, not the sample "Echo".
  expect(soap.manualOperationName).toBe('Add')
  expect(soap.manualOperationNamespace).toBe(CALC_NS)
}

async function sendFromEditor(): Promise<Wire> {
  const before = received.length
  await useSoapStore.getState().sendSoap()
  expect(useResponseStore.getState().response?.error).toBeUndefined()
  expect(received.length).toBe(before + 1)
  return received[received.length - 1]
}

async function runRow(id: string): Promise<Wire> {
  const before = received.length
  const res = (await harness.invoke('runner:execute', {
    projectId,
    workspaceId,
    endpointIds: [id],
  })) as { success: boolean; data?: { results: Array<Record<string, unknown>> } }
  expect(res.success).toBe(true)
  expect(res.data?.results[0].error).toBeUndefined()
  expect(received.length).toBe(before + 1)
  return received[received.length - 1]
}

/** The operation's SOAP 1.1 transport (a 1.6.0 row keeps its unquoted header). */
function expectAddTransport(w: Wire): void {
  expect(w.method).toBe('POST')
  expect(w.url).toBe('/svc')
  expect(w.headers['content-type']).toMatch(/^text\/xml/)
  expect(w.headers.soapaction.replace(/^"|"$/g, '')).toBe(ADD_ACTION)
}

// ─── Cases ───────────────────────────────────────────────────────

describe('issue #330 — the WSDL import writes what the SOAP editor reads', () => {
  it('stores each operation as `metadata.soap`: WSDL mode, its service / port / operation', async () => {
    const id = await importFixture()
    const schema = schemaOf(id)
    expect(rowById(id).protocol).toBe('soap')
    expect(schema.soap).toBeUndefined()
    // Send and Run derive Content-Type / SOAPAction from the block.
    expect(schema.headers).toEqual([])
    expect(soapBlockOf(id)).toMatchObject({
      mode: 'wsdl',
      wsdlUrl: WSDL_URL,
      selectedService: 'Calc',
      selectedPort: 'CalcPort',
      selectedOperation: 'Add',
      soapAction: ADD_ACTION,
      soapVersion: 'soap11',
      endpointUrl: `${base}/svc`,
      bodyMode: 'raw',
      manualSoapAction: ADD_ACTION,
      manualSoapVersion: 'soap11',
      manualOperationName: 'Add',
      manualOperationNamespace: CALC_NS,
    })
    expect(String(soapBlockOf(id)?.rawXml)).toContain('<ns1:Add>')
  })

  it('SoapUI: the same block, the call selected', async () => {
    const res = (await harness.invoke('import:soapui', {
      projectId,
      content: fixture('soapui.xml'),
    })) as { success: boolean; error?: string }
    expect(res.error).toBeUndefined()
    const row = rowsOf().find((r) => r.protocol === 'soap')!
    expect(JSON.parse(row.request_schema).soap).toBeUndefined()
    expect(soapBlockOf(row.id)).toMatchObject({
      mode: 'wsdl',
      wsdlUrl: 'http://example.test/calc.wsdl',
      selectedService: 'CalcPort',
      selectedOperation: 'Add',
      soapAction: 'http://example.test/Add',
    })

    await openEndpointTab(row.id)
    expect(useTabsStore.getState().tabs[0].protocol).toBe('soap')
    expect(useSoapStore.getState().selectedOperation).toBe('Add')
    const ran = await runRow(row.id)
    expect(ran.headers.soapaction.replace(/^"|"$/g, '')).toBe('http://example.test/Add')
  })
})

describe.each([
  { shape: 'a fresh import', make: importFixture },
  { shape: 'a row the 1.6.0 import wrote', make: legacyRow },
])('issue #330 — $shape', ({ make }) => {
  it('opens in the SOAP editor on its operation; Ctrl+S keeps it; reopen shows it again', async () => {
    const id = await make()
    await openEndpointTab(id)
    expectAddOperation(id)

    const edited = useSoapStore.getState().rawXml.replace('<ns1:a>', '<ns1:a>7')
    expect(edited).not.toBe(useSoapStore.getState().rawXml)
    useSoapStore.getState().setRawXml(edited)
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })

    // The row now holds the editor's block, the WSDL link included.
    expect(schemaOf(id).soap).toBeUndefined()
    expect(soapBlockOf(id)).toMatchObject({
      mode: 'wsdl',
      wsdlUrl: WSDL_URL,
      selectedService: 'Calc',
      selectedPort: 'CalcPort',
      selectedOperation: 'Add',
      soapAction: ADD_ACTION,
      rawXml: edited,
      manualOperationName: 'Add',
      manualOperationNamespace: CALC_NS,
    })

    closeAllTabs()
    await openEndpointTab(id)
    expectAddOperation(id)
    expect(useSoapStore.getState().rawXml).toBe(edited)
    // The Form view still has the operation's fields.
    expect(Object.keys(useSoapStore.getState().formValues)).toContain('a')
  })

  it('Run sends the operation (envelope + SOAPAction) before and after a save, as Send does', async () => {
    const id = await make()
    const before = await runRow(id)
    expectAddTransport(before)
    expect(before.body).toContain('<ns1:Add>')

    await openEndpointTab(id)
    expect(await sendFromEditor()).toEqual(before)

    const edited = useSoapStore.getState().rawXml.replace('<ns1:a>', '<ns1:a>7')
    useSoapStore.getState().setRawXml(edited)
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })

    const after = await runRow(id)
    expectAddTransport(after)
    expect(after.body).toBe(edited)
    closeAllTabs()
    await openEndpointTab(id)
    expect(await sendFromEditor()).toEqual(after)
  })
})
