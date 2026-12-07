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
 * Cases 2–4 write the preference through `window.api.settings.set` (the same
 * electron-store key Settings → Save writes). The second test drives the real
 * dialog: App settings → On startup → "Open a specific project" + a project →
 * Save → relaunch → that project (not the last one); then "Show the project
 * list" → Save → relaunch → Project Home.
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
  createAndOpenProject,
  E2E_PROJECT_NAME,
  waitForApiBridge,
} from '../../helpers/ui/bootstrap'
import { pressModShortcut } from '../../helpers/ui/keyboard'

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

async function readSetting(page: Page, key: string): Promise<unknown> {
  return page.evaluate(async (k) => {
    const w = window as unknown as Window & {
      api: { settings: { get: (k: string) => Promise<{ success: boolean; data?: unknown }> } }
    }
    return (await w.api.settings.get(k)).data
  }, key)
}

const readLastSession = (page: Page): Promise<unknown> => readSetting(page, 'lastSession')

/** One temp profile; `relaunch` quits the running app and starts it again on the same profile. */
function profileSession(prefix: string) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  let app: ElectronApplication | undefined
  return {
    userDataDir,
    async launchFirst(): Promise<Page> {
      const launched = await launchApp(userDataDir)
      app = launched.app
      return launched.window
    },
    async relaunch(): Promise<Page> {
      if (app) await app.close()
      app = undefined
      await new Promise((r) => setTimeout(r, 800)) // let the OS release the profile
      const launched = await launchApp(userDataDir)
      app = launched.app
      await passGates(launched.window)
      return launched.window
    },
    async dispose(): Promise<void> {
      if (app) await app.close().catch(() => {})
      app = undefined
      if (fs.existsSync(userDataDir)) fs.rmSync(userDataDir, { recursive: true, force: true })
    },
  }
}

/** App settings (Mod+,) → On startup → mode (+ project) → Save. */
async function chooseStartupInSettings(
  page: Page,
  mode: 'last' | 'project' | 'home',
  projectLabel?: string,
): Promise<void> {
  await pressModShortcut(page, ',')
  const modal = page.getByTestId('settings-modal')
  await expect(modal).toBeVisible({ timeout: 8_000 })
  await modal.getByTestId('settings-startup-mode').selectOption(mode)
  if (projectLabel !== undefined) {
    await modal.getByTestId('settings-startup-project').selectOption({ label: projectLabel })
  }
  await modal.getByRole('button', { name: /^Save$|^Kaydet$/i }).click()
  await expect(modal).toBeHidden({ timeout: 8_000 })
}

const projectTab = (page: Page, id: string) =>
  page.locator(`[data-testid="header-project-tab"][data-project-id="${id}"]`)

test.describe('Tur1 — startup project (issue #326)', () => {
  test('relaunch reopens the last project; home and a missing default show the list', async () => {
    test.setTimeout(240_000)
    if (!fs.existsSync(mainPath)) {
      throw new Error(`Build artifact not found: ${mainPath}. Run "npm run build" first.`)
    }
    const session = profileSession('testnizer-startup-326-')
    const relaunch = session.relaunch
    try {
      // ── First launch: open a project (created from Project Home) ────────
      const firstWin = await session.launchFirst()
      await bootstrapWorkbench(firstWin)
      const activeTab = firstWin.locator('[data-testid="header-project-tab"][data-active="true"]')
      await expect(activeTab).toHaveAttribute('title', E2E_PROJECT_NAME)
      const projectId = await activeTab.getAttribute('data-project-id')
      expect(projectId).toBeTruthy()
      // The session is written fire-and-forget: wait for it before quitting.
      await expect
        .poll(() => readLastSession(firstWin), { timeout: 10_000 })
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
      await session.dispose()
    }
  })

  test('Settings → On startup: a chosen project, then the project list, survive a relaunch', async () => {
    test.setTimeout(240_000)
    if (!fs.existsSync(mainPath)) {
      throw new Error(`Build artifact not found: ${mainPath}. Run "npm run build" first.`)
    }
    const SECOND = 'Startup Second Project'
    const session = profileSession('testnizer-startup-326-ui-')
    try {
      // ── Two projects; the second is the last one open ────────────────────
      const first = await session.launchFirst()
      await bootstrapWorkbench(first)
      const firstTab = first.locator('[data-testid="header-project-tab"][data-active="true"]')
      await expect(firstTab).toHaveAttribute('title', E2E_PROJECT_NAME)
      const firstId = await firstTab.getAttribute('data-project-id')
      expect(firstId).toBeTruthy()
      await createAndOpenProject(first, SECOND)
      const secondTab = first.locator('[data-testid="header-project-tab"][data-active="true"]')
      await expect(secondTab).toHaveAttribute('title', SECOND)
      const secondId = await secondTab.getAttribute('data-project-id')
      expect(secondId).toBeTruthy()
      expect(secondId).not.toBe(firstId)
      // Under the default (`last`) the relaunch would come back on SECOND —
      // that is what makes the chosen project below observable.
      await expect
        .poll(() => readLastSession(first), { timeout: 10_000 })
        .toMatchObject({ activeProjectId: secondId })

      // ── Settings → "Open a specific project" → the FIRST project → Save ──
      await chooseStartupInSettings(first, 'project', E2E_PROJECT_NAME)
      await expect
        .poll(() => readSetting(first, 'startup'), { timeout: 5_000 })
        .toEqual({ mode: 'project', projectId: firstId })

      let win = await session.relaunch()
      await expect(win.getByTestId('workbench')).toBeVisible()
      await expect(projectTab(win, firstId!)).toHaveAttribute('data-active', 'true', {
        timeout: 15_000,
      })
      await expect(projectTab(win, secondId!)).toHaveCount(0)
      await expect(win.getByTestId('project-home')).toHaveCount(0)

      // The dialog reads the stored choice back.
      await pressModShortcut(win, ',')
      const modal = win.getByTestId('settings-modal')
      await expect(modal).toBeVisible({ timeout: 8_000 })
      await expect(modal.getByTestId('settings-startup-mode')).toHaveValue('project')
      await expect(modal.getByTestId('settings-startup-project')).toHaveValue(firstId!)
      await modal.getByRole('button', { name: /^Cancel$|^İptal$/i }).click()
      await expect(modal).toBeHidden({ timeout: 8_000 })

      // ── Settings → "Show the project list" → Save ────────────────────────
      await chooseStartupInSettings(win, 'home')
      await expect
        .poll(() => readSetting(win, 'startup'), { timeout: 5_000 })
        .toEqual({ mode: 'home' })

      win = await session.relaunch()
      await expect(win.getByTestId('project-home')).toBeVisible()
      await expect(win.getByTestId('workbench')).toHaveCount(0)
    } finally {
      await session.dispose()
    }
  })
})
