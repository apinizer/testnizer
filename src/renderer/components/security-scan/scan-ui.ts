import type {
  SecurityEvidence,
  SecurityFinding,
  SecurityGrade,
  SecurityReport,
  SecuritySeverity,
  SecurityStatus,
  SecuritySummary,
} from '../../../shared/security-scan/types'
import { headerLines } from '../protocols/mcp/oauth-steps'

/**
 * Presentation helpers of the protocol-neutral security-scan result UI
 * (issue #142 for MCP, made neutral by issue #236). Colours are CSS
 * variables from `globals.css` only (light + dark themes), never hex.
 */

/**
 * What a protocol's scan UI supplies: its test-id prefix and its labels.
 * Labels are functions of the current translator so each protocol keeps its
 * own i18n keys (MCP: `mcp.security.*`), built with literal `t('…')` calls
 * where the i18n guards can see them.
 */
export interface ScanUi {
  /** `<prefix>-summary`, `<prefix>-grade`, `<prefix>-category-<id>`, `<prefix>-finding-<id>` … */
  testIdPrefix: string
  labels: ScanLabels
}

export interface ScanLabels {
  grade: string
  score: string
  export: string
  exportSaved: string
  exportFailed: string
  cancelled: string
  truncated: string
  recommendation: string
  matches: string
  request: string
  response: string
  refs: string
  /** `{done} / {total} checks`. */
  progress: (done: number, total: number) => string
  /** The word after a count: `passed`, `failed`, `info`, `skipped`. */
  summary: (key: Exclude<keyof SecuritySummary, 'warn'>) => string
  /** `1 warning` / `2 warnings`. */
  warnCount: (count: number) => string
  status: (status: SecurityStatus) => string
  severity: (severity: SecuritySeverity) => string
  /** Category title; `fallback` is the engine's English title. */
  category: (id: string, fallback: string) => string
  /** Check title; `fallback` is the engine's English title. */
  check: (id: string, fallback: string) => string
}

/** What "Save HTML report…" returns: `path: null` = the user cancelled the dialog. */
export type ScanExportResult = { ok: true; path: string | null } | { ok: false; error: string }

export const GRADE_CLASS: Readonly<Record<SecurityGrade, string>> = {
  A: 'bg-[var(--green)]',
  B: 'bg-[var(--blue)]',
  C: 'bg-[var(--orange)]',
  D: 'bg-[var(--red)] opacity-80',
  F: 'bg-[var(--red)]',
}

export const SEVERITY_CLASS: Readonly<Record<SecuritySeverity, string>> = {
  critical: 'border-[var(--red)] bg-[var(--red)] text-white',
  high: 'border-[var(--red)] text-[var(--red)]',
  medium: 'border-[var(--orange)] text-[var(--orange)]',
  low: 'border-[var(--blue)] text-[var(--blue)]',
  info: 'border-[var(--border)] text-[var(--muted)]',
}

export interface CategoryView<C extends string = string> {
  id: C
  /** Engine title (English) — the protocol's label wins when it has one. */
  title: string
  /** Category score — only once the report is in. */
  score?: number
  findings: SecurityFinding<C>[]
}

/**
 * The report's categories, or — while scanning — the streamed findings
 * grouped the same way, in the protocol's category `order`.
 */
export function categoryViews<C extends string>(
  report: SecurityReport<C> | null,
  findings: SecurityFinding<C>[],
  order: readonly C[],
): CategoryView<C>[] {
  if (report) {
    return report.categories.map((c) => ({
      id: c.id,
      title: c.title,
      score: c.score,
      findings: c.findings,
    }))
  }
  return order
    .map((id) => ({
      id,
      title: id,
      findings: findings.filter((f) => f.category === id),
    }))
    .filter((c) => c.findings.length > 0)
}

/** i18n lookup with a fallback when the key is not in the dictionary. */
export function translated(t: (key: string) => string, key: string, fallback: string): string {
  const value = t(key)
  return value === key ? fallback : value
}

export function requestText(e: SecurityEvidence): string {
  if (!e.request) return ''
  return [`${e.request.method} ${e.request.url}`, headerLines(e.request.headers)]
    .filter(Boolean)
    .join('\n')
}

export function responseText(e: SecurityEvidence): string {
  if (!e.response) return e.error ? `Error: ${e.error}` : ''
  return [
    `HTTP ${e.response.status}`,
    headerLines(e.response.headers),
    e.response.bodyPreview ? `\n${e.response.bodyPreview}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}
