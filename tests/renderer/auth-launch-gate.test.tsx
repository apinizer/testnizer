/**
 * Issue #240 — with no app password, every launch still showed the Welcome
 * screen and the user had to click "Continue Anonymous" again: `checkSession`
 * always left `isAuthenticated: false`, so `AppShell` rendered `LoginScreen`.
 *
 * Issue #327 — the fix for #240 trusted only the recorded first-run choice
 * (`auth.welcomeDone` in electron-store), so a profile without it (upgraded
 * from 1.5.x, `settings:reset`, an unreadable settings.json) still got the
 * Welcome screen on every launch. Main now decides (`auth:launchState`, see
 * tests/main/handlers/auth-launch-state.test.ts); the renderer follows it.
 *
 * Launch rules asserted here:
 *  - main says Welcome (database created by this launch) → Welcome screen;
 *  - no password and no Welcome → straight in, the same state "Continue
 *    Anonymous" sets (authenticated guest, `hasPasswordSet: false` — `AppShell`
 *    gives that full access and initializes projects), and the choice is
 *    recorded again;
 *  - password set → the password form;
 *  - the IPC fails → the start screen;
 *  - the flag is written by Continue Anonymous, set-password and disable.
 */
import * as React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import LoginScreen from '../../src/renderer/components/auth/LoginScreen'
import { useAuthStore, WELCOME_DONE_KEY } from '../../src/renderer/stores/auth.store'
;(globalThis as unknown as { React: typeof React }).React = React

const original = useAuthStore.getState()
let launch: { hasPassword: boolean; showWelcome: boolean } | 'error' | 'throw' = {
  hasPassword: false,
  showWelcome: true,
}
let stored: Record<string, unknown> = {}
const settingsSet = vi.fn(async (key: string, value: unknown) => {
  stored[key] = value
  return { success: true, data: true }
})

beforeEach(() => {
  launch = { hasPassword: false, showWelcome: true }
  stored = {}
  settingsSet.mockClear()
  ;(window as unknown as { api: unknown }).api = {
    auth: {
      launchState: vi.fn(async () => {
        if (launch === 'throw') throw new Error('ipc gone')
        return launch === 'error'
          ? { success: false, error: 'db closed' }
          : { success: true, data: launch }
      }),
      // LoginScreen asks on its own which form to show.
      hasPassword: vi.fn(async () => ({
        success: true,
        data: { hasPassword: typeof launch === 'object' && launch.hasPassword },
      })),
      setPassword: vi.fn(async () => ({
        success: true,
        data: { user: { id: 'u1' }, session: { token: 'tok' } },
      })),
      disablePassword: vi.fn(async () => ({ success: true })),
    },
    settings: {
      get: vi.fn(async (key: string) => ({ success: true, data: stored[key] })),
      set: settingsSet,
    },
  }
  useAuthStore.setState(original, true)
})

afterEach(() => {
  cleanup()
  useAuthStore.setState(original, true)
})

function expectGuestNoPassword(): void {
  const s = useAuthStore.getState()
  // The exact state "Continue Anonymous" produces → AppShell skips LoginScreen.
  expect(s.isAuthenticated).toBe(true)
  expect(s.isGuest).toBe(true)
  expect(s.hasPasswordSet).toBe(false)
  expect(s.isLoading).toBe(false)
  expect(s.user).toBeNull()
}

describe('launch gate', () => {
  it('uses the electron-store key auth.welcomeDone', () => {
    expect(WELCOME_DONE_KEY).toBe('auth.welcomeDone')
  })

  it('new profile (main says Welcome): stays on the start screen and shows Welcome', async () => {
    await useAuthStore.getState().checkSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect(settingsSet).not.toHaveBeenCalled()
    render(<LoginScreen />)
    expect(await screen.findByTestId('login-continue-anonymous')).toBeTruthy()
  })

  it('first-run choice made + no password: opens straight into the app', async () => {
    stored[WELCOME_DONE_KEY] = true
    launch = { hasPassword: false, showWelcome: false }
    await useAuthStore.getState().checkSession()
    expectGuestNoPassword()
  })

  it('issue #327: profile without the recorded choice (1.5.x upgrade): straight in, choice recorded', async () => {
    // Nothing in the settings store — the flag the renderer used to require.
    launch = { hasPassword: false, showWelcome: false }
    await useAuthStore.getState().checkSession()
    expectGuestNoPassword()
    expect(settingsSet).toHaveBeenCalledWith(WELCOME_DONE_KEY, true)
  })

  it('password set: the password form', async () => {
    launch = { hasPassword: true, showWelcome: false }
    await useAuthStore.getState().checkSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    render(<LoginScreen />)
    await screen.findByText(/Welcome Back/)
    expect(document.querySelector('input[type="password"]')).not.toBeNull()
  })

  it('cannot tell whether a password exists: falls back to the start screen', async () => {
    launch = 'error'
    await useAuthStore.getState().checkSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
  })

  it('the IPC throws: falls back to the start screen', async () => {
    launch = 'throw'
    await useAuthStore.getState().checkSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(false)
  })
})

describe('who records the first-run choice', () => {
  it('Continue Anonymous', () => {
    useAuthStore.getState().continueAsGuest()
    expect(settingsSet).toHaveBeenCalledWith(WELCOME_DONE_KEY, true)
  })

  it('setting a password', async () => {
    await useAuthStore.getState().setPassword('Secret123')
    expect(settingsSet).toHaveBeenCalledWith(WELCOME_DONE_KEY, true)
  })

  it('turning the password off — and the session continues password-less', async () => {
    useAuthStore.setState({
      user: { id: 'u1' } as never,
      isAuthenticated: true,
      isGuest: false,
      hasPasswordSet: true,
    })
    const res = await useAuthStore.getState().disablePassword('Secret123')
    expect(res.success).toBe(true)
    expect(settingsSet).toHaveBeenCalledWith(WELCOME_DONE_KEY, true)
    const s = useAuthStore.getState()
    expect(s.isAuthenticated).toBe(true)
    expect(s.isGuest).toBe(true)
    expect(s.hasPasswordSet).toBe(false)

    // …and the next launch goes straight in (main: no password, no Welcome).
    useAuthStore.setState({ isAuthenticated: false, isGuest: false })
    launch = { hasPassword: false, showWelcome: false }
    await useAuthStore.getState().checkSession()
    expect(useAuthStore.getState().isAuthenticated).toBe(true)
  })
})
