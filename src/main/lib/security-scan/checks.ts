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
