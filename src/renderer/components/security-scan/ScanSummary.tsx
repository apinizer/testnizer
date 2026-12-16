import { useState, type ReactNode } from 'react'
import { Download } from 'lucide-react'
import type { SecurityReport } from '../../../shared/security-scan/types'
import { GhostButton } from '../protocols/mcp/ui'
import { GRADE_CLASS, type ScanExportResult, type ScanUi } from './scan-ui'

const COUNTS = [
  ['fail', 'text-[var(--red)]'],
  ['warn', 'text-[var(--orange)]'],
  ['pass', 'text-[var(--green)]'],
  ['info', 'text-[var(--blue)]'],
  ['skipped', 'text-[var(--muted)]'],
] as const

/**
 * Grade badge, score, per-status counts and "Save HTML report…" of any
 * protocol's scan. `info` = the protocol's lines under the score (MCP:
 * server name / version and protocol era); `onExport` renders and saves.
 */
export default function ScanSummary({
  report,
  ui,
  info,
  onExport,
}: {
  report: SecurityReport
  ui: ScanUi
  info?: ReactNode
  onExport: () => Promise<ScanExportResult>
}) {
  const { labels, testIdPrefix: id } = ui
  const [saving, setSaving] = useState(false)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)

  const save = async (): Promise<void> => {
    setSaving(true)
    setNote(null)
    try {
      const res = await onExport()
      if (!res.ok) setNote({ ok: false, text: `${labels.exportFailed}: ${res.error}` })
      else if (res.path) setNote({ ok: true, text: `${labels.exportSaved}: ${res.path}` })
    } catch (e) {
      setNote({ ok: false, text: `${labels.exportFailed}: ${(e as Error).message}` })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      data-testid={`${id}-summary`}
      className="flex flex-col gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <div className="flex flex-wrap items-center gap-3">
        <div
          data-testid={`${id}-grade`}
          data-grade={report.grade}
          aria-label={`${labels.grade} ${report.grade}`}
          className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-lg text-[26px] font-extrabold text-white ${GRADE_CLASS[report.grade]}`}
        >
          {report.grade}
        </div>
        <div className="flex min-w-0 flex-col">
          <span className="text-sm font-semibold text-[var(--text)]">
            {labels.score}: {report.score}/100
          </span>
          {info}
        </div>
        <div className="flex flex-wrap items-center gap-2.5 text-[12px]">
          {COUNTS.map(([key, cls]) => (
            <span key={key} className={cls}>
              {key === 'warn'
                ? labels.warnCount(report.summary.warn)
                : `${report.summary[key]} ${labels.summary(key)}`}
            </span>
          ))}
        </div>
        <GhostButton
          onClick={() => void save()}
          disabled={saving}
          data-testid={`${id}-export`}
          className="ml-auto"
        >
          <Download size={13} />
          {labels.export}
        </GhostButton>
      </div>
      {report.error && <p className="m-0 text-[12px] text-[var(--red)]">{report.error}</p>}
      {report.cancelled && (
        <p className="m-0 text-[12px] text-[var(--orange)]">{labels.cancelled}</p>
      )}
      {report.truncated && !report.cancelled && (
        <p className="m-0 text-[12px] text-[var(--orange)]">{labels.truncated}</p>
      )}
      {note && (
        <p
          data-testid={`${id}-export-note`}
          className={`m-0 break-all text-[11px] ${note.ok ? 'text-[var(--green)]' : 'text-[var(--red)]'}`}
        >
          {note.text}
        </p>
      )}
    </div>
  )
}
