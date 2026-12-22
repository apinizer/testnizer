import { ipcMain, BrowserWindow } from 'electron'
import {
  socketIOConnect,
  socketIODisconnect,
  socketIOCancelConnect,
  socketIOEmit,
  socketIOEmitWire,
  socketIOSetListen,
  socketIOSubscribe,
  socketIOUnsubscribe,
  socketIOSetEventCallback,
  type SocketIOClosedInfo,
  type SocketIOEvent,
} from '../protocols/socketio.engine'
import { sioDisplayTarget } from '../protocols/socketio-client'
import { logRequestResponse, logEvent } from '../lib/console-logger'
import { connectFailure } from '../lib/error-classifier'
import { resolveConnectionProxy, type ResolvedProxy } from '../lib/proxy-tunnel'
import { proxySecretValues } from '../lib/sensitive-scrub'
import { projectTlsMaterial } from './request.handler'
import type { ProxySetting } from '../../shared/request-settings'
import * as historyRepo from '../db/history.repo'
import type { HistoryConfigured } from '../../shared/history-snapshot'
import {
  isBinaryContentType,
  utf8Length,
  type SioListenConfig,
  type SioSettings,
  type SioWireArg,
} from '../../shared/realtime'

function getWindow(): BrowserWindow | null {
  return BrowserWindow.getAllWindows()[0] ?? null
}

// Track per-connection metadata so emit/disconnect events can carry
// `durationMs` deltas relative to the original connect, and every Console
// entry of the connection can scrub its auth values.
const sioContext = new Map<string, { url: string; connectedAt: number; secrets: unknown[] }>()

/**
 * The secret values a connection carries — its handshake auth entries (the
 * editor's bearer token → `token`). ONE source for History (`extra_secrets`)
 * and EVERY Console entry (`secrets`) of the connection (issue #283): on a v2
 * server the token travels in the handshake QUERY, and a v2 refusal or a
 * transport error can carry that URL — or the bare token — in its message.
 * The proxy credential is one of them.
 */
function sioSecrets(
  auth: Record<string, unknown> | undefined,
  proxy: ResolvedProxy | null,
): unknown[] {
  return [...Object.values(auth ?? {}), ...proxySecretValues(proxy)]
}

/** The secrets of an open connection (none once it is gone). */
function secretsOf(connectionId: string): unknown[] | undefined {
  return sioContext.get(connectionId)?.secrets
}

function previewJson(value: unknown, max = 80): string {
  let s: string
  try {
    s = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    s = String(value)
  }
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

/**
 * The connection ended without the user disconnecting it (issue #275): the
 * server kicked the client, the transport died, or reconnection gave up.
 * Mirrors `mcp:connectionClosed`: a dedicated push the store routes to the
 * owning tab, the context dropped, one Console line.
 */
function handleServerClose({ connectionId, reason }: SocketIOClosedInfo): void {
  getWindow()?.webContents.send('socketio:closed', { connectionId, reason })
  const ctx = sioContext.get(connectionId)
  sioContext.delete(connectionId)
  logEvent({
    protocol: 'socketio',
    category: 'connection',
    level: 'warning',
    message: `Socket.IO connection closed by the server (${connectionId}): ${reason}`,
    url: ctx?.url,
    direction: 'in',
    durationMs: ctx ? Date.now() - ctx.connectedAt : undefined,
    secrets: ctx?.secrets,
  })
}

/**
 * Console body of an emit: ONE JSON array (JSON arguments parsed, text as
 * strings, binary as a marker). A single JSON value is what the Console's
 * name rule masks (`"password": …`) — a comma-joined list of arguments would
 * not look like JSON and a literal credential would reach the Console.
 */
function argsConsoleBody(args: SioWireArg[]): string {
  return JSON.stringify(
    args.map((a) => {
      if (isBinaryContentType(a.contentType)) return `<binary ${a.contentType}>`
      if (a.contentType === 'json') {
        try {
          return JSON.parse(a.content) as unknown
        } catch {
          return a.content
        }
      }
      return a.content
    }),
  )
}

export function registerSocketIOHandlers(): void {
  ipcMain.handle(
    'socketio:connect',
    async (
      _event,
      options: {
        url: string
        namespace?: string
        auth?: Record<string, unknown>
        extraHeaders?: Record<string, string>
        /** Settings tab (issue #283). */
        settings?: Partial<SioSettings>
        /** Listened events (issue #283); omitted = every event. */
        listen?: SioListenConfig
        /** The project → app proxy (`effectiveProxy`); absent = the environment's. */
        proxy?: ProxySetting
        _workspaceId?: string
        _projectId?: string
        _endpointId?: string
        _pendingId?: string
        /** Editor state (`{{var}}` kept) for History reopen (issues #182, #195). */
        _configured?: HistoryConfigured
      },
    ) => {
      const started = Date.now()
      let proxy: ResolvedProxy | null = null
      let proxyProblem: Error | null = null
      try {
        proxy = resolveConnectionProxy(options.proxy, options.url)
      } catch (e) {
        proxyProblem = e as Error
      }
      const secrets = sioSecrets(options.auth, proxy)
      // What the client connects to (namespace on the path, query apart).
      const fullTarget = sioDisplayTarget(options.url, options.namespace)
      try {
        if (proxyProblem) throw proxyProblem
        const data = await socketIOConnect({
          proxy,
          url: options.url,
          tls: /^(https|wss):/i.test(options.url)
            ? projectTlsMaterial(options._projectId, options.url)
            : {},
          namespace: options.namespace,
          auth: options.auth,
          extraHeaders: options.extraHeaders,
          settings: options.settings,
          listen: options.listen,
          onClose: handleServerClose,
          pendingId: options._pendingId,
        })
        const connectedAt = Date.now()
        sioContext.set(data.connectionId, { url: fullTarget, connectedAt, secrets })
        // Wire event push back to renderer
        socketIOSetEventCallback(data.connectionId, (event: SocketIOEvent) => {
          getWindow()?.webContents.send('socketio:event', {
            connectionId: data.connectionId,
            ...event,
          })
        })
        logRequestResponse({
          protocol: 'socketio',
          method: 'CONNECT',
          url: fullTarget,
          status: 0,
          statusText: 'connected',
          durationMs: connectedAt - started,
          meta: {
            connectionId: data.connectionId,
            namespace: options.namespace ?? '/',
            hasAuth: !!options.auth,
          },
          secrets,
        })
        try {
          historyRepo.addHistory({
            workspace_id: options._workspaceId,
            project_id: options._projectId,
            endpoint_id: options._endpointId,
            protocol: 'socketio',
            method: 'CONNECT',
            url: fullTarget,
            status_code: 0,
            duration_ms: connectedAt - started,
            request_snapshot: JSON.stringify({
              url: options.url,
              namespace: options.namespace,
              hasAuth: !!options.auth,
              extraHeaders: options.extraHeaders,
              ...(options.settings ? { settings: options.settings } : {}),
              ...(options._configured ? { configured: options._configured } : {}),
            }),
            extra_secrets: secrets,
            response_snapshot: JSON.stringify({
              connectionId: data.connectionId,
              connectedAt,
              status: 'connected',
            }),
          })
        } catch {
          /* ignore */
        }
        return { success: true, data }
      } catch (e) {
        const err = e as Error
        const failedAt = Date.now()
        logRequestResponse({
          protocol: 'socketio',
          method: 'CONNECT',
          url: fullTarget,
          status: -1,
          statusText: err.message,
          durationMs: failedAt - started,
          error: { message: err.message, stack: err.stack },
          secrets,
        })
        try {
          historyRepo.addHistory({
            workspace_id: options._workspaceId,
            project_id: options._projectId,
            endpoint_id: options._endpointId,
            protocol: 'socketio',
            method: 'CONNECT',
            url: fullTarget,
            status_code: -1,
            duration_ms: failedAt - started,
            request_snapshot: JSON.stringify({
              url: options.url,
              namespace: options.namespace,
              ...(options._configured ? { configured: options._configured } : {}),
            }),
            extra_secrets: secrets,
            response_snapshot: JSON.stringify({ error: err.message }),
          })
        } catch {
          /* ignore */
        }
        // Issue #253: a classified connect failure also carries `errorInfo`.
        return connectFailure(e)
      }
    },
  )

  ipcMain.handle('socketio:cancelConnect', (_event, pendingId: string) => {
    const ok = socketIOCancelConnect(pendingId)
    if (ok) {
      logEvent({
        protocol: 'socketio',
        category: 'connection',
        message: 'Socket.IO handshake cancelled by user',
      })
    }
    return { success: true, data: { canceled: ok } }
  })

  ipcMain.handle('socketio:disconnect', (_event, connectionId: string) => {
    try {
      const ctx = sioContext.get(connectionId)
      socketIODisconnect(connectionId)
      logEvent({
        protocol: 'socketio',
        category: 'connection',
        message: `Socket.IO disconnected (${connectionId})`,
        url: ctx?.url,
        direction: 'out',
        durationMs: ctx ? Date.now() - ctx.connectedAt : undefined,
        secrets: ctx?.secrets,
      })
      sioContext.delete(connectionId)
      return { success: true, data: true }
    } catch (e) {
      const err = e as Error
      logEvent({
        protocol: 'socketio',
        category: 'connection',
        message: `Socket.IO disconnect failed: ${err.message}`,
        error: { message: err.message },
        secrets: secretsOf(connectionId),
      })
      return { success: false, error: err.message }
    }
  })

  ipcMain.handle(
    'socketio:emit',
    (_event, connectionId: string, eventName: string, data: unknown) => {
      try {
        socketIOEmit(connectionId, eventName, data)
        const ctx = sioContext.get(connectionId)
        const body = typeof data === 'string' ? data : JSON.stringify(data)
        logEvent({
          protocol: 'socketio',
          category: 'event',
          message: `Socket.IO → ${eventName}: ${previewJson(data)}`,
          direction: 'out',
          eventName,
          body,
          url: ctx?.url,
          sizeBytes: Buffer.byteLength(body, 'utf-8'),
          durationMs: ctx ? Date.now() - ctx.connectedAt : undefined,
          secrets: ctx?.secrets,
        })
        return { success: true, data: true }
      } catch (e) {
        const err = e as Error
        logEvent({
          protocol: 'socketio',
          category: 'event',
          message: `Socket.IO emit '${eventName}' failed: ${err.message}`,
          direction: 'out',
          eventName,
          error: { message: err.message },
          secrets: secretsOf(connectionId),
        })
        return { success: false, error: err.message }
      }
    },
  )

  ipcMain.handle(
    'socketio:emitArgs',
    (
      _event,
      connectionId: string,
      eventName: string,
      args: SioWireArg[],
      opts?: { ack?: boolean },
    ) => {
      try {
        socketIOEmitWire(connectionId, eventName, Array.isArray(args) ? args : [], {
          ack: opts?.ack === true,
        })
        const ctx = sioContext.get(connectionId)
        const body = argsConsoleBody(Array.isArray(args) ? args : [])
        logEvent({
          protocol: 'socketio',
          category: 'event',
          message: `Socket.IO → ${eventName}${opts?.ack ? ' (ack)' : ''}: ${previewJson(body)}`,
          direction: 'out',
          eventName,
          body,
          url: ctx?.url,
          sizeBytes: utf8Length(body),
          durationMs: ctx ? Date.now() - ctx.connectedAt : undefined,
          meta: { args: args.length, ack: opts?.ack === true },
          secrets: ctx?.secrets,
        })
        return { success: true, data: true }
      } catch (e) {
        const err = e as Error
        logEvent({
          protocol: 'socketio',
          category: 'event',
          message: `Socket.IO emit '${eventName}' failed: ${err.message}`,
          direction: 'out',
          eventName,
          error: { message: err.message },
          secrets: secretsOf(connectionId),
        })
        return { success: false, error: err.message }
      }
    },
  )

  ipcMain.handle('socketio:setListen', (_event, connectionId: string, cfg: SioListenConfig) => {
    try {
      socketIOSetListen(connectionId, {
        all: cfg?.all === true,
        events: Array.isArray(cfg?.events) ? cfg.events.filter((e) => typeof e === 'string') : [],
      })
      return { success: true, data: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('socketio:subscribe', (_event, connectionId: string, eventName: string) => {
    try {
      socketIOSubscribe(connectionId, eventName)
      return { success: true, data: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('socketio:unsubscribe', (_event, connectionId: string, eventName: string) => {
    try {
      socketIOUnsubscribe(connectionId, eventName)
      return { success: true, data: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })
}
