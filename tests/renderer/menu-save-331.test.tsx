/**
 * Issue #331 — File → Save in the native menu carries the Cmd/Ctrl+S label, so
 * it must take the chord's decision (`saveActiveTab`), not open the project
 * Save dialog. Before the fix `menu:save` opened that dialog whatever tab was
 * active: an edited Test Suite item was never written and its dirty dot stayed.
 *
 * The real AppShell is mounted and the real `menu:save` handler runs — the
 * callback it registers on `window.api.app.onMenuCommand` is called the way
 * the preload calls it when main broadcasts the menu click. The in-place save
 * runs for real against a stubbed suite-item bridge, so "saved" means the
 * update IPC carried the edited URL.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'

// Stores read `window.api.<ns>` at module-eval time; give them a permissive
// bridge before the import graph runs (same as project-home-export).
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

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))
vi.mock('../../src/renderer/lib/toast', () => ({ toast: toastMock }))

// The real helper, observed: the menu must call THIS one (the chord's).
vi.mock('../../src/renderer/lib/save-active-tab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/lib/save-active-tab')>()
  return { ...actual, saveActiveTab: vi.fn(actual.saveActiveTab) }
})

import { mockWindowApi } from './screens/_mount'
import AppShell from '../../src/renderer/components/layout/AppShell'
import { saveActiveTab } from '../../src/renderer/lib/save-active-tab'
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

/** `app` with the preload's `onMenuCommand` contract; everything else answers empty. */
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
  vi.mocked(saveActiveTab).mockClear()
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

afterEach(cleanup)

/** Mount the shell, then put `tab` in front with the editor holding NEW_URL. */
function mountWith(tab: Partial<Tab>): void {
  render(<AppShell />)
  expect(menuCommand, 'AppShell subscribed to native menu commands').not.toBeNull()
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
  useRequestStore.setState({ url: NEW_URL, method: 'GET', _currentTabId: 'tab-1' } as never)
}

/** What main does on File → Save: `broadcastMenuEvent('menu:save')`. */
async function clickFileSave(): Promise<void> {
  await act(async () => {
    menuCommand?.('menu:save')
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
  })
}

describe('File → Save takes the Cmd/Ctrl+S decision (issue #331)', () => {
  it('a Test Suite item tab is written in place — no Save dialog', async () => {
    suiteItems.set('item-1', { url: 'https://suite.test/v1/orders' })
    mountWith({ testSuiteItemId: 'item-1' })

    await clickFileSave()

    expect(updates.map(([id, patch]) => [id, patch.url])).toEqual([['item-1', NEW_URL]])
    expect(suiteItems.get('item-1')?.url).toBe(NEW_URL)
    expect(useUIStore.getState().showSaveModal).toBe(false)
    expect(useUIStore.getState().showEndpointSaveModal).toBe(false)
    expect(useTabsStore.getState().tabs[0].isDirty).toBe(false)
    expect(toastMock.success).toHaveBeenCalledWith('Request saved')
    // The chord's helper, with the chord's (toast) feedback.
    expect(vi.mocked(saveActiveTab).mock.calls).toEqual([[]])
  })

  it('an unsaved request opens the request Save dialog, not the project one', async () => {
    mountWith({})

    await clickFileSave()

    expect(updates).toEqual([])
    expect(useUIStore.getState().showEndpointSaveModal).toBe(true)
    expect(useUIStore.getState().showSaveModal).toBe(false)
    expect(vi.mocked(saveActiveTab)).toHaveBeenCalledTimes(1)
  })

  it('a non-request tab still opens the project Save dialog', async () => {
    mountWith({ protocol: 'tools.jwt' })

    await clickFileSave()

    expect(updates).toEqual([])
    expect(useUIStore.getState().showSaveModal).toBe(true)
    expect(useUIStore.getState().showEndpointSaveModal).toBe(false)
    expect(vi.mocked(saveActiveTab)).toHaveBeenCalledTimes(1)
  })
})
