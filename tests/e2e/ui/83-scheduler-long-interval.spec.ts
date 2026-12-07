/**
 * Issue #329 — a suite scheduled "every 30 days" ran right after it was
 * created and then kept re-running: Node turns a setTimeout delay above
 * 2^31-1 ms (~24.8 days) into 1 ms, so the timer fired at once and every run's
 * re-arm fired again a millisecond later.
 *
 * The issue's repro through the UI: a suite with one request → Run suite →
 * Schedule runs → Interval → every 30 days → Schedule run. For five seconds the
 * task must not run (watched over IPC, every 250 ms: any run fails at once).
 * Then Tests → Scheduled Tasks, a fresh mount of the list: no "Last run", the
 * upcoming run is the date 30 days ahead, and the expanded run history says
 * "No runs yet". A 1-minute schedule is still created normally (its upcoming
 * run is about a minute ahead); it is deleted before it fires.
 *
 * Cleanup: the tasks (one through the row's Delete button, the rest over IPC in
 * `afterAll`), the suite, the tabs.
 */
import { expect, type Locator, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import { closeAllTabs, dismissOverlays, ensureCanonicalProject } from '../helpers/ui/bootstrap'
import { fillUrl } from '../helpers/ui/request-flow'
import {
  addSuiteItem,
  createTestSuite,
  runSuiteFromContextMenu,
  saveActiveSuiteItem,
} from '../helpers/ui/suite-flow'
import { openScheduledTasksView, waitRunnerConfigReady } from '../helpers/ui/runner-flow'
import { findSuiteIdByName, getActiveProjectId, listSuiteItems } from '../helpers/ui/assert-ipc'
import { deleteTestSuiteIpc } from '../helpers/ui/db-flow'
import { localHttpBin } from '../helpers/test-servers'

const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)
const DAY_MS = 86_400_000
const QUIET_MS = 5_000

type TaskRow = {
  id: string
  name: string
  next_run_at: number | null
  last_run_at: number | null
}
type SchedulerApi = {
  scheduler: {
    list: (pid: string) => Promise<{ success: boolean; data?: TaskRow[] }>
    history: (id: string) => Promise<{ success: boolean; data?: unknown[] }>
    delete: (id: string) => Promise<unknown>
  }
}

async function tasksNamed(page: Page, projectId: string, prefix: string): Promise<TaskRow[]> {
  return page.evaluate(
    async ({ pid, p }) => {
      const api = (window as unknown as { api: SchedulerApi }).api
      const rows = (await api.scheduler.list(pid)).data ?? []
      return rows.filter((t) => t.name.startsWith(p))
    },
    { pid: projectId, p: prefix },
  )
}

async function historyCount(page: Page, taskId: string): Promise<number> {
  return page.evaluate(async (id) => {
    const api = (window as unknown as { api: SchedulerApi }).api
    return ((await api.scheduler.history(id)).data ?? []).length
  }, taskId)
}

/** Run suite → Schedule runs → Interval → every `value` `unit` → Schedule run. */
async function scheduleSuite(
  page: Page,
  suiteName: string,
  value: string,
  unit: 'minutes' | 'days',
): Promise<void> {
  await runSuiteFromContextMenu(page, suiteName)
  await waitRunnerConfigReady(page)
  const wb = page.getByTestId('workbench')
  await wb.getByLabel(/Schedule runs/i).check()
  await wb.getByRole('button', { name: 'Interval', exact: true }).click()
  const interval = wb.getByTestId('runner-schedule-interval')
  await interval.locator('input[type="number"]').fill(value)
  await interval.locator('select').selectOption(unit)
  const start = wb.getByTestId('runner-start')
  await expect(start).toHaveText(/Schedule run/)
  await start.click()
}

/** The task row in the list on screen whose name is `<suite> — <date>`. */
function taskRow(page: Page, suiteName: string): Locator {
  return page.locator(`[data-testid="scheduled-task-row"][data-task-name^="${suiteName} — "]`)
}

/** "Jan 6" — the date part ScheduledTasksView prints for a day other than today (EN). */
function shortDate(ts: number): string {
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

uiTest.describe('Issue #329 — a schedule more than 24.8 days away waits for its time', () => {
  let projectId = ''
  let suiteId: string | null = null
  const suiteName = `Sched329 ${uid()}`

  uiTest.beforeAll(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await closeAllTabs(window)
    projectId = await getActiveProjectId(window)
    await createTestSuite(window, suiteName)
    suiteId = await findSuiteIdByName(window, projectId, suiteName)
    await addSuiteItem(window, suiteName)
    await fillUrl(window, `${localHttpBin()}/get?issue=329`)
    await saveActiveSuiteItem(window)
    await expect
      .poll(async () =>
        ((await listSuiteItems(window, suiteId as string)) as Array<{ url: string | null }>).map(
          (i) => i.url,
        ),
      )
      .toEqual([`${localHttpBin()}/get?issue=329`])
  })

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await closeAllTabs(window)
  })

  uiTest.afterAll(async ({ window }) => {
    await closeAllTabs(window).catch(() => {})
    if (projectId) {
      await window
        .evaluate(
          async ({ pid, p }) => {
            const api = (window as unknown as { api: SchedulerApi }).api
            for (const t of (await api.scheduler.list(pid)).data ?? []) {
              if (t.name.startsWith(p)) await api.scheduler.delete(t.id)
            }
          },
          { pid: projectId, p: `${suiteName} — ` },
        )
        .catch(() => {})
    }
    if (suiteId) await deleteTestSuiteIpc(window, suiteId).catch(() => {})
  })

  uiTest(
    'every 30 days: no run for 5 s, no "Last run", "No runs yet", upcoming run 30 days ahead',
    async ({ window }) => {
      const before = Date.now()
      await scheduleSuite(window, suiteName, '30', 'days')
      await expect(taskRow(window, suiteName)).toBeVisible({ timeout: 15_000 })
      const after = Date.now()

      const tasks = await tasksNamed(window, projectId, `${suiteName} — `)
      expect(tasks).toHaveLength(1)
      const task = tasks[0]
      expect(task.next_run_at).toBeGreaterThanOrEqual(before + 30 * DAY_MS - 1_000)
      expect(task.next_run_at).toBeLessThanOrEqual(after + 30 * DAY_MS + 1_000)

      // The bug ran the task within a millisecond and kept looping: any run in
      // this window is the bug, so look every 250 ms and fail on the first.
      const quietUntil = Date.now() + QUIET_MS
      while (Date.now() < quietUntil) {
        const [row] = await tasksNamed(window, projectId, `${suiteName} — `)
        expect(row?.last_run_at ?? null, 'the 30-day task ran').toBeNull()
        expect(await historyCount(window, task.id), 'the 30-day task has a run').toBe(0)
        await window.waitForTimeout(250)
      }

      // Tests → Scheduled Tasks: a fresh list, as the user opens it.
      await closeAllTabs(window)
      await openScheduledTasksView(window)
      const row = taskRow(window, suiteName)
      await expect(row).toBeVisible({ timeout: 10_000 })
      await expect(row).toContainText('Every 30 days')
      await expect(row).not.toContainText('Last run')
      // Upcoming run: the date 30 days from the moment the task was created.
      const dates = new Set([shortDate(before + 30 * DAY_MS), shortDate(after + 30 * DAY_MS)])
      await expect(row.locator('td').first()).toHaveText(new RegExp(`^(${[...dates].join('|')}), `))

      await row.getByRole('button', { name: 'Show run history' }).click()
      await expect(
        window.getByText("No runs yet — this task hasn't fired since it was created."),
      ).toBeVisible({ timeout: 10_000 })
      await expect(window.getByTestId('scheduled-history-row')).toHaveCount(0)
      // Still nothing after the list loaded (a loop would have added runs by now).
      expect(await historyCount(window, task.id)).toBe(0)

      // Delete it from the row, as a user would.
      await row.getByTestId('scheduled-task-delete').click()
      await window.getByTestId('delete-confirm-btn').click()
      await expect(row).toHaveCount(0, { timeout: 10_000 })
      expect(await tasksNamed(window, projectId, `${suiteName} — `)).toHaveLength(0)
    },
  )

  uiTest(
    'every 1 minute: still created normally, upcoming run about a minute ahead',
    async ({ window }) => {
      const before = Date.now()
      await scheduleSuite(window, suiteName, '1', 'minutes')
      const row = taskRow(window, suiteName)
      await expect(row).toBeVisible({ timeout: 15_000 })
      const after = Date.now()
      await expect(row).toContainText('Every 1 minutes')

      const tasks = await tasksNamed(window, projectId, `${suiteName} — `)
      expect(tasks).toHaveLength(1)
      expect(tasks[0].next_run_at).toBeGreaterThanOrEqual(before + 60_000 - 1_000)
      expect(tasks[0].next_run_at).toBeLessThanOrEqual(after + 60_000 + 1_000)
      expect(tasks[0].last_run_at).toBeNull()

      // Deleted long before its first fire (a minute away).
      await window.evaluate(async (id) => {
        const api = (window as unknown as { api: SchedulerApi }).api
        await api.scheduler.delete(id)
      }, tasks[0].id)
      expect(await tasksNamed(window, projectId, `${suiteName} — `)).toHaveLength(0)
    },
  )
})
