/**
 * Issue #327 — with no app password, the Welcome screen came back on every
 * launch whenever the recorded first-run choice (`auth.welcomeDone`, issue
 * #240) was missing: a profile from before 1.6.0, `settings:reset`, or a
 * `settings.json` electron-store cannot parse (then every read and write of
 * the flag fails, so Continue Anonymous can never record it).
 *
 * Main now owns the decision (`auth:launchState`): the Welcome screen only on
 * the launch that created the database, and only until the choice is recorded.
 * The flag is written here through the real `settings:set` handler, so the
 * key the renderer writes is the key main reads.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setupHandlerHarness, makeElectronMock, createTestDb } from './helpers'
import { WELCOME_DONE_KEY } from '../../../src/shared/auth-launch'

const harness = setupHandlerHarness()
vi.mock('electron', () => makeElectronMock())

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

const storeState = vi.hoisted(() => ({
  values: {} as Record<string, unknown>,
  /** electron-store throws from its constructor on an unparseable settings.json. */
  unreadable: false,
}))
class FakeStore {
  constructor() {
    if (storeState.unreadable) {
      throw new SyntaxError('Unexpected token } in JSON at position 1')
    }
  }
  get store(): Record<string, unknown> {
    return storeState.values
  }
  get(key: string): unknown {
    return storeState.values[key]
  }
  set(key: string, value: unknown): void {
    storeState.values[key] = value
  }
  delete(key: string): void {
    delete storeState.values[key]
  }
  clear(): void {
    storeState.values = {}
  }
}
vi.mock('electron-store', () => ({ default: FakeStore }))

type LaunchState = { success: boolean; data?: { hasPassword: boolean; showWelcome: boolean } }
type AuthHandlerModule = typeof import('../../../src/main/ipc/auth.handler')

let auth: AuthHandlerModule

beforeEach(async () => {
  harness.reset()
  testDb = createTestDb()
  storeState.values = {}
  storeState.unreadable = false
  // Fresh modules: settings.handler caches its store, and a launch fact set by
  // one case must not leak into the next.
  vi.resetModules()
  auth = await import('../../../src/main/ipc/auth.handler')
  const settings = await import('../../../src/main/ipc/settings.handler')
  auth.registerAuthHandlers()
  settings.registerSettingsHandlers()
})

async function launchState(): Promise<LaunchState> {
  return (await harness.invoke('auth:launchState')) as LaunchState
}

async function recordFirstRunChoice(): Promise<void> {
  const res = (await harness.invoke('settings:set', WELCOME_DONE_KEY, true)) as {
    success: boolean
  }
  expect(res.success).toBe(true)
}

describe('auth:launchState (issue #327)', () => {
  it('existing database, no password, no recorded choice (1.5.x profile): opens straight in', async () => {
    auth.setDbCreatedThisLaunch(false)
    const res = await launchState()
    expect(res).toEqual({ success: true, data: { hasPassword: false, showWelcome: false } })
  })

  it('database created by this launch, no recorded choice: Welcome', async () => {
    auth.setDbCreatedThisLaunch(true)
    const res = await launchState()
    expect(res).toEqual({ success: true, data: { hasPassword: false, showWelcome: true } })
  })

  it('database created by this launch, choice recorded (renderer reload after Continue Anonymous): opens straight in', async () => {
    auth.setDbCreatedThisLaunch(true)
    await recordFirstRunChoice()
    const res = await launchState()
    expect(res).toEqual({ success: true, data: { hasPassword: false, showWelcome: false } })
  })

  it('password set: the login gate, never the Welcome screen', async () => {
    auth.setDbCreatedThisLaunch(true)
    const set = (await harness.invoke('auth:setPassword', { password: 'longpass1' })) as {
      success: boolean
    }
    expect(set.success).toBe(true)
    const res = await launchState()
    expect(res).toEqual({ success: true, data: { hasPassword: true, showWelcome: false } })
  })

  it('unreadable settings store + existing database: answers without throwing, opens straight in', async () => {
    storeState.unreadable = true
    auth.setDbCreatedThisLaunch(false)
    // The renderer cannot record the choice either — the store is unreadable.
    const write = (await harness.invoke('settings:set', WELCOME_DONE_KEY, true)) as {
      success: boolean
    }
    expect(write.success).toBe(false)
    const res = await launchState()
    expect(res).toEqual({ success: true, data: { hasPassword: false, showWelcome: false } })
  })

  it('unreadable settings store + database created by this launch: still answers (Welcome)', async () => {
    storeState.unreadable = true
    auth.setDbCreatedThisLaunch(true)
    const res = await launchState()
    expect(res).toEqual({ success: true, data: { hasPassword: false, showWelcome: true } })
  })

  it('settings:reset wipes the recorded choice; an existing database still opens straight in', async () => {
    auth.setDbCreatedThisLaunch(false)
    await recordFirstRunChoice()
    await harness.invoke('settings:reset')
    expect(storeState.values[WELCOME_DONE_KEY]).toBeUndefined()
    const res = await launchState()
    expect(res.data?.showWelcome).toBe(false)
  })

  it('launch fact never set (unknown launch): opens straight in', async () => {
    const res = await launchState()
    expect(res.data?.showWelcome).toBe(false)
  })
})
