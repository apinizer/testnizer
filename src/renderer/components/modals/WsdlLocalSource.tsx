import { useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  FileArchive,
  FileText,
  FolderOpen,
  Loader2,
} from 'lucide-react'
import { useTranslation } from '../../lib/i18n'
import { fillNodes } from '../../lib/i18n-nodes'
import { formatCount } from '../../lib/plural'
import { wsdlIssueText, wsdlLinkNotePreviewText } from '../../lib/wsdl-source-text'
import type { WsdlRootDetail, WsdlSourcePick } from '../../../shared/wsdl-source'

/**
 * Step 2 of the Import modal, WSDL card (issue #339): pick a folder that
 * holds a WSDL and its schemas. Main shows the folder dialog and reads it;
 * the modal only ever holds the one-time handle. Same anatomy as the Postman
 * card's `PostmanFolderSource`.
 */
export function WsdlFolderSource({ loading, onPick }: { loading: boolean; onPick: () => void }) {
  const { t } = useTranslation()
  return (
    <div>
      <label className="mb-2 flex items-center gap-1.5 font-medium text-[var(--text)]">
        <FolderOpen size={15} aria-hidden="true" />
        {t('import.wsdlFolder.label')}
      </label>
      <button
        type="button"
        data-testid="import-wsdl-folder"
        onClick={onPick}
        disabled={loading}
        className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-dashed border-[var(--border2)] bg-transparent py-4 text-[var(--muted)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {loading ? (
          <Loader2 size={16} className="animate-spin" aria-hidden="true" />
        ) : (
          <FolderOpen size={16} aria-hidden="true" />
        )}
        {t('import.wsdlFolder.button')}
      </button>
      <div className="mt-1.5 text-[var(--hint)]">{t('import.wsdlFolder.hint')}</div>
    </div>
  )
}

const READY_KEY: Record<WsdlSourcePick['source'], string> = {
  file: 'import.wsdlSource.readyFile',
  folder: 'import.wsdlSource.readyFolder',
  zip: 'import.wsdlSource.readyZip',
}

/**
 * Step 3: the chosen WSDL, what it defines, the files read, the link the
 * import will store (a preview: future wording), the warnings.
 */
export function WsdlSourceSummary({
  pick,
  detail,
}: {
  pick: WsdlSourcePick
  detail: WsdlRootDetail
}) {
  const { t } = useTranslation()
  const Icon =
    pick.source === 'zip' ? FileArchive : pick.source === 'folder' ? FolderOpen : FileText
  return (
    <div
      data-testid="import-wsdl-summary"
      className="flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <Icon size={16} className="mt-0.5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1 text-[var(--text)]">
        <div>
          {t(READY_KEY[pick.source])} <span className="font-semibold">{pick.name}</span>
        </div>
        {pick.source !== 'file' && (
          <div data-testid="import-wsdl-summary-path" className="truncate text-[var(--sub)]">
            {t('import.wsdlSource.mainWsdl')}{' '}
            <span className="font-mono" title={detail.path}>
              {detail.path}
            </span>
          </div>
        )}
        <WsdlServices detail={detail} />
        <div data-testid="import-wsdl-summary-referenced" className="text-[var(--sub)]">
          {formatCount(
            detail.referencedFiles,
            t('import.wsdlSource.referencedOne'),
            t('import.wsdlSource.referenced'),
          )}
        </div>
        <div data-testid="import-wsdl-summary-link" className="text-[var(--sub)]">
          {detail.link
            ? fillNodes(t('import.wsdlSource.linkPreview'), {
                link: (
                  <span className="font-mono text-[var(--text)] [overflow-wrap:anywhere]">
                    {detail.link}
                  </span>
                ),
              })
            : detail.linkNote
              ? wsdlLinkNotePreviewText(detail.linkNote)
              : null}
        </div>
        <WsdlWarnings detail={detail} />
      </div>
    </div>
  )
}

/** Services → ports → operation counts, one compact line per port. */
function WsdlServices({ detail }: { detail: WsdlRootDetail }) {
  const { t } = useTranslation()
  return (
    <ul data-testid="import-wsdl-summary-services" className="space-y-0.5 text-[var(--sub)]">
      {detail.services.map((svc) =>
        svc.ports.map((port) => (
          <li key={`${svc.name}/${port.name}`} className="truncate">
            <span className="font-medium text-[var(--text)]">{svc.name}</span>
            {' · '}
            {port.name}
            {' — '}
            {formatCount(
              port.operations.length,
              t('import.operationCountOne'),
              t('import.operationCount'),
            )}
          </li>
        )),
      )}
    </ul>
  )
}

/** Refused / remote references and scan warnings: collapsed behind their count. */
function WsdlWarnings({ detail }: { detail: WsdlRootDetail }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  if (detail.warnings.length === 0) return null
  return (
    <div
      role="status"
      data-testid="import-wsdl-warnings"
      className="rounded-lg border border-[var(--border)] bg-[var(--white)]"
    >
      <button
        type="button"
        aria-expanded={open}
        data-testid="import-wsdl-warnings-toggle"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center gap-2 border-none bg-transparent px-3 py-1.5 text-left text-[var(--text)]"
      >
        <AlertTriangle size={14} className="shrink-0 text-[var(--orange)]" aria-hidden="true" />
        <span className="flex-1 font-medium">
          {formatCount(
            detail.warnings.length,
            t('import.wsdlSource.warningsOne'),
            t('import.wsdlSource.warnings'),
          )}
        </span>
        <span className="text-[var(--hint)]">
          {open ? t('import.result.hideDetails') : t('import.result.showDetails')}
        </span>
        {open ? (
          <ChevronDown size={14} aria-hidden="true" />
        ) : (
          <ChevronRight size={14} aria-hidden="true" />
        )}
      </button>
      {open && (
        <ul className="max-h-[180px] list-disc space-y-1 overflow-y-auto border-t border-[var(--border)] py-2 pl-8 pr-3 text-[var(--sub)]">
          {detail.warnings.map((w, i) => (
            <li key={i} data-testid="import-wsdl-warning" className="[overflow-wrap:anywhere]">
              {wsdlIssueText(w)}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
