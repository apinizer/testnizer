/**
 * Issue #361 — a stored run records what it was started with, so "Run Again"
 * on its report can start exactly that run.
 *
 * Before: `runner_history` kept the results, the environment NAME, the
 * iteration count and a display label. The suite, the request lists per phase,
 * the environment id and every run setting (delay, stop on error, …) were
 * lost, so a report opened from All Runs had nothing to re-run but the runner
 * tab's own rows — the project's whole APIs tree.
 *
 * ── CONTRACT ───────────────────────────────────────────────────────────────
 *  - Every run writes `runner_history.run_plan` (JSON `RunPlan`) and returns the
 *    same plan on `RunnerReport.runPlan`: suite (when the ids are items of one
 *    suite), setup / main / teardown ids, the environment the run RESOLVED
 *    (explicit or the project's active one; null = none), iterations, delays,
 *    stop on error, persist responses, keep variable values, the run scripts,
 *    folder name and source label. Scheduled runs too.
 *  - Iteration data rows are NOT stored (same rule as the suite run config and
 *    scheduled tasks): only their count, `iterationDataRows`.
 *  - `runner:checkRunPlan` says whether a plan can still run in a project:
 *    `{ ok: true, suiteName? }` or `{ ok: false, reason }` with reason
 *    suiteDeleted | requestsMissing (count) | environmentDeleted | notRecorded.
 *  - `RunnerExecuteOptions.environmentId: null` = run with NO environment, even
 *    when the project has an active one (the replay of a run that used none).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  createTestDb,
  makeElectronMock,
  seedProject,
  seedWorkspace,
  setupHandlerHarness,
} from './helpers'

const harness = setupHandlerHarness()
vi.mock('electron', () => ({
  ...makeElectronMock(),
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => [],
    fromWebContents: () => null,
    fromId: () => null,
  },
}))

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', async (orig) => ({
  ...(await orig<typeof import('../../../src/main/db/database')>()),
  getDb: () => testDb,
}))

const { registerRunnerHandlers } = await import('../../../src/main/ipc/runner.handler')
const { registerSchedulerHandlers, stopAllSchedulers } =
  await import('../../../src/main/ipc/scheduler.handler')

let server: Server
let base = ''

beforeAll(
  () =>
    new Promise<void>((resolve) => {
      server = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('ok')
      })
      server.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        resolve()
      })
    }),
)
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

let workspaceId: string
let projectId: string

beforeEach(() => {
  harness.reset()
  testDb = createTestDb()
  workspaceId = seedWorkspace(testDb)
  projectId = seedProject(testDb, workspaceId)
  registerRunnerHandlers()
  registerSchedulerHandlers()
})
afterEach(() => {
  stopAllSchedulers()
  testDb.close()
})

function seedEnv(name: string, active: boolean): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  testDb
    .prepare(
      `INSERT INTO environments (id, workspace_id, project_id, name, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, workspaceId, projectId, name, active ? 1 : 0, now, now)
  return id
}

function seedEndpoint(name: string): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  const url = `${base}/${name}`
  testDb
    .prepare(
      `INSERT INTO endpoints
        (id, project_id, folder_id, name, protocol, method, path, status,
         request_schema, sort_order, created_at, updated_at)
       VALUES (?, ?, NULL, ?, 'http', 'GET', ?, 'developing', ?, 0, ?, ?)`,
    )
    .run(id, projectId, name, url, JSON.stringify({ method: 'GET', url }), now, now)
  return id
}

function seedSuite(name: string): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  testDb
    .prepare(
      'INSERT INTO test_suites (id, project_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    )
    .run(id, projectId, name, now, now)
  return id
}

function seedSuiteItem(suiteId: string, name: string, sort: number): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  testDb
    .prepare(
      `INSERT INTO test_suite_items (id, suite_id, folder_id, protocol, name, method, url, request_schema, sort_order, created_at, updated_at)
       VALUES (?, ?, NULL, 'http', ?, 'GET', ?, '{}', ?, ?, ?)`,
    )
    .run(id, suiteId, name, `${base}/${name}`, sort, now, now)
  return id
}

interface Plan {
  version: number
  suiteId?: string
  endpointIds: string[]
  setupEndpointIds?: string[]
  teardownEndpointIds?: string[]
  environmentId: string | null
  iterations: number
  iterationDataRows?: number
  delay: number
  iterationDelay: number
  stopOnError: boolean
  persistResponses: boolean
  keepVariableValues: boolean
  runPreScript?: string
  runPostScript?: string
  runFailScript?: string
  folderName?: string
  sourceLabel?: string
}

async function run(options: Record<string, unknown>): Promise<{ runPlan?: Plan }> {
  const res = (await harness.invoke('runner:execute', {
    projectId,
    workspaceId,
    ...options,
  })) as { success: boolean; error?: string; data?: { runPlan?: Plan; environmentName?: string } }
  expect(res.success, res.error).toBe(true)
  return res.data!
}

function storedPlanJson(): string | null {
  const row = testDb
    .prepare(
      'SELECT run_plan FROM runner_history WHERE project_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1',
    )
    .get(projectId) as { run_plan: string | null } | undefined
  return row?.run_plan ?? null
}

async function check(plan: unknown, pid = projectId): Promise<Record<string, unknown>> {
  const res = (await harness.invoke('runner:checkRunPlan', { projectId: pid, plan })) as {
    success: boolean
    error?: string
    data: Record<string, unknown>
  }
  expect(res.success, res.error).toBe(true)
  return res.data
}

describe('a run stores the plan it was started with (issue #361)', () => {
  it('suite run: suite, ids per phase, the environment it used and every run setting', async () => {
    const staging = seedEnv('Staging', false)
    const suite = seedSuite('Login suite')
    const setup = seedSuiteItem(suite, 'setup', 0)
    const login = seedSuiteItem(suite, 'login', 1)
    const cleanup = seedSuiteItem(suite, 'cleanup', 2)

    const report = await run({
      endpointIds: [login],
      setupEndpointIds: [setup],
      teardownEndpointIds: [cleanup],
      environmentId: staging,
      iterations: 2,
      delay: 5,
      iterationDelay: 7,
      stopOnError: false,
      persistResponses: false,
      keepVariableValues: false,
      runPreScript: '// before',
      runPostScript: '// after',
      folderName: 'Login suite',
      sourceLabel: 'Suite: Login suite',
      runTabId: 'runner-main',
    })

    const expected: Plan = {
      version: 1,
      suiteId: suite,
      endpointIds: [login],
      setupEndpointIds: [setup],
      teardownEndpointIds: [cleanup],
      environmentId: staging,
      iterations: 2,
      delay: 5,
      iterationDelay: 7,
      stopOnError: false,
      persistResponses: false,
      keepVariableValues: false,
      runPreScript: '// before',
      runPostScript: '// after',
      folderName: 'Login suite',
      sourceLabel: 'Suite: Login suite',
    }
    expect(report.runPlan).toEqual(expected)
    expect(JSON.parse(storedPlanJson() ?? 'null')).toEqual(expected)
  })

  it("the environment is the one the run resolved: the project's active one when none was given", async () => {
    const active = seedEnv('Active', true)
    const report = await run({ endpointIds: [seedEndpoint('a')] })
    expect(report.runPlan?.environmentId).toBe(active)
    expect(report.runPlan?.suiteId).toBeUndefined()
    // Main's defaults, stated: the replay must not depend on them.
    expect(report.runPlan).toMatchObject({
      iterations: 1,
      delay: 0,
      iterationDelay: 0,
      stopOnError: false,
      persistResponses: true,
      keepVariableValues: true,
    })
  })

  it('a run with no environment records null', async () => {
    const report = await run({ endpointIds: [seedEndpoint('a')] })
    expect(report.runPlan?.environmentId).toBeNull()
  })

  it('iteration data: only the row count is stored, never the values', async () => {
    const report = await run({
      endpointIds: [seedEndpoint('a')],
      iterationData: [{ password: 'hunter2-secret' }, { password: 'other-secret' }],
    })
    expect(report.runPlan?.iterationDataRows).toBe(2)
    const stored = storedPlanJson() ?? ''
    expect(stored).toContain('"iterationDataRows":2')
    expect(stored).not.toContain('hunter2-secret')
    expect(stored).not.toContain('other-secret')
  })

  it('a scheduled run stores its plan too', async () => {
    const suite = seedSuite('Nightly suite')
    const item = seedSuiteItem(suite, 'nightly', 0)
    const created = (await harness.invoke('scheduler:create', {
      projectId,
      name: 'Nightly',
      endpointIds: [item],
      suiteId: suite,
      intervalValue: 1,
      intervalUnit: 'hours',
      delayMs: 3,
      stopOnError: false,
    })) as { success: boolean; data: { id: string } }
    expect(created.success).toBe(true)
    await harness.invoke('scheduler:runNow', created.data.id)
    await vi.waitFor(() => expect(storedPlanJson()).not.toBeNull(), { timeout: 5000 })
    expect(JSON.parse(storedPlanJson()!)).toMatchObject({
      suiteId: suite,
      endpointIds: [item],
      delay: 3,
      stopOnError: false,
      sourceLabel: 'Scheduled: Nightly',
    })
  })
})

describe('runner:checkRunPlan — can this plan still run? (issue #361)', () => {
  async function suitePlan(): Promise<{ plan: Plan; suite: string; item: string; env: string }> {
    const env = seedEnv('Staging', false)
    const suite = seedSuite('Login suite')
    const item = seedSuiteItem(suite, 'login', 0)
    const report = await run({ endpointIds: [item], environmentId: env })
    return { plan: report.runPlan!, suite, item, env }
  }

  it('a plan whose suite, requests and environment exist: ok, with the suite name', async () => {
    const { plan } = await suitePlan()
    expect(await check(plan)).toEqual({ ok: true, suiteName: 'Login suite' })
  })

  it('the suite was deleted', async () => {
    const { plan, suite } = await suitePlan()
    testDb.prepare('DELETE FROM test_suite_items WHERE suite_id = ?').run(suite)
    testDb.prepare('DELETE FROM test_suites WHERE id = ?').run(suite)
    expect(await check(plan)).toEqual({ ok: false, reason: 'suiteDeleted' })
  })

  it('a request of the run was deleted: says how many', async () => {
    const suite = seedSuite('Two')
    const a = seedSuiteItem(suite, 'a', 0)
    const b = seedSuiteItem(suite, 'b', 1)
    const report = await run({ endpointIds: [a, b] })
    testDb.prepare('DELETE FROM test_suite_items WHERE id = ?').run(b)
    expect(await check(report.runPlan)).toEqual({ ok: false, reason: 'requestsMissing', count: 1 })
  })

  it('an APIs request of the run was deleted', async () => {
    const a = seedEndpoint('a')
    const report = await run({ endpointIds: [a] })
    testDb.prepare('DELETE FROM endpoints WHERE id = ?').run(a)
    expect(await check(report.runPlan)).toEqual({ ok: false, reason: 'requestsMissing', count: 1 })
  })

  it('the environment the run used was deleted', async () => {
    const { plan, env } = await suitePlan()
    testDb.prepare('DELETE FROM environments WHERE id = ?').run(env)
    expect(await check(plan)).toEqual({ ok: false, reason: 'environmentDeleted' })
  })

  it("another project's plan: its requests are not this project's", async () => {
    const { plan } = await suitePlan()
    const other = seedProject(testDb, workspaceId, 'Other')
    expect(await check(plan, other)).toMatchObject({ ok: false })
  })

  it('no plan / a malformed plan: notRecorded', async () => {
    expect(await check(null)).toEqual({ ok: false, reason: 'notRecorded' })
    expect(await check({ version: 1, endpointIds: [] })).toEqual({
      ok: false,
      reason: 'notRecorded',
    })
    expect(await check('not json')).toEqual({ ok: false, reason: 'notRecorded' })
  })
})

describe('environmentId: null runs with no environment (issue #361)', () => {
  it('the active environment is NOT used when the replayed run used none', async () => {
    seedEnv('Active', true)
    const res = (await harness.invoke('runner:execute', {
      projectId,
      endpointIds: [seedEndpoint('a')],
      environmentId: null,
    })) as { success: boolean; data: { environmentName?: string; runPlan?: Plan } }
    expect(res.success).toBe(true)
    expect(res.data.environmentName).toBe('')
    expect(res.data.runPlan?.environmentId).toBeNull()
  })
})
