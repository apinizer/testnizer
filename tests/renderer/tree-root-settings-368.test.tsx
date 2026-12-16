/**
 * Issue #368 — Settings on the APIs tree's PROJECT ROOT opened the folder
 * settings dialog with the root's tree id (`project-<id>`), which is not a
 * folder row. Save called `folder:update('project-<id>', …)`, main answered
 * `{ success: true }` for a row that does not exist, the dialog toasted
 * "Folder settings saved" and nothing was stored: requests set to Inherit went
 * out without the auth the user had just entered.
 *
 * Project-wide auth and scripts belong to Project settings. CONTRACT:
 *   - the root row's menu entry reads "Project settings" (`tree-project-settings`)
 *     and opens the Project settings dialog on its Authorization pane
 *     (`ui.store` `openProjectSettingsAt('authorization')`); it never mounts the
 *     folder dialog and never calls `folder:update`;
 *   - a real folder keeps "Settings" (`tree-folder-settings`) → the folder
 *     dialog, which still saves;
 *   - a folder-settings save whose row is gone (`{ success:false, notFound:true }`,
 *     the #269 marker) shows an error, never "saved", and the dialog stays open.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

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

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))
vi.mock('../../src/renderer/lib/toast', () => ({ toast: toastMock }))

const folderApi = vi.hoisted(() => ({
  list: vi.fn(async (): Promise<unknown> => ({ success: true, data: [] })),
  update: vi.fn(async (): Promise<unknown> => ({ success: true, data: {} })),
}))
vi.hoisted(() => {
  const g = globalThis as unknown as { window?: { api?: unknown } }
  const api = {
    folder: folderApi,
    endpoint: { get: () => Promise.resolve({ success: false, data: null }) },
  }
  if (!g.window) g.window = { api }
  else g.window.api = api
})

import TreeView from '../../src/renderer/components/sidebar/TreeView'
import FolderSettingsModal from '../../src/renderer/components/modals/FolderSettingsModal'
import ProjectDetailModal from '../../src/renderer/components/modals/ProjectDetailModal'
import { setLocale, t } from '../../src/renderer/lib/i18n'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import type { TreeNode } from '../../src/renderer/types'

const tree: TreeNode[] = [
  {
    id: 'project-proj-1',
    label: 'My API',
    type: 'module',
    children: [{ id: 'f1', label: 'Payments', type: 'folder', icon: 'folder', children: [] }],
  },
]

beforeEach(() => {
  setLocale('en')
  useUIStore.getState().setLocale('en')
  for (const fn of Object.values(toastMock)) fn.mockReset()
  folderApi.list.mockReset()
  folderApi.list.mockResolvedValue({ success: true, data: [] })
  folderApi.update.mockReset()
  folderApi.update.mockResolvedValue({ success: true, data: {} })
  ;(HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {}
  useTabsStore.setState({ tabs: [], activeTabId: null })
  useUIStore.setState({ showProjectDetailModal: false })
  useWorkspaceStore.setState({
    treeData: tree,
    openNodeIds: new Set(['project-proj-1']),
    searchQuery: '',
    activeProjectId: 'proj-1',
    activeNodeId: null,
    refreshTree: async () => {},
  })
})

afterEach(cleanup)

function rightClick(label: string): void {
  const row = screen.getByText(label).closest('[data-testid="tree-node"]')
  expect(row).not.toBeNull()
  fireEvent.contextMenu(row as Element, { clientX: 20, clientY: 20 })
}

function menuButton(label: string): HTMLElement {
  const menu = document.querySelector<HTMLElement>('[data-context-menu]')
  expect(menu).not.toBeNull()
  return within(menu as HTMLElement).getByRole('button', { name: label })
}

function menuLabels(): string[] {
  const menu = document.querySelector('[data-context-menu]')
  return Array.from(menu?.querySelectorAll('button') ?? []).map((b) => b.textContent?.trim() ?? '')
}

describe('APIs tree root → Project settings (issue #368)', () => {
  it('the root row offers "Project settings", which opens Project settings on Authorization', () => {
    render(<TreeView />)
    rightClick('My API')

    expect(menuLabels()).toContain('Project settings')
    expect(menuLabels()).not.toContain('Settings')
    const entry = menuButton('Project settings')
    expect(entry).toHaveAttribute('data-testid', 'tree-project-settings')
    fireEvent.click(entry)

    const ui = useUIStore.getState()
    expect(ui.showProjectDetailModal).toBe(true)
    expect(ui.projectSettingsFocus).toBe('authorization')
    // The folder dialog never mounts for the root, so nothing can reach folder:update.
    expect(screen.queryByRole('dialog', { name: t('folderSettings.title') })).toBeNull()
    expect(folderApi.update).not.toHaveBeenCalled()
  })

  it('a real folder keeps "Settings" → the folder dialog, which saves (keeps working)', async () => {
    folderApi.list.mockResolvedValue({
      success: true,
      data: [{ id: 'f1', name: 'Payments', auth: null, pre_script: null, post_script: null }],
    })
    render(<TreeView />)
    rightClick('Payments')

    expect(menuLabels()).toContain('Settings')
    expect(menuLabels()).not.toContain('Project settings')
    fireEvent.click(menuButton('Settings'))

    const save = await screen.findByRole('button', { name: 'Save' })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)

    await waitFor(() => expect(folderApi.update).toHaveBeenCalledTimes(1))
    expect(folderApi.update).toHaveBeenCalledWith('f1', {
      auth: null,
      pre_script: null,
      post_script: null,
    })
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Folder settings saved'))
    expect(useUIStore.getState().showProjectDetailModal).toBe(false)
  })
})

describe('Folder settings save on a row that is gone (issue #368, #269 marker)', () => {
  it('shows an error, never "saved", and keeps the dialog open', async () => {
    const onClose = vi.fn()
    const saveSettings = vi.fn(async () => ({
      success: false,
      error: 'Folder not found',
      notFound: true as const,
    }))
    render(
      <FolderSettingsModal
        open
        folderId="gone"
        folderName="Gone"
        onClose={onClose}
        loadRow={async () => ({ auth: null, pre_script: null, post_script: null })}
        saveSettings={saveSettings}
      />,
    )

    const save = await screen.findByRole('button', { name: 'Save' })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1))
    expect(toastMock.error).toHaveBeenCalledWith(t('folderSettings.notFound'))
    expect(t('folderSettings.notFound')).not.toBe('folderSettings.notFound')
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('says the same thing in Turkish', async () => {
    useUIStore.getState().setLocale('tr')
    render(
      <FolderSettingsModal
        open
        folderId="gone"
        folderName="Gone"
        onClose={() => {}}
        loadRow={async () => ({ auth: null, pre_script: null, post_script: null })}
        saveSettings={async () => ({ success: false, error: 'Folder not found', notFound: true })}
      />,
    )
    const save = await screen.findByRole('button', { name: t('common.save') })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1))
    const msg = toastMock.error.mock.calls[0][0] as string
    expect(msg).toBe('Bu klasör artık yok. Hiçbir şey kaydedilmedi.')
    useUIStore.getState().setLocale('en')
  })
})

describe('Project settings opened at a pane (issue #368)', () => {
  const PROJECT = {
    id: 'proj-1',
    workspace_id: 'w1',
    name: 'my-api',
    display_name: 'My API',
    type: 'http' as const,
    save_mode: 'local' as const,
    sort_order: 0,
    created_at: 1,
    updated_at: 1,
  }

  beforeEach(() => {
    const ok = (data: unknown) => ({ success: true, data })
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      folder: folderApi,
      settings: {
        get: vi.fn(async () => ok(undefined)),
        getAll: vi.fn(async () => ok({})),
        set: vi.fn(async () => ok(true)),
        setAll: vi.fn(async () => ok({})),
      },
      certificate: { list: vi.fn(async () => ok([])) },
    }
    useWorkspaceStore.setState({ projects: [PROJECT], activeProjectId: 'proj-1' } as never)
  })

  it('opens on Authorization when asked, and on Overview otherwise', async () => {
    useUIStore.getState().openProjectSettingsAt('authorization')
    const view = render(<ProjectDetailModal />)
    await waitFor(() =>
      expect(screen.getByTestId('project-detail-tab-authorization')).toHaveAttribute(
        'aria-current',
        'true',
      ),
    )
    expect(screen.getByTestId('project-detail-tab-overview')).not.toHaveAttribute('aria-current')
    // The request is used once: the next plain open starts on Overview.
    expect(useUIStore.getState().projectSettingsFocus).toBeNull()

    useUIStore.getState().setShowProjectDetailModal(false)
    view.rerender(<ProjectDetailModal />)
    useUIStore.getState().setShowProjectDetailModal(true)
    view.rerender(<ProjectDetailModal />)
    await waitFor(() =>
      expect(screen.getByTestId('project-detail-tab-overview')).toHaveAttribute(
        'aria-current',
        'true',
      ),
    )
  })
})
