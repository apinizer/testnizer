import { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import ScanFindingRow from './ScanFindingRow'
import type { CategoryView, ScanUi } from './scan-ui'

/** One accordion section of a scan report: title, category score, problem count, rows. */
export default function ScanCategory({ view, ui }: { view: CategoryView; ui: ScanUi }) {
  const { labels } = ui
  const [open, setOpen] = useState(true)
  const fails = view.findings.filter((f) => f.status === 'fail').length
  const warns = view.findings.filter((f) => f.status === 'warn').length

  return (
    <section
      data-testid={`${ui.testIdPrefix}-category-${view.id}`}
      className="rounded-md border border-[var(--border)]"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center gap-2 border-none bg-[var(--surface)] px-2.5 py-1.5 text-left text-[12px] font-semibold text-[var(--text)]"
      >
        {open ? (
          <ChevronDown size={13} className="text-[var(--muted)]" />
        ) : (
          <ChevronRight size={13} className="text-[var(--muted)]" />
        )}
        <span className="min-w-0 flex-1 truncate">{labels.category(view.id, view.title)}</span>
        {fails > 0 && (
          <span className="text-[11px] font-medium text-[var(--red)]">
            {fails} {labels.summary('fail')}
          </span>
        )}
        {warns > 0 && (
          <span className="text-[11px] font-medium text-[var(--orange)]">
            {labels.warnCount(warns)}
          </span>
        )}
        {view.score !== undefined && (
          <span className="rounded bg-[var(--fill-4)] px-1.5 text-[11px] font-medium text-[var(--muted)]">
            {view.score}/100
          </span>
        )}
      </button>
      {open && (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-2">
          {view.findings.map((f) => (
            <ScanFindingRow key={f.id} finding={f} ui={ui} />
          ))}
        </ul>
      )}
    </section>
  )
}
