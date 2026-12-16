/**
 * Security scan grading — the ONE table to tune, for every protocol's scan
 * (issue #142 for MCP, made protocol-neutral by issue #236).
 *
 * Score starts at 100; every failing check subtracts its severity weight, a
 * warning half of it; pass / info / skipped subtract nothing. The result is
 * clamped to 0–100 and rounded, then mapped to a letter.
 */

import type {
  SecurityCategory,
  SecurityFinding,
  SecurityGrade,
  SecuritySeverity,
  SecurityStatus,
  SecuritySummary,
} from '../../../shared/security-scan/types'

export const SEVERITY_WEIGHT: Readonly<Record<SecuritySeverity, number>> = {
  critical: 25,
  high: 15,
  medium: 8,
  low: 3,
  info: 0,
}

/** Share of the severity weight a status costs. */
export const STATUS_FACTOR: Readonly<Record<SecurityStatus, number>> = {
  fail: 1,
  warn: 0.5,
  pass: 0,
  info: 0,
  skipped: 0,
}

/** Lowest score for each letter, best first; anything below the last is F. */
export const GRADE_THRESHOLDS: ReadonlyArray<readonly [number, SecurityGrade]> = [
  [90, 'A'],
  [80, 'B'],
  [65, 'C'],
  [50, 'D'],
]

export function deduction(finding: Pick<SecurityFinding, 'severity' | 'status'>): number {
  return SEVERITY_WEIGHT[finding.severity] * STATUS_FACTOR[finding.status]
}

export function scoreOf(
  findings: ReadonlyArray<Pick<SecurityFinding, 'severity' | 'status'>>,
): number {
  const lost = findings.reduce((sum, f) => sum + deduction(f), 0)
  return Math.round(Math.min(100, Math.max(0, 100 - lost)))
}

export function gradeOf(score: number): SecurityGrade {
  for (const [min, grade] of GRADE_THRESHOLDS) if (score >= min) return grade
  return 'F'
}

export function summarize(
  findings: ReadonlyArray<Pick<SecurityFinding, 'status'>>,
): SecuritySummary {
  const summary: SecuritySummary = { pass: 0, warn: 0, fail: 0, info: 0, skipped: 0 }
  for (const f of findings) summary[f.status] += 1
  return summary
}

/**
 * Overall score and grade. A target that never answered (`unreachable`) is
 * F / 0: nothing could be verified, so it is never graded from skipped checks.
 */
export function overallGrade(
  findings: ReadonlyArray<Pick<SecurityFinding, 'severity' | 'status'>>,
  unreachable: boolean,
): { score: number; grade: SecurityGrade } {
  const score = unreachable ? 0 : scoreOf(findings)
  return { score, grade: unreachable ? 'F' : gradeOf(score) }
}

/**
 * The report's categories in `order`: each holds the findings of its checks
 * in check order and its own score; a category without findings is dropped.
 */
export function assembleCategories<C extends string>(
  order: readonly C[],
  titles: Readonly<Record<C, string>>,
  checks: ReadonlyArray<{ id: string; category: C }>,
  findings: ReadonlyMap<string, SecurityFinding<C>>,
): SecurityCategory<C>[] {
  return order
    .map((id) => {
      const list = checks
        .filter((c) => c.category === id)
        .map((c) => findings.get(c.id))
        .filter((f): f is SecurityFinding<C> => !!f)
      return { id, title: titles[id], score: scoreOf(list), findings: list }
    })
    .filter((c) => c.findings.length > 0)
}
