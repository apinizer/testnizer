/**
 * Issue #366 — clicking a toast's ✕ while a dialog is open closed the dialog,
 * and the toast stayed.
 *
 * Tester repro: Environments → Import → an invalid JSON file → the red error
 * toast → its ✕. Two things combined:
 *
 *  1. A Radix modal dialog turns `pointer-events` off on <body> while it is
 *     open. The toast list (sonner) lives under <body> and inherited `none`,
 *     so a click on the toast went through it to the dialog's overlay behind.
 *  2. The dialog counts a pointer-down anywhere outside its content as "click
 *     outside" and closes. The toast layer is outside the dialog's DOM and
 *     React tree, so even a click that does land on the toast closed it.
 *
 * jsdom does no hit-testing, so (1) is checked as the toast layer's own
 * setting and in the e2e spec (93) with real geometry; (2) is checked here by
 * behaviour, through the real App: its real Toaster, its real dialogs and the
 * real environment import that raised the tester's toast.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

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

import { mockWindowApi } from './screens/_mount'
import App from '../../src/renderer/App'
import { Modal as KeystoreDialog } from '../../src/renderer/components/tools/keystore/dialog-ui'
import { toast } from '../../src/renderer/lib/toast'
import { setLocale } from '../../src/renderer/lib/i18n'
import { useAuthStore } from '../../src/renderer/stores/auth.store'
import { useEulaStore } from '../../src/renderer/stores/eula.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'

beforeEach(() => {
  setLocale('en')
  if (!('ResizeObserver' in globalThis)) {
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  HTMLElement.prototype.hasPointerCapture = () => false
  HTMLElement.prototype.setPointerCapture = () => {}
  HTMLElement.prototype.releasePointerCapture = () => {}
  HTMLElement.prototype.scrollIntoView = () => {}

  mockWindowApi({
    // Environments → Import picks a file that is not JSON (the tester's file).
    importExport: {
      openFile: async () => ({ success: true, data: { content: '{ this is not json' } }),
    },
  })
  useEulaStore.setState({
    loaded: true,
    consentValid: true,
    refresh: vi.fn(async () => {}),
  } as unknown as Partial<ReturnType<typeof useEulaStore.getState>>)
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
    activeProjectId: 'p-1',
    projects: [{ id: 'p-1', name: 'Orders', workspace_id: 'ws-1' }],
    treeData: [],
    fetchProjects: vi.fn(async () => {}),
    refreshTree: vi.fn(async () => {}),
  } as unknown as Partial<ReturnType<typeof useWorkspaceStore.getState>>)
  useTabsStore.setState({ tabs: [], activeTabId: null })
  useUIStore.setState({
    showEnvironmentModal: false,
    showImportModal: false,
    showSettingsModal: false,
    showNewProjectModal: false,
  })
})

afterEach(() => {
  act(() => toast.dismiss())
  cleanup()
})

/** A real pointer press-and-release: what Radix and sonner both listen to. */
function clickLikeAUser(el: Element): void {
  fireEvent.pointerDown(el, { button: 0, pointerType: 'mouse' })
  fireEvent.mouseDown(el, { button: 0 })
  fireEvent.pointerUp(el, { button: 0, pointerType: 'mouse' })
  fireEvent.mouseUp(el, { button: 0 })
  fireEvent.click(el, { button: 0 })
}

/** Radix arms its outside-click listener one tick after the dialog opens. */
async function tick(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0))
  })
}

const toastEls = () => Array.from(document.querySelectorAll('[data-sonner-toast]'))
const liveToasts = () => toastEls().filter((el) => el.getAttribute('data-removed') !== 'true')

async function openEnvironmentsAndFailAnImport(): Promise<Element> {
  render(<App />)
  act(() => useUIStore.setState({ showEnvironmentModal: true }))
  await screen.findByTestId('environment-modal')
  fireEvent.click(screen.getByRole('button', { name: 'Import Environment' }))
  await waitFor(() => expect(liveToasts()).toHaveLength(1))
  await tick()
  return liveToasts()[0]
}

describe('a click on a toast acts on the toast only (issue #366)', () => {
  it('the tester’s repro: Environments stays open, the error toast closes', async () => {
    const toastEl = await openEnvironmentsAndFailAnImport()
    expect(toastEl.textContent).toMatch(/Unrecognised file/)

    const close = toastEl.querySelector('[data-close-button]')
    expect(close, 'the toast shows its close button').not.toBeNull()
    clickLikeAUser(close as Element)
    await tick()

    expect(useUIStore.getState().showEnvironmentModal).toBe(true)
    expect(screen.getByTestId('environment-modal')).toBeInTheDocument()
    await waitFor(() => expect(liveToasts()).toHaveLength(0))
  })

  it('a click on the toast’s text or its action button keeps the dialog too', async () => {
    const toastEl = await openEnvironmentsAndFailAnImport()
    clickLikeAUser(toastEl.querySelector('[data-title]') ?? toastEl)
    await tick()
    expect(useUIStore.getState().showEnvironmentModal).toBe(true)

    const onRetry = vi.fn()
    act(() => {
      toast.error('Import failed', { action: { label: 'Retry', onClick: onRetry } })
    })
    const retry = await screen.findByRole('button', { name: 'Retry', hidden: true })
    await tick()
    clickLikeAUser(retry)
    await tick()
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(useUIStore.getState().showEnvironmentModal).toBe(true)
  })

  for (const [name, flag, testId] of [
    ['Import wizard', 'showImportModal', 'import-modal'],
    ['Settings', 'showSettingsModal', 'settings-modal'],
    ['New Project', 'showNewProjectModal', 'new-project-modal'],
  ] as const) {
    it(`${name}: the toast’s ✕ leaves the dialog open`, async () => {
      render(<App />)
      act(() => useUIStore.setState({ [flag]: true }))
      await screen.findByTestId(testId)
      act(() => {
        toast.error('Something failed')
      })
      await waitFor(() => expect(liveToasts()).toHaveLength(1))
      await tick()

      clickLikeAUser(liveToasts()[0].querySelector('[data-close-button]') as Element)
      await tick()

      expect(useUIStore.getState()[flag]).toBe(true)
      expect(screen.getByTestId(testId)).toBeInTheDocument()
      await waitFor(() => expect(liveToasts()).toHaveLength(0))
    })
  }

  it('the toast layer takes pointer events while a dialog has turned them off on <body>', async () => {
    await openEnvironmentsAndFailAnImport()
    // Radix sets this on <body> for as long as a modal dialog is open …
    expect(document.body.style.pointerEvents).toBe('none')
    // … and pointer-events is inherited: the toast list has to turn it back on
    // itself, or a click falls through it to the dialog's overlay.
    const layer = document.querySelector('[data-sonner-toaster]')
    expect(layer).not.toBeNull()
    expect(layer?.classList.contains('pointer-events-auto')).toBe(true)
  })
})

describe('what must keep working', () => {
  it('a click outside the dialog (on its overlay) still closes it', async () => {
    render(<App />)
    act(() => useUIStore.setState({ showEnvironmentModal: true }))
    await screen.findByTestId('environment-modal')
    await tick()

    clickLikeAUser(document.body)
    await waitFor(() => expect(useUIStore.getState().showEnvironmentModal).toBe(false))
  })

  it('a click inside the dialog does not close it', async () => {
    render(<App />)
    act(() => useUIStore.setState({ showEnvironmentModal: true }))
    const modal = await screen.findByTestId('environment-modal')
    await tick()

    clickLikeAUser(modal)
    await tick()
    expect(useUIStore.getState().showEnvironmentModal).toBe(true)
  })

  it('a hand-rolled Tools dialog (backdrop click closes it) is not closed by a toast click', async () => {
    const onClose = vi.fn()
    render(
      <>
        <App />
        <KeystoreDialog title="Create New Keystore" onClose={onClose}>
          <input aria-label="keystore name" />
        </KeystoreDialog>
      </>,
    )
    act(() => {
      toast.error('Something failed')
    })
    await waitFor(() => expect(liveToasts()).toHaveLength(1))
    clickLikeAUser(liveToasts()[0].querySelector('[data-close-button]') as Element)
    await waitFor(() => expect(liveToasts()).toHaveLength(0))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('with no dialog open a toast’s ✕ still closes the toast', async () => {
    render(<App />)
    act(() => {
      toast.error('Something failed')
    })
    await waitFor(() => expect(liveToasts()).toHaveLength(1))
    clickLikeAUser(liveToasts()[0].querySelector('[data-close-button]') as Element)
    await waitFor(() => expect(liveToasts()).toHaveLength(0))
  })
})
