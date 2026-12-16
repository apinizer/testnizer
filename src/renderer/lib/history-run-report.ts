/**
 * A `runner_history` row as the report a results view opens. All Runs and the
 * Tests overview both open past runs; they built this object separately, and a
 * field added to one (the run's plan, issue #361) is a field the other forgets.
 */
import type { EndpointRunResult, RunnerReport } from '../../shared/runner-types'
import { parseRunPlan } from '../../shared/run-plan'

export interface StoredRunRow {
  project_id: string
  environment_name: string | null
  duration_ms: number
  total_endpoints: number
  passed_endpoints: number
  failed_endpoints: number
  total_tests: number
  passed_tests: number
  failed_tests: number
  results_json: string | null
  started_at: number
  /** JSON `RunPlan`: what Run Again starts. NULL / absent on rows from before it. */
  run_plan?: string | null
}

/** Null when the row has no readable results. */
export function historyRunReport(
  run: StoredRunRow,
): { results: EndpointRunResult[]; report: RunnerReport } | null {
  if (!run.results_json) return null
  let results: EndpointRunResult[]
  try {
    results = JSON.parse(run.results_json) as EndpointRunResult[]
  } catch {
    return null
  }
  if (!Array.isArray(results)) return null
  const runPlan = parseRunPlan(run.run_plan)
  const report: RunnerReport = {
    projectId: run.project_id,
    startedAt: run.started_at,
    completedAt: run.started_at + run.duration_ms,
    totalEndpoints: run.total_endpoints,
    passedEndpoints: run.passed_endpoints,
    failedEndpoints: run.failed_endpoints,
    totalAssertions: run.total_tests,
    passedAssertions: run.passed_tests,
    failedAssertions: run.failed_tests,
    results,
    // Resolved in main (issue #307); unknown (null) stays absent → '-'.
    ...(typeof run.environment_name === 'string' ? { environmentName: run.environment_name } : {}),
    ...(runPlan ? { runPlan } : {}),
  }
  return { results, report }
}
