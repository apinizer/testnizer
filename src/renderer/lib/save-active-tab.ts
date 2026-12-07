/**
 * The "save the active tab" action behind Cmd/Ctrl+S — ONE decision for every
 * surface that means that chord, so they can never disagree:
 *   - the chord itself (`keyboard-shortcuts.ts`),
 *   - the command palette's "Save endpoint" (`command-registry.ts`) — it used
 *     to open the Save dialog unconditionally, so on a Test Suite item it made
 *     a new APIs request and the suite item kept its old URL (issue #331),
 *   - File → Save in the native menu (`AppShell.tsx` `menu:save`, labelled
 *     with the same chord),
 *   - the URL bar's Save button (`use-url-bar-save.ts`), which passes its own
 *     inline feedback instead of the toasts.
 * The in-place write itself is `saveActiveRequestInPlace` (the one save path);
 * this module only decides whether to call it, and what to do with its result.
 */
import { useTabsStore } from '../stores/tabs.store'
import { useUIStore } from '../stores/ui.store'
import { isRequestLikeTab } from './mark-dirty'
import { saveActiveRequestInPlace } from './save-active-request'
import { toast } from './toast'
import { t } from './i18n'
import { requestMockMcpSave } from './mock-mcp-save-request'

/** How a surface reports the outcome of an in-place save. */
export interface SaveTabFeedback {
  /** The in-place write is starting (the URL bar shows its busy state). */
  saving?: () => void
  /** The row was written. */
  saved: () => void
  /** The write failed; `error` is the save helper's message, if any. */
  failed: (error: string | undefined) => void
}

/**
 * The chord's, the palette's and the menu's feedback. Confirm the save (issue
 * #212) — every protocol goes through this one call site. Not inside
 * `saveActiveRequestInPlace`: the UrlBar Save button shows its own inline
 * confirmation and the close / run dialogs need no message.
 */
const TOAST_FEEDBACK: SaveTabFeedback = {
  saved: () => toast.success(t('toast.requestSaved')),
  failed: (error) => toast.error(error || t('toast.saveFailed')),
}

export async function saveActiveTab(feedback: SaveTabFeedback = TOAST_FEEDBACK): Promise<void> {
  // Industry-standard Cmd/Ctrl+S = save the active request (Postman,
  // Insomnia, Apidog all do this). Falls back to the project export
  // modal only when there is no editable request tab — e.g. when a
  // Tools tab is active, or no tab at all. Cmd+Shift+S is the
  // dedicated "Save project" chord (see `keyboard-shortcuts.ts`).
  const ui = useUIStore.getState()
  const tabs = useTabsStore.getState()
  const active = tabs.tabs.find((tab) => tab.id === tabs.activeTabId)
  // A tab is a request tab if (a) it carries one of the resource ids
  // — endpoint / saved request / test suite item — or (b) its
  // protocol is a regular request protocol. Without the id-based
  // check, freshly-opened "New Request" tabs whose protocol field
  // hadn't propagated yet fell through to the project-save branch
  // (v1.3.1 M8). The predicate is shared with the dirty-dot logic
  // (`mark-dirty.ts`, issue #101) so Ctrl+S routing and the unsaved
  // indicator can never disagree about what counts as a request tab.
  // A saved-example tab is read-only: nothing to save, and the
  // project-export modal would be a non-sequitur here.
  if (active?.protocol === 'example') return
  // Non-request tabs that own their data never open a Save dialog
  // (issue #210 follow-up). With focus inside the Mock MCP editor
  // its own handler saves and stops the event; with focus outside
  // (tab strip, tree) the chord lands here and is handed to that
  // editor's save — blank-default warning included. The HTTP mock
  // editor saves each field on blur and the Runner has nothing to
  // save, so for them the chord is simply swallowed.
  if (active?.protocol === 'mockMcpServer') {
    if (active.mockMcpServerId) requestMockMcpSave(active.mockMcpServerId)
    return
  }
  if (active?.protocol === 'mockServer' || active?.protocol === 'runner') return
  const isRequestTab = !!active && isRequestLikeTab(active)
  if (!isRequestTab) {
    ui.setShowSaveModal(true)
    return
  }
  // Already-persisted rows (endpoint / saved_request / test_suite_item)
  // skip the folder-picker modal and write straight back to their row.
  // Without this branch a Ctrl+S on a Test Suite item opened a
  // modal that listed the APIs folder tree (wrong tree!) and on
  // submit silently created a duplicate APIs request (v1.4.4
  // §5.2). `endpointId` was previously missing here, so Ctrl+S on an
  // open endpoint popped the Save As modal while the Save button next
  // to Send saved silently — the two diverged (issue #41). For new
  // tabs (no row yet) fall through to the modal.
  if (active.endpointId || active.savedRequestId || active.testSuiteItemId) {
    feedback.saving?.()
    const result = await saveActiveRequestInPlace()
    if (result.notApplicable) {
      // The tab's row was deleted (issue #269): it is unbound and
      // still dirty — say why the Save dialog opened.
      if (result.orphaned) toast.info(t('toast.requestOrphaned'))
      ui.setShowEndpointSaveModal(true)
      return
    }
    if (!result.success) {
      // Never swallow: the user would think the work was saved.
      feedback.failed(result.error)
      return
    }
    feedback.saved()
    return
  }
  // Unbound because its row was deleted from the sidebar (issue #269).
  if (active.orphaned) toast.info(t('toast.requestOrphaned'))
  ui.setShowEndpointSaveModal(true)
}
