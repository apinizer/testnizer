/**
 * Issue #332 — editing the URL in the URL bar cleared the Description of every
 * query parameter in the Params tab: each keystroke rebuilt the rows from the
 * URL and dropped the descriptions, and a Cmd+S then stored them empty.
 *
 * The issue's repro through the UI: a new HTTP request with `…/users?page=1`;
 * Params tab → type "page number" in the `page` row's Description; click the
 * URL bar and turn `page=1` into `page=12` with a keystroke; the row shows 12
 * and still has its description. Cmd+S (Save dialog → the spec's folder),
 * close the tab, reopen the request from the APIs tree: value 12, description
 * kept.
 *
 * Cleanup: the saved request and its folder are deleted over IPC; tabs closed.
 */
import { expect, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import {
  closeAllTabs,
  dismissOverlays,
  ensureCanonicalProject,
  navigateSidebar,
  openHttpRequestTab,
} from '../helpers/ui/bootstrap'
import { clickRequestTab, fillUrl } from '../helpers/ui/request-flow'
import {
  createFolder,
  getActiveProjectId,
  getSavedRequest,
  listSavedRequestsByProject,
} from '../helpers/ui/assert-ipc'
import { pressModShortcut } from '../helpers/ui/keyboard'
import { treeClearSearch, treeOpenNode } from '../helpers/ui/tree'
import { localHttpBin } from '../helpers/test-servers'

const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)
const DESCRIPTION = 'page number'

const activeTab = (page: Page) => page.locator('[data-testid="endpoint-tab"][data-active="true"]')

/** The first query-param row of the Params tab on screen. */
const pageRow = (page: Page) => page.getByTestId('kv-row-0').filter({ visible: true })

async function expectPageRow(page: Page, value: string): Promise<void> {
  const row = pageRow(page)
  await expect(row.getByTestId('kv-key')).toHaveValue('page')
  await expect(row.getByTestId('kv-value').locator('input')).toHaveValue(value)
  await expect(row.getByTestId('kv-description')).toHaveValue(DESCRIPTION)
}

uiTest.describe('Issue #332 — editing the URL keeps the Params descriptions', () => {
  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
  })

  uiTest(
    'type a description, change page=1 → page=12 in the URL bar, save, reopen',
    async ({ window }) => {
      const stamp = uid()
      const folderName = `Params332 ${stamp}`
      const requestName = `Users page ${stamp}`
      const base = `${localHttpBin()}/users`
      const projectId = await getActiveProjectId(window)
      const folderId = await createFolder(window, projectId, folderName)

      try {
        await openHttpRequestTab(window)
        await fillUrl(window, `${base}?page=1`)
        await clickRequestTab(window, 'params')
        await expect(pageRow(window).getByTestId('kv-key')).toHaveValue('page')
        await pageRow(window).getByTestId('kv-description').fill(DESCRIPTION)
        await expectPageRow(window, '1')

        // The edit the issue makes: click the URL bar, type one more digit.
        const url = window.getByTestId('url-input')
        await url.click()
        await url.press('End')
        await url.pressSequentially('2')
        await expect(url).toHaveValue(`${base}?page=12`)
        await expectPageRow(window, '12')

        // Cmd+S on a new request opens the Save dialog.
        await pressModShortcut(window, 's')
        const modal = window.getByTestId('endpoint-save-modal')
        await expect(modal).toBeVisible({ timeout: 8_000 })
        await modal.locator('input').first().fill(requestName)
        await modal
          .locator(`[data-testid="save-folder-row"][data-folder-name="${folderName}"]`)
          .click()
        await modal.getByRole('button', { name: /Save|Update/i }).click()
        await expect(modal).toBeHidden({ timeout: 20_000 })
        await expect(activeTab(window)).toHaveAttribute('data-dirty', 'false', { timeout: 10_000 })
        await expectPageRow(window, '12')

        // Stored: the row carries the description next to the new value.
        const saved = (
          (await listSavedRequestsByProject(window, projectId)) as Array<{
            id: string
            name: string
          }>
        ).find((r) => r.name === requestName)
        expect(saved, `saved request ${requestName}`).toBeTruthy()
        const row = (await getSavedRequest(window, saved!.id)) as { url: string; params: string }
        expect(row.url).toBe(`${base}?page=12`)
        expect(JSON.parse(row.params)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ key: 'page', value: '12', description: DESCRIPTION }),
          ]),
        )

        // Close, reopen from the tree.
        await closeAllTabs(window)
        await treeOpenNode(window, requestName)
        await expect(window.getByTestId('url-input')).toHaveValue(`${base}?page=12`, {
          timeout: 15_000,
        })
        await clickRequestTab(window, 'params')
        await expectPageRow(window, '12')
        await expect(activeTab(window)).toHaveAttribute('data-dirty', 'false')
      } finally {
        await treeClearSearch(window).catch(() => {})
        await closeAllTabs(window).catch(() => {})
        const ids = (
          (await listSavedRequestsByProject(window, projectId).catch(() => [])) as Array<{
            id: string
            name: string
          }>
        )
          .filter((r) => r.name === requestName)
          .map((r) => r.id)
        await window
          .evaluate(
            async ({ list, fid }) => {
              const api = (
                window as unknown as {
                  api: {
                    savedRequest: { delete: (id: string) => Promise<unknown> }
                    folder: { delete: (id: string) => Promise<unknown> }
                  }
                }
              ).api
              for (const id of list) await api.savedRequest.delete(id)
              await api.folder.delete(fid)
            },
            { list: ids, fid: folderId },
          )
          .catch(() => {})
      }
    },
  )
})
