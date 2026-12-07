/**
 * Issue #326 — the last (or a chosen) project opens on launch; picking it from
 * the project list every time is no longer needed.
 *
 * `initialize()` reads two electron-store keys after the project list loads:
 * `startup` (the Settings preference, absent = reopen the last projects) and
 * `lastSession` (written by the store as projects are opened and closed). Each
 * test re-imports the store graph (`vi.resetModules`) — a fresh renderer load,
 * which is when the one-per-load restore runs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '../../src/renderer/types'

const toastMock = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn() }))
vi.mock('../../src/renderer/lib/toast', () => ({
  toast: { ...toastMock, info: vi.fn(), custom: vi.fn(), dismiss: vi.fn() },
}))

const PROJECTS: Project[] = ['p1', 'p2', 'p3'].map(
  (id) => ({ id, workspace_id: 'ws1', name: id, display_name: id.toUpperCase() }) as Project,
)

interface Bridge {
  stored: Record<string, unknown>
  /** Every `settings.set(key, value)` call, in order. */
  writes: Array<[string, unknown]>
  /** When set, `settings.get` waits for this before answering. */
  gate: Promise<void> | null
  getFails: boolean
  projectListCalls: number
}

let bridge: Bridge

function installBridge(stored: Record<string, unknown>): void {
  bridge = { stored, writes: [], gate: null, getFails: false, projectListCalls: 0 }
  const settings = {
    get: async (key: string) => {
      if (bridge.gate) await bridge.gate
      if (bridge.getFails) return { success: false, error: 'EACCES' }
      return { success: true, data: bridge.stored[key] }
    },
    set: async (key: string, value: unknown) => {
      bridge.writes.push([key, value])
      bridge.stored[key] = value
      return { success: true, data: true }
    },
  }
  const workspace = { list: async () => ({ success: true, data: [{ id: 'ws1', name: 'WS' }] }) }
  const project = {
    list: async () => {
      bridge.projectListCalls++
      return { success: true, data: PROJECTS }
    },
  }
  // Everything else the project switch touches (envs, folders…) answers empty.
  const permissive = new Proxy({}, { get: () => async () => ({ success: true, data: [] }) })
  ;(window as unknown as { api: unknown }).api = new Proxy(
    { settings, workspace, project } as Record<string, unknown>,
    { get: (target, key: string) => target[key] ?? permissive },
  )
}

async function freshStore() {
  const mod = await import('../../src/renderer/stores/workspace.store')
  return mod.useWorkspaceStore
}

function sessionWrites(): unknown[] {
  return bridge.writes.filter(([k]) => k === 'lastSession').map(([, v]) => v)
}

beforeEach(() => {
  localStorage.clear()
  vi.resetModules()
  toastMock.warning.mockClear()
})

describe('startup restore (issue #326)', () => {
  it('last mode (the default) reopens the open projects and the active one', async () => {
    installBridge({ lastSession: { openProjectIds: ['p1', 'p2'], activeProjectId: 'p2' } })
    const store = await freshStore()
    await store.getState().initialize()

    const s = store.getState()
    expect(s.initialized).toBe(true)
    expect(s.openProjectIds).toEqual(['p1', 'p2'])
    expect(s.activeProjectId).toBe('p2')
    expect(toastMock.warning).not.toHaveBeenCalled()
  })

  it('skips a project deleted since the last session and activates the first remaining one', async () => {
    installBridge({
      startup: { mode: 'last' },
      lastSession: { openProjectIds: ['gone', 'p3', 'p1'], activeProjectId: 'gone' },
    })
    const store = await freshStore()
    await store.getState().initialize()

    expect(store.getState().openProjectIds).toEqual(['p3', 'p1'])
    expect(store.getState().activeProjectId).toBe('p3')
  })

  it('no project left from the last session → the project list, no toast', async () => {
    installBridge({ lastSession: { openProjectIds: ['gone'], activeProjectId: 'gone' } })
    const store = await freshStore()
    await store.getState().initialize()

    expect(store.getState().activeProjectId).toBeNull()
    expect(store.getState().openProjectIds).toEqual([])
    expect(toastMock.warning).not.toHaveBeenCalled()
  })

  it('project mode opens the chosen project, not the last session', async () => {
    installBridge({
      startup: { mode: 'project', projectId: 'p3' },
      lastSession: { openProjectIds: ['p1', 'p2'], activeProjectId: 'p1' },
    })
    const store = await freshStore()
    await store.getState().initialize()

    expect(store.getState().openProjectIds).toEqual(['p3'])
    expect(store.getState().activeProjectId).toBe('p3')
  })

  it('a missing default project says so and stays on the project list', async () => {
    installBridge({
      startup: { mode: 'project', projectId: 'missing-id' },
      lastSession: { openProjectIds: ['p1'], activeProjectId: 'p1' },
    })
    const store = await freshStore()
    await store.getState().initialize()
    const { t } = await import('../../src/renderer/lib/i18n')

    expect(store.getState().activeProjectId).toBeNull()
    expect(store.getState().openProjectIds).toEqual([])
    await vi.waitFor(() =>
      expect(toastMock.warning).toHaveBeenCalledWith(
        t('toast.startupProjectMissing'),
        expect.anything(),
      ),
    )
  })

  it('home mode opens nothing', async () => {
    installBridge({
      startup: { mode: 'home' },
      lastSession: { openProjectIds: ['p1'], activeProjectId: 'p1' },
    })
    const store = await freshStore()
    await store.getState().initialize()

    expect(store.getState().initialized).toBe(true)
    expect(store.getState().activeProjectId).toBeNull()
    expect(store.getState().openProjectIds).toEqual([])
  })

  it('a failed settings read keeps the project list (the pre-#326 behaviour)', async () => {
    installBridge({ lastSession: { openProjectIds: ['p1'], activeProjectId: 'p1' } })
    bridge.getFails = true
    const store = await freshStore()
    await store.getState().initialize()

    expect(store.getState().initialized).toBe(true)
    expect(store.getState().activeProjectId).toBeNull()
  })

  it('concurrent initialize() calls run the load and the restore once', async () => {
    installBridge({ lastSession: { openProjectIds: ['p1'], activeProjectId: 'p1' } })
    const store = await freshStore()
    await Promise.all([store.getState().initialize(), store.getState().initialize()])

    expect(bridge.projectListCalls).toBe(1)
    expect(store.getState().openProjectIds).toEqual(['p1'])
  })
})

describe('session recording (issue #326)', () => {
  it('does not overwrite the stored session before the restore has run', async () => {
    const saved = { openProjectIds: ['p1', 'p2'], activeProjectId: 'p2' }
    installBridge({ lastSession: saved })
    let release!: () => void
    bridge.gate = new Promise<void>((r) => (release = r))
    const store = await freshStore()

    const init = store.getState().initialize()
    // State changes while the settings read is pending — the empty initial
    // state must not be written over the session about to be read.
    store.setState({ openProjectIds: [], activeProjectId: null })
    store.setState({ openProjectIds: [] })
    release()
    await init

    expect(sessionWrites()).toEqual([])
    expect(bridge.stored.lastSession).toEqual(saved)
    expect(store.getState().activeProjectId).toBe('p2')

    // After the restore, opening a project is recorded.
    await Promise.resolve(store.getState().setActiveProject('p3')).catch(() => {})
    expect(sessionWrites().at(-1)).toEqual({
      openProjectIds: ['p1', 'p2', 'p3'],
      activeProjectId: 'p3',
    })
  })

  it('Home keeps the last active project while its header tab stays open', async () => {
    installBridge({ lastSession: { openProjectIds: ['p1'], activeProjectId: 'p1' } })
    const store = await freshStore()
    await store.getState().initialize()

    await Promise.resolve(store.getState().setActiveProject('p2')).catch(() => {})
    store.getState().goHome()

    expect(store.getState().activeProjectId).toBeNull()
    expect(bridge.stored.lastSession).toEqual({
      openProjectIds: ['p1', 'p2'],
      activeProjectId: 'p2',
    })
  })

  // A restart: a fresh renderer load over the same electron-store values.
  async function relaunch() {
    vi.resetModules()
    const store = await freshStore()
    await store.getState().initialize()
    return store
  }

  // The project the startup restore opened is what is on screen, so it is the
  // last project even if the user never switches. Without this, moving from
  // "a specific project" to "the last project" reopened an older session.
  it.each([
    ['an older session', { openProjectIds: ['p1'], activeProjectId: 'p1' }],
    ['no session yet', undefined],
  ])(
    'the project opened by "project" mode is the last project after a switch to "last" (%s)',
    async (_, lastSession) => {
      installBridge({ startup: { mode: 'project', projectId: 'p3' }, lastSession })
      const first = await freshStore()
      await first.getState().initialize()
      expect(first.getState().activeProjectId).toBe('p3')

      // Settings → On startup → "Open the last project", without switching projects.
      bridge.stored.startup = { mode: 'last' }
      const next = await relaunch()

      expect(next.getState().openProjectIds).toEqual(['p3'])
      expect(next.getState().activeProjectId).toBe('p3')
    },
  )

  it('a restore that reopens the stored session as it was writes nothing', async () => {
    installBridge({ lastSession: { openProjectIds: ['p1', 'p2'], activeProjectId: 'p2' } })
    await relaunch()
    expect(sessionWrites()).toEqual([])
  })

  it.each([
    ['home mode', { startup: { mode: 'home' } }],
    ['a missing default project', { startup: { mode: 'project', projectId: 'missing-id' } }],
  ])('%s opens nothing and keeps the stored session', async (_, stored) => {
    const saved = { openProjectIds: ['p1'], activeProjectId: 'p1' }
    installBridge({ ...stored, lastSession: saved })
    await relaunch()
    expect(sessionWrites()).toEqual([])
    expect(bridge.stored.lastSession).toEqual(saved)
  })

  it('closing the last project header tab empties the session', async () => {
    installBridge({ lastSession: { openProjectIds: ['p1'], activeProjectId: 'p1' } })
    const store = await freshStore()
    await store.getState().initialize()

    expect(store.getState().closeProjectTab('p1')).toBe(true)

    expect(bridge.stored.lastSession).toEqual({ openProjectIds: [], activeProjectId: null })
  })
})
