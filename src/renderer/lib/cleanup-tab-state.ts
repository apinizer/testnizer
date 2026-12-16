// Per-tab state cleanup helper, shared by every code path that closes a
// tab. The "close this tab" surfaces (lib/close-tab.ts `requestCloseTab`),
// the tab strip's bulk-close actions and a deleted row's clean tab must all
// route through this — otherwise closing via one path leaks the protocol-store
// slice (and any live WebSocket / SSE / gRPC subscription) while closing via
// another path cleans up correctly (v1.4.4 close-bypass).

import { useTabsStore } from '../stores/tabs.store'
import type { Tab } from '../types'
import { activateTabStores } from './activate-tab'
import { forgetStoredAuth } from './stored-auth-credentials'
import { useRequestStore } from '../stores/request.store'
import { useSoapStore } from '../stores/soap.store'
import { useWebSocketStore } from '../stores/websocket.store'
import { useSseStore } from '../stores/sse.store'
import { useGrpcStore } from '../stores/grpc.store'
import { useGraphQLStore } from '../stores/graphql.store'
import { useAiChatStore } from '../stores/ai-chat.store'
import { useMcpStore } from '../stores/mcp.store'
import { useSocketIOStore } from '../stores/socketio.store'
import { useMqttStore } from '../stores/mqtt.store'
import { useMockMcpStore } from '../stores/mock-mcp.store'

/**
 * Tear down state belonging to a tab being closed. Every protocol store
 * keeps a per-tab cache keyed on `tabId`; calling `removeTabState(tabId)`
 * disposes any live subscription/connection that tab owns.
 */
export function cleanupTabState(tabId: string): void {
  const closing = useTabsStore.getState().tabs.find((t) => t.id === tabId)
  if (closing) releaseTabState(closing)
}

/**
 * The teardown itself, for a tab that may not be in the live tab strip: a
 * hidden project's tabs exist only in its stashed snapshot, and closing that
 * project's header tab must still drop their slices and connections.
 */
export function releaseTabState(closing: Tab): void {
  const tabId = closing.id
  useRequestStore.getState().removeTabState(tabId)
  forgetStoredAuth(tabId)
  useSoapStore.getState().removeTabState(tabId)
  useWebSocketStore.getState().removeTabState(tabId)
  useSseStore.getState().removeTabState(tabId)
  useGrpcStore.getState().removeTabState(tabId)
  useGraphQLStore.getState().removeTabState(tabId)
  useAiChatStore.getState().removeTabState(tabId)
  useMcpStore.getState().removeTabState(tabId)
  useSocketIOStore.getState().removeTabState(tabId)
  useMqttStore.getState().removeTabState(tabId)
  // A Mock MCP editor's unsaved draft lives in its store, not in the tab:
  // closing the tab without saving ("Close anyway", Ctrl+W, force close)
  // discards it — otherwise reopening the server showed the dropped edits
  // again (issue #154).
  if (closing.protocol === 'mockMcpServer' && closing.mockMcpServerId) {
    useMockMcpStore.getState().discardDraft(closing.mockMcpServerId)
  }
}

/**
 * Close a tab NOW — no question asked: tear down its per-tab state, drop it
 * from the strip and point every protocol store at the tab that became active
 * (the sidebar paths must not depend on the Workbench's own effect for that).
 * No response clear: by then the response store already follows the surviving
 * tab, and clearing would discard the response of a tab the user never closed
 * (issue #112).
 *
 * The dirty check is the caller's. Every "close this tab" surface goes through
 * `requestCloseTab` (lib/close-tab.ts), which asks first (issue #363); a
 * deleted row's clean tab (lib/orphan-tab.ts) has nothing to ask. Returns
 * `false` when the tab is not open.
 */
export function closeTabNow(tabId: string): boolean {
  const tabs = useTabsStore.getState()
  if (!tabs.tabs.some((t) => t.id === tabId)) return false
  cleanupTabState(tabId)
  tabs.closeTab(tabId)
  const next = useTabsStore.getState().activeTabId
  if (next) activateTabStores(next)
  return true
}
