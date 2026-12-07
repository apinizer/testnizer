import { AlertTriangle, FileText, RotateCw } from 'lucide-react'
import { useTranslation } from '../../lib/i18n'
import { fillNodes } from '../../lib/i18n-nodes'
import {
  issueNeedsWorkingDirectory,
  linkNoteNeedsWorkingDirectory,
  wsdlIssueText,
  wsdlLinkNoteText,
} from '../../lib/wsdl-source-text'
import { reloadSoapWsdlLink } from '../../lib/soap-wsdl-file'
import { useSoapStore } from '../../stores/soap.store'
import { useUIStore } from '../../stores/ui.store'

const LINK_BTN =
  'cursor-pointer border-none bg-transparent p-0 font-medium text-[var(--accent)] hover:underline disabled:cursor-not-allowed disabled:opacity-50'

/**
 * Under the WSDL source line (issue #339): where a WSDL loaded from disk
 * lives — its link relative to the Working directory, or why the request has
 * none — and, when reloading through the link failed, why (with the way out:
 * Project settings → Working directory, then Reload). Information is a
 * `status`, the reload failure an `alert`.
 */
export default function SoapWsdlLinkNote() {
  const { t } = useTranslation()
  const wsdlFile = useSoapStore((s) => s.wsdlFile)
  const note = useSoapStore((s) => s.wsdlFileNote)
  const error = useSoapStore((s) => s.wsdlLinkError)
  const isLoading = useSoapStore((s) => s.isLoading)
  const openProjectSettings = (): void => useUIStore.getState().setShowProjectDetailModal(true)

  if (error) {
    return (
      <div
        role="alert"
        data-testid="soap-wsdl-link-note"
        data-kind="error"
        className="flex items-start gap-1.5 text-[12px] text-[var(--red)]"
      >
        <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 space-x-2 [overflow-wrap:anywhere]">
          <span>{wsdlIssueText(error)}</span>
          {issueNeedsWorkingDirectory(error) && (
            <button
              type="button"
              data-testid="soap-wsdl-link-settings"
              onClick={openProjectSettings}
              className={LINK_BTN}
            >
              {t('settingsScope.openProjectSettings')}
            </button>
          )}
          <button
            type="button"
            data-testid="soap-wsdl-link-reload"
            onClick={() => void reloadSoapWsdlLink()}
            disabled={isLoading}
            className={`${LINK_BTN} inline-flex items-center gap-1`}
          >
            <RotateCw size={11} aria-hidden="true" />
            {t('soap.wsdlFile.reload')}
          </button>
        </div>
      </div>
    )
  }

  if (!wsdlFile && !note) return null

  return (
    <div
      role="status"
      data-testid="soap-wsdl-link-note"
      data-kind={wsdlFile ? 'link' : 'note'}
      className="flex items-start gap-1.5 text-[12px] text-[var(--muted)]"
    >
      <FileText size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-x-2 [overflow-wrap:anywhere]">
        <span>
          {wsdlFile
            ? fillNodes(t('soap.wsdlFile.linked'), {
                link: <span className="font-mono text-[var(--text)]">{wsdlFile}</span>,
              })
            : note
              ? wsdlLinkNoteText(note)
              : null}
        </span>
        {!wsdlFile && linkNoteNeedsWorkingDirectory(note) && (
          <button
            type="button"
            data-testid="soap-wsdl-link-settings"
            onClick={openProjectSettings}
            className={LINK_BTN}
          >
            {t('settingsScope.openProjectSettings')}
          </button>
        )}
      </div>
    </div>
  )
}
