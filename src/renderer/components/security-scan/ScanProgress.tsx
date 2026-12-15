import type { SecurityProgress } from '../../../shared/security-scan/types'
import type { ScanUi } from './scan-ui'

/** Progress bar of a running scan: `done / total checks · <current check>`. */
export default function ScanProgress({
  progress: { done, total, current },
  ui,
}: {
  progress: SecurityProgress
  ui: ScanUi
}) {
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
  return (
    <div data-testid={`${ui.testIdPrefix}-progress`} className="flex flex-col gap-1">
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        className="h-1.5 w-full overflow-hidden rounded bg-[var(--fill-4)]"
      >
        {/* Width is the one dynamic value — inline style by necessity. */}
        <div className="h-full bg-[var(--accent)] transition-all" style={{ width: `${pct}%` }} />
      </div>
      <span className="text-[11px] text-[var(--muted)]">
        {ui.labels.progress(done, total)}
        {current ? ` · ${current}` : ''}
      </span>
    </div>
  )
}
