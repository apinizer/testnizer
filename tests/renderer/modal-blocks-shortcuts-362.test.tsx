/**
 * Issue #362 — keyboard shortcuts acted on the workspace behind an open dialog.
 *
 * The tester pressed Cmd/Ctrl+W with Environments open: the request tab BEHIND
 * the dialog closed (a clean tab closes without a question), and they only saw
 * it after closing the dialog. Every global shortcut had the same hole — the
 * window keydown listeners (`useKeyboardShortcuts`, Workbench's Ctrl+T / Ctrl+W)
 * and the native File menu commands (`menu:*`) never asked whether a modal was
 * open.
 *
 * The real AppShell is mounted here: its real listeners, its real menu
 * subscription and its real dialogs. The rows below open each kind of dialog
 * the app has (the shared Radix `Modal` ones, the hand-rolled Tools dialogs and
 * the git busy overlay), press every workspace chord at the focused element and
 * send every File-menu command, then check that nothing behind the dialog
 * changed. The preserved rows check that the same chords still work with no
 * dialog open, and that the dialog keeps its own keys.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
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

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
  custom: vi.fn(),
  dismiss: vi.fn(),
}))
vi.mock('../../src/renderer/lib/toast', () => ({ toast: toastMock }))

// The actions behind Ctrl+S and Ctrl+Enter are observed, not run: what is under
// test is whether the chord reaches them at all.
vi.mock('../../src/renderer/lib/save-active-tab', () => ({ saveActiveTab: vi.fn() }))
vi.mock('../../src/renderer/lib/run-active-request', () => ({
  runActiveRequest: vi.fn(),
  runGraphqlPrimaryAction: vi.fn(),
}))

import { mockWindowApi } from './screens/_mount'
import AppShell from '../../src/renderer/components/layout/AppShell'
import FolderSettingsModal from '../../src/renderer/components/modals/FolderSettingsModal'
import DeleteConfirmDialog from '../../src/renderer/components/modals/DeleteConfirmDialog'
import UnsavedChangesDialog from '../../src/renderer/components/modals/UnsavedChangesDialog'
import KeyMaterialPicker from '../../src/renderer/components/shared/KeyMaterialPicker'
import { Modal as KeystoreDialog } from '../../src/renderer/components/tools/keystore/dialog-ui'
import { saveActiveTab } from '../../src/renderer/lib/save-active-tab'
import { runActiveRequest } from '../../src/renderer/lib/run-active-request'
import { setLocale } from '../../src/renderer/lib/i18n'
import { useAuthStore } from '../../src/renderer/stores/auth.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import { useProjectExportStore } from '../../src/renderer/stores/project-export.store'
import type { Tab } from '../../src/renderer/types'

let menuCommand: ((command: string) => void) | null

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

const tab = (id: string): Tab =>
  ({
    id,
    name: id,
    protocol: 'http',
    method: 'GET',
    url: `https://${id}.example/items`,
    isDirty: false,
  }) as Tab

beforeEach(() => {
  setLocale('en')
  vi.mocked(saveActiveTab).mockClear()
  vi.mocked(runActiveRequest).mockClear()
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
  mockWindowApi({ app: appBridge })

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
  useTabsStore.setState({ tabs: [tab('a'), tab('b')], activeTabId: 'a' })
  useUIStore.setState({
    showImportModal: false,
    showEnvironmentModal: false,
    showSettingsModal: false,
    showNewProjectModal: false,
    showSaveModal: false,
    showEndpointSaveModal: false,
    showCommandPalette: false,
    showShortcutCheatsheet: false,
    showConsolePanel: false,
    isLeftPanelCollapsed: false,
    gitLoading: null,
  })
})

afterEach(() => {
  cleanup()
  useUIStore.setState({ gitLoading: null })
})

/** Everything a workspace shortcut can change, read in one go. */
function workspaceState() {
  const ui = useUIStore.getState()
  const tabs = useTabsStore.getState()
  return {
    tabIds: tabs.tabs.map((t) => t.id),
    activeTabId: tabs.activeTabId,
    activeProjectId: useWorkspaceStore.getState().activeProjectId,
    showImportModal: ui.showImportModal,
    showSettingsModal: ui.showSettingsModal,
    showSaveModal: ui.showSaveModal,
    showCommandPalette: ui.showCommandPalette,
    showShortcutCheatsheet: ui.showShortcutCheatsheet,
    showConsolePanel: ui.showConsolePanel,
    isLeftPanelCollapsed: ui.isLeftPanelCollapsed,
    exportPickerOpen: useProjectExportStore.getState().target?.projectId ?? null,
    saved: vi.mocked(saveActiveTab).mock.calls.length,
    ran: vi.mocked(runActiveRequest).mock.calls.length,
  }
}

const CTRL = { ctrlKey: true }

/** Every chord the app binds on the window (jsdom is not macOS: Mod = Ctrl). */
const CHORDS: Array<[string, KeyboardEventInit]> = [
  ['Ctrl+W close tab', { key: 'w', code: 'KeyW', ...CTRL }],
  ['Ctrl+Alt+W force close tab', { key: 'w', code: 'KeyW', altKey: true, ...CTRL }],
  ['Ctrl+T new tab', { key: 't', code: 'KeyT', ...CTRL }],
  ['Ctrl+N new request', { key: 'n', code: 'KeyN', ...CTRL }],
  ['Ctrl+S save', { key: 's', code: 'KeyS', ...CTRL }],
  ['Ctrl+Shift+S save project', { key: 'S', code: 'KeyS', shiftKey: true, ...CTRL }],
  ['Ctrl+Enter send', { key: 'Enter', code: 'Enter', ...CTRL }],
  ['Ctrl+K command palette', { key: 'k', code: 'KeyK', ...CTRL }],
  ['Ctrl+P project hub', { key: 'p', code: 'KeyP', ...CTRL }],
  ['Ctrl+L focus URL', { key: 'l', code: 'KeyL', ...CTRL }],
  ['Ctrl+O import', { key: 'o', code: 'KeyO', ...CTRL }],
  ['Ctrl+I import cURL', { key: 'i', code: 'KeyI', ...CTRL }],
  ['Ctrl+B sidebar', { key: 'b', code: 'KeyB', ...CTRL }],
  ['Ctrl+, settings', { key: ',', code: 'Comma', ...CTRL }],
  ['Ctrl+Alt+C console', { key: 'c', code: 'KeyC', altKey: true, ...CTRL }],
  ['Ctrl+Alt+Right next tab', { key: 'ArrowRight', code: 'ArrowRight', altKey: true, ...CTRL }],
  ['Ctrl+Alt+Left previous tab', { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true, ...CTRL }],
  ['Ctrl+Shift+F format body', { key: 'F', code: 'KeyF', shiftKey: true, ...CTRL }],
  ['? cheatsheet', { key: '?', code: 'Slash', shiftKey: true }],
]

const MENU_COMMANDS = [
  'menu:closeTab',
  'menu:newTab',
  'menu:save',
  'menu:openImport',
  'menu:openSettings',
  'menu:openExport',
]

/** Fire a keydown where the user's focus is, the way the browser would. */
function press(init: KeyboardEventInit): KeyboardEvent {
  const target = document.activeElement ?? document.body
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => {
    target.dispatchEvent(ev)
  })
  return ev
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
  })
}

/**
 * Put the workspace back as it was, so every chord is judged from the same
 * starting point (on the unfixed code Ctrl+W, Ctrl+P … really did act, and
 * the next chord would otherwise start from an empty tab strip or the hub).
 */
function restore(snapshot: {
  tabs: Tab[]
  activeTabId: string | null
  ui: Partial<ReturnType<typeof useUIStore.getState>>
  focus: Element | null
}): void {
  act(() => {
    useTabsStore.setState({ tabs: snapshot.tabs, activeTabId: snapshot.activeTabId })
    useWorkspaceStore.setState({ activeProjectId: 'p-1' })
    useUIStore.setState(snapshot.ui)
    useProjectExportStore.setState({ target: null })
  })
  if (snapshot.focus instanceof HTMLElement && snapshot.focus.isConnected) snapshot.focus.focus()
}

/** Press every chord and send every menu command; report the ones that changed something. */
async function chordsThatLeak(skip: readonly string[] = []): Promise<string[]> {
  const leaked: string[] = []
  let formatted = 0
  const onFormat = () => {
    formatted++
  }
  const ui = useUIStore.getState()
  const snapshot = {
    tabs: useTabsStore.getState().tabs,
    activeTabId: useTabsStore.getState().activeTabId,
    ui: {
      showImportModal: ui.showImportModal,
      showSettingsModal: ui.showSettingsModal,
      showSaveModal: ui.showSaveModal,
      showEnvironmentModal: ui.showEnvironmentModal,
      showNewProjectModal: ui.showNewProjectModal,
      showEndpointSaveModal: ui.showEndpointSaveModal,
      showCommandPalette: ui.showCommandPalette,
      showShortcutCheatsheet: ui.showShortcutCheatsheet,
      showConsolePanel: ui.showConsolePanel,
      isLeftPanelCollapsed: ui.isLeftPanelCollapsed,
      gitLoading: ui.gitLoading,
    },
    focus: document.activeElement,
  }
  document.addEventListener('testnizer:format-body', onFormat)
  try {
    for (const [name, init] of CHORDS) {
      if (skip.includes(name)) continue
      const before = workspaceState()
      const formattedBefore = formatted
      press(init)
      await settle()
      const after = workspaceState()
      const changed =
        JSON.stringify(before) !== JSON.stringify(after) ||
        formatted !== formattedBefore ||
        // Ctrl+L moved the focus out of the dialog into the URL field behind it.
        document.activeElement?.getAttribute('data-testid') === 'url-input'
      if (changed) leaked.push(name)
      restore(snapshot)
      await settle()
    }
    for (const command of MENU_COMMANDS) {
      const before = workspaceState()
      await act(async () => {
        menuCommand?.(command)
      })
      await settle()
      if (JSON.stringify(before) !== JSON.stringify(workspaceState())) leaked.push(command)
      restore(snapshot)
      await settle()
    }
  } finally {
    document.removeEventListener('testnizer:format-body', onFormat)
  }
  return leaked
}

function mountShell(extra?: React.ReactNode): void {
  render(
    <>
      <AppShell />
      {extra}
    </>,
  )
  expect(menuCommand, 'AppShell subscribed to native menu commands').not.toBeNull()
  expect(screen.getByTestId('workbench')).toBeInTheDocument()
}

type DialogCase = {
  name: string
  open: () => void
  extra?: React.ReactNode
  /** Something the dialog renders, to know it is on screen. */
  shown: () => HTMLElement
}

const byTestId = (id: string) => () => screen.getByTestId(id)
const byRoleDialog = () => screen.getAllByRole('dialog')[0]

const noop = () => {}

const DIALOGS: DialogCase[] = [
  {
    name: 'Environments',
    open: () => useUIStore.setState({ showEnvironmentModal: true }),
    shown: byTestId('environment-modal'),
  },
  {
    name: 'Settings',
    open: () => useUIStore.setState({ showSettingsModal: true }),
    shown: byTestId('settings-modal'),
  },
  {
    name: 'New Project',
    open: () => useUIStore.setState({ showNewProjectModal: true }),
    shown: byTestId('new-project-modal'),
  },
  {
    name: 'Import wizard',
    open: () => useUIStore.setState({ showImportModal: true }),
    shown: byTestId('import-modal'),
  },
  {
    name: 'Save request dialog',
    open: () => useUIStore.setState({ showEndpointSaveModal: true }),
    shown: byTestId('endpoint-save-modal'),
  },
  {
    name: 'Save project dialog',
    open: () => useUIStore.setState({ showSaveModal: true }),
    shown: byTestId('save-modal'),
  },
  {
    name: 'Shortcut cheatsheet',
    open: () => useUIStore.setState({ showShortcutCheatsheet: true }),
    shown: byTestId('shortcut-cheatsheet'),
  },
  {
    name: 'Folder settings',
    open: noop,
    extra: (
      <FolderSettingsModal
        folderId="f-1"
        folderName="Orders"
        open
        onClose={noop}
        loadRow={async () => ({ auth: null, pre_script: '', post_script: '' })}
      />
    ),
    shown: byRoleDialog,
  },
  {
    name: 'Delete confirm',
    open: noop,
    extra: (
      <DeleteConfirmDialog
        open
        itemName="Orders"
        itemType="folder"
        onConfirm={noop}
        onCancel={noop}
      />
    ),
    shown: byRoleDialog,
  },
  {
    name: 'Unsaved changes confirm',
    open: noop,
    extra: (
      <UnsavedChangesDialog open itemName="Orders" onSave={noop} onDiscard={noop} onCancel={noop} />
    ),
    shown: byRoleDialog,
  },
  {
    name: 'Key material picker (hand-rolled)',
    open: noop,
    extra: <KeyMaterialPicker open onClose={noop} onSelect={noop} />,
    shown: byTestId('key-material-picker'),
  },
  {
    name: 'Keystore Studio dialog (hand-rolled)',
    open: noop,
    extra: (
      <KeystoreDialog title="Create New Keystore" onClose={noop}>
        <input aria-label="keystore name" />
      </KeystoreDialog>
    ),
    shown: () => screen.getByText('Create New Keystore'),
  },
  {
    name: 'Git busy overlay',
    open: () => useUIStore.setState({ gitLoading: 'Pulling…' }),
    shown: () => screen.getByText('Pulling…'),
  },
]

describe('with a dialog open, workspace shortcuts do nothing (issue #362)', () => {
  for (const d of DIALOGS) {
    it(`${d.name}: no chord or File-menu command reaches the workspace`, async () => {
      mountShell(d.extra)
      act(() => d.open())
      await waitFor(() => expect(d.shown()).toBeInTheDocument())
      await settle()

      expect(await chordsThatLeak()).toEqual([])
      // The tab behind the dialog is still there and still in front.
      expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['a', 'b'])
      expect(useTabsStore.getState().activeTabId).toBe('a')
    })
  }

  it('the command palette: every other chord is blocked, its own Ctrl+K still closes it', async () => {
    mountShell()
    act(() => useUIStore.setState({ showCommandPalette: true }))
    await screen.findByTestId('command-palette')
    await settle()

    // Enter — with or without Mod — runs the palette's highlighted command:
    // that is the palette's own key (cmdk), not the global Send.
    expect(await chordsThatLeak(['Ctrl+K command palette', 'Ctrl+Enter send'])).toEqual([])
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['a', 'b'])

    press({ key: 'k', code: 'KeyK', ctrlKey: true })
    await settle()
    expect(useUIStore.getState().showCommandPalette).toBe(false)
  })
})

describe('every dialog is seen by the rule', () => {
  it('a backdrop overlay (fixed inset-0 over a dimmed page) declares aria-modal', () => {
    const root = path.resolve(__dirname, '../../src/renderer/components')
    const files: string[] = []
    const walk = (dir: string): void => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name)
        if (ent.isDirectory()) walk(p)
        else if (p.endsWith('.tsx')) files.push(p)
      }
    }
    walk(root)
    // A full-window box with a dimming background is a dialog backdrop; the
    // shared Modal draws its own and sets aria-modal on its content.
    const backdrop = /className="fixed inset-0[^"]*"\s*style=\{\{\s*background: 'rgba\(0,\s*0,\s*0,/
    const offenders = files
      .filter((f) => backdrop.test(fs.readFileSync(f, 'utf8')))
      .filter((f) => !f.endsWith(path.join('shared', 'Modal.tsx')))
      .filter((f) => !fs.readFileSync(f, 'utf8').includes('aria-modal="true"'))
      .map((f) => path.relative(root, f))
    expect(offenders).toEqual([])
  })

  it('the shared Modal marks its content aria-modal', async () => {
    mountShell()
    act(() => useUIStore.setState({ showSettingsModal: true }))
    const content = await screen.findByTestId('settings-modal')
    expect(content.getAttribute('aria-modal')).toBe('true')
  })
})

describe('what must keep working', () => {
  it('with no dialog open the chords and the menu act on the workspace', async () => {
    mountShell()

    press({ key: 's', code: 'KeyS', ctrlKey: true })
    expect(saveActiveTab).toHaveBeenCalledTimes(1)
    press({ key: 'Enter', code: 'Enter', ctrlKey: true })
    expect(runActiveRequest).toHaveBeenCalledTimes(1)

    press({ key: 'w', code: 'KeyW', ctrlKey: true })
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['b'])

    press({ key: 't', code: 'KeyT', ctrlKey: true })
    expect(useTabsStore.getState().tabs).toHaveLength(2)

    await act(async () => {
      menuCommand?.('menu:closeTab')
    })
    await settle()
    expect(useTabsStore.getState().tabs).toHaveLength(1)

    press({ key: 'k', code: 'KeyK', ctrlKey: true })
    expect(useUIStore.getState().showCommandPalette).toBe(true)
  })

  it('after the dialog closes the chords work again', async () => {
    mountShell()
    act(() => useUIStore.setState({ showEnvironmentModal: true }))
    await screen.findByTestId('environment-modal')
    press({ key: 'w', code: 'KeyW', ctrlKey: true })
    expect(useTabsStore.getState().tabs).toHaveLength(2)

    act(() => useUIStore.setState({ showEnvironmentModal: false }))
    await waitFor(() => expect(screen.queryByTestId('environment-modal')).toBeNull())
    press({ key: 'w', code: 'KeyW', ctrlKey: true })
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual(['b'])
  })

  it('Escape still closes the dialog — and only the dialog, not the Console behind it', async () => {
    mountShell()
    act(() => useUIStore.setState({ showConsolePanel: true, showEnvironmentModal: true }))
    await screen.findByTestId('environment-modal')
    await settle()

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(useUIStore.getState().showEnvironmentModal).toBe(false))
    expect(useUIStore.getState().showConsolePanel).toBe(true)
  })

  it('a dialog that closes itself on the key still owns that key (browser listener order)', async () => {
    // In Chromium the dialog's Escape handler (a document capture listener)
    // closes it, the browser runs microtasks before the next listener, and
    // React has removed the dialog by the time the window's bubble listeners
    // run. Emulated here: the dialog's marker is gone before the bubble phase.
    mountShell()
    act(() => useUIStore.setState({ showConsolePanel: true, showEnvironmentModal: true }))
    await screen.findByTestId('environment-modal')
    await settle()
    const vanish = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      for (const el of Array.from(document.querySelectorAll('[aria-modal="true"]'))) {
        el.removeAttribute('aria-modal')
      }
    }
    document.addEventListener('keydown', vanish, true)
    try {
      press({ key: 'Escape', code: 'Escape' })
    } finally {
      document.removeEventListener('keydown', vanish, true)
    }
    expect(useUIStore.getState().showConsolePanel).toBe(true)
  })

  it('copy, paste, cut and select-all in a dialog field are left to the field', async () => {
    mountShell(
      <KeystoreDialog title="Create New Keystore" onClose={noop}>
        <input aria-label="keystore name" />
      </KeystoreDialog>,
    )
    const field = screen.getByLabelText('keystore name')
    field.focus()
    for (const key of ['c', 'v', 'x', 'a', 'z']) {
      const ev = press({ key, code: `Key${key.toUpperCase()}`, ctrlKey: true })
      expect(ev.defaultPrevented, `Ctrl+${key}`).toBe(false)
    }
    expect(document.activeElement).toBe(field)
  })

  it('Enter in a dialog form is the dialog’s: the delete confirm confirms', async () => {
    const onConfirm = vi.fn()
    mountShell(
      <DeleteConfirmDialog
        open
        itemName="Orders"
        itemType="folder"
        onConfirm={onConfirm}
        onCancel={noop}
      />,
    )
    // The dialog's own Enter handler sits on its body; the key starts inside it.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Enter' })
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(runActiveRequest).not.toHaveBeenCalled()
  })
})
