/**
 * Issue #363 — the command palette's "Close current tab" closed a dirty tab
 * without asking, while the tab's ×, Cmd/Ctrl+W and File → Close Tab asked
 * (the last two with a native confirm). Every one of them now goes through one
 * helper and opens the same Unsaved-changes dialog: Cancel keeps the tab and
 * its edits, Discard closes it, and no native dialog is raised.
 *
 * Issue #364 — clicking the same History row again reloaded its open tab from
 * the history entry: the edited URL and the newer response were replaced by the
 * row's, and the dirty dot stayed on. A row whose tab is open now only brings
 * that tab to the front, like the APIs tree — from the tab itself and from
 * another tab.
 *
 * Flow #364: send `/get?m=<marker>` (200) → History row; reopen it from
 * History; edit the URL to `/status/201` and Send (201, tab dirty); click the
 * same row again → same tab, edited URL, 201, dot on; open another tab, click
 * the row → back on that tab, unchanged.
 *
 * Cleanup: the History filter is cleared, tabs are force-closed.
 */
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import {
  closeAllTabs,
  commandPaletteInput,
  dismissOverlays,
  ensureCanonicalProject,
  navigateSidebar,
  openCommandPalette,
  openHttpRequestTab,
} from '../helpers/ui/bootstrap'
import {
  clickSend,
  fillUrl,
  sendAndWaitResponse,
  waitForResponseStatus,
} from '../helpers/ui/request-flow'
import { localHttpBin } from '../helpers/test-servers'

const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)

const tabs = (page: Page) => page.getByTestId('endpoint-tab')
const activeTab = (page: Page) => page.locator('[data-testid="endpoint-tab"][data-active="true"]')
const dialog = (page: Page) => page.getByTestId('unsaved-changes-dialog')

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

/** Click File → Close Tab in the real application menu, as a user would. */
async function clickFileMenuCloseTab(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ Menu }) => {
    const file = Menu.getApplicationMenu()?.items.find((m) => m.label === 'File')
    const item = file?.submenu?.items.find((i) => /^Close Tab\t/.test(i.label))
    if (!item) throw new Error('File menu has no Close Tab item')
    item.click()
  })
}

/** A fresh HTTP tab with an unsaved edit (dirty dot on). */
async function openDirtyTab(page: Page, url: string): Promise<void> {
  await openHttpRequestTab(page)
  await fillUrl(page, url)
  await expect(activeTab(page).getByTestId('tab-dirty')).toHaveCount(1, { timeout: 8_000 })
}

uiTest.describe('Issue #363 — every "close this tab" surface asks before dropping edits', () => {
  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
  })

  uiTest.afterEach(async ({ window }) => {
    await dismissOverlays(window).catch(() => {})
    await closeAllTabs(window).catch(() => {})
  })

  uiTest(
    'palette "Close current tab" and File → Close Tab open the unsaved-changes dialog',
    async ({ app, window }) => {
      const nativeDialogs: string[] = []
      const onDialog = async (d: { message(): string; dismiss(): Promise<void> }) => {
        nativeDialogs.push(d.message())
        await d.dismiss()
      }
      window.on('dialog', onDialog)
      try {
        const url = `http://127.0.0.1:9/palette-363/${uid()}`
        await openDirtyTab(window, url)
        const count = await tabs(window).count()

        // Palette → the dialog, not a silent close. Cancel keeps the edit.
        await runPaletteAction(window, 'Close current tab')
        await expect(dialog(window)).toBeVisible({ timeout: 5_000 })
        await expect(dialog(window)).toHaveAttribute('data-scope', 'tab')
        await expect(tabs(window)).toHaveCount(count)
        await window.getByTestId('unsaved-cancel-btn').click()
        await expect(dialog(window)).toHaveCount(0)
        await expect(tabs(window)).toHaveCount(count)
        await expect(window.getByTestId('url-input')).toHaveValue(url)
        await expect(activeTab(window).getByTestId('tab-dirty')).toHaveCount(1)

        // File → Close Tab → the same dialog (it used to be a native confirm).
        await clickFileMenuCloseTab(app)
        await expect(dialog(window)).toBeVisible({ timeout: 5_000 })
        await window.getByTestId('unsaved-cancel-btn').click()
        await expect(dialog(window)).toHaveCount(0)
        await expect(tabs(window)).toHaveCount(count)

        // Palette → Discard closes the tab.
        await runPaletteAction(window, 'Close current tab')
        await expect(dialog(window)).toBeVisible({ timeout: 5_000 })
        await window.getByTestId('unsaved-discard-btn').click()
        await expect(tabs(window)).toHaveCount(count - 1, { timeout: 5_000 })

        expect(nativeDialogs).toEqual([])
      } finally {
        window.off('dialog', onDialog)
      }
    },
  )

  uiTest('palette "Close current tab" closes a clean tab without asking', async ({ window }) => {
    await openHttpRequestTab(window)
    const count = await tabs(window).count()
    await expect(activeTab(window).getByTestId('tab-dirty')).toHaveCount(0)

    await runPaletteAction(window, 'Close current tab')

    await expect(tabs(window)).toHaveCount(count - 1, { timeout: 5_000 })
    await expect(dialog(window)).toHaveCount(0)
  })
})

uiTest.describe('Issue #364 — a History row whose tab is open only brings it forward', () => {
  const filter = (page: Page) => page.getByPlaceholder('Filter history...')
  const historyRow = (page: Page) => page.getByTestId('history-entry')

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
  })

  uiTest.afterEach(async ({ window }) => {
    await navigateSidebar(window, 'history').catch(() => {})
    await filter(window)
      .fill('')
      .catch(() => {})
    await closeAllTabs(window).catch(() => {})
  })

  /** History → filter on `marker` → click its (only) row. */
  async function clickRow(page: Page, marker: string): Promise<void> {
    await navigateSidebar(page, 'history')
    await filter(page).fill(marker)
    await expect(historyRow(page)).toHaveCount(1, { timeout: 15_000 })
    await historyRow(page).first().click()
    await expect(page.getByTestId('url-input')).toBeVisible({ timeout: 10_000 })
  }

  uiTest('second click keeps the edits, the newer response and the dot', async ({ window }) => {
    const marker = `hist364-${uid()}`
    const rowUrl = `${localHttpBin()}/get?m=${marker}`
    const editedUrl = `${localHttpBin()}/status/201?e=edited364-${uid()}`

    // A History row to reopen.
    await openHttpRequestTab(window)
    await fillUrl(window, rowUrl)
    await sendAndWaitResponse(window)
    await closeAllTabs(window)

    // First click opens it from the row.
    await clickRow(window, marker)
    await expect(window.getByTestId('url-input')).toHaveValue(rowUrl)
    expect(await waitForResponseStatus(window)).toBe(200)
    const count = await tabs(window).count()

    // The user works in it: a different URL, sent → 201, dot on.
    await fillUrl(window, editedUrl)
    await clickSend(window)
    await expect(window.getByTestId('response-status')).toContainText('201', { timeout: 30_000 })
    await expect(activeTab(window).getByTestId('tab-dirty')).toHaveCount(1)
    const historyTabName = await activeTab(window).getAttribute('data-tab-name')
    expect(historyTabName).toBeTruthy()

    // Same row again, from the tab itself: nothing is reloaded.
    await clickRow(window, marker)
    await expect(tabs(window)).toHaveCount(count)
    await expect(activeTab(window)).toHaveAttribute('data-tab-name', historyTabName ?? '')
    await expect(window.getByTestId('url-input')).toHaveValue(editedUrl)
    await expect(window.getByTestId('response-status')).toContainText('201')
    await expect(activeTab(window).getByTestId('tab-dirty')).toHaveCount(1)

    // From another tab: the row brings its tab back, still as the user left it.
    await openHttpRequestTab(window)
    await expect(tabs(window)).toHaveCount(count + 1)
    await clickRow(window, marker)
    await expect(tabs(window)).toHaveCount(count + 1)
    await expect(activeTab(window)).toHaveAttribute('data-tab-name', historyTabName ?? '')
    await expect(window.getByTestId('url-input')).toHaveValue(editedUrl)
    await expect(window.getByTestId('response-status')).toContainText('201')
    await expect(activeTab(window).getByTestId('tab-dirty')).toHaveCount(1)
  })
})
