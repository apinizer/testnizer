/**
 * Issue #331 — Cmd/Ctrl+K → "Save endpoint" on an open Test Suite item opened
 * the Save Endpoint dialog: Save created a copy in the APIs tree, the tab's
 * dirty dot cleared and the suite item kept its old URL. The palette action
 * (shown with the ⌘S / Ctrl+S hint) now takes the chord's own decision: a saved
 * suite item is written in place. File → Save in the native menu carries the
 * same chord label and opened the project Save dialog instead; it now takes the
 * same decision.
 *
 * Flow (once per surface): create a suite with one item, change the item's URL,
 * save → no dialog, dirty dot cleared, the project's APIs request count
 * unchanged, the suite item row stores the new URL, and reopening the item
 * from the Tests panel shows it. File → Save is clicked in the real
 * application menu from the main process (menu → `menu:save` → renderer).
 *
 * Cleanup: the suite is deleted over IPC in `finally`, tabs are force-closed.
 */
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import {
  closeAllTabs,
  commandPaletteInput,
  dismissOverlays,
  ensureCanonicalProject,
  expectNoErrorBoundary,
  navigateSidebar,
  openCommandPalette,
} from '../helpers/ui/bootstrap'
import { addSuiteItem, createTestSuite, navigateToTestsPanel } from '../helpers/ui/suite-flow'
import { fillUrl } from '../helpers/ui/request-flow'
import {
  findSuiteIdByName,
  getActiveProjectId,
  listEndpointsByProject,
  listSuiteItems,
} from '../helpers/ui/assert-ipc'
import { deleteTestSuiteIpc } from '../helpers/ui/db-flow'

const SHOTS = 'test-results/screens'
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`

const activeTab = (page: Page) => page.locator('[data-testid="endpoint-tab"][data-active="true"]')

/** Run a palette action by its label (Enter would run whatever ranks first). */
async function runPaletteAction(page: Page, label: string): Promise<void> {
  await openCommandPalette(page)
  await commandPaletteInput(page).fill(label)
  await page
    .getByTestId('command-palette')
    .locator('[cmdk-item]')
    .filter({ hasText: new RegExp(`^${label}`) })
    .first()
    .click()
  await expect(page.getByTestId('command-palette')).toBeHidden({ timeout: 5_000 })
}

/** Click File → Save in the real application menu, as a user would. */
async function clickFileMenuSave(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ Menu }) => {
    const file = Menu.getApplicationMenu()?.items.find((m) => m.label === 'File')
    const save = file?.submenu?.items.find((i) => /^Save\t/.test(i.label))
    if (!save) throw new Error('File menu has no Save item')
    save.click()
  })
}

/**
 * Edit a fresh suite item's URL, save it with `save`, and check it was written
 * in place: no dialog, dirty dot cleared, no APIs copy, the row and the
 * reopened editor show the new URL.
 */
async function savesSuiteItemInPlace(
  window: Page,
  shot: string,
  save: () => Promise<void>,
): Promise<void> {
  const suiteName = `PaletteSave ${uid()}`
  const newUrl = `http://127.0.0.1:9/palette-331/${uid()}`
  let suiteId: string | null = null

  try {
    const projectId = await getActiveProjectId(window)
    const apisBefore = (await listEndpointsByProject(window, projectId)).length

    await createTestSuite(window, suiteName)
    suiteId = await findSuiteIdByName(window, projectId, suiteName)
    await addSuiteItem(window, suiteName)
    const items = (await listSuiteItems(window, suiteId)) as Array<{
      id: string
      url: string | null
    }>
    expect(items).toHaveLength(1)
    const itemId = items[0].id
    expect(items[0].url).not.toBe(newUrl)

    await fillUrl(window, newUrl)
    await expect(activeTab(window)).toHaveAttribute('data-dirty', 'true', { timeout: 10_000 })

    await save()

    // The bug opened a Save dialog (the palette: Save Endpoint, which then
    // saved a copy into the APIs tree; File → Save: the project Save dialog).
    await expect(activeTab(window)).toHaveAttribute('data-dirty', 'false', { timeout: 10_000 })
    await expect(window.getByTestId('endpoint-save-modal')).toHaveCount(0)
    await expect(window.getByTestId('save-modal')).toHaveCount(0)
    await window.screenshot({ path: `${SHOTS}/${shot}.png` })

    // Written to the suite item row, nothing new in the APIs tree.
    await expect
      .poll(
        async () =>
          (
            (await listSuiteItems(window, suiteId as string)) as Array<{
              id: string
              url: string | null
            }>
          ).find((i) => i.id === itemId)?.url,
        { timeout: 10_000 },
      )
      .toBe(newUrl)
    expect((await listEndpointsByProject(window, projectId)).length).toBe(apisBefore)

    // Reopen the item from the Tests panel: the editor shows the saved URL.
    await closeAllTabs(window)
    await navigateToTestsPanel(window)
    await window.getByTestId('left-panel').locator('input[placeholder="Search..."]').fill(suiteName)
    const row = window.locator(`[data-testid="suite-item-row"][data-item-id="${itemId}"]`)
    await expect(row).toBeVisible({ timeout: 10_000 })
    await row.click()
    await expect(window.getByTestId('url-input')).toHaveValue(newUrl, { timeout: 15_000 })
    await expect(activeTab(window)).toHaveAttribute('data-dirty', 'false')
    await expectNoErrorBoundary(window)
  } finally {
    await closeAllTabs(window).catch(() => {})
    await window
      .getByTestId('left-panel')
      .locator('input[placeholder="Search..."]')
      .fill('')
      .catch(() => {})
    if (suiteId) await deleteTestSuiteIpc(window, suiteId).catch(() => {})
  }
}

uiTest.describe('"Save" surfaces on a Test Suite item [issue #331]', () => {
  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await closeAllTabs(window)
    await navigateSidebar(window, 'tests')
  })

  uiTest(
    'palette "Save endpoint" saves the suite item in place — no dialog, no APIs copy',
    async ({ window }) => {
      await savesSuiteItemInPlace(window, '80-palette-save-suite-item', () =>
        runPaletteAction(window, 'Save endpoint'),
      )
    },
  )

  uiTest(
    'File → Save saves the suite item in place — no dialog, no APIs copy',
    async ({ app, window }) => {
      await savesSuiteItemInPlace(window, '80-file-menu-save-suite-item', () =>
        clickFileMenuSave(app),
      )
    },
  )
})
