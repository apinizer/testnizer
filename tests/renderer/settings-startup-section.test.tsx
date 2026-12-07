/**
 * Issue #326 — Settings → On startup. The dialog loads the `startup` key with
 * the rest of the app settings and writes it back through the one Save path
 * (`settings:setAll`); there is no separate immediate write.
 */
// vitest compiles JSX with the classic runtime (React must be in scope), while
// tsc flags a JSX-only React import as unused (TS6133) — so no JSX here.
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('../../src/renderer/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

import SettingsModal from '../../src/renderer/components/modals/SettingsModal'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import { t } from '../../src/renderer/lib/i18n'
import type { Project } from '../../src/renderer/types'

const PROJECTS: Project[] = [
  { id: 'p1', workspace_id: 'ws1', name: 'orders', display_name: 'Orders API' } as Project,
  { id: 'p2', workspace_id: 'ws1', name: 'billing', display_name: '' } as Project,
]

let setAll: ReturnType<typeof vi.fn>

function setup(stored: Record<string, unknown>, projects: Project[] = PROJECTS): void {
  setAll = vi.fn(async () => ({ success: true }))
  ;(window as unknown as { api: Record<string, unknown> }).api = {
    settings: {
      getAll: vi.fn(async () => ({ success: true, data: stored })),
      setAll,
      set: vi.fn(async () => ({ success: true })),
      get: vi.fn(async () => ({ success: true, data: undefined })),
    },
  }
  useWorkspaceStore.setState({ projects, activeProjectId: null })
  render(React.createElement(SettingsModal))
  act(() => useUIStore.setState({ showSettingsModal: true }))
}

const modeSelect = (): HTMLSelectElement =>
  screen.getByTestId('settings-startup-mode') as HTMLSelectElement
const projectSelect = (): HTMLSelectElement =>
  screen.getByTestId('settings-startup-project') as HTMLSelectElement

async function save(): Promise<Record<string, unknown>> {
  fireEvent.click(screen.getByRole('button', { name: t('settings.save') }))
  await waitFor(() => expect(setAll).toHaveBeenCalledTimes(1))
  return (setAll.mock.calls[0] as unknown[])[0] as Record<string, unknown>
}

beforeEach(() => {
  useUIStore.getState().setLocale('en')
  useUIStore.setState({ showSettingsModal: false })
})

afterEach(() => {
  cleanup()
  useWorkspaceStore.setState({ projects: [], activeProjectId: null })
})

describe('Settings → On startup (issue #326)', () => {
  it('defaults to "Open the last project", with the hint and no project picker', async () => {
    setup({})
    expect(modeSelect().value).toBe('last')
    expect(modeSelect()).toHaveAccessibleName(t('settings.startup.title'))
    expect(screen.queryByTestId('settings-startup-project')).toBeNull()
    expect(screen.getByTestId('settings-startup-hint')).toHaveTextContent(
      t('settings.startup.hint'),
    )
    expect(await save()).toMatchObject({ startup: { mode: 'last' } })
  })

  it('"a specific project" shows the picker, preselects the open project, and Save sends it', async () => {
    setup({})
    act(() => useWorkspaceStore.setState({ activeProjectId: 'p2' }))
    fireEvent.change(modeSelect(), { target: { value: 'project' } })

    const picker = projectSelect()
    expect(picker).toHaveAccessibleName(t('settings.startup.project'))
    expect(picker.value).toBe('p2')
    // display_name when set, else the name.
    expect(Array.from(picker.options).map((o) => o.textContent)).toEqual(['Orders API', 'billing'])

    fireEvent.change(picker, { target: { value: 'p1' } })
    const sent = await save()
    expect(sent.startup).toEqual({ mode: 'project', projectId: 'p1' })
  })

  it('loads the stored preference', async () => {
    setup({ startup: { mode: 'project', projectId: 'p2' } })
    await waitFor(() => expect(modeSelect().value).toBe('project'))
    expect(projectSelect().value).toBe('p2')
  })

  it('a stored project that is gone shows "Choose a project" instead of another project', async () => {
    setup({ startup: { mode: 'project', projectId: 'gone' } })
    await waitFor(() => expect(modeSelect().value).toBe('project'))
    const picker = projectSelect()
    expect(picker.value).toBe('')
    expect(picker.selectedOptions[0]).toHaveTextContent(t('settings.startup.chooseProject'))
  })

  it('with no projects the picker says so and Save keeps the mode without an id', async () => {
    setup({}, [])
    fireEvent.change(modeSelect(), { target: { value: 'project' } })
    const picker = projectSelect()
    expect(picker.options).toHaveLength(1)
    expect(picker.options[0]).toBeDisabled()
    expect(picker.options[0]).toHaveTextContent(t('settings.startup.noProjects'))
    expect((await save()).startup).toEqual({ mode: 'project' })
  })

  it('"Show the project list" is saved as home', async () => {
    setup({ startup: { mode: 'project', projectId: 'p1' } })
    await waitFor(() => expect(modeSelect().value).toBe('project'))
    fireEvent.change(modeSelect(), { target: { value: 'home' } })
    expect(screen.queryByTestId('settings-startup-project')).toBeNull()
    expect((await save()).startup).toEqual({ mode: 'home' })
  })
})
