/**
 * Issue #361 — "Run Again" on a run report re-runs THAT run.
 *
 * Before: Run Again ran whatever request list the runner tab held. A report
 * opened from All Runs sat on a tab whose list was the project's whole APIs
 * tree, so Run Again on a one-request suite's report sent every request in the
 * project, without asking. The same happened to a finished run whose tab the
 * sidebar's All Runs had re-armed (All Runs → Back → Run Again).
 *
 * The journey, against a local server that counts calls per path:
 *   - two APIs requests that are NOT in the suite (they must never be called);
 *   - a one-request suite run with Iterations = 2 and an iteration delay;
 *   - sidebar All Runs → Back → Run Again: the suite request only, same plan;
 *   - All Runs → open that run's report → Run Again: the suite request only,
 *     same plan (`runner_history.run_plan` of the replay equals the original's);
 *   - the suite deleted → the report's Run Again is disabled and says why.
 *
 * Cleanup: tabs force-closed; suite and the two saved requests deleted via IPC.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import {
  closeAllTabs,
  dismissOverlays,
  ensureCanonicalProject,
  navigateSidebar,
  openHttpRequestTab,
} from '../helpers/ui/bootstrap'
import { fillUrl, saveRequestToTree } from '../helpers/ui/request-flow'
import { getActiveProjectId, listSavedRequestsByProject } from '../helpers/ui/assert-ipc'
import { runSuiteFromContextMenu } from '../helpers/ui/suite-flow'
import {
  startRunnerTabRun,
  waitRunnerConfigReady,
  waitRunnerTabComplete,
} from '../helpers/ui/runner-flow'

const shot = (name: string): string =>
  process.env.TESTNIZER_SHOTS_DIR
    ? `${process.env.TESTNIZER_SHOTS_DIR}/${name}`
    : uiTest.info().outputPath(name)
const uid = (): string => String(Date.now()).slice(-8)

type IpcResult<T> = { success: boolean; data?: T; error?: string }
interface HistoryRow {
  id: string
  source_label: string | null
  total_endpoints: number
  iterations: number
  results_json: string | null
  run_plan?: string | null
}
type RunnerApi = {
  api: {
    runner: {
      history: (a: unknown) => Promise<IpcResult<{ rows: HistoryRow[]; total: number }>>
    }
    testSuite: {
      create: (p: unknown) => Promise<IpcResult<{ id: string }>>
      delete: (id: string) => Promise<unknown>
    }
    testSuiteItem: { create: (p: unknown) => Promise<IpcResult<{ id: string }>> }
    savedRequest: { delete: (id: string) => Promise<unknown> }
  }
}

/** Calls per path on the local server. */
const hits = new Map<string, number>()
let server: http.Server
let baseUrl = ''

const hitCount = (path: string): number => hits.get(path) ?? 0

async function runsOfSuite(
  page: Page,
  projectId: string,
  suiteName: string,
): Promise<HistoryRow[]> {
  return page.evaluate(
    async ({ pid, label }) => {
      const w = window as unknown as RunnerApi
      const res = await w.api.runner.history({ projectId: pid, tab: 'Functional', limit: 50 })
      return (res.data?.rows ?? []).filter((r) => r.source_label === label)
    },
    { pid: projectId, label: `Suite: ${suiteName}` },
  )
}

async function createSuiteWithItem(
  page: Page,
  projectId: string,
  suiteName: string,
  itemName: string,
  url: string,
): Promise<{ suiteId: string; itemId: string }> {
  return page.evaluate(
    async ({ pid, sn, inm, u }) => {
      const w = window as unknown as RunnerApi
      const s = await w.api.testSuite.create({ project_id: pid, name: sn, description: 'E2E #361' })
      if (!s.success || !s.data?.id) throw new Error(s.error ?? 'create suite failed')
      const it = await w.api.testSuiteItem.create({
        suite_id: s.data.id,
        name: inm,
        method: 'GET',
        url: u,
        protocol: 'http',
        assertions: JSON.stringify([]),
        request_schema: JSON.stringify({
          method: 'GET',
          url: u,
          headers: [],
          params: [],
          body: null,
          auth: { type: 'none' },
        }),
      })
      if (!it.success || !it.data?.id) throw new Error(it.error ?? 'create suite item failed')
      return { suiteId: s.data.id, itemId: it.data.id }
    },
    { pid: projectId, sn: suiteName, inm: itemName, u: url },
  )
}

async function openSidebarAllRuns(page: Page): Promise<void> {
  await navigateSidebar(page, 'tests')
  await page
    .getByTestId('left-panel')
    .getByRole('button', { name: /^(All Runs|Tüm Çalıştırmalar)$/ })
    .click()
}

/** Click Run Again and wait until the replay has written its history row. */
async function runAgainAndWait(
  page: Page,
  projectId: string,
  suiteName: string,
  runsBefore: number,
): Promise<HistoryRow> {
  const runAgain = page.getByTestId('runner-run-again')
  await expect(runAgain).toBeEnabled({ timeout: 10_000 })
  await runAgain.click()
  await expect
    .poll(async () => (await runsOfSuite(page, projectId, suiteName)).length, {
      timeout: 60_000,
      intervals: [500],
    })
    .toBe(runsBefore + 1)
  await waitRunnerTabComplete(page, 30_000)
  return (await runsOfSuite(page, projectId, suiteName))[0]
}

uiTest.describe('Issue #361 — Run Again re-runs the report on screen', () => {
  uiTest.beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname
      hits.set(path, hitCount(path) + 1)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  uiTest.afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
  })

  uiTest(
    'All Runs → Back and an All Runs report: Run Again sends the suite run only, with its settings; a deleted suite disables it',
    async ({ window }) => {
      const stamp = uid()
      const suiteName = `RunAgain361 ${stamp}`
      const apiNames = [`R361 api a ${stamp}`, `R361 api b ${stamp}`]
      const apiPaths = [`/r361/${stamp}/api-a`, `/r361/${stamp}/api-b`]
      const suitePath = `/r361/${stamp}/suite`
      const projectId = await getActiveProjectId(window)
      let suiteId: string | null = null

      try {
        // Two APIs requests in the project tree, outside the suite. The bug sent
        // the whole tree, so these are what must stay at zero calls.
        await navigateSidebar(window, 'apis')
        for (let i = 0; i < apiNames.length; i++) {
          await openHttpRequestTab(window)
          await fillUrl(window, `${baseUrl}${apiPaths[i]}`)
          await saveRequestToTree(window, apiNames[i])
        }

        const created = await createSuiteWithItem(
          window,
          projectId,
          suiteName,
          `R361 suite item ${stamp}`,
          `${baseUrl}${suitePath}`,
        )
        suiteId = created.suiteId

        // 1. The suite run itself: Iterations = 2, a 5 ms gap between iterations.
        await navigateSidebar(window, 'apis')
        await navigateSidebar(window, 'tests')
        await expect(window.getByText(suiteName, { exact: true }).first()).toBeVisible({
          timeout: 10_000,
        })
        await runSuiteFromContextMenu(window, suiteName)
        await waitRunnerConfigReady(window)
        await window.getByTestId('runner-iterations').fill('2')
        await window.getByTestId('runner-iterations').blur()
        await window.getByTestId('runner-iteration-delay').fill('5')
        await window.getByTestId('runner-iteration-delay').blur()
        await startRunnerTabRun(window)
        await waitRunnerTabComplete(window, 60_000)
        await expect.poll(() => runsOfSuite(window, projectId, suiteName)).toHaveLength(1)
        const original = (await runsOfSuite(window, projectId, suiteName))[0]
        expect(hitCount(suitePath), 'the suite request ran once per iteration').toBe(2)
        const originalPlan = JSON.parse(original.run_plan ?? 'null') as Record<string, unknown>
        expect(originalPlan).toMatchObject({
          suiteId,
          endpointIds: [created.itemId],
          iterations: 2,
          iterationDelay: 5,
        })

        // 2. The sidebar's All Runs re-arms the runner tab with no scope (its rows
        //    become the APIs tree); Back returns to the finished run's results.
        await openSidebarAllRuns(window)
        await expect(window.getByTestId('runner-history-row').first()).toBeVisible({
          timeout: 20_000,
        })
        await window
          .getByTestId('workbench')
          .getByRole('button', { name: /^(Back|Geri)$/ })
          .click()
        await expect(window.getByTestId('runner-results-title')).toBeVisible({ timeout: 10_000 })
        await window.screenshot({ path: shot('361-1-results-after-all-runs-back.png') })

        const afterBack = await runAgainAndWait(window, projectId, suiteName, 1)
        expect(hitCount(suitePath), 'Run Again sent the suite request, twice').toBe(4)
        for (const p of apiPaths) expect(hitCount(p), `${p} is not in the run`).toBe(0)
        expect(afterBack.iterations).toBe(2)
        expect(JSON.parse(afterBack.run_plan ?? 'null')).toEqual(originalPlan)

        // 3. All Runs → the original run's report → Run Again.
        await openSidebarAllRuns(window)
        const reportRow = window.locator(
          `[data-testid="runner-history-row"][data-run-id="${original.id}"]`,
        )
        await expect(reportRow).toBeVisible({ timeout: 20_000 })
        await reportRow.click()
        await expect(window.getByTestId('runner-results-title')).toBeVisible({ timeout: 10_000 })
        await expect(window.getByTestId('runner-run-again')).toBeEnabled({ timeout: 10_000 })
        await window.screenshot({ path: shot('361-2-all-runs-report-run-again.png') })

        const replay = await runAgainAndWait(window, projectId, suiteName, 2)
        expect(hitCount(suitePath), 'the report ran its own request, with its iterations').toBe(6)
        for (const p of apiPaths) expect(hitCount(p), `${p} is not in the run`).toBe(0)
        expect(replay.total_endpoints).toBe(2)
        expect(JSON.parse(replay.run_plan ?? 'null')).toEqual(originalPlan)
        const replayIds = new Set(
          (JSON.parse(replay.results_json ?? '[]') as Array<{ endpointId: string }>).map(
            (r) => r.endpointId,
          ),
        )
        expect([...replayIds]).toEqual([created.itemId])

        // 4. The suite is deleted: its report can no longer run again, and says so.
        await window.evaluate(async (id) => {
          const w = window as unknown as RunnerApi
          await w.api.testSuite.delete(id)
        }, suiteId)
        suiteId = null
        await openSidebarAllRuns(window)
        await expect(reportRow).toBeVisible({ timeout: 20_000 })
        await reportRow.click()
        const blocked = window.getByTestId('runner-run-again')
        await expect(blocked).toBeDisabled({ timeout: 10_000 })
        await expect(blocked).toHaveAttribute('data-blocked-reason', 'suiteDeleted')
        await expect(blocked).toHaveAttribute(
          'title',
          /test suite this run came from has been deleted|geldiği test paketi silindi/,
        )
        await window.screenshot({ path: shot('361-3-run-again-disabled-suite-deleted.png') })
        expect(hitCount(suitePath)).toBe(6)
        for (const p of apiPaths) expect(hitCount(p)).toBe(0)
      } finally {
        await closeAllTabs(window).catch(() => {})
        const rows = (await listSavedRequestsByProject(window, projectId).catch(
          () => [],
        )) as Array<{ id: string; name: string }>
        await window
          .evaluate(
            async ({ ids, sid }) => {
              const w = window as unknown as RunnerApi
              for (const id of ids) await w.api.savedRequest.delete(id)
              if (sid) await w.api.testSuite.delete(sid)
            },
            { ids: rows.filter((r) => apiNames.includes(r.name)).map((r) => r.id), sid: suiteId },
          )
          .catch(() => {})
      }
    },
  )
})
