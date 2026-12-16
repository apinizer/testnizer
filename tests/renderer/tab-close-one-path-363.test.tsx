/**
 * Issue #363 — the command palette's "Close tab" closed a dirty tab without
 * asking: it called the tab store's raw `closeTab`, while the tab's × opened
 * the Save / Discard / Cancel dialog. Mod+W and File → Close Tab asked too, but
 * through a third copy (a native two-button `window.confirm`), so "close this
 * tab" had three implementations and one of them had no dirty check at all.
 *
 * Now ONE helper (`lib/close-tab.ts` `requestCloseTab`) closes a tab: a clean
 * tab closes, a dirty one opens the same unsaved-changes dialog, whichever
 * surface asked. The parity block drives every surface over the same dirty tab
 * and compares what each did; the Save branch runs the real in-place save
 * against a stubbed suite-item bridge.
 *
 * The real AppShell is mounted (on Project Home) for its native-menu handler —
 * its `onMenuCommand` callback is called the way the preload calls it — and
 * the real Workbench for the tab strip, the Mod+W listener and the dialog.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react'

vi.hoisted(() => {
  const ns = new Proxy(
    {},
    {
      get: (_t, p) =>
        p === 'then'
          ? undefined
          : (..._a: unknown[]) => Promise.resolve({ success: true, data: null }),
    },
  )
  const api = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : ns) })
  const g = globalThis as unknown as { window?: { api?: unknown } }
  if (!g.window) g.window = {}
  g.window.api = api
})

vi.mock('../../src/renderer/components/shared/MonacoWrapper', () => ({
  default: () => <div data-testid="monaco" />,
}))
vi.mock('../../src/renderer/components/shared/MonacoWrapperImpl', () => ({
  default: () => null,
}))
vi.mock('../../src/renderer/lib/platform', () => ({
  isMac: () => false,
  modKeyLabel: () => 'Ctrl',
}))
const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))
vi.mock('../../src/renderer/lib/toast', () => ({ toast: toastMock }))

import { mockWindowApi } from './screens/_mount'
import AppShell from '../../src/renderer/components/layout/AppShell'
import Workbench from '../../src/renderer/components/layout/Workbench'
import { useCommandActions } from '../../src/renderer/lib/command-registry'
import { setLocale } from '../../src/renderer/lib/i18n'
import { useAuthStore } from '../../src/renderer/stores/auth.store'
import { useRequestStore } from '../../src/renderer/stores/request.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import type { Tab } from '../../src/renderer/types'

const NEW_URL = 'https://suite.test/v2/orders'

type Row = Record<string, unknown>

let menuCommand: ((command: string) => void) | null
let suiteItems: Map<string, Row>
let updates: Array<[string, Row]>

const appBridge = new Proxy(
  {},
  {
    get: (_t, p) => {
      if (p === 'then' || typeof p !== 'string') return undefined
      if (p === 'onMenuCommand') {
        return (cb: (command: string) => void) => {
          menuCommand = cb
          return () => {
            if (menuCommand === cb) menuCommand = null
          }
        }
      }
      if (p.startsWith('on')) return () => () => {}
      return async () => ({ success: true, data: null })
    },
  },
)

beforeEach(() => {
  setLocale('en')
  for (const fn of Object.values(toastMock)) fn.mockReset()
  if (!('ResizeObserver' in globalThis)) {
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  HTMLElement.prototype.hasPointerCapture = () => false
  HTMLElement.prototype.scrollIntoView = () => {}

  menuCommand = null
  suiteItems = new Map()
  updates = []
  mockWindowApi({
    app: appBridge,
    testSuiteItem: {
      get: async (id: string) => ({ success: true, data: suiteItems.get(id) ?? null }),
      update: async (id: string, patch: Row) => {
        updates.push([id, patch])
        if (!suiteItems.has(id)) return { success: false, error: 'Not found', notFound: true }
        suiteItems.set(id, { ...suiteItems.get(id), ...patch })
        return { success: true, data: suiteItems.get(id) }
      },
    },
  })

  useAuthStore.setState({
    isAuthenticated: true,
    isGuest: false,
    hasPasswordSet: false,
    isLoading: false,
    checkSession: vi.fn(async () => {}),
  } as unknown as Partial<ReturnType<typeof useAuthStore.getState>>)
  // Project Home: AppShell mounts its native-menu handler without the full
  // layout; the Workbench is mounted next to it.
  useWorkspaceStore.setState({
    initialized: true,
    initialize: vi.fn(async () => {}),
    activeWorkspaceId: 'ws-1',
    activeProjectId: null,
    projects: [],
    fetchProjects: vi.fn(async () => {}),
    refreshTree: vi.fn(async () => {}),
  } as unknown as Partial<ReturnType<typeof useWorkspaceStore.getState>>)
  useUIStore.setState({ showSaveModal: false, showEndpointSaveModal: false })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const TABS = (dirty: boolean, over: Partial<Tab> = {}): Tab[] => [
  {
    id: 'tab-1',
    name: 'Orders',
    method: 'GET',
    url: '',
    protocol: 'http',
    isDirty: dirty,
    ...over,
  } as Tab,
  { id: 'tab-2', name: 'Users', method: 'GET', url: '', protocol: 'http', isDirty: false } as Tab,
]

function mount(dirty: boolean, over: Partial<Tab> = {}): void {
  act(() => {
    useTabsStore.setState({ tabs: TABS(dirty, over), activeTabId: 'tab-1' })
  })
  render(
    <>
      <AppShell />
      <Workbench />
    </>,
  )
  expect(menuCommand, 'AppShell subscribed to native menu commands').not.toBeNull()
  act(() => {
    useRequestStore.setState({ url: NEW_URL, method: 'GET', _currentTabId: 'tab-1' } as never)
  })
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
  })
}

const openIds = (): string[] => useTabsStore.getState().tabs.map((t) => t.id)

/** Every surface that closes "this tab" — the active one, except the × (its own tab). */
const SURFACES: Record<string, () => void> = {
  'tab ×': () => {
    const tab = screen
      .getAllByTestId('endpoint-tab')
      .find((el) => el.getAttribute('data-tab-name') === 'Orders')
    if (!tab) throw new Error('Orders tab not rendered')
    fireEvent.click(within(tab).getByTestId('tab-close'))
  },
  'Mod+W': () => {
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'w',
          code: 'KeyW',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
    })
  },
  'File → Close Tab': () => {
    act(() => menuCommand?.('menu:closeTab'))
  },
  'palette Close tab': () => {
    const { result, unmount } = renderHook(() => useCommandActions())
    const action = result.current.find((a) => a.id === 'nav.closeTab')
    if (!action) throw new Error('palette has no Close tab action')
    act(() => {
      void action.run()
    })
    unmount()
  },
}

describe('every "close this tab" surface asks the same way on a dirty tab (issue #363)', () => {
  for (const [surface, close] of Object.entries(SURFACES)) {
    it(`${surface}: the unsaved-changes dialog, no native confirm; Cancel keeps, Discard closes`, async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
      mount(true)

      close()
      // Not the native two-button confirm (the old Mod+W / File → Close copy)…
      expect(confirm).not.toHaveBeenCalled()
      // …and not closed without asking (the old palette action).
      expect(openIds()).toEqual(['tab-1', 'tab-2'])
      const dialog = await screen.findByTestId('unsaved-changes-dialog')
      expect(dialog.getAttribute('data-scope')).toBe('tab')
      expect(within(dialog).getByText('Orders')).toBeTruthy()

      fireEvent.click(screen.getByTestId('unsaved-cancel-btn'))
      expect(screen.queryByTestId('unsaved-changes-dialog')).toBeNull()
      expect(openIds()).toEqual(['tab-1', 'tab-2'])

      close()
      fireEvent.click(await screen.findByTestId('unsaved-discard-btn'))
      expect(screen.queryByTestId('unsaved-changes-dialog')).toBeNull()
      expect(openIds()).toEqual(['tab-2'])
      expect(useTabsStore.getState().activeTabId).toBe('tab-2')
      expect(confirm).not.toHaveBeenCalled()
    })

    it(`${surface}: a clean tab closes right away`, () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
      mount(false)

      close()

      expect(screen.queryByTestId('unsaved-changes-dialog')).toBeNull()
      expect(confirm).not.toHaveBeenCalled()
      expect(openIds()).toEqual(['tab-2'])
    })
  }
})

describe('palette Close tab → Save & Close saves through the one save path', () => {
  it('a saved Test Suite item is written in place, then its tab closes', async () => {
    suiteItems.set('item-1', { url: 'https://suite.test/v1/orders' })
    mount(true, { testSuiteItemId: 'item-1' })

    SURFACES['palette Close tab']()
    fireEvent.click(await screen.findByTestId('unsaved-save-btn'))
    await flush()

    expect(updates.map(([id, patch]) => [id, patch.url])).toEqual([['item-1', NEW_URL]])
    expect(openIds()).toEqual(['tab-2'])
    expect(screen.queryByTestId('unsaved-changes-dialog')).toBeNull()
  })

  it('an unsaved draft opens Save As and stays open', async () => {
    mount(true)

    SURFACES['palette Close tab']()
    fireEvent.click(await screen.findByTestId('unsaved-save-btn'))
    await flush()

    expect(updates).toEqual([])
    expect(useUIStore.getState().showEndpointSaveModal).toBe(true)
    expect(openIds()).toEqual(['tab-1', 'tab-2'])
  })
})
