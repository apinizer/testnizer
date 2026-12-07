/**
 * Issue #339 — a WSDL from disk keeps its link through the SOAP editor, end
 * to end on the real code: the import (`import:wsdl:pick` → `import:wsdl`
 * with the handle), the opener (`openEndpointTab`), the reload through the
 * link (`wsdl:parseLink`), Ctrl+S (`saveActiveRequestInPlace` →
 * `endpoint:update`) and the editor's "Load from file" (`loadSoapWsdlFile`
 * → `wsdl:parseFile`). Only the native dialog and electron-store (the
 * project's Working directory) are stubbed.
 *
 * Before: the store had no link fields, so Ctrl+S wrote the row back without
 * `metadata.soap.wsdlFile`, a reopened request never reloaded its WSDL, and
 * the editor had no way to load one from a file.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createTestDb,
  makeElectronMock,
  seedProject,
  seedWorkspace,
  setupHandlerHarness,
} from './helpers'

const harness = setupHandlerHarness()
const dialogState = vi.hoisted(() => ({ pick: null as string | null }))
vi.mock('electron', () => ({
  ...makeElectronMock(),
  dialog: {
    showOpenDialog: async () =>
      dialogState.pick
        ? { canceled: false, filePaths: [dialogState.pick] }
        : { canceled: true, filePaths: [] },
    showSaveDialog: async () => ({ canceled: true, filePath: undefined }),
    showMessageBox: async () => ({ response: 0 }),
  },
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => [],
    fromWebContents: () => null,
    fromId: () => null,
  },
}))

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

const storeState = vi.hoisted(() => ({ values: {} as Record<string, unknown> }))
class FakeStore {
  get(key: string): unknown {
    return storeState.values[key]
  }
  set(key: string, value: unknown): void {
    storeState.values[key] = value
  }
}
vi.mock('electron-store', () => ({ default: FakeStore }))

const { registerImportExportHandlers } = await import('../../../src/main/ipc/import-export.handler')
const { registerSoapHandlers } = await import('../../../src/main/ipc/soap.handler')
const { registerEndpointHandlers } = await import('../../../src/main/ipc/endpoint.handler')
const { openEndpointTab } = await import('../../../src/renderer/lib/open-endpoint-tab')
const { saveActiveRequestInPlace } = await import('../../../src/renderer/lib/save-active-request')
const { loadSoapWsdlFile, soapWsdlOrigin } =
  await import('../../../src/renderer/lib/soap-wsdl-file')
const { useSoapStore } = await import('../../../src/renderer/stores/soap.store')
const { useRequestStore } = await import('../../../src/renderer/stores/request.store')
const { useTabsStore } = await import('../../../src/renderer/stores/tabs.store')
const { useWorkspaceStore } = await import('../../../src/renderer/stores/workspace.store')

const FIX = path.join(__dirname, '../../fixtures/wsdl-local')
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-339-editor-')))
const LINK = 'wsdl/calc/service.wsdl'
/** Types the envelope holds only when the sibling XSDs were read. */
const XSD_ELEMENTS = ['firstOperand', 'secondOperand', 'amount', 'currency']

let wd = ''
let workspaceId = ''
let projectId = ''
const parseWsdlLink = vi.fn((r: unknown) => harness.invoke('wsdl:parseLink', r))

const ok = (data: unknown): { success: true; data: unknown } => ({ success: true, data })
const setWorkingDirectory = (dir: string | undefined): void => {
  storeState.values[`project.${projectId}.settings`] =
    dir === undefined ? {} : { workingDirectory: dir }
}

beforeEach(() => {
  harness.reset()
  storeState.values = {}
  dialogState.pick = null
  parseWsdlLink.mockClear()
  testDb = createTestDb()
  workspaceId = seedWorkspace(testDb)
  projectId = seedProject(testDb, workspaceId)
  registerImportExportHandlers()
  registerSoapHandlers()
  registerEndpointHandlers()
  wd = fs.mkdtempSync(path.join(tmp, 'wd-'))
  fs.cpSync(path.join(FIX, 'calc'), path.join(wd, 'wsdl/calc'), { recursive: true })
  setWorkingDirectory(wd)
  const rowApi = (table: string, channel: string): Record<string, unknown> => ({
    get: async (id: string) => ok(testDb.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)),
    update: (id: string, data: unknown) => harness.invoke(`${channel}:update`, id, data),
  })
  ;(globalThis as unknown as { window: unknown }).window = {
    dispatchEvent: () => true,
    api: {
      endpoint: rowApi('endpoints', 'endpoint'),
      savedRequest: rowApi('saved_requests', 'savedRequest'),
      folder: { list: async () => ok([]) },
      settings: { get: async () => ok(undefined) },
      importExport: {
        pickWsdlSource: (r: unknown) => harness.invoke('import:wsdl:pick', r),
      },
      soap: {
        parseWsdlFile: (r: unknown) => harness.invoke('wsdl:parseFile', r),
        parseWsdlLink,
      },
    },
  }
  useWorkspaceStore.setState({ activeWorkspaceId: workspaceId, activeProjectId: projectId })
  closeAllTabs()
})
afterEach(() => {
  testDb.close()
})
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

// ─── Helpers ────────────────────────────────────────────────────

interface Pick {
  handle: string
  roots: Array<{ id: string }>
}

async function pickFile(file: string): Promise<Pick> {
  dialogState.pick = file
  const r = (await harness.invoke('import:wsdl:pick', { kind: 'file' })) as {
    data?: Pick
    error?: string
  }
  expect(r.error).toBeUndefined()
  return r.data as Pick
}

const soapBlockOf = (id: string): Record<string, unknown> => {
  const row = testDb.prepare('SELECT request_schema FROM endpoints WHERE id = ?').get(id) as {
    request_schema: string
  }
  return (JSON.parse(row.request_schema).metadata as { soap: Record<string, unknown> }).soap
}

function closeAllTabs(): void {
  for (const t of useTabsStore.getState().tabs) {
    useRequestStore.getState().removeTabState(t.id)
    useSoapStore.getState().removeTabState(t.id)
  }
  useTabsStore.setState({ tabs: [], activeTabId: null })
  useRequestStore.getState().switchToTab('tab-scratch')
  useSoapStore.getState().switchToTab('tab-scratch')
}

/** The full parse is in: the reload's document, not the row's one-operation stand-in. */
async function reloaded(): Promise<void> {
  await vi.waitFor(() => {
    const s = useSoapStore.getState()
    expect(s.isLoading).toBe(false)
    expect(s.parsedWsdl?.rawWsdl).toContain('CalculatorService')
  })
}

// ─── Cases ──────────────────────────────────────────────────────

describe('issue #339 — a WSDL from disk in the SOAP editor', () => {
  it('imported: opens with its link, reloads through it, Ctrl+S keeps it, a reopen too', async () => {
    const pick = await pickFile(path.join(wd, LINK))
    const res = (await harness.invoke('import:wsdl', { projectId, handle: pick.handle })) as {
      data?: { success: boolean; wsdlLink?: string | null }
    }
    expect(res.data).toMatchObject({ success: true, wsdlLink: LINK })
    const row = testDb.prepare(`SELECT id FROM endpoints WHERE name = 'Add'`).get() as {
      id: string
    }
    expect(soapBlockOf(row.id).wsdlFile).toBe(LINK)

    await openEndpointTab(row.id)
    expect(useSoapStore.getState().wsdlFile).toBe(LINK)
    expect(useSoapStore.getState().wsdlUrl).toBe('')
    await reloaded()
    expect(parseWsdlLink).toHaveBeenCalledWith({ projectId, link: LINK })
    expect(useSoapStore.getState().wsdlLinkError).toBeNull()
    expect(useSoapStore.getState().selectedOperation).toBe('Add')
    expect(useTabsStore.getState().tabs[0].isDirty).toBe(false)

    const edited = `${useSoapStore.getState().rawXml}<!-- edited -->`
    useSoapStore.getState().setRawXml(edited)
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    expect(soapBlockOf(row.id)).toMatchObject({
      mode: 'wsdl',
      wsdlUrl: '',
      wsdlFile: LINK,
      selectedOperation: 'Add',
      rawXml: edited,
    })

    closeAllTabs()
    await openEndpointTab(row.id)
    expect(useSoapStore.getState().wsdlFile).toBe(LINK)
    expect(useSoapStore.getState().rawXml).toBe(edited)
    await reloaded()
  })

  it('the Working directory is gone: the saved operation stays, a coded reload error', async () => {
    const pick = await pickFile(path.join(wd, LINK))
    await harness.invoke('import:wsdl', { projectId, handle: pick.handle })
    const row = testDb.prepare(`SELECT id FROM endpoints WHERE name = 'Add'`).get() as {
      id: string
    }
    setWorkingDirectory(undefined)
    await openEndpointTab(row.id)
    await vi.waitFor(() => expect(useSoapStore.getState().wsdlLinkError).not.toBeNull())
    expect(useSoapStore.getState().wsdlLinkError).toMatchObject({
      code: 'WSDL_LINK_NO_WORKING_DIRECTORY',
      params: { link: LINK },
    })
    expect(useSoapStore.getState().selectedOperation).toBe('Add')
    // A save keeps the link for the machine that has the Working directory.
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    expect(soapBlockOf(row.id).wsdlFile).toBe(LINK)
  })

  it('"Load from file" in the editor: the XSD types in the envelope, the link stored by Ctrl+S', async () => {
    const id = crypto.randomUUID()
    const now = Date.now()
    testDb
      .prepare(
        `INSERT INTO endpoints
          (id, project_id, folder_id, name, protocol, method, path, status,
           request_schema, sort_order, created_at, updated_at)
         VALUES (?, ?, NULL, 'Calc', 'soap', 'POST', '', 'developing', ?, 0, ?, ?)`,
      )
      .run(
        id,
        projectId,
        JSON.stringify({
          method: 'POST',
          url: '',
          headers: [],
          body: { type: 'xml', content: '' },
          metadata: { soap: { mode: 'wsdl', wsdlUrl: '', endpointUrl: '', rawXml: '' } },
        }),
        now,
        now,
      )
    await openEndpointTab(id)
    const origin = soapWsdlOrigin()
    const pick = await pickFile(path.join(wd, LINK))
    const out = await loadSoapWsdlFile(origin, pick.handle, pick.roots[0].id)
    expect(out).toEqual({ ok: true, issues: [] })

    const s = useSoapStore.getState()
    expect(s.wsdlFile).toBe(LINK)
    expect(s.selectedOperation).toBe('Add')
    for (const el of XSD_ELEMENTS) expect(s.rawXml).toContain(el)
    expect(useTabsStore.getState().tabs[0].isDirty).toBe(true)

    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    expect(soapBlockOf(id)).toMatchObject({
      mode: 'wsdl',
      wsdlFile: LINK,
      selectedService: 'CalculatorService',
      selectedOperation: 'Add',
      soapAction: 'http://example.test/calc/Add',
    })
    for (const el of XSD_ELEMENTS) expect(String(soapBlockOf(id).rawXml)).toContain(el)
  })

  it('Manual mode keeps the link through Ctrl+S, a reopen and a second save', async () => {
    const pick = await pickFile(path.join(wd, LINK))
    await harness.invoke('import:wsdl', { projectId, handle: pick.handle })
    const row = testDb.prepare(`SELECT id FROM endpoints WHERE name = 'Add'`).get() as {
      id: string
    }
    await openEndpointTab(row.id)
    await reloaded()

    useSoapStore.getState().setMode('manual')
    const edited = `${useSoapStore.getState().rawXml}<!-- manual -->`
    useSoapStore.getState().setRawXml(edited)
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    expect(soapBlockOf(row.id)).toMatchObject({ mode: 'manual', wsdlFile: LINK, rawXml: edited })

    closeAllTabs()
    await openEndpointTab(row.id)
    expect(useSoapStore.getState().mode).toBe('manual')
    expect(useSoapStore.getState().rawXml).toBe(edited)
    expect(useSoapStore.getState().wsdlFile).toBe(LINK)

    useSoapStore.getState().setRawXml(`${edited}<!-- again -->`)
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    expect(soapBlockOf(row.id)).toMatchObject({ mode: 'manual', wsdlFile: LINK })
  })

  it('Manual mode keeps the note (why there is no link) the same way', async () => {
    const outside = fs.mkdtempSync(path.join(tmp, 'outside-'))
    fs.cpSync(path.join(FIX, 'calc'), outside, { recursive: true })
    const pick = await pickFile(path.join(outside, 'service.wsdl'))
    await harness.invoke('import:wsdl', { projectId, handle: pick.handle })
    const row = testDb.prepare(`SELECT id FROM endpoints WHERE name = 'Add'`).get() as {
      id: string
    }
    expect(soapBlockOf(row.id).wsdlFileNote).toBe('outsideWorkingDirectory')
    await openEndpointTab(row.id)

    useSoapStore.getState().setMode('manual')
    useSoapStore.getState().setRawXml('<manual/>')
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    closeAllTabs()
    await openEndpointTab(row.id)
    expect(useSoapStore.getState().mode).toBe('manual')
    expect(useSoapStore.getState().wsdlFileNote).toBe('outsideWorkingDirectory')

    useSoapStore.getState().setRawXml('<manual-again/>')
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    expect(soapBlockOf(row.id)).toMatchObject({
      mode: 'manual',
      wsdlFileNote: 'outsideWorkingDirectory',
    })
  })

  it('"Load from file" outside the Working directory: no link, the note says why', async () => {
    const outside = fs.mkdtempSync(path.join(tmp, 'outside-'))
    fs.cpSync(path.join(FIX, 'calc'), outside, { recursive: true })
    // A request that had a link, reloaded from a file outside the Working directory.
    const first = await pickFile(path.join(wd, LINK))
    await harness.invoke('import:wsdl', { projectId, handle: first.handle })
    const row = testDb.prepare(`SELECT id FROM endpoints WHERE name = 'Add'`).get() as {
      id: string
    }
    await openEndpointTab(row.id)
    await reloaded()

    const pick = await pickFile(path.join(outside, 'service.wsdl'))
    await loadSoapWsdlFile(soapWsdlOrigin(), pick.handle, pick.roots[0].id)
    expect(useSoapStore.getState().wsdlFile).toBeNull()
    expect(useSoapStore.getState().wsdlFileNote).toBe('outsideWorkingDirectory')
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })
    expect(soapBlockOf(row.id)).not.toHaveProperty('wsdlFile')
    expect(soapBlockOf(row.id).wsdlFileNote).toBe('outsideWorkingDirectory')
  })
})
