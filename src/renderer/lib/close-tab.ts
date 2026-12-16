/**
 * Closing ONE tab — the single path behind every "close this tab" surface: the
 * tab's ×, the tab menu's Close, Mod+W, File → Close Tab and the command
 * palette's "Close tab" (issue #363).
 *
 * A clean tab closes at once. A dirty tab is not closed: it becomes the pending
 * close, and the unsaved-changes dialog (`TabCloseDialog`, mounted once by the
 * Workbench) asks Save & Close / Discard / Cancel. There used to be three
 * copies: the × asked with that dialog, Mod+W and File → Close with a native
 * two-button confirm, and the palette called the tab store's raw `closeTab`
 * — no question at all, so the edits were lost.
 *
 * `force` (Mod+Alt+W) skips the question: "I know, just close it".
 *
 * The tab menu's bulk closes (others / left / right / all) keep their own
 * one-question confirm: there is no single tab for Save to write.
 */
import { create } from 'zustand'
import { useTabsStore } from '../stores/tabs.store'
import { closeTabNow } from './cleanup-tab-state'
import { saveTabForClose } from './save-tab-for-close'
import type { Tab } from '../types'

interface TabCloseState {
  /** The dirty tab the unsaved-changes dialog is asking about, or null. */
  pendingTabId: string | null
  /** Save & Close in flight: the dialog's buttons are disabled. */
  saving: boolean
}

export const useTabCloseStore = create<TabCloseState>(() => ({
  pendingTabId: null,
  saving: false,
}))

/** The tab being asked about, while it is still open. */
export function pendingCloseTab(): Tab | undefined {
  const id = useTabCloseStore.getState().pendingTabId
  return id ? useTabsStore.getState().tabs.find((t) => t.id === id) : undefined
}

function closeAndForget(tabId: string): void {
  closeTabNow(tabId)
  if (useTabCloseStore.getState().pendingTabId === tabId) {
    useTabCloseStore.setState({ pendingTabId: null, saving: false })
  }
}

export type CloseRequestOutcome = 'closed' | 'asking' | 'missing'

/**
 * "Close this tab". `'asking'` means the unsaved-changes dialog is open and the
 * tab stays until the user answers it.
 */
export function requestCloseTab(
  tabId: string,
  opts: { force?: boolean } = {},
): CloseRequestOutcome {
  const tab = useTabsStore.getState().tabs.find((t) => t.id === tabId)
  if (!tab) return 'missing'
  if (opts.force || !tab.isDirty) {
    closeAndForget(tabId)
    return 'closed'
  }
  // A question already on screen is not swapped for another one (Mod+W
  // pressed again while the dialog is open).
  if (!pendingCloseTab()) useTabCloseStore.setState({ pendingTabId: tabId, saving: false })
  return 'asking'
}

/**
 * Save & Close. `saveTabForClose` is the one save implementation (the project
 * tab's close uses it too): only a real save closes the tab; Save As (a
 * never-saved or orphaned tab, issues #101 / #269) closes the question and
 * leaves the tab open; a failure keeps the question open to retry or cancel.
 */
export async function saveAndClosePendingTab(): Promise<void> {
  const { pendingTabId, saving } = useTabCloseStore.getState()
  if (!pendingTabId || saving) return
  useTabCloseStore.setState({ saving: true })
  const outcome = await saveTabForClose(pendingTabId)
  useTabCloseStore.setState({ saving: false })
  if (outcome === 'failed') return
  useTabCloseStore.setState({ pendingTabId: null })
  if (outcome === 'saved') closeAndForget(pendingTabId)
}

/** Discard: close the tab, the edits are thrown away. */
export function discardAndClosePendingTab(): void {
  const { pendingTabId, saving } = useTabCloseStore.getState()
  if (!pendingTabId || saving) return
  closeAndForget(pendingTabId)
}

/** Cancel: the tab stays as it is. Not while a save is running. */
export function cancelPendingTabClose(): void {
  if (useTabCloseStore.getState().saving) return
  useTabCloseStore.setState({ pendingTabId: null })
}
