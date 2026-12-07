import { useState } from 'react'
import { t } from '../../lib/i18n'
import { formatCount } from '../../lib/plural'
import { toast } from '../../lib/toast'
import { needsRootChoice } from '../../lib/wsdl-pick'
import { wsdlFailureText, wsdlIssueText } from '../../lib/wsdl-source-text'
import {
  chooseSoapWsdlRoot,
  confirmSoapWsdlChoice,
  dropSoapWsdlChoice,
  holdSoapWsdlChoice,
  loadSoapWsdlFile,
  releaseSoapWsdlChoice,
  showSoapWsdlError,
  soapWsdlOrigin,
} from '../../lib/soap-wsdl-file'
import { useSoapStore } from '../../stores/soap.store'
import type { WsdlSourceIssue, WsdlSourcePick } from '../../../shared/wsdl-source'

/**
 * The SOAP editor's "Load from file" (issue #339): the Import modal's
 * dialog and resolver (`pickWsdlSource`), then `soap.parseWsdlFile` for the
 * chosen root. A file or .zip with several root WSDLs waits for the user's
 * choice — on the tab that picked it (`wsdlFileChoice` in its slice), so a
 * tab switch, which remounts the editor, keeps it; a pick that is never
 * loaded just expires in main, and a later pick that loads or is refused
 * closes it. The tab and project the pick started in
 * (`soapWsdlOrigin`) are read once, before the dialog, and the load — now or
 * after the choice — goes there.
 */
export function useSoapWsdlFilePick(): {
  pending: WsdlSourcePick | null
  rootId: string | null
  setRootId: (id: string) => void
  picking: boolean
  pick: () => Promise<void>
  confirm: () => Promise<void>
  cancel: () => void
} {
  const choice = useSoapStore((s) => s.wsdlFileChoice)
  const [picking, setPicking] = useState(false)

  async function pick(): Promise<void> {
    const origin = soapWsdlOrigin()
    const owner = origin.tabId
    setPicking(true)
    try {
      const res = await window.api?.importExport?.pickWsdlSource({ kind: 'file' })
      if (!res?.success) {
        showSoapWsdlError(owner, wsdlFailureText(res) || t('soap.wsdlFile.loadFailed'))
        return
      }
      if (!res.data) return // dialog dismissed
      const p = res.data
      if (needsRootChoice(p)) {
        holdSoapWsdlChoice(origin, p)
        return
      }
      releaseSoapWsdlChoice(origin)
      const root = p.roots[0]
      if (root?.error) showSoapWsdlError(owner, wsdlIssueText(root.error))
      else if (root) warnIssues((await loadSoapWsdlFile(origin, p.handle, root.id)).issues)
    } catch (e) {
      showSoapWsdlError(owner, (e as Error).message || t('soap.wsdlFile.loadFailed'))
    } finally {
      setPicking(false)
    }
  }

  async function confirm(): Promise<void> {
    const out = await confirmSoapWsdlChoice()
    if (out?.ok) warnIssues(out.issues)
  }

  return {
    pending: choice?.pick ?? null,
    rootId: choice?.rootId ?? null,
    setRootId: chooseSoapWsdlRoot,
    picking,
    pick,
    confirm,
    cancel: dropSoapWsdlChoice,
  }
}

/** Refused / remote references of a loaded WSDL: never dropped silently. */
function warnIssues(issues: WsdlSourceIssue[]): void {
  if (issues.length === 0) return
  toast.warning(
    formatCount(
      issues.length,
      t('soap.wsdlFile.loadedWarningsOne'),
      t('soap.wsdlFile.loadedWarnings'),
    ),
    {
      duration: 15_000,
      description: (
        <ul data-testid="soap-wsdl-file-warnings" className="list-disc space-y-0.5 pl-4">
          {issues.map((issue, i) => (
            <li key={i} className="[overflow-wrap:anywhere]">
              {wsdlIssueText(issue)}
            </li>
          ))}
        </ul>
      ),
    },
  )
}
