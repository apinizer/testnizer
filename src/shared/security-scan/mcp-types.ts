/**
 * MCP Security Scan (issue #142) — the MCP specialisation of the neutral
 * scan model (`./types`, issue #236): its category ids, its target
 * (`transport`) and its report extension (`serverInfo`).
 *
 * The ONE definition of the MCP report on both sides of IPC: main
 * (`mcp-security.engine.ts`), the preload declarations (`index.d.ts`) and the
 * renderer (`types/mcp.ts`) all import it from here.
 */

import type {
  SecurityCategory,
  SecurityEvidence,
  SecurityEvidenceRequest,
  SecurityEvidenceResponse,
  SecurityFinding,
  SecurityGrade,
  SecurityProgress,
  SecurityReportBase,
  SecurityScanOptions,
  SecuritySeverity,
  SecurityStatus,
  SecuritySummary,
  SecurityTarget,
} from './types'

export type McpSecuritySeverity = SecuritySeverity
export type McpSecurityStatus = SecurityStatus
export type McpSecurityGrade = SecurityGrade
export type McpSecurityTransport = 'http' | 'sse'

export type McpSecurityCategoryId =
  | 'transport'
  | 'auth'
  | 'protocol'
  | 'injection'
  | 'disclosure'
  | 'cors'
  | 'headers'
  | 'ratelimit'

export type McpSecurityEvidenceRequest = SecurityEvidenceRequest
export type McpSecurityEvidenceResponse = SecurityEvidenceResponse
export type McpSecurityEvidence = SecurityEvidence
export type McpSecurityFinding = SecurityFinding<McpSecurityCategoryId>
export type McpSecurityCategory = SecurityCategory<McpSecurityCategoryId>
export type McpSecuritySummary = SecuritySummary
export type McpSecurityProgress = SecurityProgress

export interface McpSecurityTarget extends SecurityTarget {
  transport: McpSecurityTransport
}

export interface McpSecurityServerInfo {
  name: string
  version: string
  protocolVersion: string
  capabilities: Record<string, unknown>
  /**
   * Protocol era the scan's session ran on (issue #152): `modern` = the
   * stateless 2026-07-28 protocol (`server/discover`), `legacy` = the 2025
   * `initialize` handshake.
   */
  era?: 'legacy' | 'modern'
  /** `supportedVersions` of the server's `server/discover` descriptor (modern era). */
  supportedVersions?: string[]
}

/** The neutral report plus MCP's `serverInfo` (same key as before issue #236). */
export interface McpSecurityReport extends SecurityReportBase<
  McpSecurityCategoryId,
  McpSecurityTarget
> {
  serverInfo?: McpSecurityServerInfo
}

/**
 * MCP's active probes predate the neutral `activeProbes` flag and keep their
 * own names (the IPC request and the persisted tab field use them); the UI
 * drives both with one "active probes" checkbox.
 */
export interface McpSecurityScanOptions extends Pick<SecurityScanOptions, 'timeoutMs'> {
  /** Opt-in: ~30 rapid requests over the authenticated session. */
  rateLimitProbe: boolean
  /**
   * Opt-in (issue #152): call up to `MAX_ELICIT_PROBES` argument-free tools
   * annotated read-only, or unannotated tools whose name does not look like a
   * write, to find one that answers `input_required`, then retry it with a
   * tampered `requestState` (`auth.request_state_tampering`). Absent = off.
   */
  toolInvocationProbe?: boolean
  /** Per-request timeout, clamped by IPC to 1–60 s (default 15 s). */
  timeoutMs?: number
}
