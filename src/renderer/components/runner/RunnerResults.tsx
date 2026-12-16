import { useState, useMemo, useEffect } from 'react'
import {
  RotateCcw,
  Plus,
  X,
  ExternalLink,
  ChevronDown,
  ChevronRight,
  Search,
  FolderTree,
} from 'lucide-react'
import EmptyState from '../shared/EmptyState'
import { getMethodColors } from '../../styles/tokens'
import MonacoWrapper from '../shared/MonacoWrapper'
import type { EndpointRunResult, RunnerReport } from '../../stores/runner.store'
import { endpointDidPass, criticalStopOf, isSkippedStep } from '../../../shared/runner-verdict'
import { summarizeRun, statusBadge, SYNTHETIC_STATUS } from '../../../shared/runner-summary'
import type { RunStopReason } from '../../../shared/runner-types'
import { useTranslation } from '../../lib/i18n'
import { formatCount } from '../../lib/plural'
import { displayRunSourceLabel } from '../../lib/runner-source-label'
import { displayRunEnvironment } from '../../lib/run-environment-label'
import CriticalBadge from './CriticalBadge'
import RunReportExportButtons from './RunReportExportButtons'
import { keyRunResults, type KeyedRunResult } from '../../lib/run-result-key'
import { runAgainBlockText, type RunAgainBlock } from '../../lib/run-again'
import { connectErrorText } from '../../lib/connection-error'
import {
  filterKeyedRunResults,
  runResultMethods,
  type RunResultTab,
} from '../../lib/runner-result-filter'

type FilterTab = RunResultTab

/**
 * Why the run ended early, as a message.
 *
 * An exhaustive map rather than a ternary chain: the chain it replaces fell
 * through to "Stopped by you — teardown still ran" for `setupFailed`, so a run
 * that nobody stopped told the user they had stopped it. `Record<RunStopReason,
 * …>` makes the next reason a compile error instead of a wrong sentence.
 */
const STOP_REASON_KEY: Record<RunStopReason, string> = {
  setupFailed: 'runLifecycle.stoppedSetupFailed',
  stopOnError: 'runLifecycle.stoppedOnError',
  criticalFailed: 'runLifecycle.stoppedCritical',
  cancelled: 'runLifecycle.stoppedCancelled',
  teardownAborted: 'runLifecycle.stoppedTeardownAborted',
  stoppedImmediately: 'runLifecycle.stoppedImmediately',
}

function stopReasonKey(reason: RunStopReason): string {
  return STOP_REASON_KEY[reason] ?? 'runLifecycle.stoppedCancelled'
}

/**
 * The status chip text, translated. `statusBadge` (shared with main) keeps its
 * English output — tests and the HTML report rely on it — so the mapping
 * happens here, at display time. A real HTTP status passes through.
 */
const BADGE_KEY: Record<string, string> = {
  SCRIPT: 'runResults.badgeScript',
  SKIPPED: 'runResults.badgeSkipped',
  'NOT RUN': 'runResults.badgeNotRun',
  UNSUPPORTED: 'runResults.badgeUnsupported',
  CANCELLED: 'runResults.badgeCancelled',
  Error: 'runResults.badgeError',
}

function badgeLabel(text: string, t: (key: string) => string): string {
  const key = BADGE_KEY[text]
  return key ? t(key) : text
}

/** Script console output, coloured by level (matches the app's Console tab). */
const CONSOLE_LEVEL_COLOR: Record<'log' | 'warn' | 'error', string> = {
  log: 'var(--text)',
  warn: '#b35a00',
  error: '#cc2200',
}

/** Status-badge palette. Keyed by tone so the same mapping serves every row. */
const BADGE_COLOR: Record<'ok' | 'warn' | 'error' | 'neutral', string> = {
  ok: '#1a7a4a',
  warn: '#b35a00',
  error: '#cc2200',
  neutral: 'var(--muted)',
}

interface RunnerResultsProps {
  results: EndpointRunResult[]
  report: RunnerReport | null
  isRunning: boolean
  /** Why the last run produced nothing, for the empty view. */
  runError?: string | null
  currentIndex: number
  totalCount: number
  runStartedAt: number | null
  sourceLabel?: string
  /** Graceful stop: end the flow, let every teardown step and script finish. */
  onStop: () => void
  /**
   * Hard stop (issue #91): abort the request on the wire and run nothing after
   * the click, cleanup included. A separate button rather than a second meaning
   * for Stop — the single control had to infer which one the user wanted, and
   * inferred it from timing.
   */
  onStopDirect?: () => void
  /**
   * The run has reached cleanup. Stop then means something different — the
   * flow is already over, so the only thing left to abandon is the teardown —
   * and the button has to SAY so, because that is the difference between a
   * deliberate skip and the run finishing cleanup normally.
   */
  inTeardown?: boolean
  /** A stop has been requested — the buttons say so, since a graceful stop
   *  cannot interrupt the request already on the wire and otherwise looks
   *  ignored for as long as that request takes. */
  stopRequested?: 'graceful' | 'direct' | null
  onNewRun: () => void
  /** Starts the run on screen again — its own plan, never the tab's rows (issue #361). */
  onRunAgain: () => void
  /** Why Run Again cannot start the run on screen: the button is disabled and says so. */
  runAgainBlock?: RunAgainBlock | null
  onViewAllRuns: () => void
  selectedResultKey: string | null
  onSelectResult: (id: string | null) => void
  /** When provided, the result detail header shows an "Open endpoint" button
   * that navigates the user to the endpoint editor tab so they can fix the
   * request without leaving the runner. */
  onOpenEndpoint?: (endpointId: string) => void
  /**
   * Reveal a result's request in the sidebar (issue #115): the APIs tree for
   * an APIs / Runner run, the Tests sidebar for a suite run (whose result ids
   * are test-suite item ids). Absent = the control is not offered.
   */
  onReveal?: (endpointId: string) => void
  /** Where `onReveal` lands — picks the control's tooltip. Default `apis`. */
  revealIn?: 'apis' | 'tests'
}

export default function RunnerResults({
  results,
  report,
  isRunning,
  runError,
  currentIndex,
  totalCount,
  runStartedAt,
  sourceLabel,
  onStop,
  onStopDirect,
  inTeardown = false,
  stopRequested = null,
  onNewRun,
  onRunAgain,
  runAgainBlock = null,
  onViewAllRuns,
  selectedResultKey,
  onSelectResult,
  onOpenEndpoint,
  onReveal,
  revealIn = 'apis',
}: RunnerResultsProps) {
  const { t, locale } = useTranslation()
  const [activeFilter, setActiveFilter] = useState<FilterTab>('all')
  // Search + method narrowing on top of the outcome tabs (issue #114): a
  // 500-request run is unusable with All/Passed/Failed alone.
  const [searchText, setSearchText] = useState('')
  const [methodFilter, setMethodFilter] = useState<string[]>([])
  const [methodMenuOpen, setMethodMenuOpen] = useState(false)
  const [detailTab, setDetailTab] = useState<'response' | 'request' | 'console'>('response')
  // Per-iteration collapse state. Default is "all expanded" — collapsing is
  // an opt-in for long runs. Keyed by 1-based iteration index so older
  // history rows (no `iteration` field) bucket into Iteration 1 cleanly.
  const [collapsedIterations, setCollapsedIterations] = useState<Set<number>>(new Set())

  // Every headline number comes from the SHARED summary (shared/runner-summary),
  // which applies the verdict rule (a test that allows a 400 counts as passed —
  // issue #16), excludes teardown from the verdict (issue #72) and treats a
  // skipped row as neither passed nor failed.
  // The hand-rolled versions that used to live here counted `results.length` as
  // "All tests" (so setup/teardown/hook rows inflated it) and every row with an
  // `error` as an error (so a cleanup failure raised the Errors counter this very
  // feature promises never affects the verdict).
  const summary = useMemo(() => summarizeRun(results), [results])
  const criticalStop = useMemo(() => criticalStopOf(results), [results])
  const totalPassed = summary.passed
  const totalFailed = summary.failed
  const teardownFailedCount = summary.teardownFailed
  const totalDuration = report
    ? report.completedAt - report.startedAt
    : results.reduce((acc, r) => acc + r.duration, 0)
  const totalTests = summary.total
  const totalErrors = summary.errors
  const avgRespTime =
    results.length > 0
      ? Math.round(results.reduce((acc, r) => acc + r.duration, 0) / results.length)
      : 0
  const progress = totalCount > 0 ? (currentIndex / totalCount) * 100 : 0

  // Every row's identity (phase + iteration + request + occurrence), computed
  // over the whole run. Selection, the detail pane and the filtered list all
  // use it — `endpointId` is shared by every iteration of a request, so keying
  // by it selected all of them and always opened the first (finding 12).
  const keyedResults = useMemo(() => keyRunResults(results), [results])
  const selectedResult = useMemo(
    () => keyedResults.find((row) => row.key === selectedResultKey)?.result,
    [keyedResults, selectedResultKey],
  )

  /** More than one iteration ran — over the whole run, not the filtered list. */
  const multiIteration = useMemo(
    () => results.some((r) => (r.phase ?? 'main') === 'main' && (r.iteration ?? 1) > 1),
    [results],
  )

  // The outcome tab, the search box and the method chips all narrow the same
  // list, so they live in one pure predicate (lib/runner-result-filter) that
  // is unit-tested on its own. Everything downstream — setup/teardown
  // sections, iteration bucketing, the empty state — composes for free.
  const filteredResults = useMemo(
    () =>
      filterKeyedRunResults(keyedResults, {
        tab: activeFilter,
        text: searchText,
        methods: methodFilter,
      }),
    [keyedResults, activeFilter, searchText, methodFilter],
  )

  /** Methods this run actually contains — chips that can never match are not offered. */
  const availableMethods = useMemo(() => runResultMethods(results), [results])

  const toggleMethod = (m: string) =>
    setMethodFilter((prev) => (prev.includes(m) ? prev.filter((x) => x !== m) : [...prev, m]))

  // Bucket filtered results by 1-based iteration index. Results predating
  // the iteration field (older history rows) fall into bucket 1 so the UI
  // stays backwards compatible — a single "Iteration 1" group identical to
  // the previous flat list.
  // Setup / teardown rows belong to no iteration — they bracket the whole run
  // and render as their own sections (issue #72).
  const setupRows = useMemo(
    () => filteredResults.filter((row) => row.result.phase === 'setup'),
    [filteredResults],
  )
  const teardownRows = useMemo(
    () => filteredResults.filter((row) => row.result.phase === 'teardown'),
    [filteredResults],
  )

  const iterationGroups = useMemo(() => {
    const map = new Map<number, KeyedRunResult[]>()
    for (const row of filteredResults) {
      const r = row.result
      if (r.phase === 'setup' || r.phase === 'teardown') continue
      const iter = r.iteration && r.iteration > 0 ? r.iteration : 1
      const bucket = map.get(iter)
      if (bucket) bucket.push(row)
      else map.set(iter, [row])
    }
    return Array.from(map.entries()).sort((a, b) => a[0] - b[0])
  }, [filteredResults])

  // Auto-expand any new iteration that arrives mid-run so the user sees
  // results stream in. Without this, a user who collapsed Iteration 1 mid-
  // run would also have Iteration 2 collapsed by default (Set carries over).
  useEffect(() => {
    setCollapsedIterations((prev) => {
      if (prev.size === 0) return prev
      // Drop entries for iterations that no longer exist (e.g. after a new
      // run replaced the results) to prevent stale collapse state hiding
      // fresh data.
      const valid = new Set(iterationGroups.map((g) => g[0]))
      const next = new Set<number>()
      for (const i of prev) if (valid.has(i)) next.add(i)
      return next.size === prev.size ? prev : next
    })
  }, [iterationGroups])

  const toggleIteration = (iter: number) => {
    setCollapsedIterations((prev) => {
      const next = new Set(prev)
      if (next.has(iter)) next.delete(iter)
      else next.add(iter)
      return next
    })
  }

  const FILTER_TABS: { key: FilterTab; label: string; count: number }[] = [
    { key: 'all', label: t('runResults.tabAll'), count: results.length },
    { key: 'passed', label: t('runnerHistory.colPassed'), count: totalPassed },
    { key: 'failed', label: t('runnerHistory.colFailed'), count: totalFailed },
    { key: 'skipped', label: t('runnerHistory.colSkipped'), count: summary.skipped },
    { key: 'errors', label: t('runResults.errors'), count: totalErrors },
    { key: 'console', label: t('runResults.consoleLog'), count: summary.consoleLogs },
  ]

  const formatTime = (ts: number | null) => {
    if (!ts) return ''
    // EN keeps the system's default time format; TR is 24-hour Turkish.
    return new Date(ts).toLocaleTimeString(locale === 'tr' ? 'tr-TR' : [], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  }

  /**
   * "Ran today at …" only when the run IS from today. A run reopened from All
   * Runs used to say "today" for any date; older runs now name the day.
   */
  const ranAtLine = (ts: number | null): string => {
    const time = formatTime(ts)
    if (!ts) return t('runResults.ranTodayAt', { time })
    const started = new Date(ts)
    const now = new Date()
    const sameDay =
      started.getFullYear() === now.getFullYear() &&
      started.getMonth() === now.getMonth() &&
      started.getDate() === now.getDate()
    if (sameDay) return t('runResults.ranTodayAt', { time })
    const date = started.toLocaleDateString(locale === 'tr' ? 'tr-TR' : [], {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    })
    return t('runResults.ranOnAt', { date, time })
  }

  const formatDuration = (ms: number) => {
    if (ms < 1000) return `${ms}ms`
    const s = ms / 1000
    if (s < 60) return `${s.toFixed(0)}s ${ms % 1000}ms`
    return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
  }

  const formatBody = (body: string | undefined): string => {
    if (!body) return ''
    // Try JSON
    try {
      const parsed = JSON.parse(body)
      return JSON.stringify(parsed, null, 2)
    } catch {
      /* not JSON */
    }
    // Try XML pretty-print
    if (body.trimStart().startsWith('<')) {
      return formatXml(body)
    }
    return body
  }

  const progressLine = (key: string): string =>
    t(key, { current: String(currentIndex), total: String(totalCount) })

  return (
    <div className="flex flex-1 overflow-hidden" lang={locale}>
      {/* ═══ Left: results list ═══ */}
      <div className="flex flex-1 flex-col overflow-hidden">
        {/* Running progress */}
        {isRunning && (
          <div className="shrink-0 border-b border-[var(--border)] px-5 py-3">
            <div className="mb-1.5 flex items-center justify-between" style={{ fontSize: 13 }}>
              <span style={{ color: 'var(--muted)' }}>
                {inTeardown
                  ? // A graceful Stop ends the flow and then hands over to
                    // cleanup, which is the phase where its own button goes
                    // away. Say so here, or the click leaves no trace at all
                    // and reads as ignored (issue #92).
                    stopRequested === 'graceful'
                    ? progressLine('runResults.stoppedCleaningUp')
                    : progressLine('runResults.cleaningUp')
                  : progressLine('runResults.running')}
              </span>
              {/*
                Two stops, and each control keeps ONE meaning for the whole run
                (issue #91).

                LEFT is the safe abort: the flow ends, every teardown request
                and the run-teardown script still run. It is never destructive —
                mash it, hold it, let a click retry land wherever it likes. Once
                cleanup is the only phase left it has nothing to end, so it is
                REMOVED rather than disabled: a greyed button is still a button,
                and testers reported the no-op as "Stop does nothing" (issue
                #92). The reason it left is on the progress line beside it.
                Removing it cannot shift the hard halt under a waiting cursor —
                the row is right-aligned, so RIGHT keeps its position.

                RIGHT is always the hard halt, in the same place under the same
                name for the whole run. It used to rename itself to "Skip
                teardown" during cleanup, which is accurate but made the pair of
                controls read differently depending on when you looked — the
                exact thing "position carries the meaning, timing carries none"
                was supposed to rule out. The phase-specific wording now lives
                in the title, where it explains rather than surprises.

                The first version kept the rename on the LEFT button, so the
                safe control quietly turned destructive partway through the run.
                That is the bug issue #84 closed, re-opened by geometry.

                Both report the click immediately. A graceful stop deliberately
                lets the in-flight request finish, so without that the screen is
                unchanged for as long as that request takes — which is exactly
                how "Stop does not work" got reported.
              */}
              <div className="flex items-center gap-1.5">
                {!inTeardown && (
                  <button
                    type="button"
                    onClick={onStop}
                    data-testid="runner-stop"
                    disabled={stopRequested !== null}
                    title={t('runResults.stopTitle')}
                    className="rounded-[5px] border border-[#cc2200] bg-transparent px-3 py-1 disabled:cursor-default disabled:opacity-60"
                    style={{
                      fontSize: 13,
                      fontWeight: 500,
                      color: '#cc2200',
                      cursor: stopRequested !== null ? 'default' : 'pointer',
                    }}
                  >
                    {stopRequested !== null ? t('runResults.stopping') : t('runner.stop')}
                  </button>
                )}
                {onStopDirect && (
                  <button
                    type="button"
                    onClick={onStopDirect}
                    data-testid="runner-stop-direct"
                    disabled={stopRequested === 'direct'}
                    title={
                      inTeardown
                        ? t('runResults.stopNowTitleTeardown')
                        : t('runResults.stopNowTitle')
                    }
                    className="rounded-[5px] border border-[#cc2200] px-3 py-1 disabled:cursor-default disabled:opacity-60"
                    style={{
                      fontSize: 13,
                      fontWeight: 500,
                      color: '#ffffff',
                      background: '#cc2200',
                      cursor: stopRequested === 'direct' ? 'default' : 'pointer',
                    }}
                  >
                    {stopRequested === 'direct' ? t('runResults.halting') : t('runResults.stopNow')}
                  </button>
                )}
              </div>
            </div>
            <div className="h-1 overflow-hidden rounded-full bg-[var(--border)]">
              <div
                className="h-full rounded-full bg-[var(--accent)] transition-all"
                style={{ width: `${progress}%` }}
              />
            </div>
          </div>
        )}

        {/* Summary header */}
        {!isRunning && results.length > 0 && (
          <div className="shrink-0 border-b border-[var(--border)] px-5 py-3">
            {/* Title + actions */}
            <div className="mb-2 flex items-center justify-between">
              <span
                data-testid="runner-results-title"
                style={{ fontSize: 15, fontWeight: 600, color: 'var(--text)' }}
              >
                {t('runResults.title')}
              </span>
              <div className="flex items-center gap-2">
                {/* One generator in main (issue #266) — the same report a run
                    fail script's pm.run.exportHtml() sends (issue #267). */}
                <RunReportExportButtons
                  results={results}
                  environmentName={report?.environmentName}
                />
                <button
                  type="button"
                  onClick={onRunAgain}
                  data-testid="runner-run-again"
                  data-blocked-reason={runAgainBlock?.reason}
                  disabled={runAgainBlock !== null}
                  title={
                    runAgainBlock
                      ? runAgainBlockText(runAgainBlock, t)
                      : t('runResults.runAgainTitle')
                  }
                  className="flex cursor-pointer items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--white)] px-3 py-1.5 hover:bg-[var(--surface)] disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-[var(--white)]"
                  style={{ fontSize: 13, color: 'var(--muted)' }}
                >
                  <RotateCcw size={13} />
                  {t('runResults.runAgain')}
                </button>
                <button
                  type="button"
                  onClick={onNewRun}
                  className="flex cursor-pointer items-center gap-1.5 rounded-[6px] border border-[var(--border)] bg-[var(--white)] px-3 py-1.5 hover:bg-[var(--surface)]"
                  style={{ fontSize: 13, color: 'var(--muted)' }}
                >
                  <Plus size={13} />
                  {t('testsHome.newRun')}
                </button>
              </div>
            </div>

            {/* Timestamp */}
            <div className="mb-3 flex items-center gap-2" style={{ fontSize: 13 }}>
              <span
                className="inline-block h-2.5 w-2.5 rounded-full"
                style={{ background: totalFailed > 0 ? '#cc2200' : '#1a7a4a' }}
              />
              <span style={{ color: 'var(--muted)' }}>{ranAtLine(runStartedAt)}</span>
              <button
                type="button"
                onClick={onViewAllRuns}
                className="cursor-pointer border-none bg-transparent hover:underline"
                style={{ fontSize: 13, color: 'var(--accent)' }}
              >
                {t('runResults.viewAllRuns')}
              </button>
            </div>

            {/* Why the run ended early + whether cleanup got its turn. Without
                this line a short result list looks like data loss (issue #72).
                A critical stop (issue #304) is read off the rows, so a run
                reopened from history — whose report has no stopReason — says
                it too. */}
            {(report?.stopReason || criticalStop || teardownFailedCount > 0) && (
              <div className="mb-3 flex flex-wrap items-center gap-2" style={{ fontSize: 12 }}>
                {criticalStop && (
                  <span
                    data-testid="runner-stop-critical"
                    style={{ color: '#cc2200', fontWeight: 600 }}
                  >
                    {t('runLifecycle.stoppedCritical', { name: criticalStop.endpointName })}
                  </span>
                )}
                {report?.stopReason && report.stopReason !== 'criticalFailed' && (
                  <span style={{ color: 'var(--muted)' }}>
                    {t(stopReasonKey(report.stopReason))}
                  </span>
                )}
                {teardownFailedCount > 0 && (
                  <span style={{ color: '#b35a00' }}>
                    {t('runLifecycle.teardownSection')}: {teardownFailedCount} ·{' '}
                    {t('runLifecycle.teardownNote')}
                  </span>
                )}
              </div>
            )}

            {/* Stats row */}
            <div className="flex gap-8">
              <StatCell
                label={t('runnerHistory.colSource')}
                value={displayRunSourceLabel(sourceLabel || 'Runner', t)}
              />
              <StatCell
                label={t('runnerHistory.colEnvironment')}
                value={displayRunEnvironment(report?.environmentName, t)}
              />
              <StatCell
                label={t('runnerHistory.colIterations')}
                value={String(iterationGroups.length || 1)}
              />
              <StatCell
                label={t('runnerHistory.colDuration')}
                value={formatDuration(totalDuration)}
              />
              <StatCell label={t('runnerHistory.colAllRequests')} value={String(totalTests)} />
              <StatCell
                label={t('runResults.errors')}
                value={String(totalErrors)}
                color={totalErrors > 0 ? '#cc2200' : undefined}
              />
              <StatCell label={t('runnerHistory.colAvgResp')} value={`${avgRespTime} ms`} />
            </div>
          </div>
        )}

        {/* Filter tabs */}
        {results.length > 0 && !isRunning && (
          <div
            data-testid="runner-results-filter-row"
            className="flex shrink-0 flex-wrap items-center border-b border-[var(--border)] px-5"
          >
            {FILTER_TABS.map((tab) => (
              <button
                key={tab.key}
                type="button"
                data-testid={`runner-filter-${tab.key}`}
                onClick={() => setActiveFilter(tab.key)}
                className="shrink-0 cursor-pointer whitespace-nowrap border-none bg-transparent px-3 py-2"
                style={{
                  fontSize: 13,
                  color: activeFilter === tab.key ? 'var(--text)' : 'var(--muted)',
                  fontWeight: activeFilter === tab.key ? 600 : 400,
                  borderBottom:
                    activeFilter === tab.key ? '2px solid var(--accent)' : '2px solid transparent',
                  marginBottom: -1,
                }}
              >
                {tab.label} {tab.count}
              </button>
            ))}
            {/* Search + method narrowing (issue #114). Sits next to the tabs
                rather than above the list so all four controls read as one
                filter row. Every label is nowrap and the row wraps instead:
                in a narrow pane (right panel open, TR labels, 16px font) the
                26px method button used to wrap its label onto three lines and
                clip it (issue #245); now the controls drop to a second line,
                right-aligned (`ml-auto`). */}
            <div className="ml-auto flex min-w-0 items-center gap-2 py-1.5">
              <div
                className="flex min-w-0 items-center gap-1.5 rounded border px-2"
                style={{ borderColor: 'var(--border2)', background: 'var(--white)', height: 26 }}
              >
                <Search size={13} color="var(--hint)" />
                <input
                  type="text"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder={t('runResults.search')}
                  aria-label={t('runResults.search')}
                  data-testid="runner-results-search"
                  className="w-[150px] min-w-[60px] shrink border-none bg-transparent outline-none"
                  style={{ fontSize: 12, color: 'var(--text)' }}
                />
                {searchText && (
                  <button
                    type="button"
                    onClick={() => setSearchText('')}
                    aria-label={t('runResults.clearFilters')}
                    className="cursor-pointer border-none bg-transparent p-0 text-[var(--hint)] hover:text-[var(--text)]"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              {availableMethods.length > 1 && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setMethodMenuOpen((v) => !v)}
                    data-testid="runner-results-method-filter"
                    aria-expanded={methodMenuOpen}
                    className="flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded border px-2"
                    style={{
                      height: 26,
                      fontSize: 12,
                      borderColor: methodFilter.length > 0 ? 'var(--accent)' : 'var(--border2)',
                      color: methodFilter.length > 0 ? 'var(--accent-text)' : 'var(--muted)',
                      background: methodFilter.length > 0 ? 'var(--accent-light)' : 'var(--white)',
                    }}
                  >
                    {methodFilter.length > 0
                      ? methodFilter.join(', ')
                      : `${t('runResults.method')}: ${t('runResults.allMethods')}`}
                    <ChevronDown size={12} />
                  </button>
                  {methodMenuOpen && (
                    <>
                      {/* Click-away layer: the menu is multi-select, so it must
                          stay open across several clicks and close only when
                          the user leaves it. */}
                      <div
                        className="fixed inset-0"
                        style={{ zIndex: 40 }}
                        onClick={() => setMethodMenuOpen(false)}
                      />
                      <div
                        className="absolute right-0 mt-1 rounded border py-1 shadow-lg"
                        style={{
                          zIndex: 41,
                          minWidth: 140,
                          background: 'var(--white)',
                          borderColor: 'var(--border2)',
                        }}
                      >
                        {availableMethods.map((m) => (
                          <label
                            key={m}
                            className="flex cursor-pointer items-center gap-2 px-2.5 py-1 hover:bg-[var(--surface)]"
                            style={{ fontSize: 12, color: 'var(--text)' }}
                          >
                            <input
                              type="checkbox"
                              checked={methodFilter.includes(m)}
                              onChange={() => toggleMethod(m)}
                              data-testid={`runner-results-method-${m}`}
                            />
                            <MethodLabel method={m} />
                          </label>
                        ))}
                        {methodFilter.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setMethodFilter([])}
                            className="mt-1 w-full cursor-pointer border-none bg-transparent px-2.5 py-1 text-left hover:bg-[var(--surface)]"
                            style={{ fontSize: 12, color: 'var(--muted)' }}
                          >
                            {t('runResults.allMethods')}
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}

              <div className="flex shrink-0 items-center gap-1.5" style={{ fontSize: 13 }}>
                <span style={{ fontWeight: 600, color: 'var(--text)' }}>
                  {t('runResults.viewList')}
                </span>
                <span style={{ color: 'var(--border2)' }}>|</span>
                <span style={{ color: 'var(--muted)' }}>{t('runResults.viewGrid')}</span>
              </div>
            </div>
          </div>
        )}

        {/* Results list grouped by iteration. Single-iteration runs render
            one group ("Iteration 1") and look identical to the previous
            flat list; multi-iteration runs get one collapsible group per
            iteration with pass/fail counts in the header. */}
        <div className="flex-1 overflow-auto" data-testid="runner-results-list">
          {!isRunning && results.length === 0 && !report && (
            <div data-testid="runner-results-nothing" className="flex h-full">
              <EmptyState
                title={t('runResults.nothingTitle')}
                description={runError ?? t('runResults.nothingBody')}
                action={{
                  label: t('testsHome.newRun'),
                  onClick: onNewRun,
                  icon: Plus,
                  testId: 'runner-results-new-run',
                }}
              />
            </div>
          )}
          {setupRows.length > 0 && (
            <PhaseSection title={t('runLifecycle.setupSection')} testId="runner-phase-setup">
              {setupRows.map(({ key, result }) => (
                <ResultRow
                  key={key}
                  result={result}
                  isSelected={key === selectedResultKey}
                  onClick={() => onSelectResult(key === selectedResultKey ? null : key)}
                  onReveal={onReveal && (() => onReveal(result.endpointId))}
                  revealIn={revealIn}
                />
              ))}
            </PhaseSection>
          )}
          {iterationGroups.map(([iter, rows]) => {
            const collapsed = collapsedIterations.has(iter)
            const scored = rows.filter((row) => !isSkippedStep(row.result))
            const passed = scored.filter((row) => endpointDidPass(row.result)).length
            const failed = scored.length - passed
            return (
              <div key={iter}>
                {!isRunning && (
                  <button
                    type="button"
                    onClick={() => toggleIteration(iter)}
                    className="flex w-full cursor-pointer items-center gap-1.5 border-none bg-transparent px-5 py-2 text-left hover:bg-[var(--surface)]"
                    style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}
                    aria-expanded={!collapsed}
                  >
                    {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                    <span>{t('runResults.iteration', { n: String(iter) })}</span>
                    <span style={{ color: 'var(--hint)', fontWeight: 400, marginLeft: 6 }}>
                      (
                      {formatCount(
                        rows.length,
                        t('runResults.requestsOne'),
                        t('runResults.requestsOther'),
                      )}
                      {failed > 0 ? t('runResults.failedSuffix', { count: String(failed) }) : ''}
                      {passed > 0 && failed === 0
                        ? t('runResults.passedSuffix', { count: String(passed) })
                        : ''}
                      )
                    </span>
                  </button>
                )}
                {!collapsed &&
                  rows.map(({ key, result }) => (
                    <ResultRow
                      key={key}
                      result={result}
                      isSelected={key === selectedResultKey}
                      onClick={() => onSelectResult(key === selectedResultKey ? null : key)}
                      onReveal={onReveal && (() => onReveal(result.endpointId))}
                      revealIn={revealIn}
                    />
                  ))}
              </div>
            )
          })}
          {teardownRows.length > 0 && (
            <PhaseSection
              title={t('runLifecycle.teardownSection')}
              note={t('runLifecycle.teardownNote')}
              testId="runner-phase-teardown"
            >
              {teardownRows.map(({ key, result }) => (
                <ResultRow
                  key={key}
                  result={result}
                  isSelected={key === selectedResultKey}
                  onClick={() => onSelectResult(key === selectedResultKey ? null : key)}
                  onReveal={onReveal && (() => onReveal(result.endpointId))}
                  revealIn={revealIn}
                />
              ))}
            </PhaseSection>
          )}
          {results.length > 0 && filteredResults.length === 0 && (
            <div
              data-testid="runner-results-empty"
              className="px-5 py-10 text-center"
              style={{ fontSize: 13, color: 'var(--muted)' }}
            >
              {t('runResults.noMatches')}
            </div>
          )}
        </div>
      </div>

      {/* ═══ Right: Response detail pane ═══ */}
      {selectedResult && (
        <div
          data-testid="runner-result-detail"
          className="flex w-[48%] min-w-[360px] flex-col overflow-hidden border-l border-[var(--border)]"
        >
          {/* Detail header: index + method + endpoint name */}
          <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border)] px-4 py-2">
            <span style={{ fontSize: 13, color: 'var(--hint)' }}>
              {filteredResults.findIndex((row) => row.key === selectedResultKey) + 1}
            </span>
            <MethodLabel method={selectedResult.method} />
            <span
              className="flex-1 truncate"
              style={{ fontSize: 13, color: 'var(--text)', fontWeight: 500 }}
            >
              {selectedResult.endpointName}
            </span>
            {/* Which run of the request this is: every iteration shares the
                name, so without it three rows open three identical headers. */}
            {multiIteration && (selectedResult.phase ?? 'main') === 'main' && (
              <span
                data-testid="runner-result-detail-iteration"
                className="shrink-0 text-xs text-[var(--muted)]"
              >
                {t('runResults.iteration', {
                  n: String(
                    selectedResult.iteration && selectedResult.iteration > 0
                      ? selectedResult.iteration
                      : 1,
                  ),
                })}
              </span>
            )}
            {onOpenEndpoint && (
              <button
                type="button"
                onClick={() => onOpenEndpoint(selectedResult.endpointId)}
                className="flex cursor-pointer items-center gap-1 rounded border-none bg-transparent p-1 text-[var(--hint)] hover:text-[var(--accent)]"
                title={t('runResults.openEndpointTitle')}
              >
                <ExternalLink size={14} />
                <span style={{ fontSize: 12 }}>{t('runResults.openEndpoint')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onSelectResult(null)}
              className="cursor-pointer border-none bg-transparent p-1 text-[var(--hint)] hover:text-[var(--text)]"
            >
              <X size={16} />
            </button>
          </div>

          {/* Tabs + status meta */}
          <div className="flex shrink-0 items-center border-b border-[var(--border)] px-4">
            {(
              [
                'response',
                'request',
                // Only offered when this step actually logged something, so the
                // tab strip stays quiet for the majority of rows.
                ...((selectedResult.consoleLogs?.length ?? 0) > 0 ? (['console'] as const) : []),
              ] as const
            ).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setDetailTab(tab)}
                className="cursor-pointer border-none bg-transparent px-3 py-2 capitalize"
                style={{
                  fontSize: 13,
                  color: detailTab === tab ? 'var(--accent-text)' : 'var(--muted)',
                  fontWeight: detailTab === tab ? 600 : 400,
                  borderBottom:
                    detailTab === tab ? '2px solid var(--accent)' : '2px solid transparent',
                  marginBottom: -1,
                }}
              >
                {t(DETAIL_TAB_KEY[tab])}
              </button>
            ))}
            {/* Status · duration · size */}
            <div className="ml-auto flex items-center gap-2" style={{ fontSize: 13 }}>
              {(() => {
                const badge = statusBadge(selectedResult)
                if (!badge) return null
                return (
                  <>
                    <span style={{ fontWeight: 600, color: BADGE_COLOR[badge.tone] }}>
                      {badgeLabel(badge.text, t)}
                    </span>
                    <span style={{ color: 'var(--hint)' }}>·</span>
                  </>
                )
              })()}
              <span style={{ color: 'var(--muted)' }}>{selectedResult.duration} ms</span>
              {selectedResult.responseSize != null && selectedResult.responseSize > 0 && (
                <>
                  <span style={{ color: 'var(--hint)' }}>·</span>
                  <span style={{ color: 'var(--muted)' }}>
                    {formatBytes(selectedResult.responseSize)}
                  </span>
                </>
              )}
            </div>
          </div>

          {/* ── Response tab — HTTP message order: Status/Headers → Body.
                 Headers and assertions sit above the body so the reader gets
                 metadata first, then dives into the payload. */}
          {detailTab === 'response' && (
            <div className="flex flex-1 flex-col overflow-hidden">
              {selectedResult.error ? (
                <div
                  className="p-4"
                  style={{ fontSize: 13, color: '#cc2200' }}
                  data-testid="run-result-error"
                >
                  {/* The Send response pane's translator: a classified
                      transport error in the UI language, any other error
                      (script, config, older history row) as written. */}
                  {connectErrorText(
                    {
                      error: selectedResult.error,
                      errorInfo: selectedResult.errorInfo,
                      protocol: selectedResult.errorProtocol,
                    },
                    selectedResult.error,
                  )}
                </div>
              ) : (
                <>
                  {selectedResult.responseHeaders &&
                    Object.keys(selectedResult.responseHeaders).length > 0 && (
                      <div
                        className="shrink-0 overflow-y-auto border-b border-[var(--border)] px-4 py-3"
                        style={{ maxHeight: 220 }}
                      >
                        <SectionLabel>{t('console.section.responseHeaders')}</SectionLabel>
                        <HeadersTable headers={selectedResult.responseHeaders} />
                      </div>
                    )}
                  {selectedResult.assertions.length > 0 && (
                    <div className="shrink-0 border-b border-[var(--border)] px-4 py-3">
                      <SectionLabel>{t('response.tests')}</SectionLabel>
                      {selectedResult.assertions.map((a, i) => (
                        <div
                          key={i}
                          className="flex items-center gap-1.5 py-0.5"
                          style={{ fontSize: 13 }}
                        >
                          <span style={{ color: a.passed ? '#1a7a4a' : '#cc2200' }}>
                            {a.passed ? '✓' : '✗'}
                          </span>
                          <span style={{ color: a.passed ? 'var(--text)' : '#cc2200' }}>
                            {a.name}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  {selectedResult.responseBody ? (
                    <>
                      <div
                        className="flex shrink-0 items-center gap-3 border-b border-[var(--border)] px-4 py-1.5"
                        style={{ fontSize: 13 }}
                      >
                        <SectionLabel>{t('response.tab.body')}</SectionLabel>
                        <span className="ml-auto" style={{ fontWeight: 500, color: 'var(--text)' }}>
                          {t('runResults.pretty')}
                        </span>
                        <span style={{ color: 'var(--hint)' }}>∨</span>
                      </div>
                      <div className="flex-1 overflow-hidden">
                        <MonacoWrapper
                          value={formatBody(selectedResult.responseBody)}
                          language={detectLanguage(selectedResult.responseBody)}
                          readOnly
                          lineNumbers="on"
                          height="100%"
                        />
                      </div>
                    </>
                  ) : (
                    <div className="flex-1 p-4" style={{ fontSize: 13, color: 'var(--hint)' }}>
                      {t('runResults.noResponseBody')}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* ── Request tab — HTTP message order: Method/URL → Headers →
                 Body. Mirrors the Response tab's vertical rhythm so the
                 reader scans both panes the same way. */}
          {detailTab === 'request' && (
            <div className="flex flex-1 flex-col overflow-hidden">
              {/* Summary: method + URL */}
              <div className="shrink-0 border-b border-[var(--border)] px-4 py-3">
                <div className="mb-2 flex items-center gap-2">
                  <SectionLabel>{t('runResults.method')}</SectionLabel>
                  <span
                    className="ml-1"
                    style={{ color: 'var(--text)', fontFamily: 'var(--font-mono)', fontSize: 13 }}
                  >
                    {selectedResult.method}
                  </span>
                </div>
                <SectionLabel>URL</SectionLabel>
                <div
                  style={{
                    color: 'var(--text)',
                    fontFamily: 'var(--font-mono)',
                    fontSize: 13,
                    wordBreak: 'break-all',
                  }}
                >
                  {selectedResult.url}
                </div>
              </div>

              {/* Headers (above body, matching Response tab order) */}
              {selectedResult.requestHeaders &&
                Object.keys(selectedResult.requestHeaders).length > 0 && (
                  <div
                    className="shrink-0 overflow-y-auto border-b border-[var(--border)] px-4 py-3"
                    style={{ maxHeight: 220 }}
                  >
                    <SectionLabel>{t('console.section.requestHeaders')}</SectionLabel>
                    <HeadersTable headers={selectedResult.requestHeaders} />
                  </div>
                )}

              {/* Body */}
              {selectedResult.requestBody ? (
                <>
                  <div
                    className="flex shrink-0 items-center gap-3 border-b border-[var(--border)] px-4 py-1.5"
                    style={{ fontSize: 13 }}
                  >
                    <SectionLabel>{t('response.tab.body')}</SectionLabel>
                    <span className="ml-auto" style={{ fontWeight: 500, color: 'var(--text)' }}>
                      {t('runResults.pretty')}
                    </span>
                    <span style={{ color: 'var(--hint)' }}>∨</span>
                  </div>
                  <div className="flex-1 overflow-hidden">
                    <MonacoWrapper
                      value={formatBody(selectedResult.requestBody)}
                      language={detectLanguage(selectedResult.requestBody)}
                      readOnly
                      lineNumbers="on"
                      height="100%"
                    />
                  </div>
                </>
              ) : (
                <div className="flex-1 p-4" style={{ fontSize: 13, color: 'var(--hint)' }}>
                  {t('runResults.noRequestBody')}
                </div>
              )}
            </div>
          )}

          {detailTab === 'console' && (
            <div className="flex-1 overflow-auto px-4 py-3">
              {(selectedResult.consoleLogs ?? []).map((entry, i) => (
                <div
                  key={i}
                  className="whitespace-pre-wrap break-all"
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 12,
                    color: CONSOLE_LEVEL_COLOR[entry.level],
                  }}
                >
                  {entry.message}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** Detail-pane tab labels. */
const DETAIL_TAB_KEY: Record<'response' | 'request' | 'console', string> = {
  response: 'runResults.tabResponse',
  request: 'runResults.tabRequest',
  console: 'runResults.tabConsole',
}

/* ═══ Sub-components ═══ */

function StatCell({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div>
      <div style={{ fontSize: 13, color: 'var(--hint)', marginBottom: 2 }}>{label}</div>
      <div style={{ fontSize: 13, fontWeight: 600, color: color || 'var(--text)' }}>{value}</div>
    </div>
  )
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--muted)', marginBottom: 4 }}>
      {children}
    </div>
  )
}

function HeadersTable({ headers }: { headers: Record<string, string> }) {
  const { t } = useTranslation()
  const entries = Object.entries(headers)
  if (entries.length === 0) return null
  return (
    <table className="w-full" style={{ fontSize: 13 }}>
      <thead>
        <tr className="border-b border-[var(--border)]">
          <th className="py-2 pr-4 text-left" style={{ fontWeight: 600, color: 'var(--muted)' }}>
            {t('kv.key')}
          </th>
          <th className="py-2 text-left" style={{ fontWeight: 600, color: 'var(--muted)' }}>
            {t('kv.value')}
          </th>
        </tr>
      </thead>
      <tbody>
        {entries.map(([key, value]) => (
          <tr key={key} className="border-b border-[var(--border)]">
            <td className="py-2 pr-4" style={{ fontWeight: 500, color: 'var(--text)' }}>
              {key}
            </td>
            <td className="py-2" style={{ color: 'var(--muted)', wordBreak: 'break-all' }}>
              {value}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function MethodLabel({ method }: { method: string }) {
  const mc = getMethodColors(method)
  return (
    <span
      style={{
        fontSize: 13,
        fontWeight: 700,
        color: mc.color,
        fontFamily: 'var(--font-mono)',
        letterSpacing: '0.02em',
        flexShrink: 0,
      }}
    >
      {method}
    </span>
  )
}

/**
 * Header for a lifecycle phase (Setup / Teardown). Teardown carries a note
 * spelling out that its outcome does not move the run's verdict — otherwise a
 * red cleanup row next to a green summary reads like a bug (issue #72).
 */
function PhaseSection({
  title,
  note,
  testId,
  children,
}: {
  title: string
  note?: string
  /** Stable handle for tests — the visible title is translated. */
  testId?: string
  children: React.ReactNode
}) {
  return (
    <div data-testid={testId}>
      <div
        className="flex items-center gap-2 border-b border-[var(--border)] bg-[var(--surface)] px-5 py-2"
        style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}
      >
        <span>{title}</span>
        {note && <span style={{ fontWeight: 400, color: 'var(--hint)' }}>· {note}</span>}
      </div>
      {children}
    </div>
  )
}

function ResultRow({
  result,
  isSelected,
  onClick,
  onReveal,
  revealIn = 'apis',
}: {
  result: EndpointRunResult
  isSelected: boolean
  onClick: () => void
  /** Jump to this request in the sidebar (issue #115). Absent = not offered. */
  onReveal?: () => void
  revealIn?: 'apis' | 'tests'
}) {
  const { t } = useTranslation()
  const mc = getMethodColors(result.method)
  // Shared badge logic: a run-level SCRIPT row is not an HTTP exchange and must
  // not render main's placeholder 200, and a row that never ran says so.
  const badge = statusBadge(result)

  return (
    <div
      data-testid="runner-result-row"
      data-selected={isSelected ? 'true' : 'false'}
      className="cursor-pointer border-b border-[var(--border)] px-5 py-3 transition-colors hover:bg-[var(--surface)]"
      style={{ background: isSelected ? 'var(--accent-light)' : undefined }}
      onClick={onClick}
    >
      {/* Row 1: METHOD path > Name ... status */}
      <div className="mb-1 flex items-center gap-2">
        <span
          style={{
            fontSize: 13,
            fontWeight: 700,
            color: mc.color,
            fontFamily: 'var(--font-mono)',
            flexShrink: 0,
          }}
        >
          {result.method}
        </span>
        <span
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: 'var(--text)',
            flex: 1,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {result.endpointName}
        </span>
        {result.critical && <CriticalBadge />}
        {badge && (
          <span
            style={{
              fontSize: 13,
              fontWeight: badge.tone === 'neutral' ? 500 : 600,
              color: BADGE_COLOR[badge.tone],
              flexShrink: 0,
            }}
          >
            {badgeLabel(badge.text, t)}
          </span>
        )}
        {/* Row click still opens the details pane (issue #115 is explicit that
            it must stay); revealing is a separate control, so the click is
            stopped from bubbling into the row. */}
        {onReveal && (
          <button
            type="button"
            data-testid={`runner-reveal-${result.endpointId}`}
            title={t(revealIn === 'tests' ? 'runResults.revealInTests' : 'runResults.revealInApis')}
            aria-label={t(
              revealIn === 'tests' ? 'runResults.revealInTests' : 'runResults.revealInApis',
            )}
            onClick={(e) => {
              e.stopPropagation()
              onReveal()
            }}
            className="shrink-0 cursor-pointer rounded border-none bg-transparent p-1 text-[var(--hint)] hover:text-[var(--accent)]"
          >
            <FolderTree size={14} />
          </button>
        )}
      </div>

      {/* Row 2: URL */}
      <div
        style={{
          fontSize: 13,
          color: 'var(--hint)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          marginBottom: 4,
        }}
      >
        {result.url}
      </div>

      {/* Row 3: Tests or "No tests found" */}
      {result.assertions.length > 0 ? (
        <div>
          {result.assertions.map((a, i) => (
            <div
              key={i}
              className="flex items-center gap-1.5"
              style={{ fontSize: 13, paddingTop: 1, paddingBottom: 1 }}
            >
              <span style={{ color: a.passed ? '#1a7a4a' : '#cc2200' }}>
                {a.passed ? '✓' : '✗'}
              </span>
              <span style={{ color: a.passed ? 'var(--text)' : '#cc2200' }}>{a.name}</span>
            </div>
          ))}
        </div>
      ) : (
        // "No tests found" is useful under a REQUEST — it says the step ran
        // unchecked. Under a run-level script row, or a step that never ran, it
        // is noise about something the user did not ask for.
        !SYNTHETIC_STATUS.has(result.statusText) && (
          <div style={{ fontSize: 13, color: 'var(--hint)' }}>{t('runResults.noTests')}</div>
        )
      )}
    </div>
  )
}

function formatXml(xml: string): string {
  let formatted = ''
  let indent = 0
  const pad = '  '
  // Split on tags
  const parts = xml.replace(/(>)\s*(<)/g, '$1\n$2').split('\n')
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    // Closing tag
    if (trimmed.startsWith('</')) {
      indent = Math.max(0, indent - 1)
    }
    formatted += pad.repeat(indent) + trimmed + '\n'
    // Opening tag that is not self-closing and not a declaration
    if (
      trimmed.startsWith('<') &&
      !trimmed.startsWith('</') &&
      !trimmed.startsWith('<?') &&
      !trimmed.endsWith('/>')
    ) {
      // Check it's not a tag with content on the same line like <tag>value</tag>
      if (!/<\/[^>]+>$/.test(trimmed)) {
        indent++
      }
    }
  }
  return formatted.trimEnd()
}

function detectLanguage(body: string): string {
  const trimmed = body.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json'
  if (trimmed.startsWith('<')) return 'xml'
  return 'plaintext'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 3 : 1)} KB`
  return `${(kb / 1024).toFixed(1)} MB`
}
