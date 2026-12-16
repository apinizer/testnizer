/**
 * "Run Again" on a run report (issue #361) — the renderer's half.
 *
 * Run Again repeats the run whose results are on screen, never the runner tab's
 * own request list: that list is whatever the tab was last armed with, and a
 * report opened from All Runs (or a finished run whose tab All Runs re-armed)
 * sat on a tab whose list was the project's whole APIs tree.
 *
 * The run on screen is described by its plan (`src/shared/run-plan.ts`): the
 * report's own `runPlan` (main writes it for every run), else — only for a run
 * this tab started, while its payload is still in memory — the plan of that
 * payload. Main says whether the plan can still run (`runner:checkRunPlan`);
 * when it cannot, the button is disabled and says why.
 */
import type { RunnerExecuteOptions, RunnerReport } from '../../shared/runner-types'
import {
  buildRunPlan,
  parseRunPlan,
  type RunAgainBlockReason,
  type RunPlan,
  type RunPlanCheck,
} from '../../shared/run-plan'
import { buildExecutePayload } from './runner-payload'
import { runOriginFromSourceLabel } from './runner-source-label'
import type { RunOrigin } from './reveal-run-result'
import { formatCount } from './plural'

/** Why the button is disabled; `checking` while main has not answered yet. */
export interface RunAgainBlock {
  reason: RunAgainBlockReason | 'checking'
  count?: number
}

/** The plan of the results on screen, or null when nothing says what produced them. */
export function runPlanOnScreen(
  report: RunnerReport | null,
  payload: RunnerExecuteOptions | null,
): RunPlan | null {
  const fromReport = report?.runPlan ? parseRunPlan(report.runPlan) : null
  if (fromReport) return fromReport
  // No report (the run broke off): the payload it was started with, as is.
  return payload ? buildRunPlan(payload, { environmentId: payload.environmentId }) : null
}

/** A plan that iterated over data no longer in memory cannot be repeated as it ran. */
export function iterationDataBlock(
  plan: RunPlan,
  data: readonly Record<string, unknown>[] | undefined,
): RunAgainBlock | null {
  if (!plan.iterationDataRows) return null
  return data && data.length === plan.iterationDataRows ? null : { reason: 'dataFile' }
}

/** Ask main; a failed call blocks (it never means "go ahead"). */
export async function askRunPlanCheck(projectId: string, plan: RunPlan): Promise<RunPlanCheck> {
  try {
    const res = await window.api?.runner?.checkRunPlan?.({ projectId, plan })
    if (res?.success && res.data) return res.data
  } catch {
    /* fall through */
  }
  return { ok: false, reason: 'checkFailed' }
}

/** Which sidebar the replay's results reveal into: suite items vs APIs ids. */
export function runPlanOrigin(plan: RunPlan): RunOrigin {
  return plan.suiteId ? 'suite' : runOriginFromSourceLabel(plan.sourceLabel)
}

/**
 * The label of the replay. A Run Again is a manual run, so a scheduled run's
 * "Scheduled: <task>" becomes its scope (the suite, by its current name).
 */
export function replayLabels(
  plan: RunPlan,
  suiteName: string | undefined,
): { sourceLabel: string; folderName?: string } {
  if (plan.suiteId && suiteName)
    return { sourceLabel: `Suite: ${suiteName}`, folderName: suiteName }
  const label = plan.sourceLabel
  if (label === 'Runner' || label?.startsWith('APIs: ') || label?.startsWith('Suite: ')) {
    return plan.folderName
      ? { sourceLabel: label, folderName: plan.folderName }
      : { sourceLabel: label }
  }
  return { sourceLabel: 'Runner' }
}

/** The `runner:execute` payload that starts `plan` again from tab `runTabId`. */
export function runAgainPayload(
  plan: RunPlan,
  target: {
    projectId: string
    workspaceId?: string
    runTabId?: string
    sourceLabel: string
    folderName?: string
    iterationData?: Record<string, unknown>[]
  },
): RunnerExecuteOptions {
  return buildExecutePayload(
    {
      projectId: target.projectId,
      endpointIds: [...plan.endpointIds],
      ...(plan.setupEndpointIds ? { setupEndpointIds: [...plan.setupEndpointIds] } : {}),
      ...(plan.teardownEndpointIds ? { teardownEndpointIds: [...plan.teardownEndpointIds] } : {}),
      ...(plan.runPreScript ? { runPreScript: plan.runPreScript } : {}),
      ...(plan.runPostScript ? { runPostScript: plan.runPostScript } : {}),
      ...(plan.runFailScript ? { runFailScript: plan.runFailScript } : {}),
      // Absent = the active environment, as the payload the plan came from said.
      ...(plan.environmentId !== undefined ? { environmentId: plan.environmentId } : {}),
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
      ...(plan.iterationDataRows && target.iterationData
        ? { iterationData: target.iterationData }
        : {}),
      ...(target.folderName ? { folderName: target.folderName } : {}),
      sourceLabel: target.sourceLabel,
      ...(target.runTabId ? { runTabId: target.runTabId } : {}),
    },
    {
      delay: plan.delay,
      iterationDelay: plan.iterationDelay,
      iterations: plan.iterations,
      stopOnError: plan.stopOnError,
      persistResponses: plan.persistResponses,
      keepVariableValues: plan.keepVariableValues,
    },
  )
}

/** The disabled button's tooltip, in the UI language. */
export function runAgainBlockText(block: RunAgainBlock, t: (key: string) => string): string {
  switch (block.reason) {
    case 'checking':
      return t('runResults.runAgainChecking')
    case 'notRecorded':
      return t('runResults.runAgainNotRecorded')
    case 'suiteDeleted':
      return t('runResults.runAgainSuiteDeleted')
    case 'requestsMissing':
      return formatCount(
        block.count ?? 1,
        t('runResults.runAgainRequestsMissingOne'),
        t('runResults.runAgainRequestsMissing'),
      )
    case 'environmentDeleted':
      return t('runResults.runAgainEnvironmentDeleted')
    case 'dataFile':
      return t('runResults.runAgainDataFile')
    case 'running':
      return t('runResults.runAgainBusy')
    case 'checkFailed':
      return t('runResults.runAgainCheckFailed')
  }
}
