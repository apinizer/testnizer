/**
 * Issue #327 — which screen a launch opens on. Main decides (`auth:launchState`
 * in `src/main/ipc/auth.handler.ts`); the renderer only follows the answer.
 *
 * With no app password, the Welcome (start) screen shows only on the launch
 * that created the database and only until the first-run choice is recorded.
 * Every later launch opens straight into the app, even when the recorded
 * choice is gone (a profile from before issue #240, `settings:reset`, or a
 * `settings.json` electron-store cannot read). With a password the login gate
 * shows, as before.
 */

/**
 * electron-store key (issue #240): the first-run choice (Continue Anonymous /
 * set a password) was made or the password was turned off. Written by the
 * renderer through `settings:set`, read by main. Not localStorage: that is
 * per-origin renderer state and the dev / prod origins differ.
 */
export const WELCOME_DONE_KEY = 'auth.welcomeDone'

/** `auth:launchState` payload. */
export interface AuthLaunchState {
  hasPassword: boolean
  /** Show the Welcome screen instead of opening straight in (never with a password). */
  showWelcome: boolean
}

export function shouldShowWelcome(facts: {
  hasPassword: boolean
  welcomeDone: boolean
  dbCreatedThisLaunch: boolean
}): boolean {
  return !facts.hasPassword && !facts.welcomeDone && facts.dbCreatedThisLaunch
}
