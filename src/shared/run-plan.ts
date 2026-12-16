/**
 * What a run was started with — enough to start the same run again (issue #361).
 *
 * "Run Again" on a run report used to run whatever request list the runner tab
 * held. A report opened from All Runs sat on a tab whose list was the project's
 * whole APIs tree, so Run Again on a one-request suite's report sent every
 * request in the project. The report now carries its own plan:
 *
 *   - main builds it once per run (`buildRunPlan`), stores it in
 *     `runner_history.run_plan` and returns it on `RunnerReport.runPlan`;
 *   - Run Again asks main whether it can still run (`runner:checkRunPlan`) and
 *     starts exactly this plan — never the tab's rows.
 *
 * Iteration data rows are NOT part of a plan, only their count: a data file is
 * file-derived, possibly MB-scale and may hold credentials, and neither the
 * suite run config nor a scheduled task stores it either. A stored run that
 * used one cannot be repeated from its report (`dataFile`).
 */
import type { RunnerExecuteOptions } from './runner-types'

export interface RunPlan {
  version: 1
  /** The suite the requests are items of, when they all belong to one. */
  suiteId?: string
  endpointIds: string[]
  setupEndpointIds?: string[]
  teardownEndpointIds?: string[]
  /**
   * The environment the run resolved its variables from: an id, or null for
   * none. Absent only in a plan built from a payload that named none, which
   * then runs with the project's active environment, as that payload did.
   */
  environmentId?: string | null
  iterations: number
  /** Rows of the iteration data the run used. The rows themselves are not kept. */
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

/** Why a run cannot be repeated from its report. */
export type RunAgainBlockReason =
  /** The report has no plan: a run recorded before issue #361. */
  | 'notRecorded'
  | 'suiteDeleted'
  /** `count` requests of the run no longer exist (or left its suite). */
  | 'requestsMissing'
  | 'environmentDeleted'
  /** The run used iteration data that is not kept in memory any more. */
  | 'dataFile'
  /** This tab is running something already. */
  | 'running'
  /** Main could not be asked. */
  | 'checkFailed'

/** `runner:checkRunPlan`'s answer. */
export type RunPlanCheck =
  | { ok: true; suiteName?: string }
  | { ok: false; reason: RunAgainBlockReason; count?: number }

function nonBlank(s: string | undefined): s is string {
  return typeof s === 'string' && s.trim().length > 0
}

/**
 * The plan of a run started with `options`. Main's defaults are written out
 * (stop on error off, responses and variable values kept), so a replay never
 * depends on what a default happens to be.
 */
export function buildRunPlan(
  options: RunnerExecuteOptions,
  resolved: { environmentId?: string | null; suiteId?: string | null } = {},
): RunPlan {
  const plan: RunPlan = {
    version: 1,
    endpointIds: [...options.endpointIds],
    iterations: Math.max(1, Math.floor(options.iterations ?? 1)),
    delay: options.delay ?? 0,
    iterationDelay: options.iterationDelay ?? 0,
    stopOnError: options.stopOnError ?? false,
    persistResponses: options.persistResponses ?? true,
    keepVariableValues: options.keepVariableValues !== false,
  }
  if (resolved.suiteId) plan.suiteId = resolved.suiteId
  if (options.setupEndpointIds?.length) plan.setupEndpointIds = [...options.setupEndpointIds]
  if (options.teardownEndpointIds?.length) {
    plan.teardownEndpointIds = [...options.teardownEndpointIds]
  }
  if (resolved.environmentId !== undefined) plan.environmentId = resolved.environmentId
  if (options.iterationData?.length) plan.iterationDataRows = options.iterationData.length
  if (nonBlank(options.runPreScript)) plan.runPreScript = options.runPreScript
  if (nonBlank(options.runPostScript)) plan.runPostScript = options.runPostScript
  if (nonBlank(options.runFailScript)) plan.runFailScript = options.runFailScript
  if (options.folderName) plan.folderName = options.folderName
  if (options.sourceLabel) plan.sourceLabel = options.sourceLabel
  return plan
}

/** Every request id of the plan, setup → flow → teardown. */
export function runPlanIds(plan: RunPlan): string[] {
  return [
    ...(plan.setupEndpointIds ?? []),
    ...plan.endpointIds,
    ...(plan.teardownEndpointIds ?? []),
  ]
}

function isIdList(v: unknown, allowEmpty: boolean): v is string[] {
  return (
    Array.isArray(v) &&
    (allowEmpty || v.length > 0) &&
    v.every((id) => typeof id === 'string' && id.length > 0)
  )
}

function isCount(v: unknown, min: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min
}

/**
 * A plan read back from the DB, a report or the renderer — JSON text or an
 * object. Anything that is not a complete plan is null (the run cannot be
 * repeated), never a partly filled one.
 */
export function parseRunPlan(raw: unknown): RunPlan | null {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if (v.version !== 1 || !isIdList(v.endpointIds, false)) return null
  if (!isCount(v.iterations, 1) || !isCount(v.delay, 0) || !isCount(v.iterationDelay, 0)) {
    return null
  }
  if (
    typeof v.stopOnError !== 'boolean' ||
    typeof v.persistResponses !== 'boolean' ||
    typeof v.keepVariableValues !== 'boolean'
  ) {
    return null
  }
  const plan: RunPlan = {
    version: 1,
    endpointIds: [...v.endpointIds],
    iterations: Math.floor(v.iterations),
    delay: v.delay,
    iterationDelay: v.iterationDelay,
    stopOnError: v.stopOnError,
    persistResponses: v.persistResponses,
    keepVariableValues: v.keepVariableValues,
  }
  for (const key of ['setupEndpointIds', 'teardownEndpointIds'] as const) {
    const ids = v[key]
    if (ids === undefined) continue
    if (!isIdList(ids, true)) return null
    if (ids.length > 0) plan[key] = [...ids]
  }
  if (v.environmentId !== undefined) {
    if (v.environmentId !== null && (typeof v.environmentId !== 'string' || !v.environmentId)) {
      return null
    }
    plan.environmentId = v.environmentId
  }
  if (v.suiteId !== undefined) {
    if (typeof v.suiteId !== 'string' || !v.suiteId) return null
    plan.suiteId = v.suiteId
  }
  if (v.iterationDataRows !== undefined) {
    if (!isCount(v.iterationDataRows, 0)) return null
    if (v.iterationDataRows > 0) plan.iterationDataRows = Math.floor(v.iterationDataRows)
  }
  for (const key of [
    'runPreScript',
    'runPostScript',
    'runFailScript',
    'folderName',
    'sourceLabel',
  ] as const) {
    const s = v[key]
    if (s === undefined) continue
    if (typeof s !== 'string') return null
    if (s) plan[key] = s
  }
  return plan
}
