import { useState } from 'react'
import { t } from '../../lib/i18n'
import { formatCount } from '../../lib/plural'
import { toast } from '../../lib/toast'
import { initialWsdlRoot, needsRootChoice } from '../../lib/wsdl-pick'
import { wsdlFailureText, wsdlIssueText } from '../../lib/wsdl-source-text'
import { loadSoapWsdlFile, showSoapWsdlError } from '../../lib/soap-wsdl-file'
import { useSoapStore } from '../../stores/soap.store'
import type { WsdlSourceIssue, WsdlSourcePick } from '../../../shared/wsdl-source'

/**
 * The SOAP editor's "Load from file" (issue #339): the Import modal's
 * dialog and resolver (`pickWsdlSource`), then `soap.parseWsdlFile` for the
 * chosen root. A file or .zip with several root WSDLs waits for the user's
 * choice (`pending`); a pick that is never loaded just expires in main.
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
  const [pending, setPending] = useState<WsdlSourcePick | null>(null)
  const [rootId, setRootId] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)

  async function load(owner: string | null, p: WsdlSourcePick, id: string): Promise<void> {
    setPending(null)
    const out = await loadSoapWsdlFile(owner, p.handle, id)
    if (out.ok && out.issues.length > 0) warnIssues(out.issues)
  }

  async function pick(): Promise<void> {
    const owner = useSoapStore.getState()._currentTabId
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
        setPending(p)
        setRootId(initialWsdlRoot(p.roots))
        return
      }
      const root = p.roots[0]
      if (root?.error) showSoapWsdlError(owner, wsdlIssueText(root.error))
      else if (root) await load(owner, p, root.id)
    } catch (e) {
      showSoapWsdlError(owner, (e as Error).message || t('soap.wsdlFile.loadFailed'))
    } finally {
      setPicking(false)
    }
  }

  async function confirm(): Promise<void> {
    if (pending && rootId) await load(useSoapStore.getState()._currentTabId, pending, rootId)
  }

  return { pending, rootId, setRootId, picking, pick, confirm, cancel: () => setPending(null) }
}

/** Refused / remote references of a loaded WSDL: never dropped silently. */
function warnIssues(issues: WsdlSourceIssue[]): void {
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
