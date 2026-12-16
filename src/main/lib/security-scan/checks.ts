/**
 * Security scan checks — the protocol-neutral shape of a check and the
 * builders of its outcome (issue #236). A protocol binds `ScanCheckDef` to
 * its category ids and its own scan context (MCP: `mcp-security/context.ts`).
 */

import type {
  SecurityEvidence,
  SecuritySeverity,
  SecurityStatus,
} from '../../../shared/security-scan/types'

/** What a check returns; the engine adds id, category, title and refs. */
export interface CheckOutcome {
  status: SecurityStatus
  severity: SecuritySeverity
  detail: string
  evidence?: SecurityEvidence
  recommendation?: string
}

/** One check of a scan: `C` = the protocol's category ids, `Ctx` = its scan context. */
export interface ScanCheckDef<C extends string, Ctx> {
  /** Stable check id, e.g. `transport.https`. */
  id: string
  category: C
  title: string
  /** Spec / RFC URLs. */
  refs?: string[]
  /**
   * Reads nothing but the target URL, so it still runs when the target never
   * answered (`transport.https`); every other check is then `skipped`.
   */
  offline?: boolean
  /**
   * Runs alone, after every other check (a burst of requests that would
   * skew the others — MCP's rate-limit probe).
   */
  exclusive?: boolean
  run: (ctx: Ctx) => Promise<CheckOutcome> | CheckOutcome
}

/** 127.0.0.0/8, ::1, localhost, *.localhost. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) ||
    h === '0:0:0:0:0:0:0:1'
  )
}

// ─── Outcome builders ───────────────────────────────────────

export const pass = (detail: string, evidence?: SecurityEvidence): CheckOutcome => ({
  status: 'pass',
  severity: 'info',
  detail,
  ...(evidence ? { evidence } : {}),
})

export const skipped = (detail: string): CheckOutcome => ({
  status: 'skipped',
  severity: 'info',
  detail,
})

export const info = (detail: string, evidence?: SecurityEvidence): CheckOutcome => ({
  status: 'info',
  severity: 'info',
  detail,
  ...(evidence ? { evidence } : {}),
})

export function problem(
  status: 'fail' | 'warn',
  severity: SecuritySeverity,
  detail: string,
  recommendation: string,
  evidence?: SecurityEvidence,
): CheckOutcome {
  return { status, severity, detail, recommendation, ...(evidence ? { evidence } : {}) }
}

const SEVERITY_RANK: Readonly<Record<SecuritySeverity, number>> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
}

/** Several problems of one check folded into one outcome: worst status, worst severity. */
export function combine(
  problems: Array<{ status: 'fail' | 'warn'; severity: SecuritySeverity; text: string }>,
  okDetail: string,
  recommendation: string,
  evidence?: SecurityEvidence,
): CheckOutcome {
  if (problems.length === 0) return pass(okDetail, evidence)
  const status = problems.some((p) => p.status === 'fail') ? 'fail' : 'warn'
  const relevant = problems.filter((p) => p.status === status)
  const severity = relevant.reduce<SecuritySeverity>(
    (worst, p) => (SEVERITY_RANK[p.severity] > SEVERITY_RANK[worst] ? p.severity : worst),
    'info',
  )
  return problem(status, severity, problems.map((p) => p.text).join(' '), recommendation, evidence)
}

/** An HTTP 2xx (undefined = no response). */
export const isSuccessStatus = (status: number | undefined): boolean =>
  status !== undefined && status >= 200 && status < 300

/**
 * Evidence of one recorded exchange (plus what a heuristic matched): a
 * shallow copy, so later mutation of the recorded exchange does not leak in.
 */
export function ev(
  http: { exchange?: SecurityEvidence } | undefined,
  matches?: string[],
): SecurityEvidence | undefined {
  if (!http && !matches?.length) return undefined
  const e = http?.exchange
  return {
    ...(e?.request ? { request: { ...e.request, headers: { ...e.request.headers } } } : {}),
    ...(e?.response ? { response: { ...e.response, headers: { ...e.response.headers } } } : {}),
    ...(e?.error ? { error: e.error } : {}),
    ...(matches?.length ? { matches } : {}),
  }
}
