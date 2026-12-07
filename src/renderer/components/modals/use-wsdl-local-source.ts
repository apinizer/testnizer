import { useState } from 'react'
import { t } from '../../lib/i18n'
import { initialWsdlRoot, needsRootChoice } from '../../lib/wsdl-pick'
import { wsdlFailureText, wsdlIssueText } from '../../lib/wsdl-source-text'
import type { WsdlRootDetail, WsdlSourcePick } from '../../../shared/wsdl-source'

/**
 * The Import modal's WSDL card, local source (issue #339): main shows the
 * dialog and reads the file / folder / .zip; the modal holds the one-time
 * handle and the summary only — never a path, never the content. One root →
 * straight to its detail (step 3); several → the user chooses first.
 */
export interface WsdlLocalSource {
  pick: WsdlSourcePick | null
  rootId: string | null
  detail: WsdlRootDetail | null
  /** Several roots and the detail not loaded yet: the chooser shows. */
  choosing: boolean
  setRootId: (id: string) => void
  pickSource: (kind: 'file' | 'folder') => Promise<void>
  /** The chooser's Next: load the chosen root's detail. */
  confirmRoot: () => Promise<void>
  /** Back from the destination step. */
  backToSource: () => void
  reset: () => void
  /** What `importWsdl` needs for the picked source; null when none is ready. */
  importPayload: () => { handle: string; rootId: string } | null
}

export function useWsdlLocalSource(opts: {
  projectId: string | null
  setLoading: (loading: boolean) => void
  setError: (message: string) => void
  /** The root's detail is in: go to the destination step, the folder named `suggestedName`. */
  onReady: (suggestedName: string) => void
}): WsdlLocalSource {
  const [pick, setPick] = useState<WsdlSourcePick | null>(null)
  const [rootId, setRootIdState] = useState<string | null>(null)
  const [detail, setDetail] = useState<WsdlRootDetail | null>(null)

  function reset(): void {
    setPick(null)
    setRootIdState(null)
    setDetail(null)
  }

  async function inspect(p: WsdlSourcePick, id: string): Promise<void> {
    const res = await window.api?.importExport?.inspectWsdlRoot({
      handle: p.handle,
      rootId: id,
      projectId: opts.projectId ?? undefined,
    })
    if (!res?.success || !res.data) {
      opts.setError(wsdlFailureText(res) || t('toast.importFailed'))
      // The handle is gone: the user picks again.
      if (res?.errorCode === 'WSDL_PICK_EXPIRED') reset()
      return
    }
    setDetail(res.data)
    opts.onReady(res.data.services[0]?.name || p.name)
  }

  async function run(work: () => Promise<void>): Promise<void> {
    opts.setLoading(true)
    opts.setError('')
    try {
      await work()
    } catch (err) {
      opts.setError((err as Error).message || t('toast.importFailed'))
    } finally {
      opts.setLoading(false)
    }
  }

  const pickSource = (kind: 'file' | 'folder'): Promise<void> =>
    run(async () => {
      const res = await window.api?.importExport?.pickWsdlSource({ kind })
      if (!res?.success) {
        reset()
        opts.setError(wsdlFailureText(res) || t('toast.importFailed'))
        return
      }
      if (!res.data) return // dialog dismissed
      const p = res.data
      setPick(p)
      setDetail(null)
      setRootIdState(initialWsdlRoot(p.roots))
      if (needsRootChoice(p)) return
      const root = p.roots[0]
      if (root?.error) {
        reset()
        opts.setError(wsdlIssueText(root.error))
        return
      }
      if (root) await inspect(p, root.id)
    })

  const confirmRoot = (): Promise<void> =>
    run(async () => {
      if (pick && rootId) await inspect(pick, rootId)
    })

  function backToSource(): void {
    setDetail(null)
    // A single-root pick has nothing to choose on the source step.
    if (pick && !needsRootChoice(pick)) reset()
  }

  return {
    pick,
    rootId,
    detail,
    choosing: !!pick && needsRootChoice(pick) && !detail,
    setRootId: setRootIdState,
    pickSource,
    confirmRoot,
    backToSource,
    reset,
    importPayload: () => (pick && detail ? { handle: pick.handle, rootId: detail.rootId } : null),
  }
}
