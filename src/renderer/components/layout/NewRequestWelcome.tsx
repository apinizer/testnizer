import {
  Globe,
  FileText,
  Bot,
  FileCode2,
  Cpu,
  Hexagon,
  Activity,
  Cloud,
  Zap,
  RadioTower,
  Clock,
} from 'lucide-react'
import { useEffect, useMemo } from 'react'
import { useTabsStore } from '../../stores/tabs.store'
import { useResponseStore } from '../../stores/response.store'
import { useHistoryStore } from '../../stores/history.store'
import { useWorkspaceStore } from '../../stores/workspace.store'
import { useTranslation } from '../../lib/i18n'
import { formatRelativeTime } from '../../lib/format-datetime'
import { historyStatusDisplay } from '../../lib/history-status'
import { makeTabId } from '../../lib/utils'
import RequestBadge from '../shared/RequestBadge'
import { mcpHistoryRestore } from '../protocols/mcp/history-restore'
import { historyRowLabel } from '../shared/history-row-label'
import { openMcpHistoryRestore } from '../protocols/mcp/history-open'
import { focusOpenHistoryTab, openHistoryEntryInTab } from '../../lib/history-open'
import { historyTabName, historyTabUrl } from '../../lib/history-restore'
import type { HistoryEntry } from '../../types'

/**
 * What a recent row reads as: MCP rows by their call (tool / prompt / URI), the
 * rest by their full URL. The tooltip is the History sidebar's (one helper).
 */
function recentLabel(entry: HistoryEntry): { label: string; title: string } {
  const row = historyRowLabel(entry)
  return entry.protocol === 'mcp' ? row : { label: entry.url, title: row.title }
}

interface QuickAction {
  icon: React.ReactNode
  iconBg: string
  label: string
  onClick: () => void
}

export default function NewRequestWelcome() {
  const openTab = useTabsStore((s) => s.openTab)
  const updateTab = useTabsStore((s) => s.updateTab)
  const activeTabId = useTabsStore((s) => s.activeTabId)
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId)
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId)
  const history = useHistoryStore((s) => s.entries)
  const fetchHistory = useHistoryStore((s) => s.fetch)
  const { t, locale } = useTranslation()

  // Pull the 5 most recent history rows for the current project. v1.3.1 B14
  // shipped the welcome screen without any "recent" affordance, so users who
  // closed all their tabs had to re-navigate the tree to reopen a request
  // they'd just been running.
  useEffect(() => {
    void fetchHistory({
      workspaceId: activeWorkspaceId ?? undefined,
      projectId: activeProjectId ?? undefined,
      limit: 20,
    })
  }, [fetchHistory, activeWorkspaceId, activeProjectId])

  const recent: HistoryEntry[] = useMemo(() => {
    const seenUrls = new Set<string>()
    const list: HistoryEntry[] = []
    for (const entry of history) {
      // MCP rows of one server share the URL — keyed by the call instead, so
      // two different tools are not merged into one row.
      const key = `${entry.method ?? 'GET'} ${entry.url} ${entry.protocol === 'mcp' ? recentLabel(entry).label : ''}`
      if (seenUrls.has(key)) continue
      seenUrls.add(key)
      list.push(entry)
      if (list.length >= 5) break
    }
    return list
  }, [history])

  function openRecent(entry: HistoryEntry) {
    const tabId = `recent-${entry.id}`
    // Same rule as the History sidebar (issue #364): an open tab is focused,
    // never reloaded from the row.
    if (focusOpenHistoryTab(tabId)) return
    const protocol = (entry.protocol || 'http') as HistoryEntry['protocol']
    if (protocol === 'mcp') {
      // The same restore the History sidebar does: server + the call selected.
      const mcpRow = mcpHistoryRestore(entry)
      openTab({
        id: tabId,
        name: `${entry.method || 'CALL_TOOL'} ${mcpRow.name || mcpRow.url}`,
        protocol,
        method: entry.method,
        url: mcpRow.url,
      })
      openMcpHistoryRestore(mcpRow, useTabsStore.getState().activeTabId || tabId)
      return
    }
    openTab({
      id: tabId,
      name: historyTabName(entry),
      protocol,
      method: entry.method,
      url: historyTabUrl(entry),
    })
    // The same restore the History sidebar does (issue #182) — WebSocket,
    // gRPC and GraphQL rows used to open blank here too. SOAP keeps the
    // tab-only open it always had.
    if (protocol !== 'soap') {
      useResponseStore.getState().clearResponse(useTabsStore.getState().activeTabId || tabId)
      openHistoryEntryInTab(entry, useTabsStore.getState().activeTabId || tabId)
    }
  }

  function createHttpEndpoint() {
    if (!activeTabId) return
    updateTab(activeTabId, {
      name: t('welcome.newEndpointName'),
      protocol: 'http',
      method: 'GET',
      url: '',
    })
  }

  function createSoapMethod() {
    if (!activeTabId) return
    updateTab(activeTabId, {
      name: t('welcome.newSoapMethodName'),
      protocol: 'soap',
      method: 'POST',
      url: '',
    })
  }

  function createWebSocket() {
    const id = makeTabId()
    openTab({ id, name: t('welcome.websocket'), protocol: 'websocket', method: 'GET', url: '' })
  }

  function createGraphQL() {
    const id = makeTabId()
    openTab({ id, name: t('welcome.graphql'), protocol: 'graphql', method: 'POST', url: '' })
  }

  function createAiSse() {
    const id = makeTabId()
    openTab({ id, name: t('welcome.aiSseName'), protocol: 'ai', url: '' })
  }

  function createGrpc() {
    const id = makeTabId()
    openTab({ id, name: t('welcome.grpc'), protocol: 'grpc', method: 'POST', url: '' })
  }

  function createSse() {
    const id = makeTabId()
    openTab({ id, name: t('welcome.sse'), protocol: 'sse', url: '' })
  }

  function createMcp() {
    const id = makeTabId()
    openTab({ id, name: t('welcome.mcp'), protocol: 'mcp', url: '' })
  }

  function createSocketIO() {
    const id = makeTabId()
    openTab({ id, name: t('welcome.socketio'), protocol: 'socketio', url: '' })
  }

  function createMqtt() {
    const id = makeTabId()
    openTab({ id, name: t('welcome.mqtt'), protocol: 'mqtt', url: '' })
  }

  const actions: QuickAction[] = [
    {
      icon: <Globe size={28} strokeWidth={1.5} />,
      iconBg: '#E3F2FD',
      label: t('welcome.newHttpEndpoint'),
      onClick: createHttpEndpoint,
    },
    {
      icon: <FileCode2 size={28} strokeWidth={1.5} />,
      iconBg: '#FFF3E0',
      label: t('newDropdown.soapMethod'),
      onClick: createSoapMethod,
    },
    {
      icon: <FileText size={28} strokeWidth={1.5} />,
      iconBg: '#E0F7FA',
      label: t('welcome.websocket'),
      onClick: createWebSocket,
    },
    {
      icon: <Cpu size={28} strokeWidth={1.5} />,
      iconBg: '#F3E5F5',
      label: t('welcome.graphql'),
      onClick: createGraphQL,
    },
    {
      icon: <Bot size={28} strokeWidth={1.5} />,
      iconBg: '#EDE7F6',
      label: t('welcome.aiSse'),
      onClick: createAiSse,
    },
    {
      icon: <Hexagon size={28} strokeWidth={1.5} />,
      iconBg: '#E8F5E9',
      label: t('welcome.grpc'),
      onClick: createGrpc,
    },
    {
      icon: <Activity size={28} strokeWidth={1.5} />,
      iconBg: '#E1F5FE',
      label: t('welcome.sse'),
      onClick: createSse,
    },
    {
      icon: <Cloud size={28} strokeWidth={1.5} />,
      iconBg: '#E1F5FE',
      label: t('welcome.mcp'),
      onClick: createMcp,
    },
    {
      icon: <Zap size={28} strokeWidth={1.5} />,
      iconBg: '#FFF3E0',
      label: t('welcome.socketio'),
      onClick: createSocketIO,
    },
    {
      icon: <RadioTower size={28} strokeWidth={1.5} />,
      iconBg: '#E0F2F1',
      label: t('welcome.mqtt'),
      onClick: createMqtt,
    },
  ]

  return (
    <div
      className="flex h-full flex-col items-center overflow-y-auto"
      style={{ background: 'var(--white)' }}
    >
      <div
        className="flex w-full flex-col items-center"
        style={{ maxWidth: 760, paddingTop: 32, paddingBottom: 32 }}
      >
        <div className="flex flex-wrap items-center justify-center gap-5">
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              onClick={action.onClick}
              className="flex cursor-pointer flex-col items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-6 py-8 transition-all hover:border-[var(--accent)] hover:shadow-md"
              style={{
                width: 160,
                minHeight: 140,
                background: 'var(--surface)',
                border: '1px solid var(--border)',
              }}
            >
              <div
                className="flex items-center justify-center rounded-xl"
                style={{ width: 52, height: 52, background: action.iconBg }}
              >
                <span style={{ color: 'var(--accent)' }}>{action.icon}</span>
              </div>
              <span className="text-center font-medium text-[var(--text)]">{action.label}</span>
            </button>
          ))}
        </div>

        {recent.length > 0 && (
          <div className="mt-10 w-full px-4">
            <div
              className="mb-3 flex items-center gap-2"
              style={{ color: 'var(--muted)', fontWeight: 600 }}
            >
              <Clock size={14} aria-hidden="true" />
              <span>{t('welcome.recentEndpoints')}</span>
            </div>
            <div className="flex flex-col gap-1.5">
              {recent.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => openRecent(entry)}
                  className="flex w-full cursor-pointer items-center gap-3 rounded-lg border border-[var(--border)] bg-[var(--white)] px-3 py-2 text-left transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface)]"
                >
                  <RequestBadge protocol={entry.protocol} method={entry.method} />
                  <span
                    className="flex-1 truncate font-mono"
                    style={{ color: 'var(--text)', fontSize: 13 }}
                    title={recentLabel(entry).title}
                  >
                    {recentLabel(entry).label}
                  </span>
                  <RecentStatus entry={entry} />
                  <span style={{ fontSize: 11, color: 'var(--hint)' }}>
                    {formatRelativeTime(entry.executed_at, locale)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** The row's status: one shared rule with the History sidebar (G-15). */
function RecentStatus({ entry }: { entry: HistoryEntry }) {
  const { t } = useTranslation()
  const status = historyStatusDisplay(entry, t)
  if (!status) return null
  return (
    <span
      className="shrink-0 whitespace-nowrap"
      style={{ fontSize: 12, color: status.color, fontWeight: status.failed ? 600 : undefined }}
      title={status.title}
    >
      {status.label}
    </span>
  )
}
