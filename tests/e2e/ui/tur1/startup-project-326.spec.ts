/**
 * Issue #326 — the last (or a chosen) project opens on launch.
 *
 * Own Electron on a temp profile, relaunched on the SAME userDataDir:
 *  1. open a project → quit → relaunch: the workbench is up with that project
 *     active, no Project Home click;
 *  2. `startup = {mode:'home'}` → relaunch: Project Home;
 *  3. `startup = {mode:'project', projectId:<missing>}` → relaunch: Project
 *     Home + the "default project could not be found" toast (the last session
 *     is NOT used as a fallback);
 *  4. `startup = {mode:'project', projectId:<id>}` → relaunch: that project.
 *
 * The preference is written through `window.api.settings.set` — the same
 * electron-store key Settings → Save writes; the dialog itself is covered by
 * `tests/renderer/settings-startup-section.test.tsx`.
 */
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { electronLaunchOptions, firstAppWindow } from '../../helpers/electron-env'
import {
  acceptEula,
  bootstrapWorkbench,
  E2E_PROJECT_NAME,
  waitForApiBridge,
} from '../../helpers/ui/bootstrap'

const mainPath = path.resolve(__dirname, '../../../../out/main/index.js')
const MISSING_TOAST = 'The default project could not be found. Choose a project to open.'

async function launchApp(userDataDir: string): Promise<{ app: ElectronApplication; window: Page }> {
  const app = await electron.launch(electronLaunchOptions(mainPath, userDataDir))
  const window = await firstAppWindow(app)
  await window.waitForLoadState('domcontentloaded')
  return { app, window }
}

/** EULA + first-run screen, then wait for Project Home or the workbench — never click a project. */
async function passGates(page: Page): Promise<void> {
  await waitForApiBridge(page)
  await acceptEula(page)
  const guest = page.getByTestId('login-continue-anonymous')
  const home = page.getByTestId('project-home')
  const workbench = page.getByTestId('workbench')
  await expect(guest.or(home).or(workbench).first()).toBeVisible({ timeout: 30_000 })
  // optional: the welcome screen only shows until the first-run choice is made; the wait below proves the app got past it either way
  if (await guest.isVisible().catch(() => false)) await guest.click()
  await expect(home.or(workbench).first()).toBeVisible({ timeout: 30_000 })
}

async function setStartup(page: Page, value: unknown): Promise<void> {
  const res = await page.evaluate(async (v) => {
    const w = window as unknown as Window & {
      api: { settings: { set: (k: string, v: unknown) => Promise<{ success: boolean }> } }
    }
    return w.api.settings.set('startup', v)
  }, value)
  expect(res.success).toBe(true)
}

async function readLastSession(page: Page): Promise<unknown> {
  return page.evaluate(async () => {
    const w = window as unknown as Window & {
      api: { settings: { get: (k: string) => Promise<{ success: boolean; data?: unknown }> } }
    }
    return (await w.api.settings.get('lastSession')).data
  })
}

test.describe('Tur1 — startup project (issue #326)', () => {
  test('relaunch reopens the last project; home and a missing default show the list', async () => {
    test.setTimeout(240_000)
    if (!fs.existsSync(mainPath)) {
      throw new Error(`Build artifact not found: ${mainPath}. Run "npm run build" first.`)
    }
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-startup-326-'))
    let app: ElectronApplication | undefined
    const relaunch = async (): Promise<Page> => {
      if (app) await app.close()
      app = undefined
      await new Promise((r) => setTimeout(r, 800)) // let the OS release the profile
      const launched = await launchApp(userDataDir)
      app = launched.app
      await passGates(launched.window)
      return launched.window
    }

    try {
      // ── First launch: open a project (created from Project Home) ────────
      const first = await launchApp(userDataDir)
      app = first.app
      await bootstrapWorkbench(first.window)
      const activeTab = first.window.locator(
        '[data-testid="header-project-tab"][data-active="true"]',
      )
      await expect(activeTab).toHaveAttribute('title', E2E_PROJECT_NAME)
      const projectId = await activeTab.getAttribute('data-project-id')
      expect(projectId).toBeTruthy()
      // The session is written fire-and-forget: wait for it before quitting.
      await expect
        .poll(() => readLastSession(first.window), { timeout: 10_000 })
        .toEqual({ openProjectIds: [projectId], activeProjectId: projectId })

      // ── 1. Default (`last`): the project is back without a click ────────
      let win = await relaunch()
      await expect(win.getByTestId('workbench')).toBeVisible()
      await expect(win.getByTestId('project-home')).toHaveCount(0)
      await expect(
        win.locator(`[data-testid="header-project-tab"][data-project-id="${projectId}"]`),
      ).toHaveAttribute('data-active', 'true', { timeout: 15_000 })
      await expect(win.getByTestId('nav-apis')).toBeVisible()

      // ── 2. `home`: the project list ──────────────────────────────────────
      await setStartup(win, { mode: 'home' })
      win = await relaunch()
      await expect(win.getByTestId('project-home')).toBeVisible()
      await expect(win.getByTestId('workbench')).toHaveCount(0)

      // ── 3. A missing default project: the list + a clear message ─────────
      await setStartup(win, { mode: 'project', projectId: 'missing-id' })
      win = await relaunch()
      await expect(win.getByText(MISSING_TOAST)).toBeVisible({ timeout: 15_000 })
      await expect(win.getByTestId('project-home')).toBeVisible()
      await expect(win.getByTestId('workbench')).toHaveCount(0)

      // ── 4. `project` with an existing id: that project opens ─────────────
      await setStartup(win, { mode: 'project', projectId })
      win = await relaunch()
      await expect(win.getByTestId('workbench')).toBeVisible()
      await expect(
        win.locator(`[data-testid="header-project-tab"][data-project-id="${projectId}"]`),
      ).toHaveAttribute('data-active', 'true', { timeout: 15_000 })
      await expect(win.getByText(MISSING_TOAST)).toHaveCount(0)
    } finally {
      if (app) await app.close().catch(() => {})
      if (fs.existsSync(userDataDir)) fs.rmSync(userDataDir, { recursive: true, force: true })
    }
  })
})
