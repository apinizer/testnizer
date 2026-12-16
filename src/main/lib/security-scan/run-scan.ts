/**
 * Security scan — the check loop every protocol's scan runs (issue #142 for
 * MCP, shared for issue #231):
 *
 *   1. a `Connecting` progress event, then the protocol's sequential
 *      `foundation` (MCP: the unauthenticated probe, the session, the
 *      inventory), which says whether the target answered at all;
 *   2. an unreachable target runs only its `offline` checks (they read the
 *      URL alone); every other check is `skipped` and the grade is F / 0;
 *   3. otherwise every non-`exclusive` check, at most `concurrency` at a
 *      time, then the `exclusive` ones one by one, in check order;
 *   4. `cleanup` (MCP: close the session) — also after Cancel or a throw.
 *
 * Each finding is value-scrubbed (`secrets`) before it is streamed. A check
 * that throws is `skipped` with the reason; on Cancel every check that had
 * not run, or was still running, is `skipped`. There is no timeout per
 * check: every request a check makes has one (`ScanHttp`, `timeoutMs`).
 */

import { errorMessage, scrub } from '../../protocols/mcp-oauth.engine'
import { skipped, type CheckOutcome, type ScanCheckDef } from './checks'
import { assembleCategories, overallGrade, summarize } from './grading'
import type {
  SecurityCategory,
  SecurityFinding,
  SecurityGrade,
  SecurityProgress,
  SecuritySummary,
} from '../../../shared/security-scan/types'

/** Per-request timeout of a scan unless the user sets one. */
export const DEFAULT_SCAN_TIMEOUT_MS = 15_000
/** Checks run at once — and HTTP requests in flight (`ScanHttp.maxConcurrent`). */
export const SCAN_CONCURRENCY = 5

export interface ScanRunSpec<C extends string, Ctx> {
  /** Every check, in report order. */
  checks: ReadonlyArray<ScanCheckDef<C, Ctx>>
  ctx: Ctx
  signal: AbortSignal
  /** Credential values seen on the wire (`ScanHttp.secrets`), scrubbed from every finding. */
  secrets: Set<string>
  categoryOrder: readonly C[]
  categoryTitles: Readonly<Record<C, string>>
  /** Checks at once; default `SCAN_CONCURRENCY`. */
  concurrency?: number
  /**
   * The sequential phase before the checks: fills `ctx`, and resolves to why
   * the target could not be reached — or undefined when it answered.
   */
  foundation?: () => Promise<string | undefined>
  /** Runs last, also after Cancel or a throw; its own failure is ignored. */
  cleanup?: () => Promise<void>
  onFinding?: (finding: SecurityFinding<C>) => void
  onProgress?: (progress: SecurityProgress) => void
}

export interface ScanRunResult<C extends string> {
  categories: SecurityCategory<C>[]
  summary: SecuritySummary
  score: number
  grade: SecurityGrade
  /** Why the target could not be reached (the report's `error`). */
  unreachable?: string
}

async function pool<T>(
  items: readonly T[],
  size: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await work(items[next++])
  })
  await Promise.all(workers)
}

export async function runScanChecks<C extends string, Ctx>(
  spec: ScanRunSpec<C, Ctx>,
): Promise<ScanRunResult<C>> {
  const { checks, ctx, signal } = spec
  const total = checks.length
  let done = 0
  const findings = new Map<string, SecurityFinding<C>>()
  const progress = (current: string): void => {
    try {
      spec.onProgress?.({ done, total, current })
    } catch {
      /* a broken consumer must not break the scan */
    }
  }
  const record = (def: ScanCheckDef<C, Ctx>, outcome: CheckOutcome): void => {
    const finding = scrub<SecurityFinding<C>>(
      {
        id: def.id,
        category: def.category,
        title: def.title,
        ...outcome,
        ...(def.refs?.length ? { refs: def.refs } : {}),
      },
      spec.secrets,
    )
    findings.set(def.id, finding)
    done++
    try {
      spec.onFinding?.(finding)
    } catch {
      /* consumer errors are not the scan's */
    }
  }
  const runOne = async (def: ScanCheckDef<C, Ctx>): Promise<void> => {
    if (signal.aborted) {
      record(def, skipped('Cancelled before this check ran.'))
      return
    }
    progress(def.title)
    let outcome: CheckOutcome
    try {
      outcome = await def.run(ctx)
    } catch (err) {
      outcome = skipped(`The check could not run: ${errorMessage(err)}`)
    }
    // A check that finished after Cancel saw aborted requests — not a verdict.
    if (signal.aborted) outcome = skipped('Cancelled while this check was running.')
    record(def, outcome)
    progress('')
  }

  let unreachable: string | undefined
  try {
    progress('Connecting')
    unreachable = await spec.foundation?.()
    if (unreachable) {
      for (const def of checks) {
        if (def.offline) await runOne(def)
        else record(def, skipped('Not run — the server could not be reached.'))
      }
    } else {
      await pool(
        checks.filter((c) => !c.exclusive),
        spec.concurrency ?? SCAN_CONCURRENCY,
        runOne,
      )
      for (const def of checks.filter((c) => c.exclusive)) await runOne(def)
    }
  } finally {
    await spec.cleanup?.().catch(() => {})
  }
  progress('')

  const categories = assembleCategories(spec.categoryOrder, spec.categoryTitles, checks, findings)
  const all = categories.flatMap((c) => c.findings)
  const { score, grade } = overallGrade(all, !!unreachable)
  return {
    categories,
    summary: summarize(all),
    score,
    grade,
    ...(unreachable ? { unreachable } : {}),
  }
}
