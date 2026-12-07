/**
 * Issue #329: a task due more than ~24.8 days ahead ran at once, then in a loop.
 *
 * Node turns a setTimeout delay above 2^31-1 ms into 1 ms, and so do Vitest's fake
 * timers (checked: same clamp in @sinonjs/fake-timers), so a 30-day interval fired
 * right after creation, and the run's re-arm with the same 30-day delay fired again
 * 1 ms later. The scheduler now arms at most 2^31-1 ms and, on an early wake-up,
 * only re-arms until next_run_at has come.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createTestDb,
  makeElectronMock,
  seedProject,
  seedWorkspace,
  setupHandlerHarness,
} from './helpers'

const sent: Array<{ channel: string; payload: unknown }> = []
const harness = setupHandlerHarness()
vi.mock('electron', () => ({
  ...makeElectronMock(),
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
        },
      },
    ],
    fromWebContents: () => null,
    fromId: () => null,
  },
}))

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

const runner = vi.hoisted(() => ({ calls: 0 }))
vi.mock('../../../src/main/ipc/runner.handler', () => ({
  registerRunnerHandlers: () => {},
  executeCollectionForScheduler: async () => {
    runner.calls++
    return { results: [], summary: {} }
  },
}))

const { registerSchedulerHandlers, stopAllSchedulers, startAllSchedulers } =
  await import('../../../src/main/ipc/scheduler.handler')

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const NODE_MAX_DELAY = 2_147_483_647

let projectId = ''

interface TaskRow {
  enabled: number
  last_run_at: number | null
  next_run_at: number | null
}
const row = (id: string): TaskRow =>
  testDb
    .prepare('SELECT enabled, last_run_at, next_run_at FROM scheduled_tasks WHERE id = ?')
    .get(id) as TaskRow

async function create(extra: Record<string, unknown>): Promise<string> {
  const res = (await harness.invoke('scheduler:create', {
    projectId,
    name: 'Monthly',
    endpointIds: ['ep-1'],
    intervalValue: 30,
    intervalUnit: 'days',
    ...extra,
  })) as { success: boolean; data: { id: string } }
  expect(res.success).toBe(true)
  return res.data.id
}

/** Lets a started run finish (dynamic import + awaits) on real macrotasks. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  await flush()
}
const completions = (): number => sent.filter((s) => s.channel === 'scheduler:runCompleted').length

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(new Date(2026, 11, 7, 10, 0, 0, 0))
  harness.reset()
  sent.length = 0
  runner.calls = 0
  testDb = createTestDb()
  projectId = seedProject(testDb, seedWorkspace(testDb))
  registerSchedulerHandlers()
})
afterEach(() => {
  stopAllSchedulers()
  vi.useRealTimers()
})

describe('scheduler — waits longer than one timer can hold (issue #329)', () => {
  it('an every-30-days task does not run right after it is created', async () => {
    const created = Date.now()
    const id = await create({})
    await advance(1000)

    expect(runner.calls).toBe(0)
    expect(row(id).last_run_at).toBeNull()
    expect(row(id).next_run_at).toBe(created + 30 * DAY)
  })

  it('a task due in 40 days hops over the cap, then runs once and re-arms', async () => {
    const created = Date.now()
    const id = await create({ intervalValue: 40 })
    const due = created + 40 * DAY

    // Past the first capped wake-up: re-armed, nothing ran.
    await advance(NODE_MAX_DELAY + MINUTE)
    expect(runner.calls).toBe(0)
    expect(row(id).last_run_at).toBeNull()
    expect(row(id).next_run_at).toBe(due)
    expect(vi.getTimerCount()).toBe(1)

    // One millisecond before the due time: still nothing.
    await advance(due - 1 - Date.now())
    expect(runner.calls).toBe(0)

    await advance(1)
    expect(runner.calls).toBe(1)
    expect(completions()).toBe(1)
    expect(row(id).last_run_at).toBe(due)
    expect(row(id).next_run_at).toBe(due + 40 * DAY)
    expect(vi.getTimerCount()).toBe(1)

    // And it does not loop.
    await advance(MINUTE)
    expect(runner.calls).toBe(1)
  })

  it('a monthly cron more than 24.8 days ahead does not fire at once', async () => {
    const id = await create({ scheduleType: 'cron', scheduleCron: '0 9 1 * *' })
    const due = new Date(2027, 0, 1, 9, 0, 0, 0).getTime()
    expect(due - Date.now()).toBeGreaterThan(NODE_MAX_DELAY)
    expect(row(id).next_run_at).toBe(due)

    await advance(1000)
    expect(runner.calls).toBe(0)

    await advance(due - Date.now())
    expect(runner.calls).toBe(1)
  })

  it('a 1-minute interval still fires once at its time', async () => {
    const created = Date.now()
    const id = await create({ intervalValue: 1, intervalUnit: 'minutes' })

    await advance(MINUTE - 1)
    expect(runner.calls).toBe(0)

    await advance(1)
    expect(runner.calls).toBe(1)
    expect(row(id).last_run_at).toBe(created + MINUTE)
    expect(row(id).next_run_at).toBe(created + 2 * MINUTE)

    await advance(10)
    expect(runner.calls).toBe(1)
    await advance(MINUTE)
    expect(runner.calls).toBe(2)
  })

  it('Run now on an every-30-days task runs once, not in a loop', async () => {
    const id = await create({})
    const res = (await harness.invoke('scheduler:runNow', id)) as { data: { started: boolean } }
    expect(res.data.started).toBe(true)
    await flush()
    const ranAt = Date.now()

    await advance(1000)
    expect(runner.calls).toBe(1)
    expect(completions()).toBe(1)
    expect(row(id).next_run_at).toBe(ranAt + 30 * DAY)
  })

  it('update, toggle and app start re-arm a far task without running it', async () => {
    const id = await create({ intervalValue: 1, intervalUnit: 'minutes' })

    await harness.invoke('scheduler:update', {
      id,
      projectId,
      name: 'Monthly',
      endpointIds: ['ep-1'],
      intervalValue: 30,
      intervalUnit: 'days',
    })
    await advance(2 * MINUTE)
    expect(runner.calls).toBe(0)

    await harness.invoke('scheduler:toggle', id)
    expect(row(id).enabled).toBe(0)
    await harness.invoke('scheduler:toggle', id)
    expect(row(id).enabled).toBe(1)
    await advance(2 * MINUTE)
    expect(runner.calls).toBe(0)

    stopAllSchedulers()
    startAllSchedulers()
    await advance(2 * MINUTE)
    expect(runner.calls).toBe(0)
    expect(row(id).last_run_at).toBeNull()
  })

  it('a due task with nothing to run ends once and moves its next run on', async () => {
    const created = Date.now()
    const id = await create({ endpointIds: [], intervalValue: 1, intervalUnit: 'minutes' })

    await advance(MINUTE)
    await advance(100)
    expect(completions()).toBe(1)
    expect(row(id).next_run_at).toBe(created + 2 * MINUTE)
  })
})
