/**
 * Issue #330 — a WSDL-imported SOAP operation opened from the APIs tree.
 *
 * The tree had its own copy of the endpoint opener that turned a SOAP row with
 * the WSDL importer's block into an HTTP tab: a single click showed the HTTP
 * editor, a Ctrl+S there wrote the row back without the block, and the next
 * open fell to the SOAP Manual form with its sample "Echo" operation. Drives
 * the real TreeView (single and double click), the real opener and the real
 * `saveActiveRequestInPlace` against an in-memory row behind `window.api`.
 *
 * The rows are written as the importers write them: the 1.6.0 importer's
 * top-level `request_schema.soap` (rows still in users' databases), and the
 * editor's `metadata.soap` that the import writes now.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import React from 'react'

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 30,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        key: index,
        index,
        start: index * 30,
        size: 30,
      })),
  }),
}))

const rows = vi.hoisted(() => new Map<string, Record<string, unknown>>())
vi.hoisted(() => {
  const ok = (data: unknown) => Promise.resolve({ success: true, data })
  const stub = {
    endpoint: {
      get: (id: string) => ok(rows.get(id) ?? null),
      update: (id: string, patch: Record<string, unknown>) => {
        rows.set(id, { ...rows.get(id), ...patch })
        return ok(true)
      },
    },
    savedRequest: { get: () => ok(null) },
    folder: { list: () => ok([]) },
  }
  const g = globalThis as unknown as { window?: { api?: unknown } }
  if (!g.window) g.window = { api: stub }
  else g.window.api = stub
})

import TreeView from '../../src/renderer/components/sidebar/TreeView'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useRequestStore } from '../../src/renderer/stores/request.store'
import { useSoapStore } from '../../src/renderer/stores/soap.store'
import { saveActiveRequestInPlace } from '../../src/renderer/lib/save-active-request'
import type { TreeNode } from '../../src/renderer/types'

const WSDL_URL = 'http://www.dneonline.com/calculator.asmx?WSDL'
const ENDPOINT = 'http://www.dneonline.com/calculator.asmx'
const ACTION = 'http://tempuri.org/Add'
const ENVELOPE = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="http://tempuri.org/">
  <soap:Header/>
  <soap:Body>
    <ns1:Add>
      <ns1:intA>?</ns1:intA>
      <ns1:intB>?</ns1:intB>
    </ns1:Add>
  </soap:Body>
</soap:Envelope>`
const INPUT = { intA: 's:int', intB: 's:int' }

/** What the 1.6.0 WSDL importer stored. */
function legacySchema(): Record<string, unknown> {
  return {
    method: 'POST',
    url: ENDPOINT,
    headers: [
      { id: 'h1', key: 'Content-Type', value: 'text/xml; charset=utf-8', enabled: true },
      { id: 'h2', key: 'SOAPAction', value: ACTION, enabled: true },
    ],
    body: { type: 'xml', content: ENVELOPE },
    soap: {
      wsdlUrl: WSDL_URL,
      serviceName: 'Calculator',
      portName: 'CalculatorSoap',
      operationName: 'Add',
      soapAction: ACTION,
      soapVersion: 'soap11',
      endpointUrl: ENDPOINT,
      inputSchema: INPUT,
      outputSchema: { AddResult: 's:int' },
      exampleRequest: ENVELOPE,
      exampleResponse: '<r/>',
    },
  }
}

/** What the import writes now: the SOAP editor's own block. */
function editorSchema(): Record<string, unknown> {
  return {
    method: 'POST',
    url: ENDPOINT,
    headers: [],
    body: { type: 'xml', content: ENVELOPE },
    metadata: {
      soap: {
        wsdlUrl: WSDL_URL,
        selectedService: 'Calculator',
        selectedPort: 'CalculatorSoap',
        selectedOperation: 'Add',
        bodyMode: 'raw',
        soapVersion: 'soap11',
        soapAction: ACTION,
        inputSchema: INPUT,
        outputSchema: { AddResult: 's:int' },
        exampleRequest: ENVELOPE,
        exampleResponse: '<r/>',
        mode: 'wsdl',
        endpointUrl: ENDPOINT,
        rawXml: ENVELOPE,
        manualSoapAction: ACTION,
        manualSoapVersion: 'soap11',
        manualOperationName: 'Add',
        manualOperationNamespace: 'http://tempuri.org/',
      },
    },
  }
}

function seedRow(schema: Record<string, unknown>): void {
  rows.clear()
  rows.set('ep-add', {
    id: 'ep-add',
    name: 'Add',
    method: 'POST',
    path: ENDPOINT,
    protocol: 'soap',
    request_schema: JSON.stringify(schema),
  })
}

const tree: TreeNode[] = [
  {
    id: 'f-port',
    label: 'CalculatorSoap',
    type: 'folder',
    icon: 'folder',
    children: [{ id: 'ep-add', label: 'Add', type: 'endpoint', method: 'POST', path: ENDPOINT }],
  },
]

const row = (): HTMLElement =>
  screen.getByText('Add').closest('[data-testid="tree-node"]') as HTMLElement
const tabs = () => useTabsStore.getState().tabs

/** The SOAP editor is on the imported operation, in WSDL mode. */
function expectAddOperation(): void {
  expect(tabs()).toHaveLength(1)
  expect(tabs()[0].protocol).toBe('soap')
  const soap = useSoapStore.getState()
  expect(soap.mode).toBe('wsdl')
  expect(soap.wsdlUrl).toBe(WSDL_URL)
  expect(soap.selectedService).toBe('Calculator')
  expect(soap.selectedPort).toBe('CalculatorSoap')
  expect(soap.selectedOperation).toBe('Add')
  expect(soap.getSelectedOperation()?.soapAction).toBe(ACTION)
  expect(soap.manualOperationName).toBe('Add')
  expect(soap.manualOperationNamespace).toBe('http://tempuri.org/')
}

async function singleClick(): Promise<void> {
  fireEvent.click(row())
  await waitFor(() => expect(tabs().some((t) => t.endpointId === 'ep-add')).toBe(true))
}

function closeAll(): void {
  for (const t of tabs()) {
    useRequestStore.getState().removeTabState(t.id)
    useSoapStore.getState().removeTabState(t.id)
  }
  useTabsStore.setState({ tabs: [], activeTabId: null })
  useRequestStore.getState().switchToTab('tab-scratch')
  useSoapStore.getState().switchToTab('tab-scratch')
}

beforeEach(() => {
  closeAll()
  useWorkspaceStore.setState({
    treeData: tree,
    openNodeIds: new Set(['f-port']),
    searchQuery: '',
    activeProjectId: 'proj-1',
    activeNodeId: null,
    refreshTree: async () => {},
  })
})
afterEach(() => cleanup())

describe.each([
  { shape: 'a row the 1.6.0 import wrote', schema: legacySchema },
  { shape: 'a row the import writes now', schema: editorSchema },
])('issue #330 — $shape, opened from the APIs tree', ({ schema }) => {
  it('single click opens the SOAP editor on the WSDL operation', async () => {
    seedRow(schema())
    render(<TreeView />)
    await singleClick()
    expectAddOperation()
    expect(tabs()[0].isPreview).toBe(true)
  })

  it('double click opens it pinned, in the SOAP editor', async () => {
    seedRow(schema())
    render(<TreeView />)
    fireEvent.click(row())
    fireEvent.click(row())
    fireEvent.doubleClick(row())
    await waitFor(() => expect(tabs()[0]?.isPreview).toBe(false))
    expectAddOperation()
  })

  it('edit + Ctrl+S keeps the WSDL link; closing and clicking again shows the same operation', async () => {
    seedRow(schema())
    render(<TreeView />)
    await singleClick()
    const edited = ENVELOPE.replace('<ns1:intA>?', '<ns1:intA>2')
    useSoapStore.getState().setRawXml(edited)
    expect(await saveActiveRequestInPlace()).toEqual({ success: true })

    const saved = JSON.parse(String(rows.get('ep-add')?.request_schema)) as {
      soap?: unknown
      metadata?: { soap?: Record<string, unknown> }
    }
    expect(saved.soap).toBeUndefined()
    expect(saved.metadata?.soap).toMatchObject({
      mode: 'wsdl',
      wsdlUrl: WSDL_URL,
      selectedService: 'Calculator',
      selectedPort: 'CalculatorSoap',
      selectedOperation: 'Add',
      soapAction: ACTION,
      rawXml: edited,
      manualOperationName: 'Add',
      manualOperationNamespace: 'http://tempuri.org/',
    })

    closeAll()
    await singleClick()
    expectAddOperation()
    expect(useSoapStore.getState().rawXml).toBe(edited)
  })
})
