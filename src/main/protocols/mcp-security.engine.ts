/**
 * MCP Security Scan (issue #142) — first slice: an offline, A–F graded scan
 * of ONE MCP server (Streamable HTTP or legacy HTTP+SSE) the user is
 * authorized to test. Inspired by mcpplaygroundonline.com's scanner.
 *
 * Phases (the shared loop, `lib/security-scan/run-scan.ts`):
 *   1. foundation (sequential) — the unauthenticated probe, the
 *      authenticated session (the tab's headers + OAuth token), and the
 *      advertised inventory (tools/list ×2, prompts, resources). On
 *      Streamable HTTP both handshakes try `server/discover` first: a
 *      2026-07-28 descriptor makes the scan "modern" (stateless requests with
 *      the `_meta` envelope + `Mcp-Method` headers), anything else falls back
 *      to the 2025 `initialize` (issue #152);
 *   2. every check except rate limiting, at most 5 at a time (and at most 5
 *      HTTP requests in flight — `McpScanHttp`), each request with a hard
 *      timeout (15 s default);
 *   3. the opt-in rate-limit probe (`exclusive`), alone.
 * The session is closed (DELETE) at the end. A cancelled scan reports the
 * unrun checks as `skipped` with `truncated` / `cancelled` set.
 *
 * Secrets discipline: credential headers are redacted by name in every piece
 * of evidence, and every credential VALUE seen on the wire (the user's
 * Authorization / X-API-Key, the OAuth bearer injected by
 * `createMcpOAuthFetch`) is scrubbed from each finding and the report before
 * they leave this module.
 *
 * The 2026-07-28 checks (`server/discover`, `Mcp-Method` validation, cache
 * hints / scope, `requestState` tampering, the legacy fallback) live in
 * `mcp-security/checks-modern.ts` and are `skipped` on a 2025-era session.
 * Out of scope: LLM-assisted analysis.
 *
 * Electron-free (like `mcp.engine.ts`); every dependency is injectable.
 */

import { randomUUID } from 'node:crypto'
import { scrub } from './mcp-oauth.engine'
import {
  inspectTls as defaultInspectTls,
  type TlsInspectOptions,
  type TlsInspectResult,
} from './tls-inspect.engine'
import {
  collectInventory,
  openSession,
  probeUnauthenticated,
  serverInfoFromResult,
  type CheckDef,
  type ScanContext,
} from './mcp-security/context'
import { isLoopbackHost } from '../lib/security-scan/checks'
import { TRANSPORT_AUTH_CHECKS } from './mcp-security/checks-transport-auth'
import { CORS_CHECKS, HEADER_CHECKS, PROTOCOL_CHECKS } from './mcp-security/checks-protocol'
import { DISCLOSURE_CHECKS, INJECTION_CHECKS, rateLimitChecks } from './mcp-security/checks-content'
import {
  MODERN_AUTH_CHECKS,
  MODERN_DISCLOSURE_CHECKS,
  MODERN_PROTOCOL_CHECKS,
} from './mcp-security/checks-modern'
import {
  DEFAULT_SCAN_TIMEOUT_MS,
  SCAN_CONCURRENCY,
  runScanChecks,
} from '../lib/security-scan/run-scan'
import { withoutCredentials } from '../lib/security-scan/evidence'
import type { FetchLike } from '../lib/security-scan/scan-http'
import { isCredentialHeaderName } from '../lib/credential-headers'
import { McpScanHttp } from './mcp-security/wire'
import { applyMcpAuth, type McpAuthOptions } from './mcp-auth'
import type {
  McpSecurityCategoryId,
  McpSecurityFinding,
  McpSecurityProgress,
  McpSecurityReport,
  McpSecurityScanOptions,
  McpSecurityServerInfo,
  McpSecurityTransport,
} from '../../shared/security-scan/mcp-types'

export * from '../../shared/security-scan/mcp-types'
export { redactReport } from '../lib/security-scan/redact'
export { buildMcpSecurityHtmlReport, DISCLAIMER } from './mcp-security/report-html'
export {
  SEVERITY_WEIGHT,
  STATUS_FACTOR,
  GRADE_THRESHOLDS,
  gradeOf,
  scoreOf,
} from '../lib/security-scan/grading'

/**
 * Custom header rows that are protocol plumbing, not credentials — exempt
 * from the value scrub (scrubbing `application/json` would blank every body
 * preview and Content-Type in the report).
 */
const STRUCTURAL_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'connection',
  'content-type',
  'host',
  'mcp-protocol-version',
  'origin',
  'pragma',
  'referer',
  'user-agent',
])

export const CATEGORY_TITLES: Readonly<Record<McpSecurityCategoryId, string>> = {
  transport: 'Transport security',
  auth: 'Authentication & authorization',
  protocol: 'Protocol conformance',
  injection: 'Prompt injection & tool poisoning',
  disclosure: 'Information disclosure',
  cors: 'CORS',
  headers: 'Security headers',
  ratelimit: 'Rate limiting',
}

const CATEGORY_ORDER = Object.keys(CATEGORY_TITLES) as McpSecurityCategoryId[]

export interface McpSecurityScanInput {
  url: string
  transport: McpSecurityTransport
  /** The tab's headers — sent on authenticated requests; credentials stripped for the probes. */
  headers?: Record<string, string>
  /**
   * The tab's Authorization tab (MCP Auth), `{{var}}`-resolved — applied to
   * the authenticated requests exactly as Connect applies it (custom headers
   * win); never sent on the unauthenticated probes; its values are scrubbed.
   */
  auth?: McpAuthOptions
  /** OAuth 2.1 session (issue #141) whose token authenticates the scan's session. */
  oauthSessionId?: string
  options: McpSecurityScanOptions
  onFinding?: (finding: McpSecurityFinding) => void
  onProgress?: (progress: McpSecurityProgress) => void
  signal?: AbortSignal
  /** Report id (the IPC handler's scanId); random when absent. */
  scanId?: string
  /** The IPC handler sets `fetch` and `inspectTls`: the project's certificates and TLS settings. */
  deps?: {
    fetch?: FetchLike
    inspectTls?: (opts: TlsInspectOptions) => Promise<TlsInspectResult>
    now?: () => number
  }
}

/** Every check this scan runs, in report order. */
export function checksFor(options: McpSecurityScanOptions): CheckDef[] {
  return [
    ...TRANSPORT_AUTH_CHECKS,
    ...MODERN_AUTH_CHECKS,
    ...PROTOCOL_CHECKS,
    ...MODERN_PROTOCOL_CHECKS,
    ...INJECTION_CHECKS,
    ...DISCLOSURE_CHECKS,
    ...MODERN_DISCLOSURE_CHECKS,
    ...CORS_CHECKS,
    ...HEADER_CHECKS,
    ...rateLimitChecks(options.rateLimitProbe),
  ]
}

function parseTarget(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error(`Invalid MCP server URL: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The security scan applies to http(s) MCP servers only')
  }
  url.hash = ''
  return url
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function serverInfoOf(session: ScanContext['session']): McpSecurityServerInfo | undefined {
  const result = session.result
  if (!result) return undefined
  const info = serverInfoFromResult(result) ?? {}
  const protocolVersion =
    typeof result.protocolVersion === 'string'
      ? result.protocolVersion
      : (session.session?.protocolVersion ?? '')
  return {
    name: typeof info.name === 'string' ? info.name : '',
    version: typeof info.version === 'string' ? info.version : '',
    protocolVersion,
    capabilities: isRecord(result.capabilities)
      ? (JSON.parse(JSON.stringify(result.capabilities)) as Record<string, unknown>)
      : {},
    ...(session.era ? { era: session.era } : {}),
    ...(session.supportedVersions?.length
      ? { supportedVersions: [...session.supportedVersions] }
      : {}),
  }
}

export async function runMcpSecurityScan(input: McpSecurityScanInput): Promise<McpSecurityReport> {
  const url = parseTarget(input.url)
  const now = input.deps?.now ?? Date.now
  const startedAt = now()
  const signal = input.signal ?? new AbortController().signal
  const userHeaders = { ...(input.headers ?? {}) }
  // Authorization tab, same rule as Connect (`applyMcpAuth`): fills only what
  // the user's rows do not set; an API key in the query moves to `authUrl`.
  const authed = applyMcpAuth(url.href, userHeaders, input.auth)
  const headers = authed.headers
  const authUrl = new URL(authed.url)
  /** Header names the Authorization tab added — whatever they are called. */
  const authHeaderNames = new Set(Object.keys(headers).filter((k) => !(k in userHeaders)))
  const http = new McpScanHttp({
    fetchFn: input.deps?.fetch ?? ((u, init) => fetch(u, init)),
    signal,
    timeoutMs: input.options.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS,
    maxConcurrent: SCAN_CONCURRENCY,
    ...(input.oauthSessionId ? { oauthSessionId: input.oauthSessionId } : {}),
  })
  http.noteSecretsOf(headers)
  http.noteUrlSecrets(url.href)
  // Every custom header row the user typed is scrubbed by value, whatever it
  // is called — a gateway key under a name no rule knows must not reach the
  // evidence, the streamed findings or the exported report.
  for (const [name, value] of Object.entries(userHeaders)) {
    if (!STRUCTURAL_HEADERS.has(name.toLowerCase())) http.noteSecret(value)
  }
  // The name rules above miss an API key called e.g. `X-Gw` — note every value
  // the Authorization tab supplied, in the forms it can take on the wire.
  for (const name of authHeaderNames) http.noteSecret(headers[name])
  if (authUrl.href !== url.href && input.auth?.apiKey) {
    const value = input.auth.apiKey.value
    http.noteSecret(value)
    http.noteSecret(new URLSearchParams({ v: value }).toString().slice(2))
  }
  const anonHeaders = withoutCredentials(headers)
  for (const name of authHeaderNames) delete anonHeaders[name]

  const ctx: ScanContext = {
    url,
    transport: input.transport,
    loopback: isLoopbackHost(url.hostname),
    authUrl,
    headers,
    anonHeaders,
    http,
    toolInvocationProbe: input.options.toolInvocationProbe === true,
    authenticated:
      authHeaderNames.size > 0 ||
      authUrl.href !== url.href ||
      !!input.oauthSessionId ||
      Object.keys(headers).some(isCredentialHeaderName),
    inspectTls: input.deps?.inspectTls ?? defaultInspectTls,
    session: { ok: false, reason: 'network', error: 'not started' },
    memo: new Map(),
  }

  const result = await runScanChecks({
    checks: checksFor(input.options),
    ctx,
    signal,
    secrets: http.secrets,
    categoryOrder: CATEGORY_ORDER,
    categoryTitles: CATEGORY_TITLES,
    concurrency: SCAN_CONCURRENCY,
    foundation: async () => {
      if (!signal.aborted) ctx.unauth = await probeUnauthenticated(ctx)
      if (!signal.aborted) ctx.session = await openSession(ctx)
      if (!signal.aborted && ctx.session.ok) ctx.inventory = await collectInventory(ctx)
      if (
        !signal.aborted &&
        ctx.unauth?.http.status === undefined &&
        ctx.session.init?.http.status === undefined
      ) {
        return `Could not reach ${url.href}: ${ctx.unauth?.http.error ?? ctx.session.error ?? 'no response'}`
      }
      return undefined
    },
    cleanup: async () => {
      await ctx.session.session?.close()
    },
    ...(input.onFinding ? { onFinding: input.onFinding } : {}),
    ...(input.onProgress ? { onProgress: input.onProgress } : {}),
  })

  const serverInfo = serverInfoOf(ctx.session)
  const report: McpSecurityReport = {
    id: input.scanId ?? `mcp-scan-${randomUUID()}`,
    startedAt,
    finishedAt: now(),
    target: {
      url: url.href,
      transport: input.transport,
      host: url.host,
      scheme: url.protocol.replace(/:$/, ''),
    },
    grade: result.grade,
    score: result.score,
    categories: result.categories,
    summary: result.summary,
    ...(serverInfo ? { serverInfo } : {}),
    ...(signal.aborted
      ? { truncated: true, cancelled: true }
      : ctx.inventory?.capped
        ? { truncated: true }
        : {}),
    ...(result.unreachable ? { error: result.unreachable } : {}),
  }
  return scrub(report, http.secrets)
}
