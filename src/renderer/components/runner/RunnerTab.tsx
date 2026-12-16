import { useEffect, useState, useMemo, useCallback, useRef } from 'react'
import { buildExecutePayload, RUNNER_DEFAULTS } from '../../lib/runner-payload'
import {
  applyRunConfigToItems,
  buildSuiteRunConfig,
  parseSuiteRunConfig,
} from '../../lib/suite-run-config'
import { suiteReorderTarget } from '../../lib/suite-reorder'
import type { SuiteRunConfig } from '../../types'
import { Braces, ChevronRight } from 'lucide-react'
import { useWorkspaceStore } from '../../stores/workspace.store'
import { useEnvironmentStore } from '../../stores/environment.store'
import type { TreeNode, HttpMethod } from '../../types'
import RunnerSequence from './RunnerSequence'
import {
  collectEndpointsFromNode,
  collectFolderGroups,
  collectFolderGroupsFromNode,
} from './runner-rows'
import RunnerConfig, { type SchedulePayload } from './RunnerConfig'
import RunnerResults from './RunnerResults'
import { openEndpointTab, openSuiteItemTab } from '../../lib/open-endpoint-tab'
import { runnerKey } from '../../lib/runner-storage'
import { saveDirtyRunItemsBeforeRun } from '../../lib/dirty-run-guard'
import { setRequestCritical } from '../../lib/request-critical'
import { useUIStore, selectRightPanelCollapsed } from '../../stores/ui.store'
import { useTranslation } from '../../lib/i18n'
import { formatDateTime } from '../../lib/format-datetime'
import RunnerVariables from './RunnerVariables'
import RunnerHistory from './RunnerHistory'
import ScheduledTasksView from './ScheduledTasksView'
import TestsHome from './TestsHome'
import type { EndpointRunResult, RunnerReport } from '../../stores/runner.store'
import type { RunPhase } from '../../../shared/runner-verdict'
import type { RunnerExecuteOptions } from '../../../shared/runner-types'
import { runPlanIds, type RunPlan, type RunPlanCheck } from '../../../shared/run-plan'
import {
  askRunPlanCheck,
  iterationDataBlock,
  replayLabels,
  runAgainPayload,
  runPlanOnScreen,
  runPlanOrigin,
  type RunAgainBlock,
} from '../../lib/run-again'
import { readRequestSettingsJson } from '../../../shared/request-settings'
import { lockDragStyles } from '../../lib/drag-lock'
import { revealRunResult, revealTargetFor, type RunOrigin } from '../../lib/reveal-run-result'
import { asRunOrigin, runOriginFromSourceLabel } from '../../lib/runner-source-label'
import RunnerConfigSplit from './RunnerConfigSplit'
import RunnerLiveBanner from './RunnerLiveBanner'
import {
  liveRunKey,
  startLiveRun,
  stopLiveRun,
  takeFinishedRun,
  useRunnerLiveStore,
} from '../../stores/runner-live.store'

/* ── Types ─────────────────────────────────────────────────── */

export interface RunnerEndpointItem {
  id: string
  name: string
  method: HttpMethod
  url: string
  selected: boolean
  /** Non-HTTP rows (MCP runs, issue #161) show the protocol chip, not their placeholder method. */
  protocol?: string
  /** Marked Critical, in its Settings tab or the sequence — a failure stops the run (issue #304). */
  critical?: boolean
  folderName?: string
  /**
   * Lifecycle phase for THIS run (issue #72). Undefined = 'main' (the flow).
   * Setup requests execute once before the flow, teardown once after it — and
   * teardown still executes when the run stops early.
   */
  phase?: RunPhase
}

export interface RunnerFolderGroup {
  folderId: string
  /** Full path ("Module / Auth"), used when the sequence is rendered flat. */
  folderName: string
  /**
   * Leaf name only — what a tree row shows (issue #90). Rendering the full path
   * on every level is what made a nested suite read as a flat list of
   * lookalike labels.
   */
  label: string
  /**
   * Parent folder id, or null at the root. Without this the groups were a flat
   * array whose only clue to the hierarchy was a " / "-joined string, so the
   * structure could be printed but not walked — no expand/collapse, and no way
   * to apply a role to a folder AND everything beneath it.
   */
  parentId: string | null
  endpoints: RunnerEndpointItem[]
  /**
   * The project root runs its folders before its own requests (`orderTreeLevel`).
   * Every other group, a suite's included, runs its requests first.
   */
  foldersFirst?: boolean
}

/* ── Helpers ───────────────────────────────────────────────── */

/**
 * Rows rebuilt from a changed tree keep this tab's selection and phases: they
 * are the plan being prepared, and the tree says nothing about them. Same rule
 * as the suite path's refetch.
 */
function keepRunChoices(
  built: RunnerEndpointItem[],
  prev: RunnerEndpointItem[],
): RunnerEndpointItem[] {
  const prevById = new Map(prev.map((ep) => [ep.id, ep]))
  return built.map((ep) => {
    const p = prevById.get(ep.id)
    return p ? { ...ep, selected: p.selected, phase: p.phase } : ep
  })
}

function findNodeById(nodes: TreeNode[], id: string): TreeNode | null {
  for (const node of nodes) {
    if (node.id === id) return node
    if (node.children) {
      const found = findNodeById(node.children, id)
      if (found) return found
    }
  }
  return null
}

/* ── Resizable divider ─────────────────────────────────────── */

function ResizeDivider({ onDrag }: { onDrag: (dx: number) => void }) {
  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      let lastX = e.clientX
      const onMouseMove = (ev: MouseEvent) => {
        const dx = ev.clientX - lastX
        lastX = ev.clientX
        onDrag(dx)
      }
      const onMouseUp = () => {
        document.removeEventListener('mousemove', onMouseMove)
        document.removeEventListener('mouseup', onMouseUp)
        releaseStyles()
      }
      const releaseStyles = lockDragStyles('col-resize')
      document.addEventListener('mousemove', onMouseMove)
      document.addEventListener('mouseup', onMouseUp)
    },
    [onDrag],
  )

  return (
    <div
      onMouseDown={handleMouseDown}
      className="shrink-0"
      style={{
        width: 5,
        cursor: 'col-resize',
        background: 'transparent',
        position: 'relative',
        zIndex: 10,
      }}
    >
      <div
        style={{
          position: 'absolute',
          top: 0,
          bottom: 0,
          left: 2,
          width: 1,
          background: 'var(--border)',
        }}
      />
    </div>
  )
}

/* ── RunnerTab ─────────────────────────────────────────────── */

interface RunnerTabProps {
  folderId?: string
  tabId?: string
  sessionKey?: string
}

export default function RunnerTab({ folderId, tabId, sessionKey }: RunnerTabProps) {
  // Reactive: the panel titles and toasts follow a language switch at once.
  const { t, locale } = useTranslation()
  const treeData = useWorkspaceStore((s) => s.treeData)
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId)
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId)
  // Share the right-panel collapse flag with the API workbench so the
  // "All variables" toggle behaves identically across screens.
  // Same effective value as the APIs page's RightPanel (issues #251 / #257).
  const rightPanelCollapsed = useUIStore(selectRightPanelCollapsed)
  const setRightPanelCollapsed = useUIStore((s) => s.setRightPanelCollapsed)

  const [endpoints, setEndpoints] = useState<RunnerEndpointItem[]>([])
  const treeScopeRef = useRef<{
    folderId: string | undefined
    suiteFilterIds: Set<string> | null
  } | null>(null)
  const [folderGroups, setFolderGroups] = useState<RunnerFolderGroup[]>([])
  // Persist runner view + selected run id under the tab so tab switches don't
  // bounce the user back to "config" (v1.3.1 §5.11 E11). The key intentionally
  // mirrors the runner-report sessionStorage prefix so cleanup stays local
  // to RunnerTab.
  const viewStorageKey = runnerKey('view', tabId)
  // Set when this tab was opened by an entry point that explicitly asked for the
  // run config without a suite/folder scope (the Command Palette's "Open
  // collection runner"). It lets the config screen survive a remount without
  // loosening the scope guard below for everyone else.
  const explicitConfig = useRef(false)
  const [view, setView] = useState<'home' | 'config' | 'results' | 'history' | 'scheduled'>(() => {
    if (viewStorageKey) {
      const stored = sessionStorage.getItem(viewStorageKey)
      if (stored === 'config-explicit') {
        explicitConfig.current = true
        return 'config'
      }
      // 'config' can only be restored when the tab has a concrete scope
      // (suite or APIs folder). Without one, restoring 'config' produces
      // the dreaded "all 200 endpoints from the project" sequence — the
      // exact screen we removed from every entry point. Fall back to
      // 'home' so the user lands on the curated Tests overview instead.
      if (stored === 'config') {
        try {
          const reportKey = runnerKey('report', tabId)
          const sess = reportKey ? sessionStorage.getItem(reportKey) : null
          const data = sess ? (JSON.parse(sess) as { sourceType?: string; suiteId?: string }) : null
          const hasSuiteScope = data?.sourceType === 'suite' && typeof data.suiteId === 'string'
          if (hasSuiteScope || folderId) return 'config'
        } catch {
          /* fall through to 'home' */
        }
        return 'home'
      }
      if (
        stored === 'home' ||
        stored === 'results' ||
        stored === 'history' ||
        stored === 'scheduled'
      ) {
        return stored
      }
    }
    // Default landing page is the Tests overview (TestsHome), not the runner
    // config. Dropping straight into the run-config screen — with the full
    // APIs collection auto-selected — was disorienting: users open the Tests
    // sidebar expecting an Overview / Recent runs / Test Suites summary,
    // not a 200-endpoint "ready to fire" list. The session-restore branch
    // above still works for tab switches mid-flight (B13). Explicit entry
    // points (TestsHome "New Run", suite right-click, ScheduledTasks picker)
    // flip to 'config' themselves once the user actually asks to run.
    return 'home'
  })
  // Persist the current view whenever it changes so a remount lands here.
  useEffect(() => {
    if (!viewStorageKey) return
    // Keep the sentinel for a scopeless explicit config — writing a plain
    // 'config' would make the guard above bounce the next remount to 'home'.
    const scoped = Boolean(folderId)
    sessionStorage.setItem(
      viewStorageKey,
      view === 'config' && explicitConfig.current && !scoped ? 'config-explicit' : view,
    )
  }, [view, viewStorageKey, folderId])
  // Run settings stay LOCAL to this tab on purpose: a runner tab is per-tab
  // (`tabId`-keyed session storage, the React `key` fix from issue #66), so
  // hoisting them into the global store would make two open runner tabs share
  // one set of checkboxes. Only the defaults are shared — see runner-payload.
  const [delay, setDelay] = useState(RUNNER_DEFAULTS.delay)
  const [iterationDelay, setIterationDelay] = useState(RUNNER_DEFAULTS.iterationDelay)
  const [iterations, setIterations] = useState(RUNNER_DEFAULTS.iterations)
  const [iterationData, setIterationData] = useState<Record<string, unknown>[]>([])
  const [environmentId, setEnvironmentId] = useState('')
  const [stopOnError, setStopOnError] = useState(RUNNER_DEFAULTS.stopOnError)
  const [persistResponses, setPersistResponses] = useState(RUNNER_DEFAULTS.persistResponses)
  const [keepVariableValues, setKeepVariableValues] = useState(RUNNER_DEFAULTS.keepVariableValues)
  // Run-level hook scripts (issue #72). Per-run config, like iterations/delay —
  // deliberately not persisted, see the run-lifecycle notes.
  const [runPreScript, setRunPreScript] = useState('')
  const [runPostScript, setRunPostScript] = useState('')
  // Run FAIL script (issue #267) — once after teardown, only on a red run.
  const [runFailScript, setRunFailScript] = useState('')
  const [runFolderName, setRunFolderName] = useState('')
  // Default radio selection for the RunnerConfig "Choose how to run" block.
  // We bump configRunModeKey whenever a fresh "New Run" lands on the config
  // view, so RunnerConfig snaps the radio back to the requested default even
  // if the user had toggled it earlier. Entering from Scheduled Tasks means
  // the user clearly wants the schedule path — defaulting to 'manual' there
  // hides the schedule fields and forces an extra click.
  const [defaultRunMode, setDefaultRunMode] = useState<'manual' | 'schedule'>('manual')
  const [configRunModeKey, setConfigRunModeKey] = useState(0)

  // Resizable panel widths
  const containerRef = useRef<HTMLDivElement>(null)
  const [sequenceWidth, setSequenceWidth] = useState(360)
  const [variablesWidth, setVariablesWidth] = useState(260)

  // The run in flight lives in the live-run store: this component unmounts
  // whenever another tab is on screen, and the run does not stop for that.
  const liveKey = liveRunKey(tabId)
  const liveRun = useRunnerLiveStore((s) => s.runs[liveKey])
  const isRunning = liveRun?.running ?? false
  /** A past run opened from All Runs / Overview: its rows show, not the live ones. */
  const pastRunStorageKey = runnerKey('past-run', tabId)
  const [pastRunOpen, setPastRunOpen] = useState(
    () => !!pastRunStorageKey && sessionStorage.getItem(pastRunStorageKey) === '1',
  )
  // Survives a tab switch: a report being read does not give way to the live
  // run just because the user looked at another tab.
  useEffect(() => {
    if (!pastRunStorageKey) return
    if (pastRunOpen) sessionStorage.setItem(pastRunStorageKey, '1')
    else sessionStorage.removeItem(pastRunStorageKey)
  }, [pastRunOpen, pastRunStorageKey])
  const live = pastRunOpen ? undefined : liveRun
  /** Why the last run produced nothing (main's error), for the empty results view. */
  const [runError, setRunError] = useState<string | null>(null)
  // Persist the inspected run snapshot too (not just the selectedResultKey).
  // Without this, opening an All Runs detail → switching tabs → coming back
  // restored `view='results'` via runner-view-${tabId} but `results`/`report`
  // stayed at their empty initial state, so the user landed on a blank
  // results page (v1.4.4 §5.6). The one-shot runner-report-${tabId} key
  // can't help because that's consumed by the pre-load effect on the
  // first mount and never repopulated.
  //
  // Read sessionStorage inside each `useState`'s lazy initializer so it
  // happens exactly once, on first mount. An IIFE at component scope would
  // re-run on every render and do an MB-scale JSON.parse per re-render for
  // big runs.
  const runDataStorageKey = runnerKey('run-data', tabId)
  const readStoredRunData = (): {
    results: EndpointRunResult[]
    report: RunnerReport | null
    startedAt: number | null
    origin?: RunOrigin
    sourceLabel?: string
  } | null => {
    if (!runDataStorageKey) return null
    try {
      const stored = sessionStorage.getItem(runDataStorageKey)
      if (!stored) return null
      return JSON.parse(stored) as {
        results: EndpointRunResult[]
        report: RunnerReport | null
        startedAt: number | null
        origin?: RunOrigin
        sourceLabel?: string
      }
    } catch {
      return null
    }
  }
  const [localResults, setResults] = useState<EndpointRunResult[]>(
    () => readStoredRunData()?.results ?? [],
  )
  const [localReport, setReport] = useState<RunnerReport | null>(
    () => readStoredRunData()?.report ?? null,
  )
  const [localStartedAt, setRunStartedAt] = useState<number | null>(
    () => readStoredRunData()?.startedAt ?? null,
  )
  const [runSourceLabel, setRunSourceLabel] = useState<string>(
    () => readStoredRunData()?.sourceLabel ?? 'Runner',
  )
  const results = live ? live.results : localResults
  const report = live ? live.report : localReport
  const runStartedAt = live ? live.startedAt : localStartedAt
  /**
   * What the run on screen was started with, while it is still in memory: a run
   * this tab started (handleRun, Quick Run, Run Again). Its iteration data rows
   * live only here — the report's plan keeps their count (issue #361). Null for
   * a past run opened from All Runs / Overview and after a remount.
   */
  const [localPayload, setLocalPayload] = useState<RunnerExecuteOptions | null>(null)
  const resultsPayload = live ? (live.payload ?? null) : localPayload
  // Where the results ON SCREEN came from — what reveal / open route by
  // (issue #302). Not `runOrigin`: that is the tab's scope, the next Run's
  // label, and a past run opened from All Runs may come from anywhere. A
  // past suite run in a fresh Runner tab looked its suite-item ids up in the
  // APIs tree ("request no longer exists"). Restored with the run snapshot;
  // a snapshot without it falls back to the scope (applied on mount below).
  const [storedResultsOrigin] = useState<RunOrigin | null>(() =>
    asRunOrigin(readStoredRunData()?.origin),
  )
  const [localOrigin, setResultsOrigin] = useState<RunOrigin>(
    () => storedResultsOrigin ?? (folderId ? 'apis' : 'runner'),
  )
  const resultsOrigin = live ? live.origin : localOrigin
  // Persist the currently inspected result so leaving + returning to the
  // tab (or switching between Overview / All Runs and back to a results
  // view) does not drop the user back to an unscoped blank state
  // (v1.4.2 T-5.6, T-12.5).
  const resultsStorageKey = runnerKey('results', tabId)
  const [selectedResultKey, setSelectedResultKey] = useState<string | null>(() => {
    if (!resultsStorageKey) return null
    try {
      const stored = sessionStorage.getItem(resultsStorageKey)
      if (!stored) return null
      const parsed = JSON.parse(stored) as { selectedResultKey?: string | null }
      return parsed.selectedResultKey ?? null
    } catch {
      return null
    }
  })
  // Persist `selectedResultKey` so the detail panel survives tab switches
  // (v1.4.2 T-5.6). State that the user does not mind being re-derived
  // (results, report) is rebuilt by the runner-report sessionStorage
  // bridge.
  useEffect(() => {
    if (!resultsStorageKey) return
    if (selectedResultKey) {
      sessionStorage.setItem(resultsStorageKey, JSON.stringify({ selectedResultKey }))
    } else {
      sessionStorage.removeItem(resultsStorageKey)
    }
  }, [selectedResultKey, resultsStorageKey])

  // Mirror the full run snapshot (results / report / startedAt) so a tab
  // switch + return doesn't blank the results detail view. Only persists
  // when there's actually a run to remember — clears the key otherwise.
  //
  // Skip while a run is in flight: progress ticks fire `setResults` after
  // every endpoint, and a 200-endpoint run would serialise + write the
  // entire result blob to sessionStorage 200 times (MB-scale writes on
  // the main thread, plus a real risk of `QuotaExceededError` on big
  // runs). We only need the final snapshot — the next `isRunning=false`
  // transition will trigger this effect once with the complete data,
  // because `results`/`report` change on completion too. A past report open
  // during a run is a different matter: it does not tick, it is what a tab
  // switch must bring back, and the run's own snapshot comes when it ends.
  useEffect(() => {
    if (!runDataStorageKey) return
    if (isRunning && !pastRunOpen) return
    if (results.length > 0 || report) {
      try {
        sessionStorage.setItem(
          runDataStorageKey,
          JSON.stringify({
            results,
            report,
            startedAt: runStartedAt,
            origin: resultsOrigin,
            sourceLabel: runSourceLabel,
          }),
        )
      } catch (err) {
        // QuotaExceededError on a huge run — drop the snapshot rather
        // than crashing the tab. Users still see the live results in
        // memory; only the tab-switch restore path is degraded.
        console.warn('runner: failed to persist run snapshot:', (err as Error).message)
      }
    } else {
      sessionStorage.removeItem(runDataStorageKey)
    }
  }, [
    isRunning,
    pastRunOpen,
    results,
    report,
    runStartedAt,
    resultsOrigin,
    runSourceLabel,
    runDataStorageKey,
  ])

  // Origin tracking: 'apis' if opened via right-click Run on APIs tree, 'suite' if from Test Suite, 'runner' otherwise
  const [runOrigin, setRunOrigin] = useState<'apis' | 'suite' | 'runner'>(
    folderId ? 'apis' : 'runner',
  )

  // A run that ended becomes this tab's results — also when it ended while the
  // tab was not on screen (then this runs on the way back).
  useEffect(() => {
    if (!liveRun || liveRun.running) return
    const done = takeFinishedRun(liveKey)
    if (!done) return
    setRunError(done.error)
    if (pastRunOpen) return
    setResults(done.results)
    setReport(done.report)
    setRunStartedAt(done.startedAt)
    setRunSourceLabel(done.sourceLabel)
    setResultsOrigin(done.origin)
    setLocalPayload(done.payload ?? null)
  }, [liveKey, liveRun, pastRunOpen])

  // Track pending autoRun data so we can trigger after endpoints are loaded
  const pendingAutoRunRef = useRef<{
    endpointIds: string[]
    folderName?: string
    sourceType?: 'suite' | 'apis' | 'runner'
  } | null>(null)

  // When the tab was opened from a Test Suite, hold onto the suite's endpoint
  // IDs for the lifetime of the tab — the tree-collection effect must keep
  // filtering even after the initial auto-run completes (Bug 2). Lazy init
  // reads sessionStorage so the filter is correct on the FIRST render, but
  // the value is also re-derived in the sessionStorage effect below whenever
  // the tab is reused with a fresh sessionKey (switching between suites).
  const [suiteFilterIds, setSuiteFilterIds] = useState<Set<string> | null>(() => {
    if (!tabId) return null
    try {
      const reportKey = runnerKey('report', tabId)
      const stored = reportKey ? sessionStorage.getItem(reportKey) : null
      if (!stored) return null
      const data = JSON.parse(stored) as {
        sourceType?: string
        endpointIds?: string[]
      }
      // Only auto-run paths bring endpointIds; the browse-only suite click
      // leaves them undefined and the suite-items effect handles the list.
      if (data.sourceType === 'suite' && Array.isArray(data.endpointIds)) {
        return new Set(data.endpointIds)
      }
    } catch {
      /* ignore */
    }
    return null
  })

  // When suite items are passed (post-refactor self-contained model), they're
  // NOT in the APIs treeData — they live in `test_suite_items`. Hold the
  // suite id so the dedicated effect below can fetch + render them directly,
  // bypassing the tree filter that only works for endpoint ids.
  const [suiteIdForRunner, setSuiteIdForRunner] = useState<string | null>(() => {
    if (!tabId) return null
    try {
      const reportKey = runnerKey('report', tabId)
      const stored = reportKey ? sessionStorage.getItem(reportKey) : null
      if (!stored) return null
      const data = JSON.parse(stored) as { sourceType?: string; suiteId?: string }
      if (data.sourceType === 'suite' && typeof data.suiteId === 'string') {
        return data.suiteId
      }
    } catch {
      /* ignore */
    }
    return null
  })

  /**
   * Which suite's persisted run config has already been loaded into this tab
   * (issue #100). The suite-items effect loads the config on its FIRST fetch
   * per suite — one sequential async path, so saved options land in the same
   * render batch as the endpoints and no load-order race exists. Event-driven
   * refetches (`tests:suite-item-changed`) skip the config and merge the
   * user's current in-session toggles instead. Reset by `handleNewRun` so
   * re-picking a suite reloads its saved config.
   */
  const configLoadedForSuiteRef = useRef<string | null>(null)

  /*
   * The tab's opening instructions, split into two halves that live for
   * different lengths of time (issue #93).
   *
   * SCOPE — which suite this tab is running, its name, its endpoint filter, and
   * any report it was opened to display — describes what the tab IS, and is
   * re-applied on every mount. Switching tabs unmounts this component, so
   * anything held only in React state is gone when the user comes back.
   *
   * INTENT — auto-run, the landing view, "open in schedule mode" — describes
   * what the tab should DO once, at the moment it was opened. Re-applying it on
   * a remount would restart a finished run and drag the user back to the screen
   * they had navigated away from.
   *
   * The payload used to be deleted the moment it was read, which collapsed both
   * halves into "one mount only": returning to a suite's runner tab found no
   * suiteId, concluded the tab had no scope, and fell back to the Tests
   * overview — the reported symptom. Intent is now marked as spent against the
   * session token instead, so a fresh Run on the same tab (new token) still
   * arms it.
   */
  useEffect(() => {
    if (!tabId) return
    const reportKey = runnerKey('report', tabId)
    const stored = reportKey ? sessionStorage.getItem(reportKey) : null
    if (!stored) return

    let data: {
      viewHome?: boolean
      viewAllRuns?: boolean
      viewScheduledTasks?: boolean
      sourceType?: string
      suiteId?: string
      endpointIds?: string[]
      folderName?: string
      autoRun?: boolean
      scheduleMode?: boolean
      results?: EndpointRunResult[]
      report?: RunnerReport
      startedAt?: number
      sourceLabel?: string
      origin?: string
    }
    try {
      data = JSON.parse(stored)
    } catch {
      return
    }

    const isSuite = data.sourceType === 'suite' && typeof data.suiteId === 'string'
    const isReport = Array.isArray(data.results)

    // ─── SCOPE — applied on every mount ───
    if (isSuite) {
      // Covers both "Run Suite" (carries endpointIds) and browse-only from
      // clicking the suite name (no endpointIds). The suite-items effect
      // fetches everything from `suiteId`.
      if (data.folderName) setRunFolderName(data.folderName)
      setRunOrigin('suite')
      if (!storedResultsOrigin) setResultsOrigin('suite')
      setSuiteFilterIds(Array.isArray(data.endpointIds) ? new Set(data.endpointIds) : null)
      setSuiteIdForRunner(data.suiteId ?? null)
    } else if (data.autoRun && data.endpointIds) {
      if (data.folderName) setRunFolderName(data.folderName)
      if (data.sourceType === 'apis') {
        setRunOrigin('apis')
        if (!storedResultsOrigin) setResultsOrigin('apis')
      }
      setSuiteFilterIds(null)
      setSuiteIdForRunner(null)
    }

    // A report carried in the payload is deliberately NOT re-applied here.
    // Results already survive a remount on their own, through the dedicated
    // `runner-run-data-${tabId}` snapshot and its lazy initialisers above, and
    // that snapshot is the fresher of the two: a tab opened on an old report
    // and then re-run would otherwise have the payload's stale results written
    // back over the new ones on the next tab switch.

    // ─── INTENT — once per session token ───
    const spentKey = runnerKey('report-spent', tabId) ?? ''
    const token = sessionKey ?? ''
    if (sessionStorage.getItem(spentKey) === token) return
    // An auto-run is spent when it is picked up, once the endpoints have loaded
    // (the effect below). Leaving before that unmounts this component with the
    // pending ref, and the run has to be armed again on return.
    const armsAutoRun =
      !data.viewHome &&
      !data.viewAllRuns &&
      !data.viewScheduledTasks &&
      !!data.autoRun &&
      Array.isArray(data.endpointIds)
    if (!armsAutoRun) sessionStorage.setItem(spentKey, token)

    if (data.viewHome) {
      setView('home')
    } else if (data.viewAllRuns) {
      setView('history')
    } else if (data.viewScheduledTasks) {
      setView('scheduled')
    } else if (isSuite) {
      if (data.autoRun && Array.isArray(data.endpointIds)) {
        pendingAutoRunRef.current = {
          endpointIds: data.endpointIds,
          folderName: data.folderName,
          sourceType: 'suite',
        }
      }
      // When the suite was opened explicitly to schedule it (ScheduledTasksView
      // → "New Run" → pick suite), snap the radio in RunnerConfig to
      // "Schedule runs" so the user doesn't have to toggle it manually.
      if (data.scheduleMode) {
        setDefaultRunMode('schedule')
        setConfigRunModeKey((k) => k + 1)
      }
      // Force the config view — the runner tab is reused, and a previous
      // session (TestsHome, All Runs, prior results) may have parked it
      // on another view. Auto-run paths flip to 'results' on their own.
      setView('config')
    } else if (data.autoRun && data.endpointIds) {
      pendingAutoRunRef.current = {
        endpointIds: data.endpointIds,
        folderName: data.folderName,
        sourceType: data.sourceType as 'suite' | 'apis' | 'runner' | undefined,
      }
    } else if (isReport) {
      // A past run opened from the Tests overview (PageWelcome → TestsHome):
      // same rule as All Runs' `handleViewReport` (issue #302).
      setResults(data.results ?? [])
      setReport(data.report ?? null)
      setRunStartedAt(data.startedAt ?? 0)
      // A row key names a row of ONE run; a key left from another run would
      // open an unrelated row of this one.
      setSelectedResultKey(null)
      setRunSourceLabel(data.sourceLabel || 'Runner')
      setResultsOrigin(asRunOrigin(data.origin) ?? runOriginFromSourceLabel(data.sourceLabel))
      setLocalPayload(null)
      setPastRunOpen(true)
      setView('results')
    }
    // `storedResultsOrigin` is mount-time state and never changes.
  }, [tabId, sessionKey, storedResultsOrigin])

  // Auto-run: once endpoints are loaded and we have pending autoRun, select & run
  useEffect(() => {
    const pending = pendingAutoRunRef.current
    if (!pending || endpoints.length === 0) return
    pendingAutoRunRef.current = null
    // Spent here and not in the timer below: the timer is not cancelled by an
    // unmount, so a return within it must not arm a second run.
    const spentKey = runnerKey('report-spent', tabId)
    if (spentKey) sessionStorage.setItem(spentKey, sessionKey ?? '')
    setPastRunOpen(false)

    const targetIds = new Set(pending.endpointIds)
    // Select only the target endpoints
    setEndpoints((eps) => eps.map((ep) => ({ ...ep, selected: targetIds.has(ep.id) })))
    setFolderGroups((groups) =>
      groups.map((g) => ({
        ...g,
        endpoints: g.endpoints.map((ep) => ({ ...ep, selected: targetIds.has(ep.id) })),
      })),
    )

    // Trigger run after a tick so state is updated
    setTimeout(async () => {
      // Build selected list directly from pending IDs matched against current endpoints
      const matched = endpoints.filter((ep) => targetIds.has(ep.id))
      if (matched.length === 0) return

      // Quick Run bypasses the config screen, so the configured-run dirty guard
      // (handleRun) never fires here. Flush dirty edits the same way so a
      // freshly-edited request isn't executed against its stale saved snapshot.
      await saveDirtyRunItemsBeforeRun(matched.map((ep) => ep.id))

      const labelName = pending.folderName || runFolderName
      const origin = pending.sourceType || (folderId ? 'apis' : 'runner')
      const sourceLabel =
        origin === 'suite' && labelName
          ? `Suite: ${labelName}`
          : origin === 'apis' && labelName
            ? `APIs: ${labelName}`
            : 'Runner'
      setRunOrigin(origin)

      void startLiveRun({
        tabId,
        totalCount: matched.length,
        sourceLabel,
        origin,
        onStart: () => {
          setView('results')
          setRunError(null)
          setResults([])
          setReport(null)
          setSelectedResultKey(null)
          setLocalPayload(null)
        },
        payload:
          // Quick Run is the THIRD caller of `runner:execute`, and it was still
          // assembling its payload by hand — dropping `stopOnError` and
          // `persistResponses` exactly as the runner tab used to. Going through
          // the shared builder makes every future run setting a compile error
          // here too, which is the only thing that stops this recurring.
          buildExecutePayload(
            {
              projectId: activeProjectId || '',
              endpointIds: matched.map((ep) => ep.id),
              environmentId: environmentId || undefined,
              workspaceId: activeWorkspaceId || undefined,
              iterationData: iterationData.length > 0 ? iterationData : undefined,
              folderName: pending.folderName || runFolderName || undefined,
              sourceLabel,
              runTabId: tabId,
            },
            {
              delay,
              iterationDelay,
              iterations,
              stopOnError,
              persistResponses,
              keepVariableValues,
            },
          ),
      })
    }, 100)
  }, [
    endpoints,
    activeProjectId,
    activeWorkspaceId,
    environmentId,
    delay,
    iterationDelay,
    iterations,
    iterationData,
    runFolderName,
    folderId,
    keepVariableValues,
    stopOnError,
    persistResponses,
    tabId,
    sessionKey,
  ])

  // Collect endpoints and folder groups from the target folder/module.
  // When the tab was opened from a Test Suite, only the suite's endpoints
  // are surfaced — otherwise the user would see (and be able to re-run)
  // every endpoint in the project (Bug 2).
  useEffect(() => {
    // Suite-with-suiteId path is handled by the dedicated effect below —
    // suite items live in their own table, not in the APIs treeData.
    if (suiteIdForRunner) return

    // Another folder or suite is a new plan; the same scope with a changed tree
    // (a save, a Critical toggle) is the plan being prepared.
    const sameScope =
      treeScopeRef.current?.folderId === folderId &&
      treeScopeRef.current?.suiteFilterIds === suiteFilterIds
    treeScopeRef.current = { folderId, suiteFilterIds }
    const applyEndpoints = (eps: RunnerEndpointItem[]): void =>
      setEndpoints((prev) => (sameScope ? keepRunChoices(eps, prev) : eps))
    const applyGroups = (groups: RunnerFolderGroup[]): void =>
      setFolderGroups((prev) => {
        if (!sameScope) return groups
        const prevRows = prev.flatMap((g) => g.endpoints)
        return groups.map((g) => ({ ...g, endpoints: keepRunChoices(g.endpoints, prevRows) }))
      })

    if (!folderId) {
      const all: RunnerEndpointItem[] = []
      for (const root of treeData) {
        all.push(...collectEndpointsFromNode(root))
      }
      const eps = suiteFilterIds ? all.filter((ep) => suiteFilterIds.has(ep.id)) : all
      applyEndpoints(eps)
      applyGroups(suiteFilterIds ? [] : collectFolderGroups(treeData))
      setRunFolderName(suiteFilterIds ? runFolderName || 'Suite' : treeData[0]?.label || 'All')
      return
    }

    const node = findNodeById(treeData, folderId)
    if (node) {
      const collected = collectEndpointsFromNode(node)
      const eps = suiteFilterIds ? collected.filter((ep) => suiteFilterIds.has(ep.id)) : collected
      applyEndpoints(eps)
      setRunFolderName(node.label)
      if (node.type === 'folder' || node.type === 'module') {
        const groups: RunnerFolderGroup[] = []
        collectFolderGroupsFromNode(node, groups)
        applyGroups(
          groups.length > 0
            ? groups
            : [
                {
                  folderId: node.id,
                  folderName: node.label,
                  label: node.label,
                  parentId: null,
                  endpoints: eps,
                },
              ],
        )
      }
    }
  }, [folderId, treeData, suiteFilterIds, suiteIdForRunner])

  // Test-Suite path: items live in `test_suite_items`, not in APIs treeData,
  // so fetch them directly and build the run sequence from suite-item rows.
  // Folders (when present) become the group labels — same shape Postman uses.
  useEffect(() => {
    if (!suiteIdForRunner) return
    let cancelled = false

    const fetchAndApply = async () => {
      const res = await window.api?.testSuite?.listEndpoints?.(suiteIdForRunner)
      if (cancelled || !res?.success || !res.data) return
      const { items = [], folders = [] } = res.data as {
        items: Array<{
          id: string
          name: string
          method: string | null
          url: string | null
          folder_id: string | null
          protocol?: string
          request_schema?: string | null
        }>
        // `parent_id` has always been in the row (suite folders nest); the
        // runner simply never read it, which is why a two-level suite arrived
        // here as one flat level of groups (issue #90).
        folders: Array<{ id: string; name: string; parent_id?: string | null }>
      }

      // Nothing to run: a Quick Run waiting on this load is over, so it cannot
      // start by itself on a later visit if the suite has gained items by then.
      if (items.length === 0 && pendingAutoRunRef.current) {
        pendingAutoRunRef.current = null
        const spentKey = runnerKey('report-spent', tabId)
        if (spentKey) sessionStorage.setItem(spentKey, sessionKey ?? '')
      }

      // Persisted per-suite run configuration (issue #100): loaded once per
      // suite, on the first items fetch, so saved options reach their state in
      // the same render batch as the endpoints themselves. A missing / corrupt
      // config falls through to defaults — it must never block suite open.
      let config: SuiteRunConfig | null = null
      if (configLoadedForSuiteRef.current !== suiteIdForRunner) {
        try {
          const cfgRes = await window.api?.testSuite?.getRunConfig?.(suiteIdForRunner)
          if (cfgRes?.success) config = parseSuiteRunConfig(cfgRes.data)
          else if (cfgRes) console.warn('runner: failed to load suite run config:', cfgRes.error)
        } catch (err) {
          console.warn('runner: failed to load suite run config:', (err as Error).message)
        }
        if (cancelled) return
        /*
         * Marked only once the load has actually SURVIVED to here. Marking it
         * before the await meant a cancelled effect — this one re-runs
         * whenever its deps change — left the suite flagged as "config
         * loaded" while nothing had been applied, and the next run skipped
         * the load for good. That is why the saved config came back only
         * after a detour through another tab: the remount reset the ref
         * (issue #100 retest).
         */
        configLoadedForSuiteRef.current = suiteIdForRunner
        if (config) {
          setDelay(config.delay)
          setIterationDelay(config.iterationDelay)
          setIterations(config.iterations)
          setStopOnError(config.stopOnError)
          setPersistResponses(config.persistResponses)
          setKeepVariableValues(config.keepVariableValues)
          setEnvironmentId(config.environmentId ?? '')
          setRunPreScript(config.runPreScript ?? '')
          setRunPostScript(config.runPostScript ?? '')
          setRunFailScript(config.runFailScript ?? '')
        }
      }
      const savedConfig = config

      const toRunnerItem = (it: (typeof items)[number]): RunnerEndpointItem => ({
        id: it.id,
        name: it.name,
        method: (it.method || 'GET').toUpperCase() as HttpMethod,
        url: it.url || '',
        selected: true,
        protocol: it.protocol,
        // The suite item's OWN flag (issue #304) — items are copies.
        ...(readRequestSettingsJson(it.request_schema).critical ? { critical: true } : {}),
      })

      /**
       * selected/phase for the freshly fetched rows. Refetches (rename /
       * reorder events) MERGE the user's current in-session state — before
       * this, any drag-reorder rebuilt the list with everything re-selected
       * and every lifecycle role dropped. On the first load per suite the
       * saved config is applied on top (prev state is empty then anyway).
       */
      const decorate = (built: RunnerEndpointItem[], prevById: Map<string, RunnerEndpointItem>) => {
        let next = built.map((it) => {
          const p = prevById.get(it.id)
          return p ? { ...it, selected: p.selected, phase: p.phase } : it
        })
        if (savedConfig) next = applyRunConfigToItems(next, savedConfig)
        return next
      }

      setEndpoints((prev) =>
        decorate(items.map(toRunnerItem), new Map(prev.map((ep) => [ep.id, ep]))),
      )

      if (folders.length > 0) {
        // One group per suite folder — including empty ones, so a nested
        // folder's parent chain stays intact. Items at the suite root get no
        // group at all and render at the top level of the sequence, which is
        // where they live in the Tests sidebar.
        const byId = new Map(folders.map((f) => [f.id, f]))
        const pathOf = (id: string): string => {
          const parts: string[] = []
          const seen = new Set<string>()
          let cur: string | null | undefined = id
          while (cur && !seen.has(cur)) {
            seen.add(cur)
            const f = byId.get(cur)
            if (!f) break
            parts.unshift(f.name)
            cur = f.parent_id ?? null
          }
          return parts.join(' / ')
        }
        // Functional updater for the same reason as `setEndpoints` above: the
        // previous groups carry the user's in-session selected/phase state and
        // must survive an event-driven refetch. Group construction is pure, so
        // rebuilding inside the updater is double-invoke safe.
        setFolderGroups((prevGroups) => {
          const prevById = new Map<string, RunnerEndpointItem>()
          for (const g of prevGroups) {
            for (const ep of g.endpoints) prevById.set(ep.id, ep)
          }
          const groups: RunnerFolderGroup[] = folders.map((f) => ({
            folderId: f.id,
            folderName: pathOf(f.id),
            label: f.name,
            parentId: f.parent_id ?? null,
            endpoints: [],
          }))
          const groupById = new Map(groups.map((g) => [g.folderId, g]))
          for (const it of items) {
            if (!it.folder_id) continue
            groupById.get(it.folder_id)?.endpoints.push(toRunnerItem(it))
          }
          for (const g of groups) {
            g.endpoints = decorate(g.endpoints, prevById)
          }
          return groups
        })
      } else {
        setFolderGroups([])
      }
    }

    fetchAndApply()

    // Refetch whenever a suite item is renamed / reordered / created via any
    // sibling component (TestsPanel sidebar, URL-bar Save, tab rename). The
    // same event drives the sidebar refresh, so both surfaces stay in sync.
    const refetch = () => {
      void fetchAndApply()
    }
    window.addEventListener('tests:suite-item-changed', refetch)
    return () => {
      cancelled = true
      window.removeEventListener('tests:suite-item-changed', refetch)
    }
    // `runFolderName` is deliberately NOT a dependency: nothing in this effect
    // reads it, but it is set from the session payload right after mount, and
    // as a dep that turned every suite open into cancel-and-refetch — the
    // churn the config load was losing its race against.
  }, [suiteIdForRunner])

  const toggleEndpoint = useCallback((id: string) => {
    setEndpoints((eps) => eps.map((ep) => (ep.id === id ? { ...ep, selected: !ep.selected } : ep)))
    setFolderGroups((groups) =>
      groups.map((g) => ({
        ...g,
        endpoints: g.endpoints.map((ep) => (ep.id === id ? { ...ep, selected: !ep.selected } : ep)),
      })),
    )
  }, [])

  const selectAll = useCallback(() => {
    setEndpoints((eps) => eps.map((ep) => ({ ...ep, selected: true })))
    setFolderGroups((groups) =>
      groups.map((g) => ({
        ...g,
        endpoints: g.endpoints.map((ep) => ({ ...ep, selected: true })),
      })),
    )
  }, [])

  const deselectAll = useCallback(() => {
    setEndpoints((eps) => eps.map((ep) => ({ ...ep, selected: false })))
    setFolderGroups((groups) =>
      groups.map((g) => ({
        ...g,
        endpoints: g.endpoints.map((ep) => ({ ...ep, selected: false })),
      })),
    )
  }, [])

  const setEndpointPhase = useCallback((id: string, phase: RunPhase) => {
    const apply = (ep: RunnerEndpointItem): RunnerEndpointItem =>
      ep.id === id ? { ...ep, phase } : ep
    setEndpoints((eps) => eps.map(apply))
    setFolderGroups((groups) => groups.map((g) => ({ ...g, endpoints: g.endpoints.map(apply) })))
  }, [])

  const setEndpointCritical = useCallback(
    async (id: string, critical: boolean) => {
      if (!(await setRequestCritical(id, critical))) return
      const apply = (ep: RunnerEndpointItem): RunnerEndpointItem =>
        ep.id === id ? { ...ep, critical } : ep
      setEndpoints((eps) => eps.map(apply))
      setFolderGroups((groups) => groups.map((g) => ({ ...g, endpoints: g.endpoints.map(apply) })))
      // The tree and the suite list read the flag off the row; a Runner opened
      // later builds its rows from them.
      if (suiteIdForRunner) window.dispatchEvent(new CustomEvent('tests:suite-item-changed'))
      else void useWorkspaceStore.getState().refreshTree()
    },
    [suiteIdForRunner],
  )

  /**
   * Every request id at or below `folderId`, including nested folders.
   *
   * Folder-level roles and the folder checkbox both need it (issue #90): a role
   * on a folder that skipped its subfolders would be a trap — the folder reads
   * "Teardown" while half the requests inside it still run in the flow.
   */
  const collectFolderEndpointIds = useCallback(
    (folderId: string, groups: RunnerFolderGroup[]): Set<string> => {
      const childrenOf = new Map<string, RunnerFolderGroup[]>()
      for (const g of groups) {
        const key = g.parentId ?? '__root__'
        const list = childrenOf.get(key)
        if (list) list.push(g)
        else childrenOf.set(key, [g])
      }
      const ids = new Set<string>()
      // Iterative walk with a visited set: `parentId` comes from a DB column,
      // and a cycle there must not hang the UI.
      const queue = groups.filter((g) => g.folderId === folderId)
      const visited = new Set<string>()
      while (queue.length > 0) {
        const g = queue.shift()!
        if (visited.has(g.folderId)) continue
        visited.add(g.folderId)
        for (const ep of g.endpoints) ids.add(ep.id)
        queue.push(...(childrenOf.get(g.folderId) ?? []))
      }
      return ids
    },
    [],
  )

  /**
   * Apply a patch to every request at or below a folder, in BOTH stores.
   *
   * The flat `endpoints` list is what actually runs (`handleRun` splits from
   * it) and `folderGroups` is what the sequence draws, so a folder-level action
   * that touched only one of them would show a role the run then ignored.
   *
   * The id set is resolved from the `folderGroups` in scope rather than inside
   * a `setState` updater — an updater must stay pure, and React may invoke it
   * more than once.
   */
  const patchFolder = useCallback(
    (folderId: string, patch: Partial<RunnerEndpointItem>) => {
      const ids = collectFolderEndpointIds(folderId, folderGroups)
      if (ids.size === 0) return
      const apply = (ep: RunnerEndpointItem): RunnerEndpointItem =>
        ids.has(ep.id) ? { ...ep, ...patch } : ep
      setEndpoints((eps) => eps.map(apply))
      setFolderGroups((groups) => groups.map((g) => ({ ...g, endpoints: g.endpoints.map(apply) })))
    },
    [collectFolderEndpointIds, folderGroups],
  )

  /** Apply a lifecycle role to a whole folder — subfolders included (issue #90). */
  const setFolderPhase = useCallback(
    (folderId: string, phase: RunPhase) => patchFolder(folderId, { phase }),
    [patchFolder],
  )

  /** Select / deselect a folder and everything beneath it. */
  const toggleFolder = useCallback(
    (folderId: string, selected: boolean) => patchFolder(folderId, { selected }),
    [patchFolder],
  )

  /** Split the selection into the three run phases. Order inside each phase
   *  follows the sequence list; the run order is always setup → flow → teardown. */
  const splitByPhase = useCallback((items: RunnerEndpointItem[]) => {
    const ids = (phase: RunPhase) =>
      items.filter((ep) => (ep.phase ?? 'main') === phase).map((ep) => ep.id)
    return { setupIds: ids('setup'), mainIds: ids('main'), teardownIds: ids('teardown') }
  }, [])

  // "Start run" needs at least one FLOW request — a run made only of fixtures
  // and cleanup has nothing to test, and the main process rejects an empty
  // endpointIds list anyway.
  const selectedCount = useMemo(
    () => endpoints.filter((ep) => ep.selected && (ep.phase ?? 'main') === 'main').length,
    [endpoints],
  )

  const handleRun = useCallback(async () => {
    const selected = endpoints.filter((ep) => ep.selected)
    if (selected.length === 0) return
    const { setupIds, mainIds, teardownIds } = splitByPhase(selected)
    if (mainIds.length === 0) return

    // Persist the active tab if it's a dirty member of this run (so the run uses
    // fresh data, not the stale DB snapshot) + warn about other dirty run items.
    await saveDirtyRunItemsBeforeRun(selected.map((ep) => ep.id))

    const sourceLabel =
      runOrigin === 'suite' && runFolderName
        ? `Suite: ${runFolderName}`
        : runOrigin === 'apis' && runFolderName
          ? `APIs: ${runFolderName}`
          : 'Runner'

    await startLiveRun({
      tabId,
      totalCount: selected.length,
      sourceLabel,
      origin: runOrigin,
      onStart: () => {
        setView('results')
        setPastRunOpen(false)
        setRunError(null)
        setResults([])
        setReport(null)
        setSelectedResultKey(null)
        setLocalPayload(null)
      },
      payload: buildExecutePayload(
        {
          projectId: activeProjectId || '',
          endpointIds: mainIds,
          setupEndpointIds: setupIds.length > 0 ? setupIds : undefined,
          teardownEndpointIds: teardownIds.length > 0 ? teardownIds : undefined,
          runPreScript: runPreScript.trim() || undefined,
          runPostScript: runPostScript.trim() || undefined,
          runFailScript: runFailScript.trim() || undefined,
          environmentId: environmentId || undefined,
          workspaceId: activeWorkspaceId || undefined,
          iterationData: iterationData.length > 0 ? iterationData : undefined,
          folderName: runFolderName || undefined,
          sourceLabel,
          runTabId: tabId,
        },
        { delay, iterationDelay, iterations, stopOnError, persistResponses, keepVariableValues },
      ),
    })
  }, [
    endpoints,
    activeProjectId,
    activeWorkspaceId,
    environmentId,
    delay,
    iterationDelay,
    iterations,
    iterationData,
    runFolderName,
    runOrigin,
    keepVariableValues,
    // These two were absent while the payload ignored them; now that the payload
    // carries them, leaving them out would freeze whatever value they had when
    // another dep last changed — a stale checkbox reaching the run.
    stopOnError,
    persistResponses,
    runPreScript,
    runPostScript,
    runFailScript,
    splitByPhase,
    tabId,
  ])

  /**
   * True once the run has reached cleanup. Derived from the results the
   * progress stream has already delivered rather than kept as its own state,
   * so it can't drift from what the user is looking at, and a new run clears it
   * for free (`setResults([])`).
   *
   * It decides two things on screen: the safe Stop leaves (it has no flow left
   * to end, issue #92) and the hard stop's title switches to what it would now
   * abandon. Main used to infer the "abandon cleanup" intent from a second
   * click landing after teardown began, which made cleanup finish only partway,
   * seemingly at random.
   */
  const inTeardown = useMemo(
    () => live?.teardownStarted || results.some((r) => r.phase === 'teardown'),
    [live?.teardownStarted, results],
  )

  /**
   * Graceful Stop (issue #91): end the flow, let cleanup finish.
   *
   * Note what this does NOT read: `inTeardown`. An earlier version escalated to
   * a hard stop once cleanup had begun, which put a destructive action behind
   * the safe button partway through the run — the exact inference issue #84
   * removed from the main process, smuggled back into the renderer. Intent
   * comes from WHICH button was pressed and from nothing else, so this one can
   * be pressed any number of times, at any moment, and cleanup still completes.
   */
  const handleStop = useCallback(() => {
    stopLiveRun(tabId, 'graceful')
  }, [tabId])

  /**
   * Direct Stop: nothing after this click runs — the request on the wire is
   * aborted, cleanup is abandoned. Deliberately a SEPARATE button from Stop;
   * the old single control had to guess which of the two the user meant.
   */
  const handleStopDirect = useCallback(() => {
    stopLiveRun(tabId, 'direct')
  }, [tabId])

  const handleNewRun = useCallback((mode?: 'manual' | 'schedule' | unknown) => {
    // Defensive guard: this callback is wired to several <button onClick>
    // sites (TestsHome, RunnerResults, RunnerHistory). React passes the
    // SyntheticEvent as the first argument from those bindings — without
    // this guard we'd stash a MouseEvent into `defaultRunMode`, which then
    // poisons `RunnerConfig` state and renders a blank workbench (B5).
    const safeMode: 'manual' | 'schedule' = mode === 'schedule' ? 'schedule' : 'manual'
    setDefaultRunMode(safeMode)
    setConfigRunModeKey((k) => k + 1)
    setView('config')
    setResults([])
    setReport(null)
    setSelectedResultKey(null)
    setLocalPayload(null)
    // Reset the suite scope. "New Run" is a fresh start — the user
    // explicitly wants the APIs-tree picker, not the previously-loaded
    // suite. Without this, picking a suite via the ScheduledTasks dropdown
    // pinned `suiteIdForRunner` on the tab, so a later "Pick endpoints
    // from APIs…" still rendered the suite's items.
    setSuiteFilterIds(null)
    setSuiteIdForRunner(null)
    setRunOrigin('runner')
    setResultsOrigin('runner')
    setRunFolderName('')
    // Scope cleared → forget which suite's saved run config was loaded, so
    // re-picking a suite (even the same one) reloads it from the DB.
    configLoadedForSuiteRef.current = null
  }, [])

  const handleViewAllRuns = useCallback(() => {
    setPastRunOpen(false)
    setView('history')
  }, [])

  const handleViewReport = useCallback(
    (
      histResults: EndpointRunResult[],
      histReport: RunnerReport,
      startedAt: number,
      sourceLabel?: string,
      origin?: RunOrigin,
    ) => {
      setResults(histResults)
      setReport(histReport)
      setRunStartedAt(startedAt)
      setSelectedResultKey(null)
      setRunSourceLabel(sourceLabel || 'Runner')
      // The run's own origin, not the tab's scope (issue #302).
      setResultsOrigin(origin ?? runOriginFromSourceLabel(sourceLabel))
      setLocalPayload(null)
      setPastRunOpen(true)
      setView('results')
    },
    [],
  )

  /*
   * Run Again (issue #361) repeats the run ON SCREEN: its plan, checked by main,
   * never this tab's rows. The rows are whatever the tab was last armed with —
   * for a report opened from All Runs, or a finished run whose tab All Runs
   * re-armed, that was the project's whole APIs tree.
   */
  const runPlan = useMemo(() => runPlanOnScreen(report, resultsPayload), [report, resultsPayload])
  /** Main's answer, kept with the plan it is about: an answer for another plan is no answer. */
  const [planCheck, setPlanCheck] = useState<{ plan: RunPlan; check: RunPlanCheck } | null>(null)
  const resultsRunning = live?.running ?? false
  useEffect(() => {
    if (!runPlan || !activeProjectId || resultsRunning) return
    let cancelled = false
    void askRunPlanCheck(activeProjectId, runPlan).then((check) => {
      if (!cancelled) setPlanCheck({ plan: runPlan, check })
    })
    return () => {
      cancelled = true
    }
  }, [runPlan, activeProjectId, resultsRunning])

  const runAgainBlock = useMemo((): RunAgainBlock | null => {
    // A past report open while this tab's own run goes on: one run per tab.
    if (isRunning) return { reason: 'running' }
    if (!runPlan) return { reason: 'notRecorded' }
    const dataBlock = iterationDataBlock(runPlan, resultsPayload?.iterationData)
    if (dataBlock) return dataBlock
    const answer = planCheck?.plan === runPlan ? planCheck.check : null
    if (!answer) return { reason: 'checking' }
    return answer.ok ? null : { reason: answer.reason, count: answer.count }
  }, [isRunning, runPlan, resultsPayload, planCheck])

  const handleRunAgain = useCallback(async () => {
    const plan = runPlan
    if (!plan || !activeProjectId || isRunning) return
    const iterationData = resultsPayload?.iterationData
    if (iterationDataBlock(plan, iterationData)) return
    // Asked again at the click: a request may have been deleted since the report opened.
    const check = await askRunPlanCheck(activeProjectId, plan)
    setPlanCheck({ plan, check })
    if (!check.ok) return

    const ids = runPlanIds(plan)
    await saveDirtyRunItemsBeforeRun(ids)
    const { sourceLabel, folderName } = replayLabels(plan, check.suiteName)
    await startLiveRun({
      tabId,
      totalCount: ids.length,
      sourceLabel,
      origin: runPlanOrigin(plan),
      onStart: () => {
        setView('results')
        setPastRunOpen(false)
        setRunError(null)
        setResults([])
        setReport(null)
        setSelectedResultKey(null)
        setLocalPayload(null)
      },
      payload: runAgainPayload(plan, {
        projectId: activeProjectId,
        workspaceId: activeWorkspaceId || undefined,
        runTabId: tabId,
        sourceLabel,
        folderName,
        iterationData,
      }),
    })
  }, [runPlan, activeProjectId, activeWorkspaceId, isRunning, resultsPayload, tabId])

  const handleSchedule = useCallback(
    async (payload: SchedulePayload) => {
      const selected = endpoints.filter((ep) => ep.selected)
      if (selected.length === 0) return
      // Carry the phase model into the schedule, exactly as `handleRun` does.
      // Sending the flat list would silently demote setup/teardown requests to
      // flow requests, so a scheduled run graded differently from the
      // interactive one it was created from (#72).
      const { setupIds, mainIds, teardownIds } = splitByPhase(selected)
      if (mainIds.length === 0) return

      try {
        const result = await window.api.scheduler.create({
          projectId: activeProjectId || '',
          // Auto-derive a human name. If the runner tab knows the suite or
          // folder it's working with, surface that — otherwise we used to
          // print only the timestamp which made the Scheduled Tasks table
          // unreadable when you had more than a couple of rows.
          name: `${runFolderName || t('runnerTab.scheduledRunName')} — ${formatDateTime(Date.now(), locale)}`,
          endpointIds: mainIds,
          setupEndpointIds: setupIds.length > 0 ? setupIds : undefined,
          teardownEndpointIds: teardownIds.length > 0 ? teardownIds : undefined,
          runPreScript: runPreScript.trim() || undefined,
          runPostScript: runPostScript.trim() || undefined,
          runFailScript: runFailScript.trim() || undefined,
          // Carry the run settings the user configured, so the schedule grades
          // the way the run they just set up would.
          stopOnError,
          folderId: folderId || undefined,
          environmentId: environmentId || undefined,
          intervalValue: payload.intervalValue,
          intervalUnit: payload.intervalUnit,
          delayMs: delay,
          scheduleType: payload.scheduleType,
          scheduleTime: payload.scheduleTime,
          scheduleDays: payload.scheduleDays,
          scheduleCron: payload.scheduleCron,
          suiteId: suiteIdForRunner || undefined,
        })
        if (result?.success) {
          setView('scheduled')
        } else {
          console.error('Failed to create scheduled task:', result?.error)
        }
      } catch (e) {
        console.error('Failed to create scheduled task:', e)
      }
    },
    [
      endpoints,
      activeProjectId,
      folderId,
      environmentId,
      delay,
      runFolderName,
      suiteIdForRunner,
      runPreScript,
      runPostScript,
      runFailScript,
      t,
      locale,
    ],
  )

  /**
   * Persist the current run configuration to the suite (issue #100) —
   * sequence selection + lifecycle roles, run options, environment, and the
   * run hook scripts. EXPLICIT save on purpose: the auto-run path rewrites
   * `selected` programmatically (sidebar "Run Suite" targets specific ids),
   * so auto-saving would silently clobber a curated config on every quick
   * run. Returns success so RunnerConfig can toast in the user's language.
   */
  const handleSaveConfig = useCallback(async (): Promise<boolean> => {
    if (!suiteIdForRunner) return false
    const config = buildSuiteRunConfig(endpoints, {
      delay,
      iterationDelay,
      iterations,
      stopOnError,
      persistResponses,
      keepVariableValues,
      environmentId,
      runPreScript,
      runPostScript,
      runFailScript,
    })
    try {
      const res = await window.api?.testSuite?.saveRunConfig?.(
        suiteIdForRunner,
        JSON.stringify(config),
      )
      if (!res?.success) {
        console.warn('runner: failed to save suite run config:', res?.error)
        return false
      }
      return true
    } catch (err) {
      console.warn('runner: failed to save suite run config:', (err as Error).message)
      return false
    }
  }, [
    suiteIdForRunner,
    endpoints,
    delay,
    iterationDelay,
    iterations,
    stopOnError,
    persistResponses,
    keepVariableValues,
    environmentId,
    runPreScript,
    runPostScript,
    runFailScript,
  ])

  const handleSequenceResize = useCallback((dx: number) => {
    setSequenceWidth((w) => Math.max(200, Math.min(600, w + dx)))
  }, [])

  const handleVariablesResize = useCallback((dx: number) => {
    setVariablesWidth((w) => Math.max(180, Math.min(400, w - dx)))
  }, [])

  return (
    <div ref={containerRef} className="flex flex-1 overflow-hidden">
      {/* Left + Middle */}
      <div className="flex flex-1 flex-col overflow-hidden" style={{ minWidth: 0 }}>
        {isRunning && (view !== 'results' || pastRunOpen) && (
          <RunnerLiveBanner
            current={liveRun?.currentIndex ?? 0}
            total={liveRun?.totalCount ?? 0}
            onShow={() => {
              setPastRunOpen(false)
              setView('results')
            }}
          />
        )}
        <div className="flex flex-1 overflow-hidden" style={{ minWidth: 0 }}>
          {view === 'home' ? (
            <TestsHome
              onViewAllRuns={() => setView('history')}
              onViewScheduled={() => setView('scheduled')}
              onNewRun={handleNewRun}
              onViewReport={handleViewReport}
            />
          ) : view === 'scheduled' ? (
            <ScheduledTasksView onBack={() => setView('home')} />
          ) : view === 'history' ? (
            <RunnerHistory
              onBack={() => {
                setPastRunOpen(false)
                setView(isRunning || results.length > 0 ? 'results' : 'home')
              }}
              onNewRun={handleNewRun}
              onViewReport={handleViewReport}
            />
          ) : view === 'config' ? (
            // Run Sequence + config: side by side (the sequence shrinks first,
            // G-16) or stacked when the view is too narrow for both (#308).
            <RunnerConfigSplit
              sequenceWidth={sequenceWidth}
              divider={<ResizeDivider onDrag={handleSequenceResize} />}
              sequence={
                <RunnerSequence
                  endpoints={endpoints}
                  folderGroups={folderGroups}
                  onToggle={toggleEndpoint}
                  onSelectAll={selectAll}
                  onDeselectAll={deselectAll}
                  onReset={selectAll}
                  onSetPhase={setEndpointPhase}
                  onSetCritical={setEndpointCritical}
                  onSetFolderPhase={setFolderPhase}
                  onToggleFolder={toggleFolder}
                  onReorder={
                    suiteIdForRunner
                      ? async (draggedId, insertBeforeId, anchorId) => {
                          // Persist through the suite move IPC (single
                          // transaction renumber). The shared event drives both
                          // the sidebar reload and the runner's suite-items
                          // effect — one signal, both surfaces stay in sync.
                          // Into the folder of the row it was dropped on — see
                          // lib/suite-reorder.ts (it used to go to the suite root).
                          const target = suiteReorderTarget(
                            folderGroups,
                            draggedId,
                            insertBeforeId,
                            anchorId,
                          )
                          await window.api?.testSuiteItem?.move({
                            id: draggedId,
                            targetSuiteId: suiteIdForRunner,
                            ...target,
                          })
                          window.dispatchEvent(new CustomEvent('tests:suite-item-changed'))
                        }
                      : undefined
                  }
                />
              }
              config={
                <RunnerConfig
                  delay={delay}
                  setDelay={setDelay}
                  iterationDelay={iterationDelay}
                  setIterationDelay={setIterationDelay}
                  iterations={iterations}
                  setIterations={setIterations}
                  environmentId={environmentId}
                  setEnvironmentId={setEnvironmentId}
                  stopOnError={stopOnError}
                  setStopOnError={setStopOnError}
                  persistResponses={persistResponses}
                  setPersistResponses={setPersistResponses}
                  keepVariableValues={keepVariableValues}
                  setKeepVariableValues={setKeepVariableValues}
                  iterationData={iterationData}
                  setIterationData={setIterationData}
                  runPreScript={runPreScript}
                  setRunPreScript={setRunPreScript}
                  runPostScript={runPostScript}
                  setRunPostScript={setRunPostScript}
                  runFailScript={runFailScript}
                  setRunFailScript={setRunFailScript}
                  onRun={handleRun}
                  onSchedule={handleSchedule}
                  isRunning={isRunning}
                  selectedCount={selectedCount}
                  initialRunMode={defaultRunMode}
                  initialRunModeKey={configRunModeKey}
                  // Scheduling lives on Test Suites. APIs / folder runs are
                  // one-shots; hiding the Schedule radio prevents stranded
                  // "Scheduled: ad-hoc" tasks that no one knows where to find.
                  canSchedule={!!suiteIdForRunner}
                  // Saving a run configuration also lives on Test Suites — an
                  // APIs / folder run has no suite row to store it on (#100).
                  onSaveConfig={suiteIdForRunner ? handleSaveConfig : undefined}
                />
              }
            />
          ) : (
            <RunnerResults
              results={results}
              report={report}
              isRunning={live?.running ?? false}
              currentIndex={live?.currentIndex ?? 0}
              totalCount={live?.totalCount ?? 0}
              runStartedAt={runStartedAt}
              sourceLabel={live?.sourceLabel ?? runSourceLabel}
              runError={runError}
              onStop={handleStop}
              onStopDirect={handleStopDirect}
              inTeardown={inTeardown}
              stopRequested={live?.stopRequested ?? null}
              onNewRun={handleNewRun}
              onRunAgain={() => void handleRunAgain()}
              runAgainBlock={runAgainBlock}
              onViewAllRuns={handleViewAllRuns}
              selectedResultKey={selectedResultKey}
              onSelectResult={setSelectedResultKey}
              // Suite runs carry test-suite item ids → revealed in the Tests
              // sidebar; APIs / Runner runs → the APIs tree (issue #115).
              // Routed by the results' own origin — a past run opened from All
              // Runs need not match the tab's scope (issue #302).
              onReveal={(id) => void revealRunResult(resultsOrigin, id)}
              revealIn={revealTargetFor(resultsOrigin)}
              onOpenEndpoint={(itemId) => {
                // Suite runs carry test_suite_items ids — those open as suite
                // item tabs and the sidebar stays on Tests. APIs / Runner runs
                // carry endpoint ids and route to the APIs workbench instead.
                if (resultsOrigin === 'suite') {
                  void openSuiteItemTab(itemId)
                } else {
                  useUIStore.getState().setActiveSidebarPage('apis')
                  void openEndpointTab(itemId)
                }
              }}
            />
          )}
        </div>
      </div>

      {/* Right: All Variables — collapsible (mirrors the API request screen's
          right-panel toggle so users get the same hide/show behaviour
          everywhere). Resize handle is hidden while collapsed. */}
      {!rightPanelCollapsed && <ResizeDivider onDrag={handleVariablesResize} />}
      {rightPanelCollapsed ? (
        <div
          className="flex shrink-0 flex-col items-center gap-1 border-l border-[var(--border)] bg-[var(--bg)] py-2"
          style={{ width: 40 }}
        >
          <button
            type="button"
            data-testid="runner-variables-expand"
            onClick={() => setRightPanelCollapsed(false)}
            title={t('runnerTab.showVariables')}
            aria-label={t('runnerTab.showVariablesPanel')}
            className="flex cursor-pointer items-center justify-center rounded p-1.5 text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--accent)]"
            style={{ background: 'transparent', border: 'none' }}
          >
            <Braces size={16} />
          </button>
        </div>
      ) : (
        <div
          style={{
            width: variablesWidth,
            flexShrink: 0,
            overflow: 'hidden',
            display: 'flex',
            position: 'relative',
          }}
        >
          <RunnerVariables environmentId={environmentId} fillParent />
          {/* Collapse button — top-right of the variables panel */}
          <button
            type="button"
            data-testid="runner-variables-collapse"
            onClick={() => setRightPanelCollapsed(true)}
            title={t('runnerTab.collapsePanel')}
            aria-label={t('runnerTab.collapseVariablesPanel')}
            className="absolute right-1 top-1 z-10 flex cursor-pointer items-center justify-center rounded p-1 text-[var(--muted)] hover:text-[var(--text)]"
            style={{ background: 'transparent', border: 'none' }}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  )
}
