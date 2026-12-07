/**
 * The SOAP editor's WSDL from the local file system (issue #339) — the same
 * resolver as the Import modal: main shows the dialog (`pickWsdlSource`),
 * reads the file or .zip and the schemas next to it, and hands back a
 * one-time handle; `soap.parseWsdlFile` turns the chosen root into the
 * editor's operations plus the link the request stores (`wsdlFile`,
 * relative to the Working directory) or why there is none (`wsdlFileNote`).
 *
 * A reopened request with a `wsdlFile` and no WSDL URL reloads its
 * operations through `soap.parseWsdlLink` once, when it is opened
 * (`restoreProtocolFromMetadata`) — never on an edit.
 *
 * Every write goes to the tab that started the work (`patchTabSlice`,
 * issue #76 class). No DOM import (the warnings toast is the component's):
 * `save-active-request` imports this, and node tests import that.
 */
import {
  flattenSchema,
  useSoapStore,
  type SoapStore,
  type SoapWsdlChoice,
  type TabSoapState,
} from '../stores/soap.store'
import { useTabsStore } from '../stores/tabs.store'
import { useWorkspaceStore } from '../stores/workspace.store'
import { isRequestLikeTab } from './mark-dirty'
import { patchTabSlice, readTabSlice } from './tab-slice'
import { t } from './i18n'
import { wsdlFailureIssue, wsdlFailureText } from './wsdl-source-text'
import type { WsdlParseResult } from '../types'
import type { WsdlSourceIssue, WsdlSourcePick } from '../../shared/wsdl-source'
import { initialWsdlRoot } from './wsdl-pick'

const patch = (owner: string | null, p: Partial<TabSoapState>): void =>
  patchTabSlice<TabSoapState, SoapStore>(useSoapStore, owner, p)

/** A user action changed the owner tab's request: its dirty dot, even when it is not on screen. */
function markDirty(owner: string | null): void {
  if (!owner) return
  const { tabs, markDirty: mark } = useTabsStore.getState()
  const tab = tabs.find((x) => x.id === owner)
  if (tab && isRequestLikeTab(tab)) mark(owner, true)
}

/** Show a failure on the owner tab's WSDL line (`parseError`). */
export function showSoapWsdlError(owner: string | null, message: string): void {
  patch(owner, { parseError: message, isLoading: false })
}

/**
 * The tab a WSDL load started on and the project that tab belongs to, read
 * together before the first await (review of issue #339): the project decides
 * the Working directory the link is computed against, and a project switch
 * during the pick must not compute tab A's link against project B.
 */
export interface SoapWsdlOrigin {
  tabId: string | null
  projectId: string
}

export function soapWsdlOrigin(): SoapWsdlOrigin {
  return {
    tabId: useSoapStore.getState()._currentTabId,
    projectId: useWorkspaceStore.getState().activeProjectId ?? '',
  }
}

/**
 * Load a picked root into the tab that picked it: the operations (first one
 * selected, its envelope in the body — what a WSDL URL load does), the link
 * or its note. The URL is cleared: the WSDL now comes from the file. Returns
 * the coded warnings (refused / remote references) for the caller to show.
 */
export async function loadSoapWsdlFile(
  origin: SoapWsdlOrigin,
  handle: string,
  rootId: string | undefined,
): Promise<{ ok: boolean; issues: WsdlSourceIssue[] }> {
  const { tabId: owner, projectId } = origin
  patch(owner, { isLoading: true, parseError: null })
  try {
    const res = await window.api?.soap?.parseWsdlFile({ projectId, handle, rootId })
    if (!res?.success || !res.data) {
      showSoapWsdlError(owner, wsdlFailureText(res) || t('soap.wsdlFile.loadFailed'))
      return { ok: false, issues: [] }
    }
    const parsed = res.data
    const svc = parsed.services[0]
    const port = svc?.ports[0]
    const op = port?.operations[0]
    patch(owner, {
      parsedWsdl: stripLocal(parsed),
      isLoading: false,
      wsdlUrl: '',
      wsdlFile: parsed.link,
      wsdlFileNote: parsed.link ? null : (parsed.linkNote ?? null),
      wsdlLinkError: null,
      selectedService: svc?.name ?? null,
      selectedPort: port?.name ?? null,
      selectedOperation: op?.name ?? null,
      ...(port ? { endpointUrl: port.endpointUrl } : {}),
      ...(op ? { rawXml: op.exampleRequest, formValues: flattenSchema(op.inputSchema) } : {}),
    })
    markDirty(owner)
    return { ok: true, issues: parsed.issues }
  } catch (e) {
    showSoapWsdlError(owner, (e as Error).message || t('soap.wsdlFile.loadFailed'))
    return { ok: false, issues: [] }
  }
}

// ─── Several roots: the choice waits on its tab ─────────────────────────
// The chooser's state is the owner tab's `wsdlFileChoice`: Workbench remounts
// the editor on a tab switch, so component state would lose it; another tab
// never shows it (its slice has none).

/** A pick with several roots: the owner tab shows the chooser (the only importable root preselected). */
export function holdSoapWsdlChoice(origin: SoapWsdlOrigin, pick: WsdlSourcePick): void {
  const choice: SoapWsdlChoice = {
    pick,
    projectId: origin.projectId,
    rootId: initialWsdlRoot(pick.roots),
  }
  patch(origin.tabId, { wsdlFileChoice: choice })
}

/**
 * A new pick that does not ask for a root (one root, or refused) replaces a
 * root choice still waiting on the tab that made it: left open, the old
 * chooser's Load would overwrite the file just loaded.
 */
export function releaseSoapWsdlChoice(origin: SoapWsdlOrigin): void {
  patch(origin.tabId, { wsdlFileChoice: null })
}

/** The root the user picked in the chooser on screen. */
export function chooseSoapWsdlRoot(rootId: string): void {
  const { wsdlFileChoice: choice } = useSoapStore.getState()
  if (choice) useSoapStore.setState({ wsdlFileChoice: { ...choice, rootId } })
}

/** Cancel: the chooser on screen closes (main's handle just expires). */
export function dropSoapWsdlChoice(): void {
  useSoapStore.setState({ wsdlFileChoice: null })
}

/**
 * Load the chosen root into the tab on screen — the tab the choice belongs to
 * — for the project the pick started in. `null` when there is nothing to load.
 */
export async function confirmSoapWsdlChoice(): Promise<{
  ok: boolean
  issues: WsdlSourceIssue[]
} | null> {
  const { wsdlFileChoice: choice, _currentTabId: owner } = useSoapStore.getState()
  if (!choice?.rootId) return null
  patch(owner, { wsdlFileChoice: null })
  return loadSoapWsdlFile(
    { tabId: owner, projectId: choice.projectId },
    choice.pick.handle,
    choice.rootId,
  )
}

/**
 * The tab on screen reloads its operations through its stored link — when
 * it has one and no WSDL URL. The selected operation and the envelope the
 * user saved stay; a link that no longer resolves leaves the saved operation
 * in place and a coded error on the tab (`wsdlLinkError`). Not an edit.
 */
export async function reloadSoapWsdlLink(): Promise<void> {
  const { tabId: owner, projectId } = soapWsdlOrigin()
  const start = readTabSlice<TabSoapState, SoapStore>(useSoapStore, owner)
  if (!start || start.wsdlUrl.trim() || !start.wsdlFile) return
  const link = start.wsdlFile
  patch(owner, { isLoading: true, wsdlLinkError: null })
  try {
    const res = await window.api?.soap?.parseWsdlLink({ projectId, link })
    const now = readTabSlice<TabSoapState, SoapStore>(useSoapStore, owner)
    // The user loaded another WSDL meanwhile: this answer is stale.
    if (!now || now.wsdlFile !== link) return
    if (!res?.success || !res.data) {
      patch(owner, {
        isLoading: false,
        wsdlLinkError: wsdlFailureIssue(res) ?? {
          code: 'WSDL_LINK_INVALID',
          params: { link },
          text: res?.error || t('soap.wsdlFile.loadFailed'),
        },
      })
      return
    }
    const parsed = stripLocal(res.data)
    // Keep what the row selected; a file that no longer defines it keeps the
    // saved operation instead of dropping it.
    const keeps = selectionIn(parsed, now)
    patch(owner, { isLoading: false, ...(keeps ? { parsedWsdl: parsed } : {}) })
  } catch (e) {
    patch(owner, {
      isLoading: false,
      wsdlLinkError: {
        code: 'WSDL_LINK_INVALID',
        params: { link },
        text: (e as Error).message,
      },
    })
  }
}

/** The editor's parse: the WSDL itself, without the local-source fields main adds. */
function stripLocal(p: WsdlParseResult): WsdlParseResult {
  return {
    services: p.services,
    endpointUrl: p.endpointUrl,
    soapVersion: p.soapVersion,
    rawWsdl: p.rawWsdl,
  }
}

function selectionIn(parsed: WsdlParseResult, s: TabSoapState): boolean {
  if (!s.selectedService) return true
  const svc = parsed.services.find((x) => x.name === s.selectedService)
  const port = svc?.ports.find((x) => x.name === s.selectedPort)
  return !!port?.operations.some((o) => o.name === s.selectedOperation)
}
