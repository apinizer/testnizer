/**
 * Issue #331 — the command palette's "Save endpoint" (shown with the ⌘S / Ctrl+S
 * hint) opened the Save dialog whatever tab was active. On a Test Suite item tab
 * that dialog created a new request in the APIs tree, cleared the tab's dirty
 * dot and left the suite item with its old URL. The palette action now takes
 * Ctrl+S's own decision (`saveActiveTab`): a bound row (suite item, endpoint,
 * saved request) is written in place, only an unsaved tab opens the dialog, a
 * row that is gone opens it with the "no longer exists" notice (issue #269).
 *
 * The in-place save runs for real here (`saveActiveRequestInPlace` against a
 * stubbed bridge), so "saved" means the suite item's update IPC carried the
 * edited URL. The parity block drives the palette action and the Ctrl+S chord
 * over every tab kind the chord distinguishes and compares what each did.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, renderHook } from '@testing-library/react'

vi.mock('../../src/renderer/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))
vi.mock('../../src/renderer/lib/platform', () => ({ isMac: () => false }))

import { toast } from '../../src/renderer/lib/toast'
import { useCommandActions } from '../../src/renderer/lib/command-registry'
import { useKeyboardShortcuts } from '../../src/renderer/lib/keyboard-shortcuts'
import { onMockMcpSaveRequest } from '../../src/renderer/lib/mock-mcp-save-request'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useRequestStore } from '../../src/renderer/stores/request.store'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import type { Tab } from '../../src/renderer/types'

const NEW_URL = 'https://suite.test/v2/orders'
const ORPHAN_EN = 'This request no longer exists in the collection. Choose where to save it.'

type Row = Record<string, unknown>
type Call = [ns: string, method: string, id: string, patch: Row]

interface Bridge {
  calls: Call[]
  rows: Record<'endpoint' | 'savedRequest' | 'testSuiteItem', Map<string, Row>>
}

/** Mirrors the main handlers: an update of a missing row answers `notFound` (issue #269). */
function installBridge(): Bridge {
  const calls: Call[] = []
  const rows = {
    endpoint: new Map<string, Row>(),
    savedRequest: new Map<string, Row>(),
    testSuiteItem: new Map<string, Row>(),
  }
  const named: Record<string, unknown> = {}
  for (const ns of Object.keys(rows) as Array<keyof typeof rows>) {
    const m = rows[ns]
    named[ns] = {
      get: vi.fn(async (id: string) => ({ success: true, data: m.get(id) ?? null })),
      update: vi.fn(async (id: string, patch: Row) => {
        calls.push([ns, 'update', id, patch])
        if (!m.has(id)) return { success: false, error: 'Not found', notFound: true }
        m.set(id, { ...m.get(id), ...patch })
        return { success: true, data: m.get(id) }
      }),
      create: vi.fn(async (...args: unknown[]) => {
        calls.push([ns, 'create', '', { args }])
        return { success: true, data: { id: 'created' } }
      }),
    }
  }
  const other = () =>
    new Proxy(
      {},
      {
        get: (_t, method: string) =>
          method.startsWith('on')
            ? () => () => {}
            : async () => ({ success: false, error: 'stub' }),
      },
    )
  ;(window as unknown as { api: unknown }).api = new Proxy(named, {
    get: (target, key: string) => (key in target ? target[key] : (target[key] = other())),
  })
  return { calls, rows }
}

let bridge: Bridge
let mockMcpSaves: string[]
let stopMockMcp: () => void

function activate(tab: Partial<Tab>): void {
  useTabsStore.setState({
    tabs: [
      {
        id: 'tab-1',
        name: 'Orders',
        method: 'GET',
        url: '',
        protocol: 'http',
        isDirty: true,
        ...tab,
      } as Tab,
    ],
    activeTabId: 'tab-1',
  })
  // The editor holds the edit; the save snapshots it from the request store.
  useRequestStore.setState({ url: NEW_URL, method: 'GET', _currentTabId: 'tab-1' } as never)
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
  })
}

async function runPalette(): Promise<void> {
  const { result, unmount } = renderHook(() => useCommandActions())
  const save = result.current.find((a) => a.id === 'request.save')
  if (!save) throw new Error('no request.save action')
  await act(async () => {
    await save.run()
  })
  await settle()
  unmount()
}

async function pressCtrlS(): Promise<void> {
  const { unmount } = renderHook(() => useKeyboardShortcuts())
  fireEvent.keyDown(window, { key: 's', ctrlKey: true })
  await settle()
  unmount()
}

function reset(): void {
  bridge = installBridge()
  mockMcpSaves = []
  vi.mocked(toast.success).mockClear()
  vi.mocked(toast.error).mockClear()
  vi.mocked(toast.info).mockClear()
  useUIStore.setState({ showSaveModal: false, showEndpointSaveModal: false })
  useWorkspaceStore.setState({ refreshTree: async () => {} } as never)
}

beforeEach(() => {
  reset()
  stopMockMcp = onMockMcpSaveRequest('mm-1', () => mockMcpSaves.push('mm-1'))
})
afterEach(() => {
  stopMockMcp()
  cleanup()
  useUIStore.getState().setLocale('en')
})

describe('palette "Save endpoint" on a saved tab saves in place (issue #331)', () => {
  it('a Test Suite item tab writes the suite item — no Save dialog, no APIs request', async () => {
    bridge.rows.testSuiteItem.set('item-1', { url: 'https://suite.test/v1/orders' })
    activate({ testSuiteItemId: 'item-1' })

    await runPalette()

    expect(useUIStore.getState().showEndpointSaveModal).toBe(false)
    expect(useUIStore.getState().showSaveModal).toBe(false)
    expect(bridge.calls.map(([ns, m, id]) => `${ns}.${m}:${id}`)).toEqual([
      'testSuiteItem.update:item-1',
    ])
    expect(bridge.rows.testSuiteItem.get('item-1')?.url).toBe(NEW_URL)
    expect(useTabsStore.getState().tabs[0].isDirty).toBe(false)
    expect(toast.success).toHaveBeenCalledWith('Request saved')
  })

  it('an endpoint tab writes the endpoint row', async () => {
    bridge.rows.endpoint.set('ep-1', { path: 'https://suite.test/v1/orders' })
    activate({ endpointId: 'ep-1' })

    await runPalette()

    expect(useUIStore.getState().showEndpointSaveModal).toBe(false)
    expect(bridge.calls.map(([ns, m, id]) => `${ns}.${m}:${id}`)).toEqual(['endpoint.update:ep-1'])
    expect(bridge.rows.endpoint.get('ep-1')?.path).toBe(NEW_URL)
    expect(useTabsStore.getState().tabs[0].isDirty).toBe(false)
  })

  it('an unsaved tab opens the Save dialog and writes nothing', async () => {
    activate({})

    await runPalette()

    expect(useUIStore.getState().showEndpointSaveModal).toBe(true)
    expect(bridge.calls).toEqual([])
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('a suite item whose row is gone opens the Save dialog with the "no longer exists" notice', async () => {
    activate({ testSuiteItemId: 'gone' })

    await runPalette()

    expect(useUIStore.getState().showEndpointSaveModal).toBe(true)
    expect(toast.info).toHaveBeenCalledWith(ORPHAN_EN)
    expect(toast.success).not.toHaveBeenCalled()
    const tab = useTabsStore.getState().tabs[0]
    expect(tab.testSuiteItemId).toBeUndefined()
    expect(tab.isDirty).toBe(true)
  })
})

/** Everything a save surface can do, in one comparable value. */
function outcome() {
  const ui = useUIStore.getState()
  const tab = useTabsStore.getState().tabs[0]
  return {
    saveDialog: ui.showEndpointSaveModal,
    projectSaveDialog: ui.showSaveModal,
    ipc: bridge.calls.map(([ns, m, id, patch]) => [ns, m, id, patch.url ?? patch.path ?? null]),
    success: vi.mocked(toast.success).mock.calls,
    error: vi.mocked(toast.error).mock.calls,
    info: vi.mocked(toast.info).mock.calls,
    mockMcpSaves: [...mockMcpSaves],
    tab: tab
      ? {
          isDirty: tab.isDirty,
          endpointId: tab.endpointId,
          testSuiteItemId: tab.testSuiteItemId,
          savedRequestId: tab.savedRequestId,
          orphaned: tab.orphaned,
        }
      : null,
  }
}

const KINDS: Array<{ kind: string; tab: Partial<Tab> | null; seed?: () => void }> = [
  {
    kind: 'suite item',
    tab: { testSuiteItemId: 'item-1' },
    seed: () => bridge.rows.testSuiteItem.set('item-1', { url: 'old' }),
  },
  {
    kind: 'endpoint',
    tab: { endpointId: 'ep-1' },
    seed: () => bridge.rows.endpoint.set('ep-1', {}),
  },
  {
    kind: 'saved request',
    tab: { savedRequestId: 'sr-1' },
    seed: () => bridge.rows.savedRequest.set('sr-1', {}),
  },
  { kind: 'unsaved draft', tab: {} },
  { kind: 'suite item, row gone', tab: { testSuiteItemId: 'gone' } },
  { kind: 'unbound orphan', tab: { orphaned: true } },
  { kind: 'saved example', tab: { protocol: 'example' } },
  { kind: 'runner', tab: { protocol: 'runner' } },
  { kind: 'HTTP mock editor', tab: { protocol: 'mockServer' } },
  { kind: 'Mock MCP editor', tab: { protocol: 'mockMcpServer', mockMcpServerId: 'mm-1' } },
  { kind: 'Tools tab', tab: { protocol: 'tools.jwt' } },
  { kind: 'no tab', tab: null },
]

async function outcomeOf(
  k: (typeof KINDS)[number],
  surface: () => Promise<void>,
): Promise<ReturnType<typeof outcome>> {
  reset()
  k.seed?.()
  if (k.tab) activate(k.tab)
  else useTabsStore.setState({ tabs: [], activeTabId: null })
  await surface()
  return outcome()
}

describe('the palette and Ctrl+S take the same decision (issue #331)', () => {
  it.each(KINDS.map((k) => [k.kind, k] as const))('%s', async (_kind, k) => {
    const chord = await outcomeOf(k, pressCtrlS)
    const palette = await outcomeOf(k, runPalette)
    expect(palette).toEqual(chord)
  })

  it('the chord is not trivially a no-op (the comparison above has teeth)', async () => {
    const chord = await outcomeOf(KINDS[0], pressCtrlS)
    expect(chord.ipc).toEqual([['testSuiteItem', 'update', 'item-1', NEW_URL]])
    expect(chord.saveDialog).toBe(false)
  })
})

// File → Save is labelled with the same chord; it has no renderer-testable seam
// short of mounting the whole AppShell, so its routing is pinned on source.
describe('every "Save ⌘S" surface routes through saveActiveTab', () => {
  const root = path.resolve(__dirname, '../../src/renderer')
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

  it('native menu File → Save', () => {
    const src = read('components/layout/AppShell.tsx')
    const block = src.slice(src.indexOf("case 'menu:save':"), src.indexOf("case 'menu:newTab':"))
    expect(block).toContain('saveActiveTab()')
    expect(block).not.toContain('setShowSaveModal')
  })

  it('the URL bar Save button', () => {
    expect(read('components/layout/use-url-bar-save.ts')).toContain('saveActiveTab(')
  })
})
