import { ipcMain, BrowserWindow } from 'electron'
import {
  connect,
  disconnect,
  cancelConnect,
  type SseConnectOptions,
  type SseHttpMethod,
} from '../protocols/sse.engine'
import { logEvent } from '../lib/console-logger'
import { connectFailure } from '../lib/error-classifier'
import { resolveConnectionProxy } from '../lib/proxy-tunnel'
import { projectTlsFor } from './project-fetch'
import { proxySecretValues } from '../lib/sensitive-scrub'
import type { ProxySetting } from '../../shared/request-settings'
import * as historyRepo from '../db/history.repo'
import type { HistoryConfigured } from '../../shared/history-snapshot'

interface SseConnectPayload {
  url: string
  headers?: Record<string, string>
  lastEventId?: string
  withCredentials?: boolean
  method?: SseHttpMethod
  body?: string
  /** The project → app proxy (`effectiveProxy`); absent = the environment's. */
  proxy?: ProxySetting
  _tabId?: string
  _workspaceId?: string
  _projectId?: string
  _endpointId?: string
  /** Renderer-supplied id so `sse:cancelConnect(id)` can abort the handshake. */
  _pendingId?: string
  /** Editor state (`{{var}}` kept) for History reopen (issues #182, #195). */
  _configured?: HistoryConfigured
}

const sseContext = new Map<
  string,
  { url: string; tabId?: string; connectedAt: number; secrets: string[] }
>()

export function registerSseHandlers(): void {
  // ─── Connect to SSE endpoint ────────────────────────────────
  ipcMain.handle('sse:connect', async (event, payload: SseConnectPayload) => {
    try {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win) {
        return { success: false, error: 'No window found for this request' }
      }

      const proxy = resolveConnectionProxy(payload.proxy, payload.url)
      const secrets = proxySecretValues(proxy)
      const tlsFor = await projectTlsFor(payload._projectId)
      const target = URL.canParse(payload.url) ? new URL(payload.url) : null
      // A client certificate that cannot be read is reported now, not by a retry.
      if (target?.protocol === 'https:') tlsFor(target)
      const options: SseConnectOptions = {
        proxy,
        tlsFor,
        url: payload.url,
        headers: payload.headers,
        lastEventId: payload.lastEventId,
        withCredentials: payload.withCredentials,
        method: payload.method,
        body: payload.body,
        pendingId: payload._pendingId,
      }

      const connectStart = Date.now()
      logEvent({
        protocol: 'sse',
        category: 'connection',
        message: `SSE connecting (${payload.method ?? 'GET'}) → ${payload.url}`,
        url: payload.url,
        tabId: payload._tabId,
        secrets,
      })

      try {
        const connectionInfo = await connect(options, win.id)
        const connectedAt = Date.now()
        sseContext.set(connectionInfo.connectionId, {
          url: payload.url,
          tabId: payload._tabId,
          connectedAt,
          secrets,
        })
        logEvent({
          protocol: 'sse',
          category: 'connection',
          level: 'success',
          message: `SSE connected → ${payload.url}`,
          url: payload.url,
          tabId: payload._tabId,
          status: 200,
          statusText: 'OK',
          durationMs: connectedAt - connectStart,
          secrets,
        })
        try {
          historyRepo.addHistory({
            workspace_id: payload._workspaceId,
            project_id: payload._projectId,
            endpoint_id: payload._endpointId,
            protocol: 'sse',
            method: payload.method ?? 'GET',
            url: payload.url,
            status_code: 200,
            duration_ms: connectedAt - connectStart,
            request_snapshot: JSON.stringify({
              url: payload.url,
              method: payload.method ?? 'GET',
              headers: payload.headers,
              lastEventId: payload.lastEventId,
              body: payload.body,
              ...(payload._configured ? { configured: payload._configured } : {}),
            }),
            extra_secrets: secrets,
            response_snapshot: JSON.stringify({
              status: 200,
              statusText: 'OK',
              connectionId: connectionInfo.connectionId,
              connectedAt,
            }),
          })
        } catch {
          /* never propagate history failures */
        }
        return { success: true, data: connectionInfo }
      } catch (err) {
        const failedAt = Date.now()
        logEvent({
          protocol: 'sse',
          category: 'connection',
          level: 'error',
          message: `SSE connection failed: ${(err as Error).message}`,
          url: payload.url,
          tabId: payload._tabId,
          durationMs: failedAt - connectStart,
          error: { message: (err as Error).message },
          secrets,
        })
        try {
          historyRepo.addHistory({
            workspace_id: payload._workspaceId,
            project_id: payload._projectId,
            endpoint_id: payload._endpointId,
            protocol: 'sse',
            method: payload.method ?? 'GET',
            url: payload.url,
            status_code: -1,
            duration_ms: failedAt - connectStart,
            request_snapshot: JSON.stringify({
              url: payload.url,
              method: payload.method ?? 'GET',
              headers: payload.headers,
              ...(payload._configured ? { configured: payload._configured } : {}),
            }),
            extra_secrets: secrets,
            response_snapshot: JSON.stringify({ error: (err as Error).message }),
          })
        } catch {
          /* ignore */
        }
        throw err
      }
    } catch (e) {
      // Issue #253: a classified connect failure also carries `errorInfo`.
      return connectFailure(e)
    }
  })

  // ─── Cancel an in-flight SSE handshake ─────────────────────
  ipcMain.handle('sse:cancelConnect', async (_event, pendingId: string) => {
    const ok = cancelConnect(pendingId)
    if (ok) {
      logEvent({
        protocol: 'sse',
        category: 'connection',
        message: 'SSE handshake cancelled by user',
      })
    }
    return { success: true, data: { canceled: ok } }
  })

  // ─── Disconnect SSE ─────────────────────────────────────────
  ipcMain.handle('sse:disconnect', async (_event, connectionId: string) => {
    try {
      const ctx = sseContext.get(connectionId)
      const result = disconnect(connectionId)
      logEvent({
        protocol: 'sse',
        category: 'connection',
        message: `SSE disconnected${ctx?.url ? ` ← ${ctx.url}` : ''}`,
        url: ctx?.url,
        tabId: ctx?.tabId,
        durationMs: ctx ? Date.now() - ctx.connectedAt : undefined,
        secrets: ctx?.secrets,
      })
      sseContext.delete(connectionId)
      return { success: true, data: result }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })
}
