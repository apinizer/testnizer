/**
 * Issue #334 — a variable in the active environment AND in Globals: after a
 * pre-request `pm.globals.set` of the same name, Send resolved it to the
 * global value while Run (and the URL Preview) used the environment value. The
 * same request passed in a run and failed when sent by hand.
 *
 * The issue's repro through the UI, against the local echo's `/get`:
 *   1. a new environment, active, with `<myVar> = from-env`;
 *   2. a request in a folder, `…/get?v={{<myVar>}}`, pre-request
 *      `pm.globals.set('<myVar>', 'from-global')`, post-response test
 *      "env value is used" expecting `args.v` = from-env; Cmd+S;
 *   3. Send → echoed `"v": "from-env"`, Test Results 1/1, the URL Preview
 *      shows v=from-env;
 *   4. right-click the folder → Run → Start run → 1 passed, the row lists the
 *      URL with v=from-env and "✓ env value is used".
 * The variable name is unique per run.
 *
 * Cleanup: the global the script wrote, the environment (through the modal,
 * so the store follows), the previously active environment re-activated, the
 * request and its folder, the tabs.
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
import {
  clickRequestTab,
  clickSend,
  expectTestResults,
  fillUrl,
  waitForResponseStatus,
} from '../helpers/ui/request-flow'
import {
  createFolder,
  getActiveProjectId,
  listEnvVariables,
  listEnvironmentsByProject,
  listGlobalVariablesByProject,
  listSavedRequestsByProject,
} from '../helpers/ui/assert-ipc'
import {
  addVariable,
  closeEnvModal,
  createEnvironment,
  openEnvModal,
  selectEnvironmentInModal,
  setActiveEnvironment,
  switchEnvironment,
} from '../helpers/ui/env'
import { pressModShortcut } from '../helpers/ui/keyboard'
import { fillMonaco } from '../helpers/ui/monaco'
import { clickContextMenuItem } from '../helpers/ui/context-menu'
import { treeClearSearch, treeScrollToRow } from '../helpers/ui/tree'
import {
  readRunnerTabSummary,
  startRunnerTabRun,
  waitRunnerConfigReady,
  waitRunnerTabComplete,
} from '../helpers/ui/runner-flow'
import { localHttpBin } from '../helpers/test-servers'

const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)
const TEST_NAME = 'env value is used'

type EnvRow = { id: string; name: string; is_active: number }

const activeTab = (page: Page) => page.locator('[data-testid="endpoint-tab"][data-active="true"]')

/** Scripts → Pre-request / Post-response, typed into the editor. */
async function setScript(page: Page, which: 'pre' | 'post', code: string): Promise<void> {
  await clickRequestTab(page, 'scripts')
  await page.getByTestId(`scripts-${which}`).click()
  await fillMonaco(page, `scripts-${which}-editor`, code)
}

/** The Pretty response body as the user reads it (Monaco renders spaces as NBSP). */
async function responseBodyText(page: Page): Promise<string> {
  const text = await page
    .getByTestId('res-body-content')
    .locator('.view-lines')
    .first()
    .innerText()
    .catch(() => '')
  return text.replace(/\u00a0/g, ' ')
}

/** Delete an environment through the modal (store and DB stay in step). */
async function deleteEnvViaUi(page: Page, name: string): Promise<void> {
  await openEnvModal(page)
  await selectEnvironmentInModal(page, name)
  await page.getByTestId('env-delete').click()
  await page.getByTestId('delete-confirm-btn').click()
  await expect(
    page.getByTestId('environment-modal').getByRole('button', { name, exact: true }),
  ).toHaveCount(0, { timeout: 8_000 })
  await closeEnvModal(page)
}

uiTest.describe(
  'Issue #334 — the environment value beats pm.globals.set, on Send as in Run',
  () => {
    uiTest.beforeEach(async ({ window }) => {
      await dismissOverlays(window)
      await ensureCanonicalProject(window)
      await navigateSidebar(window, 'apis')
      await closeAllTabs(window)
    })

    uiTest('Send and folder Run both send v=from-env and pass the test', async ({ window }) => {
      const stamp = uid()
      const key = `myVar${stamp}`
      const envName = `Prec334 env ${stamp}`
      const folderName = `Prec334 ${stamp}`
      const requestName = `Env beats global ${stamp}`
      const echo = localHttpBin()
      const PRE = `pm.globals.set('${key}', 'from-global');`
      // One line: typed `{` + Enter makes Monaco move the auto-closed `})` down a line.
      const POST = `pm.test('${TEST_NAME}', () => { pm.expect(pm.response.json().args.v).to.eql('from-env') })`
      const projectId = await getActiveProjectId(window)
      const previouslyActive = (
        (await listEnvironmentsByProject(window, projectId)) as EnvRow[]
      ).find((e) => e.is_active === 1)?.name
      const folderId = await createFolder(window, projectId, folderName)
      let envCreated = false

      try {
        // 1. The active environment with myVar = from-env.
        await openEnvModal(window)
        await createEnvironment(window, envName)
        envCreated = true
        await addVariable(window, { key, initialValue: 'from-env', currentValue: 'from-env' })
        await setActiveEnvironment(window)
        const envId = ((await listEnvironmentsByProject(window, projectId)) as EnvRow[]).find(
          (e) => e.name === envName,
        )!.id
        await expect
          .poll(
            async () =>
              (
                (await listEnvVariables(window, envId)) as Array<{ key: string; value: string }>
              ).find((v) => v.key === key)?.value,
          )
          .toBe('from-env')
        await closeEnvModal(window)
        await expect(window.getByTestId('footer-env')).toContainText(envName)

        // 2. The request, its scripts, saved into the folder with Cmd+S.
        await openHttpRequestTab(window)
        await fillUrl(window, `${echo}/get?v={{${key}}}`)
        await setScript(window, 'pre', PRE)
        await setScript(window, 'post', POST)
        await window.getByTestId('url-input').click({ force: true })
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
        const saved = (
          (await listSavedRequestsByProject(window, projectId)) as Array<{
            name: string
            pre_script: string
            post_script: string
          }>
        ).find((r) => r.name === requestName)
        expect(saved?.pre_script).toBe(PRE)
        expect(saved?.post_script).toBe(POST)

        // 3. Send: the echoed value, the test, the URL Preview.
        await clickSend(window)
        expect(await waitForResponseStatus(window)).toBe(200)
        await window.getByTestId('res-tab-body').click()
        await expect
          .poll(() => responseBodyText(window), { timeout: 15_000 })
          .toContain('"v": "from-env"')
        expect(await responseBodyText(window)).not.toContain('from-global')
        await expectTestResults(window, { passed: 1, total: 1 })
        await expect(window.getByText(TEST_NAME).first()).toBeVisible()
        const preview = window.getByText('URL PREVIEW', { exact: true }).locator('..')
        await expect(preview).toContainText(`${echo}/get?v=from-env`)
        await expect(preview).not.toContainText('from-global')
        // The script did write the global: both values exist, the environment wins.
        await expect
          .poll(
            async () =>
              (
                (await listGlobalVariablesByProject(window, projectId)) as Array<{
                  key: string
                  value: string
                }>
              ).find((g) => g.key === key)?.value,
          )
          .toBe('from-global')

        // 4. Right-click the folder → Run → Start run.
        await closeAllTabs(window)
        const folderRow = await treeScrollToRow(window, folderName)
        await folderRow.click({ button: 'right' })
        await clickContextMenuItem(window, /^Run$/)
        await waitRunnerConfigReady(window, requestName)
        await startRunnerTabRun(window)
        await waitRunnerTabComplete(window)
        expect(await readRunnerTabSummary(window)).toEqual({ passed: 1, failed: 0 })
        const result = window
          .getByTestId('runner-results-list')
          .getByTestId('runner-result-row')
          .filter({ hasText: requestName })
        await expect(result).toHaveCount(1)
        await expect(result).toContainText(`v=from-env`)
        await expect(result).toContainText(`✓${TEST_NAME}`)
        await expect(result).not.toContainText('from-global')
      } finally {
        await closeAllTabs(window).catch(() => {})
        await treeClearSearch(window).catch(() => {})
        const globals = (await listGlobalVariablesByProject(window, projectId).catch(
          () => [],
        )) as Array<{
          id: string
          key: string
        }>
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
            async ({ globalIds, requestIds, fid }) => {
              const api = (
                window as unknown as {
                  api: {
                    globalVariable: { delete: (id: string) => Promise<unknown> }
                    savedRequest: { delete: (id: string) => Promise<unknown> }
                    folder: { delete: (id: string) => Promise<unknown> }
                  }
                }
              ).api
              for (const id of globalIds) await api.globalVariable.delete(id)
              for (const id of requestIds) await api.savedRequest.delete(id)
              await api.folder.delete(fid)
            },
            {
              globalIds: globals.filter((g) => g.key === key).map((g) => g.id),
              requestIds: ids,
              fid: folderId,
            },
          )
          .catch(() => {})
        if (envCreated) await deleteEnvViaUi(window, envName).catch(() => {})
        if (previouslyActive) await switchEnvironment(window, previouslyActive).catch(() => {})
      }
    })
  },
)
