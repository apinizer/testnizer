// src/main/ipc/scheduler.handler.ts
// Testnizer — Scheduled Tasks IPC Handler
//
// Schedule types supported:
//   'interval': fires every interval_value × interval_unit (legacy)
//   'daily'   : fires once a day at schedule_time (HH:MM, local time)
//   'weekly'  : fires on schedule_days (JSON [0..6], Sun=0) at schedule_time
//   'cron'    : 5-field cron expression in schedule_cron (basic support:
//               numbers, *, ranges a-b, step */n and a-b/n, lists a,b,c)
//
// Each task uses setTimeout (not setInterval) so the next fire time is
// recomputed after every run; daily/weekly/cron drift would be a bug.

import { ipcMain, BrowserWindow } from 'electron'
import { getDb } from '../db/database'
import { withRunEnvironmentNames, withTaskEnvironmentNames } from '../lib/run-environment'
import { randomUUID } from 'crypto'
import type { RunnerReport } from '../../shared/runner-types'

/* ── Types ────────────────────────────────────────────────────── */

type ScheduleType = 'interval' | 'daily' | 'weekly' | 'cron'

interface ScheduledTask {
  id: string
  project_id: string
  name: string
  endpoint_ids: string
  folder_id: string | null
  environment_id: string | null
  interval_value: number
  interval_unit: string
  delay_ms: number
  enabled: number
  last_run_at: number | null
  next_run_at: number | null
  created_at: number
  schedule_type: ScheduleType | null
  schedule_time: string | null
  schedule_days: string | null
  schedule_cron: string | null
  suite_id: string | null
  /** Run lifecycle (#72) — JSON arrays; NULL on tasks saved before phases. */
  setup_endpoint_ids: string | null
  teardown_endpoint_ids: string | null
  run_pre_script: string | null
  run_post_script: string | null
  /** Run fail script (issue #267) — NULL when the task has none. */
  run_fail_script: string | null
  /** "Stop run if an error occurs". NULL on tasks saved before the column
   *  existed — read with `!== 0` so those inherit the safer ON. */
  stop_on_error: number | null
}

interface CreateSchedulePayload {
  projectId: string
  name: string
  endpointIds: string[]
  folderId?: string
  environmentId?: string
  intervalValue: number
  intervalUnit: 'minutes' | 'hours' | 'days'
  delayMs?: number
  scheduleType?: ScheduleType
  scheduleTime?: string
  scheduleDays?: number[]
  scheduleCron?: string
  suiteId?: string
  /** Run lifecycle (#72). Omitted ⇒ every request runs as flow, as before. */
  setupEndpointIds?: string[]
  teardownEndpointIds?: string[]
  runPreScript?: string
  runPostScript?: string
  /** Run fail script (issue #267) — once after teardown when the run is red. */
  runFailScript?: string
  /** Omitted ⇒ ON, matching the interactive runner's default. */
  stopOnError?: boolean
}

interface UpdateSchedulePayload extends CreateSchedulePayload {
  id: string
}

/* ── Scheduler State ──────────────────────────────────────────── */

const activeTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** Longest delay one timer holds: Node turns anything above 2^31-1 ms (~24.8 days)
 *  into 1 ms (TimeoutOverflowWarning), so a longer wait is armed in capped hops. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

function intervalToMs(value: number, unit: string): number {
  switch (unit) {
    case 'minutes':
      return value * 60 * 1000
    case 'hours':
      return value * 60 * 60 * 1000
    case 'days':
      return value * 24 * 60 * 60 * 1000
    default:
      return value * 60 * 1000
  }
}

function parseHHMM(value: string | null | undefined): { h: number; m: number } | null {
  if (!value) return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return { h, m: min }
}

function parseDays(raw: string | null | undefined): number[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      return parsed.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    }
  } catch {
    /* ignore */
  }
  return []
}

/** Compute the next fire time (ms epoch) for a task. Always strictly in the future. */
export function computeNextRunFor(task: {
  schedule_type: ScheduleType | null
  schedule_time: string | null
  schedule_days: string | null
  schedule_cron: string | null
  interval_value: number
  interval_unit: string
}): number {
  const type: ScheduleType = task.schedule_type || 'interval'
  const now = new Date()

  if (type === 'daily') {
    const t = parseHHMM(task.schedule_time)
    if (!t) return Date.now() + intervalToMs(task.interval_value, task.interval_unit)
    const candidate = new Date(now)
    candidate.setHours(t.h, t.m, 0, 0)
    if (candidate.getTime() <= now.getTime()) {
      candidate.setDate(candidate.getDate() + 1)
    }
    return candidate.getTime()
  }

  if (type === 'weekly') {
    const t = parseHHMM(task.schedule_time)
    const days = parseDays(task.schedule_days)
    if (!t || days.length === 0) {
      return Date.now() + intervalToMs(task.interval_value, task.interval_unit)
    }
    for (let offset = 0; offset < 8; offset++) {
      const candidate = new Date(now)
      candidate.setDate(candidate.getDate() + offset)
      candidate.setHours(t.h, t.m, 0, 0)
      if (days.includes(candidate.getDay()) && candidate.getTime() > now.getTime()) {
        return candidate.getTime()
      }
    }
    // Should not reach — fall back to interval.
    return Date.now() + intervalToMs(task.interval_value, task.interval_unit)
  }

  if (type === 'cron') {
    const next = cronNextRun(task.schedule_cron, now)
    if (next) return next.getTime()
    return Date.now() + intervalToMs(task.interval_value, task.interval_unit)
  }

  // 'interval' (default) — legacy behavior, unchanged.
  return Date.now() + intervalToMs(task.interval_value, task.interval_unit)
}

/* ── Minimal cron parser (5 fields: min hour dom month dow) ──── */

interface CronField {
  min: number
  max: number
}

function parseCronField(spec: string, field: CronField): number[] {
  const result = new Set<number>()
  const parts = spec.split(',')
  for (const partRaw of parts) {
    const part = partRaw.trim()
    if (!part) continue
    const [range, stepStr] = part.split('/')
    const step = stepStr ? Number(stepStr) : 1
    if (!Number.isInteger(step) || step < 1) throw new Error(`Bad cron step in "${part}"`)
    let start = field.min
    let end = field.max
    if (range === '*') {
      // already covers
    } else if (range.includes('-')) {
      const [a, b] = range.split('-').map(Number)
      if (!Number.isInteger(a) || !Number.isInteger(b)) throw new Error(`Bad cron range "${range}"`)
      start = a
      end = b
    } else {
      const v = Number(range)
      if (!Number.isInteger(v)) throw new Error(`Bad cron value "${range}"`)
      start = v
      end = v
    }
    if (start < field.min || end > field.max || start > end) {
      throw new Error(`Cron value out of range "${range}"`)
    }
    for (let v = start; v <= end; v += step) result.add(v)
  }
  return [...result].sort((a, b) => a - b)
}

function cronNextRun(expr: string | null, from: Date): Date | null {
  if (!expr) return null
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return null
  let mins: number[], hours: number[], doms: number[], months: number[], dows: number[]
  try {
    mins = parseCronField(parts[0], { min: 0, max: 59 })
    hours = parseCronField(parts[1], { min: 0, max: 23 })
    doms = parseCronField(parts[2], { min: 1, max: 31 })
    months = parseCronField(parts[3], { min: 1, max: 12 })
    dows = parseCronField(parts[4], { min: 0, max: 6 })
  } catch {
    return null
  }
  // Walk forward minute-by-minute up to a year ahead. Cheap because the
  // inner check is O(1) and we never hit anywhere near that bound for
  // reasonable cron expressions.
  const cur = new Date(from.getTime() + 60 * 1000 - (from.getTime() % 60000))
  for (let i = 0; i < 60 * 24 * 366; i++) {
    if (
      mins.includes(cur.getMinutes()) &&
      hours.includes(cur.getHours()) &&
      doms.includes(cur.getDate()) &&
      months.includes(cur.getMonth() + 1) &&
      dows.includes(cur.getDay())
    ) {
      return cur
    }
    cur.setMinutes(cur.getMinutes() + 1)
  }
  return null
}

/** True when the cron expression is parseable (renderer-side validation
 *  uses this via IPC so the form can warn before save). */
function cronExpressionValid(expr: string): boolean {
  return cronNextRun(expr, new Date()) !== null
}

/* ── Run execution ────────────────────────────────────────────── */

/** A stored JSON id array, tolerant of NULL and of pre-#72 rows. */
function parseIdList(raw: string | null): string[] | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as string[]) : undefined
  } catch {
    return undefined
  }
}

/** Tasks with a run in flight. A task never overlaps itself: the timer skips too. */
const runningTasks = new Set<string>()

/** False when the task is already running: nothing was started. */
function startScheduledRun(task: ScheduledTask): boolean {
  if (runningTasks.has(task.id)) return false
  runningTasks.add(task.id)
  void executeScheduledRun(task)
  return true
}

async function executeScheduledRun(task: ScheduledTask): Promise<void> {
  const db = getDb()
  let report: RunnerReport | undefined
  try {
    const endpointIds = JSON.parse(task.endpoint_ids) as string[]
    if (endpointIds.length === 0) {
      // Nothing to run; just advance the schedule (the `finally` re-arms). Without
      // the new next_run_at a due empty task re-fired every millisecond.
      db.prepare('UPDATE scheduled_tasks SET next_run_at = ? WHERE id = ?').run(
        computeNextRunFor(task),
        task.id,
      )
      return
    }

    const { executeCollectionForScheduler } = await import('./runner.handler')
    report = await executeCollectionForScheduler({
      projectId: task.project_id,
      endpointIds,
      environmentId: task.environment_id || undefined,
      delay: task.delay_ms,
      folderName: task.name,
      sourceLabel: `Scheduled: ${task.name}`,
      scheduledTaskId: task.id,
      // Run lifecycle (#72): a scheduled run executes the SAME phases the user
      // configured. Without these a teardown request ran as an ordinary flow
      // request, so its failures counted against the verdict — a scheduled run
      // silently graded differently from the interactive one.
      setupEndpointIds: parseIdList(task.setup_endpoint_ids),
      teardownEndpointIds: parseIdList(task.teardown_endpoint_ids),
      runPreScript: task.run_pre_script || undefined,
      runPostScript: task.run_post_script || undefined,
      // The fail hook (issue #267) — a red unattended run is the case it exists for.
      runFailScript: task.run_fail_script || undefined,
      // Same parity argument as the phases above: the checkbox the user ticked
      // when creating the schedule has to reach the run, or an unattended
      // nightly keeps going after a failure while its interactive twin stops.
      stopOnError: task.stop_on_error !== 0,
    })

    const nextRun = computeNextRunFor(task)
    db.prepare('UPDATE scheduled_tasks SET last_run_at = ?, next_run_at = ? WHERE id = ?').run(
      Date.now(),
      nextRun,
      task.id,
    )
  } catch (e) {
    console.error(`Scheduled task "${task.name}" failed:`, (e as Error).message)
    const nextRun = computeNextRunFor(task)
    db.prepare('UPDATE scheduled_tasks SET last_run_at = ?, next_run_at = ? WHERE id = ?').run(
      Date.now(),
      nextRun,
      task.id,
    )
  } finally {
    // Every ending is announced, a failed or empty run too (no `report` then): the
    // view's spinner stops on this, after `scheduler:list` has stopped saying so.
    runningTasks.delete(task.id)
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('scheduler:runCompleted', {
          taskId: task.id,
          taskName: task.name,
          report,
        })
      }
    }
    // Re-arm the timer for the next fire regardless of run outcome.
    scheduleNextFire(task.id)
  }
}

function readTask(taskId: string): ScheduledTask | undefined {
  return getDb().prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(taskId) as
    | ScheduledTask
    | undefined
}

/** (Re)arm the per-task timer. Reads the freshest row so renames/edits
 *  pick up automatically after the running fire completes. */
function scheduleNextFire(taskId: string): void {
  stopTimer(taskId)
  const task = readTask(taskId)
  if (!task || !task.enabled) return
  let next = task.next_run_at
  if (next === null) {
    // Stored, so a capped wake-up compares against the same due time (issue #329).
    next = computeNextRunFor(task)
    getDb().prepare('UPDATE scheduled_tasks SET next_run_at = ? WHERE id = ?').run(next, task.id)
  }
  const delay = Math.min(Math.max(0, next - Date.now()), MAX_TIMER_DELAY_MS)
  activeTimers.set(
    task.id,
    setTimeout(() => onTimerFired(task.id), delay),
  )
}

/** Runs the task only once its due time has come (issue #329): a wait longer than
 *  MAX_TIMER_DELAY_MS wakes early, and then just arms the next hop. */
function onTimerFired(taskId: string): void {
  const task = readTask(taskId)
  if (!task || !task.enabled) return
  if (task.next_run_at !== null && Date.now() < task.next_run_at) {
    scheduleNextFire(taskId)
    return
  }
  // Already running (Run now): that run's ending re-arms this timer.
  startScheduledRun(task)
}

function stopTimer(taskId: string): void {
  const existing = activeTimers.get(taskId)
  if (existing) {
    clearTimeout(existing)
    activeTimers.delete(taskId)
  }
}

/** Called on app startup to resume active schedules */
export function startAllSchedulers(): void {
  try {
    const db = getDb()
    const tasks = db
      .prepare('SELECT * FROM scheduled_tasks WHERE enabled = 1')
      .all() as ScheduledTask[]
    for (const task of tasks) {
      // Reset next_run_at if it has drifted into the past while the app
      // was closed, so we don't fire a backlog of stale runs.
      if (!task.next_run_at || task.next_run_at < Date.now()) {
        const next = computeNextRunFor(task)
        db.prepare('UPDATE scheduled_tasks SET next_run_at = ? WHERE id = ?').run(next, task.id)
      }
      scheduleNextFire(task.id)
    }
  } catch {
    // DB might not have the table yet on first run
  }
}

/** Called on app shutdown */
export function stopAllSchedulers(): void {
  for (const [id] of activeTimers) {
    stopTimer(id)
  }
}

/* ── Register Handlers ────────────────────────────────────────── */

function normalizeSchedulePayload(payload: CreateSchedulePayload): {
  scheduleType: ScheduleType
  scheduleTime: string | null
  scheduleDays: string | null
  scheduleCron: string | null
  error?: string
} {
  const scheduleType: ScheduleType = payload.scheduleType || 'interval'
  let scheduleTime: string | null = null
  let scheduleDays: string | null = null
  let scheduleCron: string | null = null

  if (scheduleType === 'daily' || scheduleType === 'weekly') {
    const t = parseHHMM(payload.scheduleTime)
    if (!t) {
      return {
        scheduleType,
        scheduleTime: null,
        scheduleDays: null,
        scheduleCron: null,
        error: `${scheduleType} schedule requires scheduleTime (HH:MM)`,
      }
    }
    scheduleTime = `${String(t.h).padStart(2, '0')}:${String(t.m).padStart(2, '0')}`
  }

  if (scheduleType === 'weekly') {
    if (!Array.isArray(payload.scheduleDays) || payload.scheduleDays.length === 0) {
      return {
        scheduleType,
        scheduleTime,
        scheduleDays: null,
        scheduleCron: null,
        error: 'Weekly schedule requires at least one weekday',
      }
    }
    const days = payload.scheduleDays
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    if (days.length === 0) {
      return {
        scheduleType,
        scheduleTime,
        scheduleDays: null,
        scheduleCron: null,
        error: 'Weekly schedule requires valid weekday values (0–6)',
      }
    }
    scheduleDays = JSON.stringify([...new Set(days)].sort())
  }

  if (scheduleType === 'cron') {
    if (!payload.scheduleCron || !cronExpressionValid(payload.scheduleCron)) {
      return {
        scheduleType,
        scheduleTime,
        scheduleDays,
        scheduleCron: null,
        error: 'Invalid cron expression — expected 5 fields (m h dom mon dow)',
      }
    }
    scheduleCron = payload.scheduleCron.trim()
  }

  return { scheduleType, scheduleTime, scheduleDays, scheduleCron }
}

export function registerSchedulerHandlers(): void {
  ipcMain.handle('scheduler:create', async (_event, payload: CreateSchedulePayload) => {
    try {
      const norm = normalizeSchedulePayload(payload)
      if (norm.error) return { success: false, error: norm.error }

      const db = getDb()
      const id = randomUUID()
      const now = Date.now()
      const nextRun = computeNextRunFor({
        schedule_type: norm.scheduleType,
        schedule_time: norm.scheduleTime,
        schedule_days: norm.scheduleDays,
        schedule_cron: norm.scheduleCron,
        interval_value: payload.intervalValue,
        interval_unit: payload.intervalUnit,
      })

      db.prepare(
        `
        INSERT INTO scheduled_tasks (id, project_id, name, endpoint_ids, folder_id, environment_id,
          interval_value, interval_unit, delay_ms, enabled, next_run_at, created_at,
          schedule_type, schedule_time, schedule_days, schedule_cron, suite_id,
          setup_endpoint_ids, teardown_endpoint_ids, run_pre_script, run_post_script,
          run_fail_script, stop_on_error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ).run(
        id,
        payload.projectId,
        payload.name,
        JSON.stringify(payload.endpointIds),
        payload.folderId || null,
        payload.environmentId || null,
        payload.intervalValue,
        payload.intervalUnit,
        payload.delayMs ?? 0,
        nextRun,
        now,
        norm.scheduleType,
        norm.scheduleTime,
        norm.scheduleDays,
        norm.scheduleCron,
        payload.suiteId || null,
        payload.setupEndpointIds?.length ? JSON.stringify(payload.setupEndpointIds) : null,
        payload.teardownEndpointIds?.length ? JSON.stringify(payload.teardownEndpointIds) : null,
        payload.runPreScript || null,
        payload.runPostScript || null,
        payload.runFailScript || null,
        payload.stopOnError === false ? 0 : 1,
      )

      scheduleNextFire(id)
      const task = db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as ScheduledTask

      return { success: true, data: task }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('scheduler:update', async (_event, payload: UpdateSchedulePayload) => {
    try {
      const norm = normalizeSchedulePayload(payload)
      if (norm.error) return { success: false, error: norm.error }
      const db = getDb()
      const nextRun = computeNextRunFor({
        schedule_type: norm.scheduleType,
        schedule_time: norm.scheduleTime,
        schedule_days: norm.scheduleDays,
        schedule_cron: norm.scheduleCron,
        interval_value: payload.intervalValue,
        interval_unit: payload.intervalUnit,
      })
      db.prepare(
        `
        UPDATE scheduled_tasks SET
          name = ?, endpoint_ids = ?, folder_id = ?, environment_id = ?,
          interval_value = ?, interval_unit = ?, delay_ms = ?,
          schedule_type = ?, schedule_time = ?, schedule_days = ?, schedule_cron = ?,
          suite_id = ?, next_run_at = ?,
          setup_endpoint_ids = ?, teardown_endpoint_ids = ?,
          run_pre_script = ?, run_post_script = ?, run_fail_script = ?, stop_on_error = ?
        WHERE id = ?
      `,
      ).run(
        payload.name,
        JSON.stringify(payload.endpointIds),
        payload.folderId || null,
        payload.environmentId || null,
        payload.intervalValue,
        payload.intervalUnit,
        payload.delayMs ?? 0,
        norm.scheduleType,
        norm.scheduleTime,
        norm.scheduleDays,
        norm.scheduleCron,
        payload.suiteId || null,
        nextRun,
        // These five were absent from the UPDATE while present in the INSERT, so
        // editing a schedule silently dropped its run lifecycle: setup and
        // teardown requests were demoted back to ordinary flow steps and the
        // hook scripts were lost. Same parity rule as everywhere else — a
        // scheduled run must grade like the interactive one it came from.
        payload.setupEndpointIds?.length ? JSON.stringify(payload.setupEndpointIds) : null,
        payload.teardownEndpointIds?.length ? JSON.stringify(payload.teardownEndpointIds) : null,
        payload.runPreScript || null,
        payload.runPostScript || null,
        payload.runFailScript || null,
        payload.stopOnError === false ? 0 : 1,
        payload.id,
      )
      scheduleNextFire(payload.id)
      const task = db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(payload.id)
      return { success: true, data: task }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('scheduler:list', async (_event, projectId: string) => {
    try {
      const db = getDb()
      const tasks = db
        .prepare('SELECT * FROM scheduled_tasks WHERE project_id = ? ORDER BY created_at DESC')
        .all(projectId) as Array<{ id: string; environment_id?: unknown; project_id?: unknown }>
      // The environment's current name, never its id (issue #307).
      return {
        success: true,
        data: withTaskEnvironmentNames(db, tasks).map((task) => ({
          ...task,
          // From here, not the view's memory: it unmounts with its tab and comes
          // back to a run that is still going.
          running: runningTasks.has(task.id),
        })),
      }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('scheduler:delete', async (_event, taskId: string) => {
    try {
      const db = getDb()
      stopTimer(taskId)
      db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(taskId)
      return { success: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('scheduler:toggle', async (_event, taskId: string) => {
    try {
      const db = getDb()
      const task = db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(taskId) as
        | ScheduledTask
        | undefined
      if (!task) return { success: false, error: 'Task not found' }

      const newEnabled = task.enabled ? 0 : 1
      const nextRun = newEnabled ? computeNextRunFor(task) : null
      db.prepare('UPDATE scheduled_tasks SET enabled = ?, next_run_at = ? WHERE id = ?').run(
        newEnabled,
        nextRun,
        taskId,
      )

      if (newEnabled) {
        scheduleNextFire(taskId)
      } else {
        stopTimer(taskId)
      }

      return { success: true, data: { enabled: newEnabled } }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // History view: every runner_history row attributed to this scheduled
  // task. The FK column was added in the runner_history migration above —
  // legacy rows without it fall back to a source_label match on the
  // current task name, which works as long as the task wasn't renamed.
  ipcMain.handle('scheduler:history', async (_event, taskId: string) => {
    try {
      const db = getDb()
      const task = db.prepare('SELECT name FROM scheduled_tasks WHERE id = ?').get(taskId) as
        | { name: string }
        | undefined
      const rows = db
        .prepare(
          `SELECT * FROM runner_history
           WHERE scheduled_task_id = ?
              OR (scheduled_task_id IS NULL AND source = 'Scheduler' AND source_label = ?)
           ORDER BY started_at DESC
           LIMIT 200`,
        )
        .all(taskId, task ? `Scheduled: ${task.name}` : `Scheduled: __none__`) as Array<{
        environment_name?: unknown
        project_id?: unknown
      }>
      // Legacy id rows → current name, in main (issue #307).
      return { success: true, data: withRunEnvironmentNames(db, rows) }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // Resolve the endpoint set behind a scheduled task to displayable rows
  // (id + name + method + url + protocol — a non-HTTP row lists with its
  // protocol chip, not its placeholder method, issue #173). Suite-backed tasks read from
  // test_suite_items; legacy ad-hoc tasks read from the endpoints table.
  // This is what powers the "Endpoints in this task" list in the expand row
  // — sidesteps the renderer having to know about either schema.
  ipcMain.handle('scheduler:taskEndpoints', async (_event, taskId: string) => {
    try {
      const db = getDb()
      const task = db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(taskId) as
        | ScheduledTask
        | undefined
      if (!task) return { success: false, error: 'Task not found' }
      let ids: string[] = []
      try {
        ids = JSON.parse(task.endpoint_ids) as string[]
      } catch {
        ids = []
      }
      if (ids.length === 0) return { success: true, data: { items: [], source: 'empty' } }

      if (task.suite_id) {
        const placeholders = ids.map(() => '?').join(',')
        const rows = db
          .prepare(
            `SELECT id, name, method, url, protocol FROM test_suite_items WHERE id IN (${placeholders})`,
          )
          .all(...ids) as Array<{
          id: string
          name: string
          method: string | null
          url: string | null
          protocol: string | null
        }>
        // Preserve the order the user stored on the schedule itself rather
        // than whatever SQLite returns; the run sequence is meaningful.
        const byId = new Map(rows.map((r) => [r.id, r]))
        const ordered = ids
          .map((id) => byId.get(id))
          .filter((r): r is (typeof rows)[number] => Boolean(r))
        return { success: true, data: { items: ordered, source: 'suite' } }
      }

      // Legacy / ad-hoc APIs-tree task. Kept readable so old tasks still
      // surface their endpoint list even though the create flow now only
      // exposes the suite path.
      const placeholders = ids.map(() => '?').join(',')
      const rows = db
        .prepare(
          // `endpoints` has no `url` column — its URL is `path`.
          `SELECT id, name, method, path AS url, protocol FROM endpoints WHERE id IN (${placeholders})`,
        )
        .all(...ids) as Array<{
        id: string
        name: string
        method: string | null
        url: string | null
        protocol: string | null
      }>
      const byId = new Map(rows.map((r) => [r.id, r]))
      const ordered = ids
        .map((id) => byId.get(id))
        .filter((r): r is (typeof rows)[number] => Boolean(r))
      return { success: true, data: { items: ordered, source: 'apis' } }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('scheduler:runNow', async (_event, taskId: string) => {
    try {
      const db = getDb()
      const task = db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(taskId) as
        | ScheduledTask
        | undefined
      if (!task) return { success: false, error: 'Task not found' }
      return { success: true, data: { started: startScheduledRun(task) } }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // Lightweight validator the renderer uses to give immediate feedback
  // while the user types a cron expression.
  ipcMain.handle('scheduler:validateCron', async (_event, expr: string) => {
    try {
      return { success: true, data: { valid: cronExpressionValid(expr) } }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })
}
