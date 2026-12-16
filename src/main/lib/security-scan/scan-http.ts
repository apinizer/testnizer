/**
 * Security scan — the recorded HTTP fetch every protocol's scan sends through
 * (issue #142 for MCP, made protocol-neutral for issue #231).
 *
 * `ScanHttp` records each exchange as evidence (credential headers redacted
 * by name — the OAuth debugger's policy — and their values collected for the
 * value scrub of everything that leaves the scan), puts a hard per-request
 * timeout and the scan's cancel signal on every request, and holds at most
 * `maxConcurrent` requests in flight. Redirects follow the MCP client
 * engine's rule (`fetchFollowingRedirects`, issues #154 / #169): a scan's
 * requests carry the user's headers, and native fetch would replay a gateway
 * key (`X-API-Key`, …) to whatever origin a redirect names. A caller asking
 * for `redirect: 'manual'` still gets the raw 3xx.
 *
 * What a protocol adds stays with the protocol: `authFetch` wraps the
 * authenticated requests (MCP: the OAuth session's bearer), `streamMessage`
 * says which event-stream message a request waits for (MCP: its JSON-RPC
 * response), and its sessions are built on top (MCP: `mcp-security/wire.ts`).
 */

import { isCredentialHeaderName } from '../credential-headers'
import { fetchFollowingRedirects } from '../../protocols/mcp.engine'
import {
  anySignal,
  errorMessage,
  redactBodyText,
  redactHeaders,
} from '../../protocols/mcp-oauth.engine'
import { SECRET_QUERY, bodyPreview, redactUrl } from './evidence'
import type { SecurityEvidence } from '../../../shared/security-scan/types'

/** A `fetch` a scan wraps and tests inject (structurally the MCP SDKs' `FetchLike`). */
export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>

/** Budget of a clean-up request (`detached`), which outlives Cancel. */
const CLEANUP_TIMEOUT_MS = 5_000
/** Raw event-stream text kept for a preview while looking for the awaited message. */
const SSE_KEEP_CHARS = 64 * 1024

export type Exchange = SecurityEvidence

export interface HttpResult {
  /** Undefined when no HTTP response arrived (network error / timeout). */
  status?: number
  /** Raw response headers (empty on a network error). */
  headers: Headers
  /** Body text — for an event stream, the raw SSE text read. */
  text: string
  /** Parsed JSON body, or the event-stream message the request waited for. */
  json?: unknown
  exchange: Exchange
  error?: string
}

// ─── SSE parsing ────────────────────────────────────────────

export interface SseEvent {
  event: string
  data: string
}

/** Split complete `\n\n`-terminated SSE events off `buffer`; the incomplete tail is `rest`. */
export function parseSseEvents(buffer: string): { events: SseEvent[]; rest: string } {
  const normalized = buffer.replace(/\r\n?/g, '\n')
  const blocks = normalized.split('\n\n')
  const rest = blocks.pop() ?? ''
  const events: SseEvent[] = []
  for (const block of blocks) {
    let event = 'message'
    const data: string[] = []
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue
      const idx = line.indexOf(':')
      const field = idx === -1 ? line : line.slice(0, idx)
      const value = idx === -1 ? '' : line.slice(idx + 1).replace(/^ /, '')
      if (field === 'event') event = value
      else if (field === 'data') data.push(value)
    }
    if (data.length > 0) events.push({ event, data: data.join('\n') })
  }
  return { events, rest }
}

/** Lenient JSON: the parsed value, or undefined for empty / unparsable text. */
export function tryJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return undefined
  }
}

// ─── ScanHttp ───────────────────────────────────────────────

export interface SendOptions {
  /** Authenticated: `authFetch` wraps the recorder (user headers are the caller's). */
  auth: boolean
  /** Status and headers only — the body is cancelled unread (e.g. a GET event stream). */
  discardBody?: boolean
  /**
   * Clean-up request (e.g. a session DELETE): runs even after Cancel, on its
   * own short timeout instead of the scan's cancel signal.
   */
  detached?: boolean
}

export interface ScanHttpOptions<S extends SendOptions = SendOptions> {
  fetchFn: FetchLike
  signal: AbortSignal
  timeoutMs: number
  maxConcurrent: number
  /**
   * Wraps the recording fetch of an authenticated request (MCP: the OAuth
   * bearer). It sits outside the recorder, so whatever it adds is recorded
   * redacted and its credential values are scrubbed.
   */
  authFetch?: (recorder: FetchLike) => FetchLike
  /**
   * The event-stream message a request waits for: reading stops at the first
   * `data:` (parsed as JSON) this accepts, and it becomes `HttpResult.json`.
   * Default: the first JSON message.
   */
  streamMessage?: (message: unknown, opts: S) => boolean
}

interface RecordedCall {
  exchange: Exchange
  res?: Response
}

export class ScanHttp<S extends SendOptions = SendOptions> {
  /** Every exchange the scan made, oldest first (redacted). */
  readonly exchanges: Exchange[] = []
  /** Credential values seen on the wire — scrubbed from everything the scan emits. */
  readonly secrets = new Set<string>()
  requestCount = 0
  private active = 0
  private readonly waiting: Array<() => void> = []
  /** `opts.fetchFn` behind the redirect follower (see the file comment). */
  private readonly fetchFn: FetchLike

  constructor(private readonly opts: ScanHttpOptions<S>) {
    this.fetchFn = fetchFollowingRedirects(opts.fetchFn)
  }

  get signal(): AbortSignal {
    return this.opts.signal
  }

  get timeoutMs(): number {
    return this.opts.timeoutMs
  }

  noteSecretsOf(headers: Record<string, string>): void {
    for (const [name, value] of Object.entries(headers)) {
      if (isCredentialHeaderName(name)) this.noteSecret(value)
    }
  }

  noteUrlSecrets(raw: string): void {
    try {
      new URL(raw).searchParams.forEach((v, k) => {
        if (SECRET_QUERY.test(k)) this.noteSecret(v)
      })
    } catch {
      /* not a URL */
    }
  }

  /** Register one credential value to scrub (a header the name rules miss — MCP Auth's API key). */
  noteSecret(value: string): void {
    const v = value.trim()
    if (!v) return
    this.secrets.add(v)
    const afterScheme = /^\w+\s+(\S.*)$/.exec(v)?.[1]
    if (afterScheme) this.secrets.add(afterScheme.trim())
  }

  private async acquire(): Promise<void> {
    if (this.active < this.opts.maxConcurrent) {
      this.active++
      return
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.active++
  }

  private release(): void {
    this.active--
    this.waiting.shift()?.()
  }

  private recorder(calls: RecordedCall[]): FetchLike {
    return async (url, init) => {
      const headers = new Headers(init?.headers)
      headers.forEach((value, name) => {
        if (isCredentialHeaderName(name)) this.noteSecret(value)
      })
      this.requestCount++
      const call: RecordedCall = {
        exchange: {
          request: {
            method: (init?.method ?? 'GET').toUpperCase(),
            url: redactUrl(String(url)),
            headers: redactHeaders(headers),
          },
        },
      }
      calls.push(call)
      this.exchanges.push(call.exchange)
      try {
        call.res = await this.fetchFn(url, init)
        call.exchange.response = {
          status: call.res.status,
          headers: redactHeaders(call.res.headers),
        }
        return call.res
      } catch (err) {
        call.exchange.error = errorMessage(err)
        throw err
      }
    }
  }

  private fetchFor(auth: boolean, calls: RecordedCall[]): FetchLike {
    const rec = this.recorder(calls)
    return auth && this.opts.authFetch ? this.opts.authFetch(rec) : rec
  }

  private accepts(message: unknown, opts: S): boolean {
    return this.opts.streamMessage ? this.opts.streamMessage(message, opts) : true
  }

  /**
   * A request whose body is read here: JSON (any content type — parsing is
   * lenient on purpose), or an event stream read until the awaited message
   * (`streamMessage`) arrives. One slot of the concurrency limit is held
   * throughout.
   */
  async send(url: string, init: RequestInit, opts: S): Promise<HttpResult> {
    await this.acquire()
    const calls: RecordedCall[] = []
    const signal = opts.detached
      ? AbortSignal.timeout(Math.min(this.opts.timeoutMs, CLEANUP_TIMEOUT_MS))
      : anySignal([this.opts.signal, AbortSignal.timeout(this.opts.timeoutMs)])
    try {
      let res: Response
      try {
        res = await this.fetchFor(opts.auth, calls)(url, { ...init, signal })
      } catch (err) {
        const exchange = calls[calls.length - 1]?.exchange ?? {
          request: { method: init.method ?? 'GET', url: redactUrl(url), headers: {} },
        }
        if (!exchange.error) exchange.error = errorMessage(err)
        return { headers: new Headers(), text: '', exchange, error: exchange.error }
      }
      const exchange = calls[calls.length - 1].exchange
      const contentType = res.headers.get('content-type') ?? ''
      let text = ''
      let json: unknown
      try {
        if (opts.discardBody) {
          await res.body?.cancel().catch(() => {})
          if (exchange.response) exchange.response.bodyPreview = '(body not read)'
          return { status: res.status, headers: res.headers, text, exchange }
        }
        if (contentType.includes('text/event-stream')) {
          ;({ text, json } = await readEventStream(res, (m) => this.accepts(m, opts)))
        } else {
          text = await res.text()
          json = tryJson(text)
        }
      } catch (err) {
        exchange.error = `Response body not read: ${errorMessage(err)}`
      }
      if (exchange.response) {
        const shown =
          contentType.includes('text/event-stream') && json !== undefined
            ? `(event stream) ${JSON.stringify(json)}`
            : text
        const preview = bodyPreview(redactBodyText(shown, 'application/json'))
        if (preview) exchange.response.bodyPreview = preview
      }
      return { status: res.status, headers: res.headers, text, json, exchange }
    } finally {
      this.release()
    }
  }

  /**
   * A recording `FetchLike` for code that does its own fetching (MCP: the
   * SDK's RFC 9728 / 8414 discovery helpers): timeout + cancel signal + one
   * concurrency slot until the headers arrive. Every exchange is appended to
   * `sink` as well, so a check can show its attempts. The body preview is
   * read from a clone (not for an event stream).
   */
  fetchLike(sink: Exchange[]): FetchLike {
    return async (url, init) => {
      await this.acquire()
      const calls: RecordedCall[] = []
      try {
        const signal = anySignal([
          init?.signal,
          this.opts.signal,
          AbortSignal.timeout(this.opts.timeoutMs),
        ])
        try {
          const res = await this.recorder(calls)(url, { ...init, signal })
          const exchange = calls[calls.length - 1].exchange
          const contentType = res.headers.get('content-type') ?? ''
          if (exchange.response && !contentType.includes('text/event-stream')) {
            const text = await res
              .clone()
              .text()
              .catch(() => '')
            const preview = bodyPreview(redactBodyText(text, contentType))
            if (preview) exchange.response.bodyPreview = preview
          }
          return res
        } finally {
          const last = calls[calls.length - 1]
          if (last) sink.push(last.exchange)
        }
      } finally {
        this.release()
      }
    }
  }

  /**
   * Open a long-lived response (an event stream the caller reads). Not counted
   * against the concurrency limit; aborted by `streamSignal` or the scan's
   * cancel signal.
   */
  async openStream(
    url: string,
    init: RequestInit,
    auth: boolean,
    streamSignal: AbortSignal,
  ): Promise<{ res?: Response; exchange: Exchange; error?: string }> {
    const calls: RecordedCall[] = []
    // The connect budget aborts only a fetch still waiting for its headers;
    // once the stream is open the timer is cleared and the stream lives on.
    const connect = new AbortController()
    const timer = setTimeout(
      () => connect.abort(new Error(`No response within ${this.opts.timeoutMs} ms`)),
      this.opts.timeoutMs,
    )
    const signal = anySignal([this.opts.signal, streamSignal, connect.signal])
    try {
      const res = await this.fetchFor(auth, calls)(url, { ...init, signal })
      return { res, exchange: calls[calls.length - 1].exchange }
    } catch (err) {
      const exchange = calls[calls.length - 1]?.exchange ?? {
        request: { method: 'GET', url: redactUrl(url), headers: {} },
      }
      if (!exchange.error) exchange.error = errorMessage(err)
      return { exchange, error: exchange.error }
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * Read an event stream until a `data:` message `accept`s (JSON only — a
 * non-JSON message is never the awaited one), the stream ends, or the
 * request's signal aborts. Keeps at most `SSE_KEEP_CHARS` of raw text.
 */
async function readEventStream(
  res: Response,
  accept: (message: unknown) => boolean,
): Promise<{ text: string; json?: unknown }> {
  if (!res.body) return { text: '' }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let kept = ''
  let found: unknown
  try {
    while (found === undefined) {
      const { value, done } = await reader.read()
      if (done) break
      const chunk = decoder.decode(value, { stream: true })
      if (kept.length < SSE_KEEP_CHARS) kept += chunk
      const parsed = parseSseEvents(buffer + chunk)
      buffer = parsed.rest
      for (const ev of parsed.events) {
        const msg = tryJson(ev.data)
        if (msg !== undefined && accept(msg)) {
          found = msg
          break
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return { text: kept, ...(found !== undefined ? { json: found } : {}) }
}
