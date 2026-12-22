import WebSocket from 'ws'
import type { SecureContextOptions } from 'tls'
import { randomUUID } from 'crypto'
import { BrowserWindow } from 'electron'
import {
  classifyTransportError,
  connectTimeoutError,
  formatConnectionError,
  toConnectionError,
  type ConnectionErrorInfo,
} from '../lib/error-classifier'
import { ProxyTunnel, type ResolvedProxy } from '../lib/proxy-tunnel'
import { decodeBinary } from '../../shared/realtime'

// ─── Types ───────────────────────────────────────────────────

export interface WsConnectOptions {
  url: string
  headers?: Record<string, string>
  protocols?: string[]
  rejectUnauthorized?: boolean
  /** The project's certificates for a wss:// host. */
  tls?: SecureContextOptions
  /** Handshake timeout in ms (Settings tab, issue #282). Default 15 s. */
  handshakeTimeout?: number
  /** Largest incoming message in bytes; 0 = unlimited. Default: the `ws` library's 100 MiB. */
  maxPayload?: number
  /** Reconnection attempts after an unexpected close; 0 / omitted = none. */
  retryCount?: number
  /** Delay between reconnection attempts in ms. */
  retryDelay?: number
  /**
   * Renderer-generated id that can later be passed to `cancelConnect()` so
   * the user can abort a long handshake. Optional — when omitted the
   * connection is uncancellable until it opens (after which `disconnect()`
   * works normally).
   */
  pendingId?: string
  /** Resolved by the handler; absent or `null` = direct. */
  proxy?: ResolvedProxy | null
}

export interface WsConnectionInfo {
  connectionId: string
  url: string
  readyState: number
  connectedAt: number
}

/**
 * Engine → renderer. `reconnecting` (issue #282): the connection dropped and
 * attempt `attempt` starts after the retry delay; a later `open` carries
 * `reconnected: true`. `close` is final.
 */
export interface WsEventPayload {
  connectionId: string
  type: 'open' | 'message' | 'close' | 'error' | 'reconnecting'
  data?: string
  code?: number
  reason?: string
  timestamp: number
  messageId?: string
  contentType?: 'text' | 'json' | 'binary'
  attempt?: number
  reconnected?: boolean
  /** `error` only (issue #253): the classified failure; `data` is its English text. */
  errorInfo?: ConnectionErrorInfo
}

/** Default handshake timeout (the fixed timer before issue #282). */
export const WS_DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000

// ─── Connection manager ─────────────────────────────────────

interface ManagedConnection {
  ws: WebSocket
  connectionId: string
  url: string
  connectedAt: number
  windowId: number
  options: WsConnectOptions
  /** Set by `disconnect()`: the close that follows is the user's, never retried. */
  userClosed: boolean
  /** Reconnection attempts since the last successful open. */
  attempts: number
  retryTimer?: ReturnType<typeof setTimeout>
  /** Every socket of this connection, reconnections too, tunnels through it. */
  tunnel: ProxyTunnel | null
}

const connections = new Map<string, ManagedConnection>()

/**
 * Pending WebSocket handshakes keyed by the renderer-supplied `pendingId`.
 * Once a connection opens (or rejects) it leaves this map. `cancelConnect`
 * looks up the entry, terminates the underlying socket, and the in-flight
 * `connect()` promise rejects through the existing 'error' / timeout path.
 */
const pendingConnects = new Map<string, { ws: WebSocket; tunnel: ProxyTunnel | null }>()

function getWindow(windowId: number): BrowserWindow | null {
  return BrowserWindow.fromId(windowId) ?? null
}

function sendEventToRenderer(windowId: number, event: WsEventPayload): void {
  const win = getWindow(windowId)
  if (win && !win.isDestroyed()) {
    win.webContents.send('ws:event', event)
  }
}

// ─── Error message enrichment ───────────────────────────────

/**
 * `ws` reports handshake failures as `Error("Unexpected server response: 401")`
 * and transport failures as `Error("connect ECONNREFUSED ...")`. Both go
 * through the shared classifier (issue #253): what happened + host:port + the
 * next step (for a 401, "check the Authorization header").
 */
export function describeWebSocketError(err: unknown, url?: string): string {
  return formatConnectionError(classifyTransportError(err, { protocol: 'websocket', url }))
}

// ─── Public API ─────────────────────────────────────────────

function newSocket(options: WsConnectOptions, tunnel: ProxyTunnel | null): WebSocket {
  const wsOptions: WebSocket.ClientOptions = {
    headers: options.headers ?? {},
    rejectUnauthorized: options.rejectUnauthorized !== false,
    ...options.tls,
    // A second behind the connect timer below (whose message names the
    // setting); the only timer of a reconnection attempt.
    handshakeTimeout: (options.handshakeTimeout ?? WS_DEFAULT_HANDSHAKE_TIMEOUT_MS) + 1000,
  }
  if (options.maxPayload !== undefined) wsOptions.maxPayload = options.maxPayload
  if (tunnel) wsOptions.agent = tunnel.agent
  return new WebSocket(options.url, options.protocols ?? [], wsOptions)
}

/** A received frame → the renderer's text / JSON / binary (base64) message. */
function messageEvent(
  connectionId: string,
  data: WebSocket.RawData,
  isBinary: boolean,
): WsEventPayload {
  let content: string
  let contentType: 'text' | 'json' | 'binary'
  if (isBinary) {
    const buf = Buffer.isBuffer(data)
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data as ArrayBuffer)
    content = buf.toString('base64')
    contentType = 'binary'
  } else {
    content = data.toString()
    contentType = 'text'
    try {
      JSON.parse(content)
      contentType = 'json'
    } catch {
      // Not JSON, keep as text
    }
  }
  return {
    connectionId,
    type: 'message',
    data: content,
    timestamp: Date.now(),
    messageId: randomUUID(),
    contentType,
  }
}

/**
 * Wire an opened (or re-opened) socket of `managed`: messages, and the close
 * that either ends the connection or — when it was not the user's and
 * reconnection is configured — schedules the next attempt (issue #282).
 */
function attachLive(managed: ManagedConnection): void {
  const { ws, connectionId, windowId } = managed
  ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
    if (managed.ws !== ws) return
    sendEventToRenderer(windowId, messageEvent(connectionId, data, isBinary))
  })
  ws.on('close', (code: number, reason: Buffer) => {
    if (managed.ws !== ws) return
    onSocketClosed(managed, code, reason.toString())
  })
}

function onSocketClosed(managed: ManagedConnection, code: number, reason: string): void {
  const retry = managed.options.retryCount ?? 0
  const live = connections.get(managed.connectionId) === managed
  if (live && !managed.userClosed && managed.attempts < retry) {
    managed.attempts += 1
    sendEventToRenderer(managed.windowId, {
      connectionId: managed.connectionId,
      type: 'reconnecting',
      attempt: managed.attempts,
      code,
      reason,
      timestamp: Date.now(),
    })
    managed.retryTimer = setTimeout(() => reconnect(managed), managed.options.retryDelay ?? 0)
    return
  }
  if (live) connections.delete(managed.connectionId)
  sendEventToRenderer(managed.windowId, {
    connectionId: managed.connectionId,
    type: 'close',
    code,
    reason,
    timestamp: Date.now(),
  })
}

/** One reconnection attempt; its failure closes the socket, which retries or ends. */
function reconnect(managed: ManagedConnection): void {
  managed.retryTimer = undefined
  if (connections.get(managed.connectionId) !== managed || managed.userClosed) return
  let ws: WebSocket
  try {
    ws = newSocket(managed.options, managed.tunnel)
  } catch {
    onSocketClosed(managed, 1006, 'reconnect failed')
    return
  }
  managed.ws = ws
  const { tunnel } = managed
  if (tunnel) {
    // `ws`'s own handshake timer starts when the request has a socket, which it
    // has no while the proxy keeps CONNECT unanswered.
    const guard = setTimeout(
      () => {
        if (ws.readyState === WebSocket.CONNECTING) ws.terminate()
        tunnel.abort()
      },
      (managed.options.handshakeTimeout ?? WS_DEFAULT_HANDSHAKE_TIMEOUT_MS) + 1000,
    )
    ws.once('close', () => clearTimeout(guard))
  }
  attachLive(managed)
  // A failed attempt surfaces as 'close' (handled above); its 'error' is not
  // a new error state for the renderer — the reconnecting row says it all.
  ws.on('error', () => {})
  ws.on('open', () => {
    if (managed.ws !== ws) return
    managed.attempts = 0
    managed.connectedAt = Date.now()
    sendEventToRenderer(managed.windowId, {
      connectionId: managed.connectionId,
      type: 'open',
      reconnected: true,
      timestamp: Date.now(),
    })
  })
}

export function connect(options: WsConnectOptions, windowId: number): Promise<WsConnectionInfo> {
  return new Promise((resolve, reject) => {
    const connectionId = randomUUID()
    const timeoutMs = options.handshakeTimeout ?? WS_DEFAULT_HANDSHAKE_TIMEOUT_MS
    const tunnel = options.proxy
      ? new ProxyTunnel(options.proxy, { rejectUnauthorized: options.rejectUnauthorized })
      : null
    const ctx = { protocol: 'websocket' as const, url: options.url }

    let ws: WebSocket

    try {
      ws = newSocket(options, tunnel)
    } catch (err) {
      reject(toConnectionError(err, { protocol: 'websocket', url: options.url }))
      return
    }

    // Register against the renderer-supplied pendingId so `cancelConnect`
    // can terminate a long handshake before 'open' fires.
    if (options.pendingId) {
      pendingConnects.set(options.pendingId, { ws, tunnel })
    }

    const managed: ManagedConnection = {
      ws,
      connectionId,
      url: options.url,
      connectedAt: Date.now(),
      windowId,
      options,
      userClosed: false,
      attempts: 0,
      tunnel,
    }

    // Our own timer next to `ws`'s `handshakeTimeout` so the message names
    // the configured value.
    const timeout = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) {
        const failureCtx = tunnel?.errorContext(ctx) ?? ctx
        ws.terminate()
        tunnel?.abort()
        connections.delete(connectionId)
        reject(
          connectTimeoutError(
            `WebSocket connection timeout (${Math.round(timeoutMs / 100) / 10}s)`,
            failureCtx,
          ),
        )
      }
    }, timeoutMs)

    ws.on('open', () => {
      clearTimeout(timeout)
      if (options.pendingId) pendingConnects.delete(options.pendingId)
      managed.connectedAt = Date.now()
      connections.set(connectionId, managed)

      sendEventToRenderer(windowId, {
        connectionId,
        type: 'open',
        timestamp: Date.now(),
      })

      resolve({
        connectionId,
        url: options.url,
        readyState: ws.readyState,
        connectedAt: managed.connectedAt,
      })
    })

    attachLive(managed)

    ws.on('error', (err: Error) => {
      clearTimeout(timeout)
      if (options.pendingId) pendingConnects.delete(options.pendingId)

      // One classification (issue #253) for the event and the rejection:
      // the renderer re-renders `errorInfo` in the active locale.
      const failure = toConnectionError(err, tunnel?.errorContext(ctx) ?? ctx)
      sendEventToRenderer(windowId, {
        connectionId,
        type: 'error',
        data: failure.message,
        errorInfo: failure.info,
        timestamp: Date.now(),
      })

      // If we haven't connected yet, reject with the same classified error.
      if (!connections.has(connectionId)) {
        reject(failure)
      }
    })
  })
}

/**
 * Abort an in-flight `connect()` whose handshake hasn't completed. Returns
 * true when a pending connection was found and terminated, false otherwise
 * (already open, already failed, or unknown id).
 */
export function cancelConnect(pendingId: string): boolean {
  const pending = pendingConnects.get(pendingId)
  if (!pending) return false
  pendingConnects.delete(pendingId)
  try {
    pending.ws.terminate()
  } catch {
    // Best-effort — the socket may already be torn down.
  }
  pending.tunnel?.abort()
  return true
}

export function disconnect(connectionId: string): boolean {
  const managed = connections.get(connectionId)
  if (!managed) {
    return false
  }

  managed.userClosed = true
  if (managed.retryTimer) clearTimeout(managed.retryTimer)
  try {
    managed.ws.close(1000, 'Client disconnected')
  } catch {
    managed.ws.terminate()
  }
  managed.tunnel?.abort()

  connections.delete(connectionId)
  return true
}

/**
 * Send one frame. `binary` (issue #282): the content is base64 / hex text,
 * decoded here into a binary frame — never sent as the text itself.
 */
export function sendMessage(
  connectionId: string,
  message: string,
  opts: { binary?: 'base64' | 'hex' } = {},
): boolean {
  const managed = connections.get(connectionId)
  if (!managed) {
    throw new Error(`No active connection with id: ${connectionId}`)
  }

  if (managed.ws.readyState !== WebSocket.OPEN) {
    throw new Error(`WebSocket is not open (state: ${managed.ws.readyState})`)
  }

  if (opts.binary) {
    const res = decodeBinary(message, opts.binary)
    if (!res.ok) throw new Error(res.error)
    managed.ws.send(Buffer.from(res.bytes), { binary: true })
    return true
  }
  managed.ws.send(message)
  return true
}

export function getConnectionInfo(connectionId: string): WsConnectionInfo | null {
  const managed = connections.get(connectionId)
  if (!managed) return null

  return {
    connectionId: managed.connectionId,
    url: managed.url,
    readyState: managed.ws.readyState,
    connectedAt: managed.connectedAt,
  }
}

export function getActiveConnections(): WsConnectionInfo[] {
  const result: WsConnectionInfo[] = []
  for (const managed of connections.values()) {
    result.push({
      connectionId: managed.connectionId,
      url: managed.url,
      readyState: managed.ws.readyState,
      connectedAt: managed.connectedAt,
    })
  }
  return result
}

/**
 * Clean up all connections (called on app quit)
 */
export function disconnectAll(): void {
  for (const [id] of connections) {
    disconnect(id)
  }
}
