/**
 * Issue #327 — with no app password, Testnizer must not show the Welcome
 * (start) screen on every launch.
 *
 * The 1.6.0 fix (issue #240) opened straight in only when the recorded
 * first-run choice (`auth.welcomeDone` in `<userData>/settings.json`) could be
 * read. A profile without it (upgraded from 1.5.x, `settings:reset`) or with a
 * settings.json electron-store cannot parse got the Welcome screen again on
 * every launch. Main now decides (`auth:launchState`): Welcome only on the
 * launch that created the database.
 *
 * Each case uses its own Electron + mkdtemp userData (login state is mutated).
 * After launch the app may land on Project Home or reopen the last project
 * (issue #326) — both are fine; the Welcome screen never is.
 */
import { test, expect, _electron as electron, type Page } from '@playwright/test'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { electronLaunchOptions, firstAppWindow } from '../../helpers/electron-env'
import { acceptEula, waitForApiBridge } from '../../helpers/ui/bootstrap'

const MAIN = path.resolve(__dirname, '../../../../out/main/index.js')

function mkUserData(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-auth-327-'))
}

const settingsFile = (dir: string): string => path.join(dir, 'settings.json')

async function coldStart(dir: string) {
  const app = await electron.launch(electronLaunchOptions(MAIN, dir))
  const win = await firstAppWindow(app)
  await win.waitForLoadState('domcontentloaded')
  await waitForApiBridge(win)
  return { app, win }
}

function inTheApp(win: Page) {
  return win
    .getByTestId('project-home')
    .or(win.getByTestId('workbench'))
    .or(win.getByTestId('nav-apis'))
    .first()
}

/** First launch of a new profile: EULA → Welcome → Continue Anonymous. */
async function firstRunAsGuest(dir: string): Promise<void> {
  const { app, win } = await coldStart(dir)
  try {
    await acceptEula(win)
    await win.getByTestId('login-continue-anonymous').click()
    await expect(inTheApp(win)).toBeVisible({ timeout: 20_000 })
    // The choice is recorded — so the cases below really remove something.
    await expect
      .poll(
        () => {
          try {
            const json = JSON.parse(fs.readFileSync(settingsFile(dir), 'utf-8'))
            return json?.auth?.welcomeDone === true
          } catch {
            return false
          }
        },
        { timeout: 10_000, message: 'auth.welcomeDone was not written to settings.json' },
      )
      .toBe(true)
  } finally {
    await app.close()
  }
}

async function expectOpensStraightIn(dir: string): Promise<void> {
  const { app, win } = await coldStart(dir)
  try {
    // The EULA consent lives in its own store; accepting is a no-op here.
    await acceptEula(win)
    // Wait for a settled screen (Welcome or the app) before judging which.
    await expect(win.getByTestId('login-continue-anonymous').or(inTheApp(win)).first()).toBeVisible(
      { timeout: 20_000 },
    )
    await expect(
      win.getByTestId('login-continue-anonymous'),
      'the Welcome screen came back on a password-less profile (issue #327)',
    ).toHaveCount(0)
    await expect(inTheApp(win)).toBeVisible()
    await expect(win.locator('input[type="password"]')).toHaveCount(0)
  } finally {
    await app.close()
  }
}

test.describe('Issue #327 — no app password opens straight in', () => {
  test('MST-327a profile without the recorded choice (1.5.x upgrade) opens straight in', async () => {
    const dir = mkUserData()
    try {
      await firstRunAsGuest(dir)

      // A 1.5.x profile: the database exists, settings.json has no `auth` key.
      const json = JSON.parse(fs.readFileSync(settingsFile(dir), 'utf-8')) as Record<
        string,
        unknown
      >
      delete json.auth
      fs.writeFileSync(settingsFile(dir), JSON.stringify(json, null, '\t'))

      await expectOpensStraightIn(dir)
    } finally {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('MST-327b unreadable settings.json still opens straight in', async () => {
    const dir = mkUserData()
    try {
      await firstRunAsGuest(dir)

      // electron-store cannot parse this, so every settings read and write fails.
      fs.writeFileSync(settingsFile(dir), '{ "auth": { "welcomeDone": tru')

      await expectOpensStraightIn(dir)
    } finally {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
