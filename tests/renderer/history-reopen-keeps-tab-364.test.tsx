/**
 * Issue #364 — clicking the same History row again reloaded its open tab from
 * the history entry: the user's edits and the newer response were thrown away
 * without a question, and the unsaved-changes dot stayed on a tab that now
 * showed the row's original request.
 *
 * Cause: the open path asked the tab store to open the row's tab (which only
 * focuses an existing one) and then ALWAYS re-hydrated the editor and the
 * response from the row. The APIs tree asks "is it open?" first and stops there
 * (`focusOpenTabFor`, issue #112). A History row's tab is the user's from the
 * moment it opens, so a second click is "show me that tab", never "start over".
 *
 * Covered surfaces (all read-only snapshots put on a tab):
 *  - the History sidebar list (and the History page table — same function);
 *  - the welcome page's "Recent" list;
 *  - an MCP row (its own restore path);
 * and, as guards, a row that is NOT open still opens from the row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import HistoryListPanel from '../../src/renderer/components/sidebar/HistoryListPanel'
import NewRequestWelcome from '../../src/renderer/components/layout/NewRequestWelcome'
import { EMPTY_FILTERS, useHistoryStore } from '../../src/renderer/stores/history.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useRequestStore } from '../../src/renderer/stores/request.store'
import { useResponseStore } from '../../src/renderer/stores/response.store'
import { useMcpStore } from '../../src/renderer/stores/mcp.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import { switchActiveTab } from '../../src/renderer/lib/activate-tab'
import type { ApiResponse, HistoryEntry, Tab } from '../../src/renderer/types'

const ROW_URL = 'https://api.test/v1/users'
const EDITED_URL = 'https://api.test/v1/users?edited=364'

const HTTP_ROW: HistoryEntry = {
  id: 'h364',
  protocol: 'http',
  method: 'GET',
  url: ROW_URL,
  status_code: 200,
  duration_ms: 5,
  executed_at: Date.now(),
  request_snapshot: { method: 'GET', url: ROW_URL, headers: [], params: [] } as never,
  response_snapshot: {
    status: 200,
    statusText: 'OK',
    headers: {},
    body: '{"from":"history"}',
    timing: { total: 5 },
  },
}

const MCP_ROW: HistoryEntry = {
  id: 'h364-mcp',
  protocol: 'mcp',
  method: 'CALL_TOOL',
  url: 'http://127.0.0.1:3100/mcp',
  status_code: 0,
  duration_ms: 12,
  executed_at: Date.now(),
  request_snapshot: {
    mcp: {
      transport: 'http',
      url: 'http://127.0.0.1:3100/mcp',
      protocol: '2025-06-18',
      capability: 'tool',
      name: 'echo',
      args: { text: 'hi' },
    },
  } as never,
}

/** What a Send in that tab would have left behind: a newer response. */
const NEWER: ApiResponse = {
  requestId: 'newer',
  protocol: 'http',
  status: 201,
  statusText: 'Created',
  headers: {},
  body: '{"from":"newer send"}',
  timing: { total: 9 },
} as ApiResponse

function installApi(): void {
  ;(window as unknown as { api: unknown }).api = {
    request: { send: vi.fn(), cancel: vi.fn() },
    settings: { get: vi.fn(async () => ({ success: true, data: undefined })) },
    grpc: {},
    ws: {},
  }
}

function seedHistory(entries: HistoryEntry[]): void {
  useHistoryStore.setState({
    entries,
    filters: EMPTY_FILTERS,
    fetch: vi.fn(async () => undefined),
  } as never)
}

const tabOf = (id: string): Tab | undefined => useTabsStore.getState().tabs.find((t) => t.id === id)
const responseOf = (id: string): ApiResponse | null =>
  useResponseStore.getState().byTab[id]?.response ?? null

/** A scratch tab the user goes to in between (any other tab). */
function openOtherTab(): void {
  useTabsStore.getState().openTab({
    id: 'other',
    name: 'Other',
    protocol: 'http',
    method: 'GET',
    url: 'https://other.test',
  })
  switchActiveTab('other')
}

beforeEach(() => {
  installApi()
  useTabsStore.setState({ tabs: [], activeTabId: null })
  useRequestStore.setState({ _tabStates: new Map(), _currentTabId: null })
  useMcpStore.setState({ _tabStates: new Map(), _currentTabId: null })
  useResponseStore.setState({ byTab: {}, activeTabId: null, response: null, isLoading: false })
  useWorkspaceStore.setState({
    ...useWorkspaceStore.getState(),
    activeProjectId: 'p1',
    activeWorkspaceId: 'w1',
  })
})
afterEach(cleanup)

describe('History sidebar: a row whose tab is open only brings that tab forward', () => {
  /** Open the row, edit the request, and leave a newer response in its tab. */
  function openAndWork(): string {
    seedHistory([HTTP_ROW])
    render(<HistoryListPanel />)
    fireEvent.click(screen.getByTestId('history-entry'))
    const tabId = useTabsStore.getState().activeTabId as string
    expect(tabId).toBe('tab-hist-h364')
    // Guard: the first click opens the row.
    expect(useRequestStore.getState().url).toBe(ROW_URL)
    expect(responseOf(tabId)?.status).toBe(200)

    useRequestStore.getState().setUrl(EDITED_URL)
    useResponseStore.getState().setResponse(NEWER, tabId)
    expect(tabOf(tabId)?.isDirty).toBe(true)
    return tabId
  }

  it('second click on the active tab keeps the edits, the newer response and the dot', () => {
    const tabId = openAndWork()
    const tabsBefore = useTabsStore.getState().tabs.length

    fireEvent.click(screen.getByTestId('history-entry'))

    expect(useTabsStore.getState().activeTabId).toBe(tabId)
    expect(useTabsStore.getState().tabs).toHaveLength(tabsBefore)
    expect(useRequestStore.getState().url).toBe(EDITED_URL)
    expect(responseOf(tabId)?.status).toBe(201)
    expect(responseOf(tabId)?.body).toBe('{"from":"newer send"}')
    // The dot matches what the tab shows: edited, so still dirty.
    expect(tabOf(tabId)?.isDirty).toBe(true)
  })

  it('from another tab, the click activates the row tab with its edits intact', () => {
    const tabId = openAndWork()
    openOtherTab()
    expect(useTabsStore.getState().activeTabId).toBe('other')

    fireEvent.click(screen.getByTestId('history-entry'))

    expect(useTabsStore.getState().activeTabId).toBe(tabId)
    expect(useRequestStore.getState()._currentTabId).toBe(tabId)
    expect(useRequestStore.getState().url).toBe(EDITED_URL)
    expect(useResponseStore.getState().response?.status).toBe(201)
    expect(tabOf(tabId)?.isDirty).toBe(true)
  })

  it('guard: a row with no open tab still opens from the row', () => {
    const tabId = openAndWork()
    // The user closed it; the next click opens the row fresh.
    useTabsStore.getState().closeTab(tabId)
    useRequestStore.getState().removeTabState(tabId)
    useResponseStore.getState().forgetTab(tabId)

    fireEvent.click(screen.getByTestId('history-entry'))

    expect(useTabsStore.getState().activeTabId).toBe(tabId)
    expect(useRequestStore.getState().url).toBe(ROW_URL)
    expect(responseOf(tabId)?.status).toBe(200)
    expect(tabOf(tabId)?.isDirty).toBe(false)
  })
})

describe('MCP History row: the open tab keeps its server and call', () => {
  it('second click does not restore the row over the edited MCP tab', () => {
    seedHistory([MCP_ROW])
    render(<HistoryListPanel />)
    fireEvent.click(screen.getByTestId('history-entry'))
    const tabId = useTabsStore.getState().activeTabId as string
    expect(useMcpStore.getState().url).toBe('http://127.0.0.1:3100/mcp')

    useMcpStore.setState({ url: 'http://127.0.0.1:3999/edited' })
    useTabsStore.getState().markDirty(tabId, true)
    useResponseStore.getState().setResponse({ ...NEWER, protocol: 'mcp' } as ApiResponse, tabId)

    fireEvent.click(screen.getByTestId('history-entry'))

    expect(useTabsStore.getState().activeTabId).toBe(tabId)
    expect(useMcpStore.getState().url).toBe('http://127.0.0.1:3999/edited')
    expect(responseOf(tabId)?.status).toBe(201)
    expect(tabOf(tabId)?.isDirty).toBe(true)
  })
})

describe('Welcome page "Recent" list: same rule', () => {
  it('a recent row whose tab is open activates it and keeps its edits', () => {
    seedHistory([HTTP_ROW])
    // The welcome page shows on a blank scratch tab.
    useTabsStore.getState().openTab({ id: 'blank', name: 'New Request', protocol: 'http' })
    switchActiveTab('blank')
    render(<NewRequestWelcome />)

    fireEvent.click(screen.getByText(/api\.test/))
    const tabId = useTabsStore.getState().activeTabId as string
    expect(tabId).toBe('recent-h364')
    expect(useRequestStore.getState().url).toBe(ROW_URL)

    useRequestStore.getState().setUrl(EDITED_URL)
    useResponseStore.getState().setResponse(NEWER, tabId)
    switchActiveTab('blank')

    fireEvent.click(screen.getByText(/api\.test/))

    expect(useTabsStore.getState().activeTabId).toBe(tabId)
    expect(useRequestStore.getState()._currentTabId).toBe(tabId)
    expect(useRequestStore.getState().url).toBe(EDITED_URL)
    expect(responseOf(tabId)?.status).toBe(201)
    expect(tabOf(tabId)?.isDirty).toBe(true)
  })
})
