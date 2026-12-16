/**
 * The unsaved-changes question for closing ONE tab (issue #363). Mounted once,
 * by the Workbench; any surface opens it through `requestCloseTab`
 * (lib/close-tab.ts) — the tab's ×, Mod+W, File → Close Tab, the palette.
 */
import UnsavedChangesDialog from './UnsavedChangesDialog'
import {
  cancelPendingTabClose,
  discardAndClosePendingTab,
  saveAndClosePendingTab,
  useTabCloseStore,
} from '../../lib/close-tab'
import { useTabsStore } from '../../stores/tabs.store'

export default function TabCloseDialog() {
  const pendingTabId = useTabCloseStore((s) => s.pendingTabId)
  const saving = useTabCloseStore((s) => s.saving)
  // A tab closed some other way while asked about drops the question.
  const tab = useTabsStore((s) =>
    pendingTabId ? s.tabs.find((t) => t.id === pendingTabId) : undefined,
  )

  return (
    <UnsavedChangesDialog
      open={!!tab}
      itemName={tab?.name ?? ''}
      saving={saving}
      onSave={() => void saveAndClosePendingTab()}
      onDiscard={discardAndClosePendingTab}
      onCancel={cancelPendingTabClose}
    />
  )
}
