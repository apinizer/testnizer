/**
 * Issue #361 — "Run Again" on a run report re-runs THAT run.
 *
 * Before: the button called `RunnerTab.handleRun`, which runs whatever request
 * list the runner tab holds. A report opened from All Runs (or a finished run
 * whose tab was re-armed by All Runs → Back) sat on a tab whose list was the
 * project's whole APIs tree, so Run Again on a one-request suite's report sent
 * every request in the project, without asking.
 *
 * Now the report carries the plan its run was started with (`runPlan`, written
 * by main into `runner_history.run_plan`). Run Again asks main whether the plan
 * can still run (`runner:checkRunPlan`) and starts exactly that plan. When it
 * cannot (older row, suite / request / environment gone, iteration data not
 * kept) the button is disabled and its tooltip says why. It never falls back to
 * the tab's rows.
 */
import * as React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react'

vi.hoisted(() => {
  const ns = new Proxy(
    {},
    {
      get: (_t, p) =>
        p === 'then'
          ? undefined
          : typeof p === 'string' && p.startsWith('on')
            ? () => () => {}
            : () => Promise.resolve({ success: true, data: null }),
    },
  )
  const api = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : ns) })
  const g = globalThis as unknown as { window?: { api?: unknown } }
  if (!g.window) g.window = {}
  g.window.api = api
})

vi.mock('../../src/renderer/lib/toast', () => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}))

vi.mock('../../src/renderer/components/shared/MonacoWrapper', () => ({
  default: ({ value }: { value?: string }) => <div data-testid="monaco">{value}</div>,
}))

import { mockWindowApi } from './screens/_mount'
import Workbench from '../../src/renderer/components/layout/Workbench'
import { openOrReuseRunnerTab } from '../../src/renderer/lib/open-runner-tab'
import { liveRunKey, useRunnerLiveStore } from '../../src/renderer/stores/runner-live.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import type { TreeNode } from '../../src/renderer/types'
import type {
  EndpointRunResult,
  RunnerExecuteOptions,
  RunnerReport,
} from '../../src/shared/runner-types'

const PROJECT = 'proj-1'

/** The project's APIs tree: three requests — what the tab's rows become with no scope. */
const TREE: TreeNode[] = [
  {
    id: 'mod-1',
    type: 'module',
    label: 'Project',
    children: [
      { id: 'ep-1', type: 'endpoint', label: 'List users', method: 'GET', path: '/users' },
      { id: 'ep-2', type: 'endpoint', label: 'Create user', method: 'POST', path: '/users' },
      { id: 'ep-3', type: 'endpoint', label: 'Delete user', method: 'DELETE', path: '/users/1' },
    ],
  },
]
const TREE_IDS = ['ep-1', 'ep-2', 'ep-3']

function row(id: string, name: string): EndpointRunResult {
  return {
    endpointId: id,
    endpointName: name,
    method: 'GET',
    url: `http://x/${id}`,
    status: 200,
    statusText: 'OK',
    duration: 5,
    passed: 0,
    failed: 0,
    skipped: 0,
    assertions: [],
    consoleLogs: [],
    phase: 'main',
    iteration: 1,
  }
}

/** The plan main recorded for a one-request suite run. */
const SUITE_PLAN = {
  version: 1,
  suiteId: 'suite-login',
  endpointIds: ['item-1'],
  environmentId: 'env-staging',
  iterations: 2,
  delay: 250,
  iterationDelay: 0,
  stopOnError: false,
  persistResponses: true,
  keepVariableValues: false,
  folderName: 'Login suite',
  sourceLabel: 'Suite: Login suite',
}

interface HistoryRowFixture {
  id: string
  run_plan?: string | null
  source_label?: string
}

function historyRow(fx: HistoryRowFixture): Record<string, unknown> {
  return {
    id: fx.id,
    project_id: PROJECT,
    environment_name: 'Staging',
    source: 'Runner',
    source_label: fx.source_label ?? 'Suite: Login suite',
    iterations: 2,
    duration_ms: 20,
    total_endpoints: 2,
    passed_endpoints: 2,
    failed_endpoints: 0,
    total_tests: 0,
    passed_tests: 0,
    failed_tests: 0,
    skipped_tests: 0,
    avg_resp_time: 5,
    results_json: JSON.stringify([row('item-1', 'Login'), row('item-1', 'Login')]),
    started_at: Date.now() - 60_000,
    scheduled_task_id: null,
    ...(fx.run_plan !== undefined ? { run_plan: fx.run_plan } : {}),
  }
}

type CheckAnswer = { ok: true; suiteName?: string } | { ok: false; reason: string; count?: number }

function bridge(opts: { rows?: Record<string, unknown>[]; check?: CheckAnswer } = {}) {
  let finish: (r: unknown) => void = () => {}
  const execute = vi.fn(
    (_payload: RunnerExecuteOptions) => new Promise((resolve) => (finish = resolve)),
  )
  const checkRunPlan = vi.fn(() =>
    Promise.resolve({ success: true, data: opts.check ?? { ok: true, suiteName: 'Login suite' } }),
  )
  const rows = opts.rows ?? []
  mockWindowApi({
    runner: {
      execute,
      checkRunPlan,
      stop: () => Promise.resolve({ success: true, data: true }),
      onProgress: () => () => {},
      onPhase: () => () => {},
      history: () => Promise.resolve({ success: true, data: { rows, total: rows.length } }),
      historyStats: () =>
        Promise.resolve({
          success: true,
          data: { runs: 0, totalEndpoints: 0, passedEndpoints: 0, failedEndpoints: 0 },
        }),
    },
    scheduler: {
      list: () => Promise.resolve({ success: true, data: [] }),
      onRunCompleted: () => () => {},
    },
    testSuite: {
      list: () => Promise.resolve({ success: true, data: [] }),
      listEndpoints: () =>
        Promise.resolve({
          success: true,
          data: {
            items: [{ id: 'item-1', name: 'Login', method: 'GET', url: '/login', folder_id: null }],
            folders: [],
          },
        }),
      getRunConfig: () => Promise.resolve({ success: true, data: null }),
    },
  })
  return {
    execute,
    checkRunPlan,
    finish: (rep: RunnerReport) =>
      act(async () => {
        finish({ success: true, data: rep })
      }),
  }
}

const runAgain = () => screen.getByRole('button', { name: /Run Again/ })

async function openAllRunsReport(): Promise<void> {
  await act(async () => {
    openOrReuseRunnerTab({ viewAllRuns: true })
  })
  fireEvent.click(await screen.findByTestId('runner-history-row'))
  await screen.findByTestId('runner-results-title')
}

beforeEach(() => {
  sessionStorage.clear()
  useRunnerLiveStore.setState({ runs: {} })
  useUIStore.getState().setLocale('en')
  useWorkspaceStore.setState({
    activeWorkspaceId: 'ws-1',
    activeProjectId: PROJECT,
    treeData: TREE,
    openNodeIds: new Set(),
    searchQuery: '',
  })
  useUIStore.setState({ activeSidebarPage: 'tests' })
  useTabsStore.setState({ tabs: [], activeTabId: null })
})

afterEach(() => {
  cleanup()
  sessionStorage.clear()
})

describe('Run Again on a report opened from All Runs (issue #361)', () => {
  it("re-runs the report's own request with the run's settings, not the project tree", async () => {
    const api = bridge({
      rows: [historyRow({ id: 'run-1', run_plan: JSON.stringify(SUITE_PLAN) })],
    })
    render(<Workbench />)
    await openAllRunsReport()

    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(runAgain())
    })

    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1))
    const payload = api.execute.mock.calls[0][0]
    expect(payload.endpointIds).toEqual(['item-1'])
    expect(payload.endpointIds).not.toEqual(expect.arrayContaining(TREE_IDS))
    expect(payload).toMatchObject({
      projectId: PROJECT,
      environmentId: 'env-staging',
      iterations: 2,
      delay: 250,
      stopOnError: false,
      keepVariableValues: false,
      sourceLabel: 'Suite: Login suite',
    })
  })

  it('a report with no recorded plan (an older run) disables Run Again, says why, and runs nothing', async () => {
    const api = bridge({ rows: [historyRow({ id: 'run-old' })] })
    render(<Workbench />)
    await openAllRunsReport()

    const button = runAgain() as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(true))
    expect(button.title).toMatch(/older version/)
    fireEvent.click(button)
    await act(async () => {})
    expect(api.execute).not.toHaveBeenCalled()
  })

  it.each([
    [
      { ok: false, reason: 'suiteDeleted' } as const,
      /test suite this run came from has been deleted/,
    ],
    [
      { ok: false, reason: 'requestsMissing', count: 1 } as const,
      /1 request of this run no longer exists/,
    ],
    [
      { ok: false, reason: 'requestsMissing', count: 3 } as const,
      /3 requests of this run no longer exist/,
    ],
    [
      { ok: false, reason: 'environmentDeleted' } as const,
      /environment this run used has been deleted/,
    ],
  ])('main says the run cannot be rebuilt (%o): disabled with the reason', async (check, text) => {
    const api = bridge({
      rows: [historyRow({ id: 'run-1', run_plan: JSON.stringify(SUITE_PLAN) })],
      check,
    })
    render(<Workbench />)
    await openAllRunsReport()

    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(true))
    expect((runAgain() as HTMLButtonElement).title).toMatch(text)
    fireEvent.click(runAgain())
    await act(async () => {})
    expect(api.execute).not.toHaveBeenCalled()
  })

  it('a stored run that used iteration data is disabled: the data is not kept with the run', async () => {
    const api = bridge({
      rows: [
        historyRow({
          id: 'run-data',
          run_plan: JSON.stringify({ ...SUITE_PLAN, iterationDataRows: 3 }),
        }),
      ],
    })
    render(<Workbench />)
    await openAllRunsReport()

    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(true))
    expect((runAgain() as HTMLButtonElement).title).toMatch(/iteration data/)
    expect(api.execute).not.toHaveBeenCalled()
  })

  it("an APIs folder run's report re-runs that folder's request, labelled as it was", async () => {
    const api = bridge({
      rows: [
        historyRow({
          id: 'run-folder',
          source_label: 'APIs: Users',
          run_plan: JSON.stringify({
            ...SUITE_PLAN,
            suiteId: undefined,
            endpointIds: ['ep-2'],
            environmentId: null,
            folderName: 'Users',
            sourceLabel: 'APIs: Users',
          }),
        }),
      ],
      check: { ok: true },
    })
    render(<Workbench />)
    await openAllRunsReport()

    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(runAgain())
    })
    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1))
    expect(api.execute.mock.calls[0][0]).toMatchObject({
      endpointIds: ['ep-2'],
      environmentId: null,
      sourceLabel: 'APIs: Users',
      folderName: 'Users',
    })
  })

  it("a scheduled run's report re-runs its suite's requests as a manual run of that suite", async () => {
    const api = bridge({
      rows: [
        historyRow({
          id: 'run-nightly',
          source_label: 'Scheduled: Nightly',
          run_plan: JSON.stringify({
            ...SUITE_PLAN,
            folderName: 'Nightly',
            sourceLabel: 'Scheduled: Nightly',
          }),
        }),
      ],
    })
    render(<Workbench />)
    await openAllRunsReport()

    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(runAgain())
    })
    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1))
    expect(api.execute.mock.calls[0][0]).toMatchObject({
      endpointIds: ['item-1'],
      sourceLabel: 'Suite: Login suite',
      folderName: 'Login suite',
    })
  })

  it('a report opened from the Tests overview (outside the runner tab) re-runs its own plan too', async () => {
    const api = bridge()
    render(<Workbench />)
    const results = [row('item-1', 'Login')]
    await act(async () => {
      openOrReuseRunnerTab({
        results,
        report: {
          projectId: PROJECT,
          startedAt: 1,
          completedAt: 2,
          totalEndpoints: 1,
          passedEndpoints: 1,
          failedEndpoints: 0,
          totalAssertions: 0,
          passedAssertions: 0,
          failedAssertions: 0,
          results,
          runPlan: SUITE_PLAN,
        },
        startedAt: 1,
        sourceLabel: 'Suite: Login suite',
        origin: 'suite',
      })
    })
    await screen.findByTestId('runner-results-title')

    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(runAgain())
    })
    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1))
    expect(api.execute.mock.calls[0][0].endpointIds).toEqual(['item-1'])
  })

  it('a request deleted after the report opened: the click asks again, and nothing runs', async () => {
    const api = bridge({
      rows: [historyRow({ id: 'run-1', run_plan: JSON.stringify(SUITE_PLAN) })],
    })
    render(<Workbench />)
    await openAllRunsReport()
    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(false))

    api.checkRunPlan.mockImplementation(() =>
      Promise.resolve({ success: true, data: { ok: false, reason: 'requestsMissing', count: 1 } }),
    )
    await act(async () => {
      fireEvent.click(runAgain())
    })
    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(true))
    expect((runAgain() as HTMLButtonElement).title).toMatch(
      /1 request of this run no longer exists/,
    )
    expect(api.execute).not.toHaveBeenCalled()
  })
})

describe("the live run's own Run Again (issue #361)", () => {
  const liveReport = (plan: Record<string, unknown>): RunnerReport =>
    ({
      projectId: PROJECT,
      startedAt: 1,
      completedAt: 2,
      totalEndpoints: 1,
      passedEndpoints: 1,
      failedEndpoints: 0,
      totalAssertions: 0,
      passedAssertions: 0,
      failedAssertions: 0,
      results: [row('item-1', 'Login')],
      runPlan: plan,
    }) as unknown as RunnerReport

  async function runSuiteFromConfig(api: ReturnType<typeof bridge>): Promise<void> {
    await act(async () => {
      openOrReuseRunnerTab({
        sourceType: 'suite',
        suiteId: 'suite-login',
        folderName: 'Login suite',
      })
    })
    fireEvent.click(await screen.findByTestId('runner-start'))
    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1))
    await api.finish(
      liveReport({
        version: 1,
        suiteId: 'suite-login',
        endpointIds: ['item-1'],
        environmentId: null,
        iterations: 1,
        delay: 0,
        iterationDelay: 0,
        stopOnError: true,
        persistResponses: true,
        keepVariableValues: true,
        folderName: 'Login suite',
        sourceLabel: 'Suite: Login suite',
      }),
    )
    await screen.findByTestId('runner-results-title')
  }

  it('right after the run, Run Again runs the same requests again', async () => {
    const api = bridge()
    render(<Workbench />)
    await runSuiteFromConfig(api)

    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(runAgain())
    })
    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(2))
    const first = api.execute.mock.calls[0][0]
    const again = api.execute.mock.calls[1][0]
    expect(again.endpointIds).toEqual(first.endpointIds)
    expect(again.endpointIds).toEqual(['item-1'])
    expect(again).toMatchObject({
      stopOnError: first.stopOnError,
      iterations: first.iterations,
      delay: first.delay,
      sourceLabel: 'Suite: Login suite',
    })
  })

  it('after All Runs re-arms the tab and Back returns to the results, Run Again still runs that suite run', async () => {
    const api = bridge()
    render(<Workbench />)
    await runSuiteFromConfig(api)

    // All Runs re-arms the tab with no scope: its rows become the APIs tree.
    await act(async () => {
      openOrReuseRunnerTab({ viewAllRuns: true })
    })
    fireEvent.click(await screen.findByText('Back'))
    await screen.findByTestId('runner-results-title')

    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(runAgain())
    })
    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(2))
    expect(api.execute.mock.calls[1][0].endpointIds).toEqual(['item-1'])
  })

  it('a run that used iteration data, finished while away: Run Again sends the same rows again', async () => {
    const api = bridge()
    const data = [{ user: 'alice' }, { user: 'bob' }]
    const plan = {
      ...SUITE_PLAN,
      iterations: 1,
      iterationDataRows: 2,
    }
    // The run ended while its tab was not mounted: the live store still holds it.
    useRunnerLiveStore.setState({
      runs: {
        [liveRunKey('runner-main')]: {
          running: false,
          results: [row('item-1', 'Login'), row('item-1', 'Login')],
          report: liveReport(plan),
          error: null,
          currentIndex: 2,
          totalCount: 2,
          startedAt: 1,
          sourceLabel: 'Suite: Login suite',
          origin: 'suite',
          teardownStarted: false,
          stopRequested: null,
          runTabId: 'runner-main',
          projectId: PROJECT,
          payload: { projectId: PROJECT, endpointIds: ['item-1'], iterationData: data },
        },
      },
    })
    sessionStorage.setItem(`runner-view-${PROJECT}-runner-main`, 'results')
    render(<Workbench />)
    await act(async () => {
      useTabsStore.getState().openTab({ id: 'runner-main', name: 'Runner', protocol: 'runner' })
    })
    await screen.findByTestId('runner-results-title')

    await waitFor(() => expect((runAgain() as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      fireEvent.click(runAgain())
    })
    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1))
    expect(api.execute.mock.calls[0][0]).toMatchObject({
      endpointIds: ['item-1'],
      iterationData: data,
    })
  })
})
