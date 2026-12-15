/**
 * Security scan — the protocol-neutral, JSON-serialisable report model
 * (issue #236). Every scan (MCP today; HTTP, SOAP and GraphQL next) produces
 * this shape: a protocol supplies its category ids, its target fields and
 * any extra report fields; grading, redaction, the HTML report and the
 * result UI read only what is defined here.
 *
 * Pure types, zero imports: compiled into main, the preload declarations
 * (`src/preload/index.d.ts`) and the renderer, so a report has ONE
 * definition on both sides of IPC. The MCP specialisation is `./mcp-types`.
 */

export type SecuritySeverity = 'info' | 'low' | 'medium' | 'high' | 'critical'
export type SecurityStatus = 'pass' | 'warn' | 'fail' | 'info' | 'skipped'
export type SecurityGrade = 'A' | 'B' | 'C' | 'D' | 'F'

export interface SecurityEvidenceRequest {
  method: string
  url: string
  /** Credential headers redacted by name (`Bearer ••••`). */
  headers: Record<string, string>
}

export interface SecurityEvidenceResponse {
  status: number
  headers: Record<string, string>
  /** Redacted, truncated body. */
  bodyPreview?: string
}

/** Evidence of one exchange, or of what a content heuristic matched. */
export interface SecurityEvidence {
  request?: SecurityEvidenceRequest
  response?: SecurityEvidenceResponse
  /** Network-level failure of the exchange (no HTTP response). */
  error?: string
  /** What a content heuristic matched — `tool "x" description: …excerpt…`. */
  matches?: string[]
}

/** One check's verdict. `C` = the protocol's category ids. */
export interface SecurityFinding<C extends string = string> {
  /** Stable check id, e.g. `transport.https`. */
  id: string
  category: C
  title: string
  severity: SecuritySeverity
  status: SecurityStatus
  detail: string
  evidence?: SecurityEvidence
  recommendation?: string
  /** Spec / RFC URLs. */
  refs?: string[]
}

export interface SecurityCategory<C extends string = string> {
  id: C
  title: string
  /** 0–100, same deduction table as the overall score. */
  score: number
  findings: SecurityFinding<C>[]
}

export interface SecuritySummary {
  pass: number
  warn: number
  fail: number
  info: number
  skipped: number
}

export interface SecurityProgress {
  done: number
  total: number
  /** Title of the check that just started (empty once the scan is finished). */
  current: string
}

/** What every scan target has; a protocol adds its own fields (MCP: `transport`). */
export interface SecurityTarget {
  url: string
  host: string
  scheme: string
}

/** The fields every report has. */
export interface SecurityReportBase<
  C extends string = string,
  T extends SecurityTarget = SecurityTarget,
> {
  id: string
  /** Epoch ms. */
  startedAt: number
  finishedAt: number
  target: T
  grade: SecurityGrade
  score: number
  categories: SecurityCategory<C>[]
  summary: SecuritySummary
  /** The scan did not run to completion (cancelled, or a list was cut) — unrun checks are `skipped`. */
  truncated?: boolean
  cancelled?: boolean
  /**
   * The target never produced a response. Nothing could be verified, so the
   * grade is forced to F / 0 rather than computed from skipped checks.
   */
  error?: string
}

/**
 * A full report: the base plus the protocol's own fields `X`, under the keys
 * that protocol already serialises (MCP: `serverInfo`) — never renamed, so an
 * existing report stays byte-identical.
 */
export type SecurityReport<
  C extends string = string,
  T extends SecurityTarget = SecurityTarget,
  X extends object = Record<never, never>,
> = SecurityReportBase<C, T> & X

/**
 * What every scan accepts. Active probes (requests a well-behaved client
 * would not send: bursts, method probes, tool calls) are opt-in and off by
 * default; every request has a hard timeout.
 */
export interface SecurityScanOptions {
  activeProbes?: boolean
  /** Per-request timeout in ms. */
  timeoutMs?: number
}
