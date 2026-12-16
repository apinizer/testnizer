/**
 * Issues #362 and #366 — an open dialog owns the keyboard, and the toasts
 * above it are clickable without closing it.
 *
 * #362: with Environments (or Settings, New Project, the Import wizard, the
 * Save dialog, the command palette) open, Cmd/Ctrl+W closed the request tab
 * BEHIND the dialog, Cmd/Ctrl+T opened one, Mod+Alt+Arrow switched tabs and
 * Cmd/Ctrl+P left the project. The native File menu (main → `menu:*`) did the
 * same. Here every one of those runs with a dialog open, through the real
 * keyboard and the real main-process menu broadcast, and the tab strip behind
 * the dialog must not move. Escape still closes the dialog, and afterwards the
 * same chord works again.
 *
 * #366: Environments → Import → an invalid JSON file → the error toast → its
 * ✕. A modal turns pointer events off on <body>, so the click went through
 * the toast to the dialog's overlay and closed the dialog; the toast stayed.
 * Checked with real geometry: the ✕ is the element under the pointer, the
 * click closes the toast and the dialog stays. A click on the overlay itself
 * still closes the dialog.
 *
 * The native open dialog is patched in main (as specs 46/82/92 do).
 * Cleanup: dialogs closed, the temp file removed, tabs force-closed.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import {
  closeAllTabs,
  dismissOverlays,
  ensureCanonicalProject,
  fillCommandPalette,
  navigateSidebar,
  openCommandPalette,
  openHttpRequestTab,
} from '../helpers/ui/bootstrap'
import { modKey, pressModShortcut } from '../helpers/ui/keyboard'
import { openEnvModal } from '../helpers/ui/env'

const tabs = (page: Page): Locator => page.getByTestId('endpoint-tab')

/** Position of the active tab in the strip (two fresh tabs share a name). */
async function activeTabIndex(page: Page): Promise<number> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="endpoint-tab"]')).findIndex(
      (el) => el.getAttribute('data-active') === 'true',
    ),
  )
}

/** The element the user's pointer lands on at the centre of `loc` is `loc` (or inside it). */
async function isUnderPointer(loc: Locator): Promise<boolean> {
  return loc.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return !!hit && el.contains(hit)
  })
}

/** What main does on a File-menu click: `broadcastMenuEvent(channel)`. */
async function sendMenuCommand(app: ElectronApplication, channel: string): Promise<void> {
  await app.evaluate(({ BrowserWindow }, ch) => {
    const w = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    w?.webContents.send(ch)
  }, channel)
}

/** Make main's next open dialog return `file`; returns the restore. */
async function pickWithDialog(
  app: ElectronApplication,
  file: string,
): Promise<() => Promise<void>> {
  await app.evaluate(({ dialog }, p) => {
    const d = dialog as unknown as Record<string, unknown>
    if (!d.__orig366) d.__orig366 = d.showOpenDialog
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
  }, file)
  return async () => {
    await app.evaluate(({ dialog }) => {
      const d = dialog as unknown as Record<string, unknown>
      if (d.__orig366) {
        d.showOpenDialog = d.__orig366
        delete d.__orig366
      }
    })
  }
}

type DialogCase = { name: string; testId: string; open: (page: Page) => Promise<void> }

const DIALOGS: DialogCase[] = [
  { name: 'Environments', testId: 'environment-modal', open: openEnvModal },
  { name: 'Settings', testId: 'settings-modal', open: (p) => pressModShortcut(p, ',') },
  { name: 'Import wizard', testId: 'import-modal', open: (p) => pressModShortcut(p, 'o') },
  // An unsaved request: Mod+S opens the request Save dialog.
  {
    name: 'Save request dialog',
    testId: 'endpoint-save-modal',
    open: (p) => pressModShortcut(p, 's'),
  },
  {
    name: 'New Project',
    testId: 'new-project-modal',
    open: async (p) => {
      await openCommandPalette(p)
      await fillCommandPalette(p, 'New project')
      await p
        .getByTestId('command-palette')
        .getByRole('option', { name: /New project/i })
        .first()
        .click()
    },
  },
  { name: 'Command palette', testId: 'command-palette', open: openCommandPalette },
]

// Every chord that acts on the tab strip or the project, as the user types it.
const CHORDS = [
  `${modKey()}+KeyW`,
  `Alt+${modKey()}+KeyW`,
  `${modKey()}+KeyT`,
  `Alt+${modKey()}+ArrowRight`,
  `Alt+${modKey()}+ArrowLeft`,
  `${modKey()}+KeyN`,
  `${modKey()}+KeyP`,
]

const MENU_COMMANDS = ['menu:closeTab', 'menu:newTab']

uiTest.describe('Issue #362 — with a dialog open, shortcuts leave the workspace alone', () => {
  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
    await openHttpRequestTab(window)
    await openHttpRequestTab(window)
    await expect(tabs(window)).toHaveCount(2)
  })

  uiTest.afterEach(async ({ window }) => {
    await dismissOverlays(window)
    await closeAllTabs(window).catch(() => {})
  })

  for (const d of DIALOGS) {
    uiTest(
      `${d.name}: chords and File-menu commands do not touch the tabs behind it`,
      async ({ app, window }) => {
        const active = await activeTabIndex(window)
        expect(active).toBeGreaterThanOrEqual(0)

        await d.open(window)
        const dialog = window.getByTestId(d.testId)
        await expect(dialog).toBeVisible({ timeout: 8_000 })

        for (const chord of CHORDS) {
          await window.keyboard.press(chord)
          await expect(dialog, `${d.name}: ${chord} keeps the dialog`).toBeVisible()
          await expect(tabs(window), `${d.name}: ${chord} leaves the tab strip alone`).toHaveCount(
            2,
          )
          expect(await activeTabIndex(window), `${d.name}: ${chord} keeps the active tab`).toBe(
            active,
          )
        }
        for (const channel of MENU_COMMANDS) {
          await sendMenuCommand(app, channel)
          await expect(dialog, `${d.name}: ${channel} keeps the dialog`).toBeVisible()
          await expect(
            tabs(window),
            `${d.name}: ${channel} leaves the tab strip alone`,
          ).toHaveCount(2)
        }
        // Still in the project: Mod+P did not go to the Project Hub behind the dialog.
        await expect(window.getByTestId('project-home')).toHaveCount(0)

        // The dialog's own key: Escape closes it.
        await window.keyboard.press('Escape')
        await expect(dialog).toBeHidden({ timeout: 5_000 })

        // With the dialog gone the chord works again.
        await window.keyboard.press(`${modKey()}+KeyW`)
        await expect(tabs(window)).toHaveCount(1)
      },
    )
  }

  uiTest('the command palette still closes on its own Mod+K', async ({ window }) => {
    await openCommandPalette(window)
    await window.keyboard.press(`${modKey()}+KeyK`)
    await expect(window.getByTestId('command-palette')).toBeHidden({ timeout: 5_000 })
    await expect(tabs(window)).toHaveCount(2)
  })

  uiTest('select-all and typing in a dialog field stay in the field', async ({ window }) => {
    // The clipboard is shared across workers (helpers/ui/clipboard.ts), so the
    // field's own chord is checked with select-all: it must select the
    // field's text, not be swallowed by a workspace shortcut.
    await openEnvModal(window)
    await window.getByTestId('env-new').click()
    const input = window.getByPlaceholder('Environment name')
    await input.fill('abc')
    await window.keyboard.press(`${modKey()}+KeyA`)
    await window.keyboard.type('xyz')
    await expect(input).toHaveValue('xyz')
    await expect(input).toBeFocused()
    await expect(tabs(window)).toHaveCount(2)
  })
})

uiTest.describe('Issue #366 — a toast above a dialog takes its own clicks', () => {
  let dir = ''

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-366-')))
  })

  uiTest.afterEach(async ({ window }) => {
    await window.emulateMedia({ reducedMotion: null })
    await dismissOverlays(window)
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  uiTest(
    "Environments → Import → invalid JSON → the toast's ✕ closes the toast, not Environments",
    async ({ app, window }) => {
      const file = path.join(dir, 'broken-environment.json')
      fs.writeFileSync(file, '{ this is not json')
      // The toast slides in from below. A hidden e2e window on Linux (xvfb)
      // renders no frames, so the slide never finishes and half the toast
      // stays below the viewport, out of the pointer's reach. Reduced motion
      // (sonner turns its transitions off) puts it where a user sees it.
      await window.emulateMedia({ reducedMotion: 'reduce' })

      await openEnvModal(window)
      const modal = window.getByTestId('environment-modal')
      const restore = await pickWithDialog(app, file)
      try {
        await window.getByTestId('env-import').click()
      } finally {
        await restore()
      }

      const toast = window
        .locator('[data-sonner-toast][data-type="error"]')
        .filter({ hasText: /Unrecognised file/ })
      await expect(toast).toBeVisible({ timeout: 10_000 })

      // Real hit-testing: the toast is the element under the pointer, not the
      // dialog's overlay behind it (the bug: it inherited pointer-events none).
      await toast.hover()
      const close = toast.locator('[data-close-button]')
      await expect(close).toBeVisible()
      expect(await isUnderPointer(close), 'the ✕ receives the click').toBe(true)
      expect(await isUnderPointer(toast.locator('[data-title]')), 'the text too').toBe(true)

      // A click on the text does not close the dialog either.
      await toast.locator('[data-title]').click()
      await expect(modal).toBeVisible()

      await close.click()
      await expect(toast).toHaveCount(0, { timeout: 5_000 })
      await expect(modal).toBeVisible()

      // What must keep working: a click on the overlay, outside the dialog, closes it.
      const box = await modal.boundingBox()
      expect(box).not.toBeNull()
      if (box) await window.mouse.click(Math.max(2, box.x - 20), box.y + box.height / 2)
      await expect(modal).toBeHidden({ timeout: 5_000 })
    },
  )
})
