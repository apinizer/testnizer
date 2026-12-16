/**
 * MCP Security Scan (issue #142) — the MCP parts of the self-contained HTML
 * report: title, disclaimer, the transport after the target URL and the
 * server info / protocol-era lines. Everything else is the neutral renderer
 * (`src/main/lib/security-scan/report-html.ts`, issue #236).
 */

import {
  buildSecurityHtmlReport,
  escapeHtml as esc,
  type SecurityHtmlReportSpec,
} from '../../lib/security-scan/report-html'
import type { McpSecurityReport } from '../../../shared/security-scan/mcp-types'

export const DISCLAIMER =
  'Scan only servers you are authorized to test. Active probes (a ~30-request rate-limit burst, and calls without arguments to argument-free tools annotated read-only, or unannotated tools whose name does not look like a write, to test requestState tampering) run only when explicitly enabled. This report reflects automated, heuristic checks of one MCP server at the time shown; it is not a penetration test or a certification.'

/**
 * Protocol era line (issue #152): `2026-07-28 (modern) · supported versions …`
 * or `2025 (legacy, initialize)`. Read defensively — the report comes from the
 * renderer.
 */
function eraHtml(info: McpSecurityReport['serverInfo']): string {
  const era = info?.era
  if (era !== 'modern' && era !== 'legacy') return ''
  const versions = Array.isArray(info?.supportedVersions)
    ? info.supportedVersions.filter((v): v is string => typeof v === 'string')
    : []
  const text =
    era === 'modern'
      ? `2026-07-28 (modern, server/discover)${versions.length ? ` · supported versions ${versions.join(', ')}` : ''}`
      : '2025 (legacy, initialize)'
  return `<p data-era="${era}" style="margin:2px 0 0;font-size:13px;color:#555">Protocol era: ${esc(text)}</p>`
}

function serverHtml(report: McpSecurityReport): string {
  return report.serverInfo
    ? `<p style="margin:4px 0 0;font-size:13px;color:#555">Server: ${esc(report.serverInfo.name)} ${esc(report.serverInfo.version)} · protocol ${esc(report.serverInfo.protocolVersion)}</p>${eraHtml(report.serverInfo)}`
    : ''
}

const MCP_HTML_SPEC: SecurityHtmlReportSpec<McpSecurityReport> = {
  title: 'MCP Security Scan Report',
  disclaimer: DISCLAIMER,
  // Always a string: a report without a transport still prints `()` as it always did.
  targetLabel: (report) => String(report.target.transport ?? ''),
  infoHtml: serverHtml,
}

export function buildMcpSecurityHtmlReport(raw: unknown): string {
  return buildSecurityHtmlReport(raw, MCP_HTML_SPEC)
}
