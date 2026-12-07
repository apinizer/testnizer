/**
 * Issue #339 — the SOAP editor loads a WSDL from disk through the Import
 * modal's resolver and keeps a link to it.
 *
 * "Load from file" opens main's dialog (`pickWsdlSource`), a file or .zip
 * with several root WSDLs asks which one (the same chooser as the Import
 * modal), and `soap.parseWsdlFile` fills the editor like a URL load plus the
 * link (`wsdlFile`, relative to the Working directory) or why there is none
 * (`wsdlFileNote`). Ctrl+S's snapshot stores both in `metadata.soap`, a tab
 * duplicate copies them, and a reopened request with a link and no URL
 * reloads its operations once through `soap.parseWsdlLink`. The note under
 * the WSDL line says where the WSDL lives, or why the reload failed.
 *
 * Before: the editor had no file load, the store no link fields, and a
 * file-imported request reopened with only its one saved operation.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import SoapWsdlImport from '../../src/renderer/components/protocols/SoapWsdlImport'
import {
  restoreProtocolFromMetadata,
  snapshotProtocol,
} from '../../src/renderer/lib/save-active-request'
import { useSoapStore } from '../../src/renderer/stores/soap.store'
import { useRequestStore } from '../../src/renderer/stores/request.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import type { Tab } from '../../src/renderer/types'

const LINK = 'wsdl/calc/service.wsdl'
const ADD_ENVELOPE =
  '<soap:Envelope><soap:Body><t:Add><t:operands><t:firstOperand>?</t:firstOperand></t:operands></t:Add></soap:Body></soap:Envelope>'

const op = (name: string, exampleRequest = `<${name}/>`) => ({
  name,
  soapAction: `http://example.test/calc/${name}`,
  inputSchema: { operands: { firstOperand: 'int' } },
  outputSchema: {},
  exampleRequest,
  exampleResponse: '',
})

const PARSE = {
  services: [
    {
      name: 'CalculatorService',
      ports: [
        {
          name: 'CalculatorPort',
          endpointUrl: 'http://calc.test/soap',
          operations: [op('Add', ADD_ENVELOPE), op('Subtract')],
        },
      ],
    },
  ],
  endpointUrl: 'http://calc.test/soap',
  soapVersion: 'soap11' as const,
  rawWsdl: '',
  path: 'service.wsdl',
  link: LINK as string | null,
  referencedFiles: 4,
  issues: [],
}

const PICK = {
  handle: 'h-1',
  source: 'file' as const,
  name: 'service.wsdl',
  roots: [{ id: 'r1', path: 'service.wsdl', services: 1, operations: 2 }],
  warnings: [],
}

/** A .zip-like pick with two root WSDLs: the user has to choose. */
const TWO_ROOTS = {
  ...PICK,
  roots: [
    { id: 'ra', path: 'billing.wsdl', services: 1, operations: 1 },
    { id: 'rb', path: 'calc/service.wsdl', services: 1, operations: 2 },
  ],
}

const tab = {
  id: 'tab-soap',
  name: 'Add',
  protocol: 'soap',
  endpointId: 'ep-1',
} as Tab

let api: {
  importExport: Record<string, ReturnType<typeof vi.fn>>
  soap: Record<string, ReturnType<typeof vi.fn>>
}

function mockApi(over: Partial<{ pick: unknown; parse: unknown; link: unknown }> = {}): void {
  api = {
    importExport: {
      pickWsdlSource: vi.fn(async () => over.pick ?? { success: true, data: PICK }),
    },
    soap: {
      parseWsdl: vi.fn(),
      parseWsdlFile: vi.fn(async () => over.parse ?? { success: true, data: PARSE }),
      parseWsdlLink: vi.fn(async () => over.link ?? { success: true, data: PARSE }),
    },
  }
  ;(window as unknown as { api: unknown }).api = api
}

/** The metadata a file-imported Add row stores (only its own operation). */
const savedRow = (soap: Record<string, unknown> = {}): { soap: Record<string, unknown> } => ({
  soap: {
    mode: 'wsdl',
    wsdlUrl: '',
    wsdlFile: LINK,
    selectedService: 'CalculatorService',
    selectedPort: 'CalculatorPort',
    selectedOperation: 'Add',
    soapAction: 'http://example.test/calc/Add',
    soapVersion: 'soap11',
    exampleRequest: ADD_ENVELOPE,
    inputSchema: { operands: { firstOperand: 'int' } },
    bodyMode: 'raw',
    endpointUrl: 'http://calc.test/soap',
    rawXml: '<edited-by-user/>',
    ...soap,
  },
})

beforeEach(() => {
  useUIStore.setState({ locale: 'en', showProjectDetailModal: false })
  useTabsStore.setState({ tabs: [{ ...tab, isDirty: false }], activeTabId: 'tab-soap' })
  useWorkspaceStore.setState({ activeProjectId: 'proj-1' })
  useRequestStore.setState({ ...useRequestStore.getState(), url: '', body: { type: 'none' } })
  useSoapStore.setState({ _tabStates: new Map(), _currentTabId: null })
  useSoapStore.getState().switchToTab('tab-soap')
  useSoapStore.getState().reset()
  mockApi()
})
afterEach(() => {
  cleanup()
  useUIStore.setState({ locale: 'en' })
})

describe('issue #339 — SOAP editor: Load from file', () => {
  it('loads the picked WSDL like a URL load, keeps the link, says where it lives', async () => {
    useSoapStore.setState({ wsdlUrl: 'https://old.example/svc?wsdl' })
    render(<SoapWsdlImport />)
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))

    await waitFor(() => expect(api.soap.parseWsdlFile).toHaveBeenCalled())
    expect(api.importExport.pickWsdlSource).toHaveBeenCalledWith({ kind: 'file' })
    expect(api.soap.parseWsdlFile).toHaveBeenCalledWith({
      projectId: 'proj-1',
      handle: 'h-1',
      rootId: 'r1',
    })
    const s = useSoapStore.getState()
    expect(s.wsdlFile).toBe(LINK)
    expect(s.wsdlFileNote).toBeNull()
    expect(s.wsdlUrl).toBe('')
    expect(s.selectedOperation).toBe('Add')
    expect(s.rawXml).toBe(ADD_ENVELOPE)
    expect(s.parsedWsdl?.services[0].ports[0].operations.map((o) => o.name)).toEqual([
      'Add',
      'Subtract',
    ])
    expect(useTabsStore.getState().tabs[0].isDirty).toBe(true)

    const note = await screen.findByTestId('soap-wsdl-link-note')
    expect(note).toHaveAttribute('role', 'status')
    expect(note).toHaveTextContent(
      'From file: wsdl/calc/service.wsdl, relative to the Working directory',
    )
  })

  it('several root WSDLs: the shared chooser, Load waits for a choice', async () => {
    mockApi({
      pick: {
        success: true,
        data: {
          ...PICK,
          source: 'zip',
          name: 'calc.zip',
          roots: [
            { id: 'ra', path: 'billing.wsdl', services: 1, operations: 1 },
            { id: 'rb', path: 'calc/service.wsdl', services: 1, operations: 2 },
          ],
        },
      },
      parse: { success: true, data: { ...PARSE, link: null, linkNote: 'zipSource' } },
    })
    render(<SoapWsdlImport />)
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    const list = await screen.findByTestId('soap-wsdl-root-list')
    expect(list).toHaveAttribute('role', 'radiogroup')
    const load = screen.getByTestId('soap-wsdl-root-load')
    expect(load).toBeDisabled()
    expect(api.soap.parseWsdlFile).not.toHaveBeenCalled()

    fireEvent.click(within(list).getByTestId('soap-wsdl-root-1'))
    expect(load).toBeEnabled()
    fireEvent.click(load)
    await waitFor(() =>
      expect(api.soap.parseWsdlFile).toHaveBeenCalledWith({
        projectId: 'proj-1',
        handle: 'h-1',
        rootId: 'rb',
      }),
    )
    await waitFor(() => expect(screen.queryByTestId('soap-wsdl-root-panel')).toBeNull())
    expect(useSoapStore.getState().wsdlFile).toBeNull()
    expect(useSoapStore.getState().wsdlFileNote).toBe('zipSource')
    expect(screen.getByTestId('soap-wsdl-link-note')).toHaveTextContent(
      'No link to the WSDL file was stored: it came from a .zip archive.',
    )
    // A .zip is not fixed in Project settings.
    expect(screen.queryByTestId('soap-wsdl-link-settings')).toBeNull()
  })

  it('no Working directory: the note says so and opens Project settings', async () => {
    mockApi({
      parse: { success: true, data: { ...PARSE, link: null, linkNote: 'noWorkingDirectory' } },
    })
    render(<SoapWsdlImport />)
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    const note = await screen.findByTestId('soap-wsdl-link-note')
    expect(note).toHaveAttribute('role', 'status')
    expect(note).toHaveTextContent('Project Settings → Working directory is not set')
    fireEvent.click(within(note).getByTestId('soap-wsdl-link-settings'))
    expect(useUIStore.getState().showProjectDetailModal).toBe(true)
  })

  it('a refused file shows the translated reason as an alert', async () => {
    useUIStore.setState({ locale: 'tr' })
    mockApi({
      pick: {
        success: false,
        error: 'English',
        errorCode: 'WSDL_NOT_XML',
        errorParams: { name: 'notes.txt' },
      },
    })
    render(<SoapWsdlImport />)
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('“notes.txt” bir XML dosyası değil, dolayısıyla WSDL değil.')
    expect(api.soap.parseWsdlFile).not.toHaveBeenCalled()
  })

  it('a project switch during the pick: the WSDL is read for the project of the tab that picked it', async () => {
    let release: (v: unknown) => void = () => {}
    api.importExport.pickWsdlSource.mockImplementation(
      () => new Promise((resolve) => (release = resolve)),
    )
    render(<SoapWsdlImport />)
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    await waitFor(() => expect(api.importExport.pickWsdlSource).toHaveBeenCalled())
    // The dialog / main is still resolving; the user moves to another project.
    useWorkspaceStore.setState({ activeProjectId: 'proj-2' })
    release({ success: true, data: PICK })
    await waitFor(() => expect(api.soap.parseWsdlFile).toHaveBeenCalled())
    expect(api.soap.parseWsdlFile).toHaveBeenCalledWith({
      projectId: 'proj-1',
      handle: 'h-1',
      rootId: 'r1',
    })
    await waitFor(() => expect(useSoapStore.getState().wsdlFile).toBe(LINK))
  })

  it('several roots, a project switch before Load: still the picking project and tab', async () => {
    mockApi({ pick: { success: true, data: TWO_ROOTS } })
    render(<SoapWsdlImport />)
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    const list = await screen.findByTestId('soap-wsdl-root-list')
    fireEvent.click(within(list).getByTestId('soap-wsdl-root-1'))
    useWorkspaceStore.setState({ activeProjectId: 'proj-2' })
    fireEvent.click(screen.getByTestId('soap-wsdl-root-load'))
    await waitFor(() =>
      expect(api.soap.parseWsdlFile).toHaveBeenCalledWith({
        projectId: 'proj-1',
        handle: 'h-1',
        rootId: 'rb',
      }),
    )
    await waitFor(() => expect(useSoapStore.getState().wsdlFile).toBe(LINK))
  })

  it('the root choice belongs to its tab: away (the editor unmounts) and back keeps it, no other tab sees it', async () => {
    mockApi({ pick: { success: true, data: TWO_ROOTS } })
    const first = render(<SoapWsdlImport />)
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    const list = await screen.findByTestId('soap-wsdl-root-list')
    fireEvent.click(within(list).getByTestId('soap-wsdl-root-1'))

    // Workbench remounts the editor on a tab switch.
    first.unmount()
    useSoapStore.getState().switchToTab('tab-other')
    const other = render(<SoapWsdlImport />)
    expect(screen.queryByTestId('soap-wsdl-root-panel')).toBeNull()
    // Duplicate Tab does not copy a pending choice (main's handle is one-time).
    useSoapStore.getState().cloneTabState('tab-soap', 'tab-copy')
    other.unmount()
    useSoapStore.getState().switchToTab('tab-copy')
    const copy = render(<SoapWsdlImport />)
    expect(screen.queryByTestId('soap-wsdl-root-panel')).toBeNull()
    // Nor does the tab snapshot in localStorage.
    expect(window.localStorage.getItem('testnizer-soap') ?? '').not.toContain('"h-1"')
    copy.unmount()

    useSoapStore.getState().switchToTab('tab-soap')
    render(<SoapWsdlImport />)
    const again = await screen.findByTestId('soap-wsdl-root-list')
    expect(within(again).getByTestId('soap-wsdl-root-0')).toHaveTextContent('billing.wsdl')
    expect(within(again).getByTestId('soap-wsdl-root-1')).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByTestId('soap-wsdl-root-load'))
    await waitFor(() =>
      expect(api.soap.parseWsdlFile).toHaveBeenCalledWith({
        projectId: 'proj-1',
        handle: 'h-1',
        rootId: 'rb',
      }),
    )
    await waitFor(() => expect(useSoapStore.getState().wsdlFile).toBe(LINK))
    await waitFor(() => expect(screen.queryByTestId('soap-wsdl-root-panel')).toBeNull())
    expect(useSoapStore.getState()._tabStates.get('tab-other')?.wsdlFile ?? null).toBeNull()
    expect(useSoapStore.getState()._tabStates.get('tab-copy')?.wsdlFile ?? null).toBeNull()
  })

  it('a new pick replaces a pending root choice: a single-root file loads and the old chooser closes', async () => {
    mockApi({ pick: { success: true, data: TWO_ROOTS } })
    render(<SoapWsdlImport />)
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    await screen.findByTestId('soap-wsdl-root-list')

    // "Load from file" again, this time a file with one root WSDL.
    api.importExport.pickWsdlSource.mockResolvedValueOnce({
      success: true,
      data: { ...PICK, handle: 'h-2', name: 'new.wsdl' },
    })
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    await waitFor(() =>
      expect(api.soap.parseWsdlFile).toHaveBeenCalledWith({
        projectId: 'proj-1',
        handle: 'h-2',
        rootId: 'r1',
      }),
    )
    await waitFor(() => expect(useSoapStore.getState().wsdlFile).toBe(LINK))
    // The old archive's chooser is gone: its Load can no longer replace the new file.
    expect(useSoapStore.getState().wsdlFileChoice).toBeNull()
    expect(screen.queryByTestId('soap-wsdl-root-panel')).toBeNull()
    expect(api.soap.parseWsdlFile).toHaveBeenCalledTimes(1)
  })

  it('a new pick that is refused also closes the old chooser', async () => {
    mockApi({ pick: { success: true, data: TWO_ROOTS } })
    render(<SoapWsdlImport />)
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    await screen.findByTestId('soap-wsdl-root-list')

    api.importExport.pickWsdlSource.mockResolvedValueOnce({
      success: true,
      data: {
        ...PICK,
        handle: 'h-3',
        name: 'broken.wsdl',
        roots: [
          {
            id: 'rx',
            path: 'broken.wsdl',
            services: 0,
            operations: 0,
            error: {
              code: 'WSDL_NOT_XML' as const,
              params: { name: 'broken.wsdl' },
              text: '“broken.wsdl” is not an XML file, so it is not a WSDL.',
            },
          },
        ],
      },
    })
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    await waitFor(() => expect(useSoapStore.getState().parseError).toBeTruthy())
    expect(useSoapStore.getState().wsdlFileChoice).toBeNull()
    expect(screen.queryByTestId('soap-wsdl-root-panel')).toBeNull()
    expect(api.soap.parseWsdlFile).not.toHaveBeenCalled()
  })

  it('a dismissed second dialog keeps the pending choice', async () => {
    mockApi({ pick: { success: true, data: TWO_ROOTS } })
    render(<SoapWsdlImport />)
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    await screen.findByTestId('soap-wsdl-root-list')

    api.importExport.pickWsdlSource.mockResolvedValueOnce({ success: true, data: null })
    fireEvent.click(screen.getByTestId('soap-wsdl-file'))
    await waitFor(() => expect(api.importExport.pickWsdlSource).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByTestId('soap-wsdl-file')).toBeEnabled())
    expect(useSoapStore.getState().wsdlFileChoice?.pick.handle).toBe('h-1')
    expect(screen.getByTestId('soap-wsdl-root-panel')).toBeInTheDocument()
  })

  it('a WSDL URL load replaces the file link', async () => {
    useSoapStore.setState({ wsdlFile: LINK, wsdlUrl: 'https://svc.example/calc?wsdl' })
    api.soap.parseWsdl.mockResolvedValue({ success: true, data: PARSE })
    await useSoapStore.getState().parseWsdl()
    expect(useSoapStore.getState().wsdlFile).toBeNull()
  })
})

describe('issue #339 — the link travels with the request', () => {
  it("Ctrl+S's snapshot stores the link, or why there is none, in metadata.soap", () => {
    useSoapStore.setState({ wsdlFile: LINK, wsdlFileNote: null })
    let soap = (snapshotProtocol(tab).protocolMeta as { soap: Record<string, unknown> }).soap
    expect(soap.wsdlFile).toBe(LINK)
    expect(soap).not.toHaveProperty('wsdlFileNote')

    useSoapStore.setState({ wsdlFile: null, wsdlFileNote: 'outsideWorkingDirectory' })
    soap = (snapshotProtocol(tab).protocolMeta as { soap: Record<string, unknown> }).soap
    expect(soap).not.toHaveProperty('wsdlFile')
    expect(soap.wsdlFileNote).toBe('outsideWorkingDirectory')
  })

  it('Duplicate Tab copies the link, and the tab cache keeps it across a switch', () => {
    useSoapStore.setState({ wsdlFile: LINK, wsdlFileNote: null })
    useSoapStore.getState().cloneTabState('tab-soap', 'tab-copy')
    expect(useSoapStore.getState()._tabStates.get('tab-copy')?.wsdlFile).toBe(LINK)
    // Away and back: the slice cached for the tab holds the link.
    useSoapStore.getState().switchToTab('tab-copy')
    expect(useSoapStore.getState()._tabStates.get('tab-soap')?.wsdlFile).toBe(LINK)
    expect(useSoapStore.getState().wsdlFile).toBe(LINK)
  })

  it('reopened with a link and no URL: the operations reload once, the saved envelope stays', async () => {
    restoreProtocolFromMetadata('soap', savedRow())
    expect(useSoapStore.getState().wsdlFile).toBe(LINK)
    await waitFor(() =>
      expect(api.soap.parseWsdlLink).toHaveBeenCalledWith({ projectId: 'proj-1', link: LINK }),
    )
    await waitFor(() =>
      expect(
        useSoapStore.getState().parsedWsdl?.services[0].ports[0].operations.map((o) => o.name),
      ).toEqual(['Add', 'Subtract']),
    )
    const s = useSoapStore.getState()
    expect(s.selectedOperation).toBe('Add')
    expect(s.rawXml).toBe('<edited-by-user/>')
    expect(s.isLoading).toBe(false)
    expect(useTabsStore.getState().tabs[0].isDirty).toBe(false)
    expect(api.soap.parseWsdlLink).toHaveBeenCalledTimes(1)
  })

  it('a request with a WSDL URL does not reload through a file link', async () => {
    restoreProtocolFromMetadata('soap', savedRow({ wsdlUrl: 'https://svc.example/calc?wsdl' }))
    await new Promise((r) => setTimeout(r, 0))
    expect(api.soap.parseWsdlLink).not.toHaveBeenCalled()
  })

  it('a link that no longer resolves: the saved operation stays, the note is an alert', async () => {
    useUIStore.setState({ locale: 'tr' })
    mockApi({
      link: {
        success: false,
        error: 'English',
        errorCode: 'WSDL_LINK_NO_WORKING_DIRECTORY',
        errorParams: { link: LINK },
      },
    })
    restoreProtocolFromMetadata('soap', savedRow())
    await waitFor(() => expect(useSoapStore.getState().wsdlLinkError).not.toBeNull())
    expect(useSoapStore.getState().selectedOperation).toBe('Add')
    expect(useSoapStore.getState().parsedWsdl?.services[0].ports[0].operations).toHaveLength(1)

    render(<SoapWsdlImport />)
    const note = screen.getByTestId('soap-wsdl-link-note')
    expect(note).toHaveAttribute('role', 'alert')
    expect(note).toHaveTextContent(
      "Bu istek, çalışma dizinindeki “wsdl/calc/service.wsdl” WSDL'ine bağlı, ancak Proje Ayarları → Çalışma dizini ayarlanmamış.",
    )
    expect(within(note).getByTestId('soap-wsdl-link-settings')).toHaveTextContent(
      'Proje ayarlarını aç',
    )
    // Fixed in Project settings → Reload.
    api.soap.parseWsdlLink.mockResolvedValue({ success: true, data: PARSE })
    fireEvent.click(within(note).getByTestId('soap-wsdl-link-reload'))
    await waitFor(() => expect(useSoapStore.getState().wsdlLinkError).toBeNull())
    expect(screen.getByTestId('soap-wsdl-link-note')).toHaveAttribute('role', 'status')
  })
})
