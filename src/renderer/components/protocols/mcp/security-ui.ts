import type { McpSecurityCategoryId } from '../../../types/mcp'
import { formatCount } from '../../../lib/plural'
import { translated, type ScanUi } from '../../security-scan/scan-ui'

/**
 * The MCP parts of the Security section's result UI (issue #142): category
 * order of the streamed findings and the MCP label map. The result UI itself
 * is protocol-neutral (`components/security-scan/`, issue #236).
 */

export const SECURITY_CATEGORY_ORDER: readonly McpSecurityCategoryId[] = [
  'transport',
  'auth',
  'protocol',
  'injection',
  'disclosure',
  'cors',
  'headers',
  'ratelimit',
]

/** MCP's test ids (`mcp-security-…`) and labels (`mcp.security.*` i18n keys). */
export function mcpScanUi(t: (key: string, values?: Record<string, string>) => string): ScanUi {
  return {
    testIdPrefix: 'mcp-security',
    labels: {
      grade: t('mcp.security.grade'),
      score: t('mcp.security.score'),
      export: t('mcp.security.export'),
      exportSaved: t('mcp.security.exportSaved'),
      exportFailed: t('mcp.security.exportFailed'),
      cancelled: t('mcp.security.cancelled'),
      truncated: t('mcp.security.truncated'),
      recommendation: t('mcp.security.recommendation'),
      matches: t('mcp.security.matches'),
      request: t('mcp.security.request'),
      response: t('mcp.security.response'),
      refs: t('mcp.security.refs'),
      progress: (done, total) =>
        t('mcp.security.progress', { done: String(done), total: String(total) }),
      summary: (key) => t(`mcp.security.summary.${key}`),
      warnCount: (count) =>
        formatCount(
          count,
          t('mcp.security.summary.warnCountOne'),
          t('mcp.security.summary.warnCount'),
        ),
      status: (status) => t(`mcp.security.status.${status}`),
      severity: (severity) => t(`mcp.security.severity.${severity}`),
      category: (id, fallback) => translated(t, `mcp.security.category.${id}`, fallback),
      check: (id, fallback) => translated(t, `mcp.security.check.${id}`, fallback),
    },
  }
}
