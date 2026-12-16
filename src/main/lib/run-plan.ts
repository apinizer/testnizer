/**
 * Main's side of "Run Again" (issue #361): which suite a run's ids belong to
 * (written into the plan) and whether a stored plan can still run in a project
 * (`runner:checkRunPlan`). The plan type and its parser: `src/shared/run-plan.ts`.
 */
import { getDb } from '../db/database'
import * as tsiRepo from '../db/test-suite-item.repo'
import { isRunnableInProject } from './ownership'
import { parseRunPlan, runPlanIds, type RunPlanCheck } from '../../shared/run-plan'

type Db = ReturnType<typeof getDb>

/** The suite every id is an item of, or undefined (endpoints, mixed, or several suites). */
export function suiteOfRunIds(ids: readonly string[]): string | undefined {
  let suiteId: string | undefined
  for (const id of ids) {
    const item = tsiRepo.getItemById(id)
    if (!item || (suiteId !== undefined && item.suite_id !== suiteId)) return undefined
    suiteId = item.suite_id
  }
  return suiteId
}

/** The environment id when it exists for the project (legacy project-less rows count). */
export function existingEnvironmentId(
  db: Db,
  id: string | undefined,
  projectId: string,
): string | null {
  if (!id) return null
  const row = db
    .prepare('SELECT id FROM environments WHERE id = ? AND (project_id = ? OR project_id IS NULL)')
    .get(id, projectId) as { id: string } | undefined
  return row ? row.id : null
}

/**
 * Can `raw` still run in `projectId`? The first reason found wins, most specific
 * first: the suite before its requests, the requests before the environment.
 * Iteration data is the renderer's call — only it knows whether the rows are
 * still in memory.
 */
export function checkRunPlan(db: Db, raw: unknown, projectId: string): RunPlanCheck {
  const plan = parseRunPlan(raw)
  if (!plan) return { ok: false, reason: 'notRecorded' }

  let suiteName: string | undefined
  if (plan.suiteId) {
    const suite = db
      .prepare('SELECT name FROM test_suites WHERE id = ? AND project_id = ?')
      .get(plan.suiteId, projectId) as { name: string | null } | undefined
    if (!suite) return { ok: false, reason: 'suiteDeleted' }
    suiteName = suite.name ?? ''
  }

  const missing = new Set<string>()
  for (const id of runPlanIds(plan)) {
    if (!isRunnableInProject(id, projectId)) {
      missing.add(id)
      continue
    }
    // A suite run repeats the suite's requests: an item moved to another suite
    // is no longer part of this run's source.
    if (plan.suiteId && tsiRepo.getItemById(id)?.suite_id !== plan.suiteId) missing.add(id)
  }
  if (missing.size > 0) return { ok: false, reason: 'requestsMissing', count: missing.size }

  if (
    typeof plan.environmentId === 'string' &&
    !existingEnvironmentId(db, plan.environmentId, projectId)
  ) {
    return { ok: false, reason: 'environmentDeleted' }
  }

  return suiteName === undefined ? { ok: true } : { ok: true, suiteName }
}
