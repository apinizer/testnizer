/**
 * Issue #365 — Tests → right-click a suite → "Import endpoints from APIs…"
 * opens a picker that takes over the workspace. With a Tools tab in front the
 * tool stayed on top: only the picker's title strip showed above the XPath
 * Evaluator (the tester's screenshot), the endpoint list and the Add / Cancel
 * buttons were under the tool, and the tab strip was gone — no way out but
 * another sidebar page.
 *
 * Tool tabs live in a persistent layer drawn over the workbench content; it
 * now steps aside while the picker is open. Checked with real geometry: the
 * picker's Cancel and search field are the elements under the pointer, Cancel
 * closes the picker, and the same tool comes back. Rows for a Tools tool, a
 * Security-page tool, a Runner tab and an HTTP request (the last two were
 * never covered; they must stay that way).
 *
 * Cleanup: tabs force-closed, the suite deleted through IPC.
 */
import { expect, type Locator, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import {
  closeAllTabs,
  dismissOverlays,
  ensureCanonicalProject,
  navigateSidebar,
  openHttpRequestTab,
} from '../helpers/ui/bootstrap'
import { getActiveProjectId } from '../helpers/ui/assert-ipc'
import { clickSuiteContextMenuItem, openSuiteContextMenu } from '../helpers/ui/suite-flow'
import { openTool } from '../helpers/ui/tools-flow'
import { pressModShortcut } from '../helpers/ui/keyboard'

type IpcResult<T> = { success: boolean; data?: T; error?: string }

const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)

/** The element under the pointer at the centre of `loc` is `loc` (or inside it). */
async function isUnderPointer(loc: Locator): Promise<boolean> {
  return loc.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return !!hit && el.contains(hit)
  })
}

async function createSuite(page: Page, projectId: string, name: string): Promise<string> {
  return page.evaluate(
    async ({ pid, n }) => {
      const w = window as unknown as Window & {
        api: { testSuite: { create: (p: unknown) => Promise<IpcResult<{ id: string }>> } }
      }
      const r = await w.api.testSuite.create({ project_id: pid, name: n, description: 'E2E #365' })
      if (!r.success || !r.data?.id) throw new Error(r.error ?? 'create suite failed')
      return r.data.id
    },
    { pid: projectId, n: name },
  )
}

async function deleteSuite(page: Page, id: string): Promise<void> {
  await page.evaluate(async (sid) => {
    const w = window as unknown as Window & {
      api: { testSuite: { delete: (id: string) => Promise<unknown> } }
    }
    await w.api.testSuite.delete(sid)
  }, id)
}

type Front = {
  name: string
  /** Puts this kind of tab in front. */
  open: (page: Page) => Promise<void>
  /** A tool tab: its layer must hide under the picker and come back after. */
  tool: boolean
}

const FRONTS: Front[] = [
  { name: 'Tools: XPath Evaluator', open: (p) => openTool(p, 'XPath Evaluator'), tool: true },
  { name: 'Security: JWT Debugger', open: (p) => openTool(p, 'JWT Debugger'), tool: true },
  {
    name: 'Runner tab',
    // On the Tests page "new tab" opens a Runner tab (issue #93).
    open: async (p) => {
      await navigateSidebar(p, 'tests')
      await pressModShortcut(p, 't')
    },
    tool: false,
  },
  {
    name: 'HTTP request',
    open: async (p) => {
      await navigateSidebar(p, 'apis')
      await openHttpRequestTab(p)
    },
    tool: false,
  },
]

uiTest.describe('Issue #365 — the Import-endpoints picker covers the workspace', () => {
  let suiteId = ''
  let suiteName = ''

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
    suiteName = `Picker365 ${uid()}`
    suiteId = await createSuite(window, await getActiveProjectId(window), suiteName)
  })

  uiTest.afterEach(async ({ window }) => {
    // optional: cleanup — the picker is still open only when an assertion above failed
    if (
      await window
        .getByTestId('add-endpoints-cancel')
        .isVisible()
        .catch(() => false)
    ) {
      await window
        .getByTestId('add-endpoints-cancel')
        .click()
        .catch(() => {})
    }
    await closeAllTabs(window).catch(() => {})
    if (suiteId) await deleteSuite(window, suiteId).catch(() => {})
    suiteId = ''
  })

  for (const front of FRONTS) {
    uiTest(`${front.name} in front: the picker is on top and Cancel works`, async ({ window }) => {
      await front.open(window)
      await expect(window.locator('[data-testid="endpoint-tab"][data-active="true"]')).toHaveCount(
        1,
      )
      if (front.tool) await expect(window.getByTestId('tool-tabs-layer')).toBeVisible()

      // Re-enter Tests so the panel reads the suite created over IPC.
      await navigateSidebar(window, 'apis')
      await navigateSidebar(window, 'tests')
      await expect(window.getByText(suiteName, { exact: true }).first()).toBeVisible({
        timeout: 10_000,
      })
      await openSuiteContextMenu(window, suiteName)
      await clickSuiteContextMenuItem(window, /Import endpoints from APIs/i)

      const picker = window.getByTestId('add-endpoints-view')
      await expect(picker).toBeVisible({ timeout: 8_000 })
      await expect(picker).toContainText(suiteName)
      // Nothing is drawn over it: the tool layer is hidden, and the picker's
      // own controls are what the pointer lands on.
      await expect(window.getByTestId('tool-tabs-layer')).toBeHidden()
      const cancel = window.getByTestId('add-endpoints-cancel')
      await expect(cancel).toBeVisible()
      expect(await isUnderPointer(cancel), 'Cancel is on top').toBe(true)
      expect(
        await isUnderPointer(picker.getByPlaceholder(/Search endpoints/i)),
        'the search field is on top',
      ).toBe(true)

      await cancel.click()
      await expect(picker).toBeHidden({ timeout: 5_000 })
      // The tab that was in front is back, a tool with its layer.
      await expect(window.locator('[data-testid="endpoint-tab"][data-active="true"]')).toHaveCount(
        1,
      )
      if (front.tool) await expect(window.getByTestId('tool-tabs-layer')).toBeVisible()
    })
  }
})
