/**
 * MCP Security Scan (issue #142) — `transport.*` and `auth.*` checks. The
 * transport checks are the shared ones (`lib/security-scan/checks-transport.ts`)
 * with MCP's wording, references and `initialize` probe.
 */

import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/sdk/client/auth.js'
import {
  checkResourceAllowed,
  resourceUrlFromServerUrl,
} from '@modelcontextprotocol/sdk/shared/auth-utils.js'
import type { OAuthProtectedResourceMetadata } from '@modelcontextprotocol/sdk/shared/auth.js'
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js'
import { errorMessage } from '../mcp-oauth.engine'
import {
  combine,
  ev,
  info,
  isLoopbackHost,
  isSuccessStatus,
  pass,
  problem,
  skipped,
  type CheckOutcome,
} from '../../lib/security-scan/checks'
import { transportChecks, type TransportProbe } from '../../lib/security-scan/checks-transport'
import type { Exchange, HttpResult } from '../../lib/security-scan/scan-http'
import { memo, serverInfoFromResult, type CheckDef, type ScanContext } from './context'
import { REFS } from './refs'
import { SECURITY_REFS } from '../../lib/security-scan/refs'
import { CLIENT_INFO } from './wire'

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function initializeBody(id: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
  })
}

// ─── transport ──────────────────────────────────────────────

/**
 * The shared `transport.*` checks, MCP flavour. Both probes are the anonymous
 * `initialize` POST of Streamable HTTP; the cross-origin redirect probe on
 * legacy SSE is the event-stream GET (issue #169).
 */
const MCP_TRANSPORT_CHECKS: CheckDef[] = transportChecks<CheckDef['category'], ScanContext>({
  category: 'transport',
  protocol: 'MCP',
  plainHttpExposes: 'access tokens, tool arguments and tool results',
  httpsRecommendation:
    'Serve the MCP endpoint over HTTPS (TLS 1.2 or newer). The MCP authorization spec requires HTTPS for every non-loopback endpoint.',
  refs: {
    https: [REFS.mcpAuthComms, REFS.mcpSecurity],
    tls: [SECURITY_REFS.rfc8446, REFS.mcpAuthComms],
    downgrade: [SECURITY_REFS.rfc6797, REFS.mcpAuthComms],
    crossOriginRedirect: [REFS.mcpSecurity, REFS.mcpTransports],
  },
  probe: (ctx, check): TransportProbe => {
    if (check === 'crossOriginRedirect' && ctx.transport === 'sse') {
      return { method: 'GET', headers: { Accept: 'text/event-stream' } }
    }
    return {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: initializeBody(check === 'downgrade' ? 'tz-scan-downgrade' : 'tz-scan-redirect'),
    }
  },
  plainHttpServes: {
    operation: 'initialize',
    matches: (http) => isRecord(http.json) && isRecord(http.json.result),
  },
})

// ─── auth ───────────────────────────────────────────────────

const unauthInitialize: CheckDef = {
  id: 'auth.unauth_initialize',
  category: 'auth',
  title: 'Unauthenticated access',
  refs: [REFS.mcpAuth, REFS.mcpSecurity],
  run: (ctx) => {
    const u = ctx.unauth
    if (!u || u.http.status === undefined) {
      return skipped(`No response to the unauthenticated probe (${u?.http.error ?? 'not run'}).`)
    }
    const status = u.http.status
    const evidence = ev(u.http)
    // The probe is `server/discover` on Streamable HTTP, `initialize` when that is not 2026-07-28.
    const handshake = u.era === 'modern' ? 'server/discover' : 'initialize'
    if (status === 401 || status === 403) {
      return pass(`An unauthenticated handshake is rejected with HTTP ${status}.`, evidence)
    }
    if (isSuccessStatus(status)) {
      const serverInfo = serverInfoFromResult(u.result)
      const name = typeof serverInfo?.name === 'string' ? serverInfo.name : ''
      if (!u.result) {
        return info(
          `HTTP ${status} without credentials, but no JSON-RPC initialize result.`,
          evidence,
        )
      }
      if (ctx.loopback) {
        return info(
          `The server completes ${handshake} without credentials${name ? ` (serverInfo.name "${name}")` : ''} — normal for a local development server on a loopback address.`,
          evidence,
        )
      }
      return problem(
        'warn',
        'medium',
        `The server completed ${handshake} without any credentials${name ? ` (serverInfo.name "${name}")` : ''}: anyone who can reach it can list and call its tools.`,
        'Require OAuth 2.1 bearer tokens (MCP authorization spec) or put the endpoint behind an authenticating gateway — unless it is intentionally public and its tools are harmless.',
        evidence,
      )
    }
    return info(`An unauthenticated initialize got an unexpected HTTP ${status}.`, evidence)
  },
}

const wwwAuthenticate: CheckDef = {
  id: 'auth.www_authenticate',
  category: 'auth',
  title: 'WWW-Authenticate challenge',
  refs: [SECURITY_REFS.rfc9728Header, SECURITY_REFS.rfc6750Challenge, REFS.mcpAuth],
  run: (ctx) => {
    const u = ctx.unauth
    if (!u || u.http.status === undefined)
      return skipped('No response to the unauthenticated probe.')
    if (u.http.status !== 401) {
      return skipped(
        `Not applicable — the unauthenticated probe got HTTP ${u.http.status}, not 401.`,
      )
    }
    const header = u.http.headers.get('www-authenticate')
    const evidence = ev(u.http)
    const recommendation =
      'Answer 401 with `WWW-Authenticate: Bearer resource_metadata="<RFC 9728 metadata URL>"` so MCP clients can discover the authorization server.'
    if (!header) {
      return problem(
        'fail',
        'medium',
        'The 401 carries no WWW-Authenticate header, so clients cannot discover how to authorize.',
        recommendation,
        evidence,
      )
    }
    if (!/(^|,)\s*Bearer\b/i.test(header)) {
      return problem(
        'fail',
        'medium',
        `The challenge is not a Bearer challenge: "${header}".`,
        recommendation,
        evidence,
      )
    }
    if (!/\bresource_metadata\s*=/i.test(header)) {
      return problem(
        'warn',
        'medium',
        'Bearer challenge without `resource_metadata` — clients must fall back to /.well-known discovery.',
        recommendation,
        evidence,
      )
    }
    return pass(`401 with a Bearer challenge naming the resource metadata: ${header}`, evidence)
  },
}

interface PrmResult {
  state: 'na' | 'ok' | 'error'
  doc?: OAuthProtectedResourceMetadata
  error?: string
  attempts: Exchange[]
}

function discoverPrm(ctx: ScanContext): Promise<PrmResult> {
  return memo(ctx, 'prm', async (): Promise<PrmResult> => {
    const status = ctx.unauth?.http.status
    if (status !== 401 && status !== 403) return { state: 'na', attempts: [] }
    const header = ctx.unauth?.http.headers.get('www-authenticate') ?? ''
    const m = /resource_metadata\s*=\s*(?:"([^"]+)"|([^\s,]+))/i.exec(header)
    let advertised: URL | undefined
    try {
      if (m) advertised = new URL(m[1] ?? m[2], ctx.url)
    } catch {
      advertised = undefined
    }
    const attempts: Exchange[] = []
    try {
      const doc = await discoverOAuthProtectedResourceMetadata(
        ctx.url,
        advertised ? { resourceMetadataUrl: advertised } : {},
        ctx.http.fetchLike(attempts),
      )
      return { state: 'ok', doc, attempts }
    } catch (err) {
      return { state: 'error', error: errorMessage(err), attempts }
    }
  })
}

function attemptEvidence(attempts: Exchange[]): CheckOutcome['evidence'] {
  const last = attempts[attempts.length - 1]
  const matches = attempts.map(
    (a) =>
      `${a.request?.method ?? 'GET'} ${a.request?.url ?? ''} → ${a.response ? `HTTP ${a.response.status}` : (a.error ?? 'error')}`,
  )
  return { ...(last ?? {}), ...(matches.length ? { matches } : {}) }
}

/** RFC 8707 canonical URI: no fragment, no trailing slash (except the root). */
function canonicalResource(serverUrl: URL): URL {
  const url = resourceUrlFromServerUrl(serverUrl)
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '')
  return url
}

const prmReachable: CheckDef = {
  id: 'auth.prm_reachable',
  category: 'auth',
  title: 'Protected Resource Metadata (RFC 9728)',
  refs: [SECURITY_REFS.rfc9728, REFS.mcpAuth],
  run: async (ctx) => {
    const prm = await discoverPrm(ctx)
    if (prm.state === 'na') {
      return skipped('Not applicable — the server did not ask for authorization (no 401).')
    }
    const evidence = attemptEvidence(prm.attempts)
    if (prm.state === 'error' || !prm.doc) {
      return problem(
        'fail',
        'medium',
        `The Protected Resource Metadata document could not be fetched: ${prm.error ?? 'unknown error'}.`,
        'Publish an RFC 9728 document (at the URL named by `resource_metadata`, or /.well-known/oauth-protected-resource) listing `resource` and `authorization_servers`.',
        evidence,
      )
    }
    const canonical = canonicalResource(ctx.url)
    const problems: Parameters<typeof combine>[0] = []
    if (
      !checkResourceAllowed({ requestedResource: canonical, configuredResource: prm.doc.resource })
    ) {
      problems.push({
        status: 'fail',
        severity: 'medium',
        text: `\`resource\` "${prm.doc.resource}" does not match the server URL ${canonical.href} (RFC 9728 §3.3).`,
      })
    }
    const servers = prm.doc.authorization_servers ?? []
    if (servers.length === 0) {
      problems.push({
        status: 'warn',
        severity: 'medium',
        text: 'The document lists no `authorization_servers`, so clients cannot find where to obtain a token.',
      })
    }
    return combine(
      problems,
      `resource=${prm.doc.resource}; authorization_servers=[${servers.join(', ')}].`,
      'Make `resource` the canonical server URL and list at least one authorization server.',
      evidence,
    )
  },
}

const asMetadata: CheckDef = {
  id: 'auth.as_metadata',
  category: 'auth',
  title: 'Authorization server metadata (RFC 8414)',
  refs: [SECURITY_REFS.rfc8414, SECURITY_REFS.rfc7636, REFS.mcpAuth],
  run: async (ctx) => {
    const prm = await discoverPrm(ctx)
    if (prm.state !== 'ok' || !prm.doc) {
      return skipped('Not applicable — no Protected Resource Metadata to follow.')
    }
    const as = prm.doc.authorization_servers?.[0]
    if (!as) return skipped('The Protected Resource Metadata names no authorization server.')
    const attempts: Exchange[] = []
    let meta: Awaited<ReturnType<typeof discoverAuthorizationServerMetadata>>
    try {
      meta = await discoverAuthorizationServerMetadata(as, {
        fetchFn: ctx.http.fetchLike(attempts),
      })
    } catch (err) {
      return problem(
        'fail',
        'medium',
        `Authorization server metadata for ${as} could not be read: ${errorMessage(err)}.`,
        'Publish RFC 8414 (/.well-known/oauth-authorization-server) or OpenID Connect discovery metadata.',
        attemptEvidence(attempts),
      )
    }
    const evidence = attemptEvidence(attempts)
    if (!meta) {
      return problem(
        'fail',
        'medium',
        `No RFC 8414 / OIDC discovery document for ${as}.`,
        'Publish RFC 8414 (/.well-known/oauth-authorization-server) or OpenID Connect discovery metadata.',
        evidence,
      )
    }
    const problems: Parameters<typeof combine>[0] = []
    const methods = meta.code_challenge_methods_supported
    if (!methods || !methods.includes('S256')) {
      problems.push({
        status: 'fail',
        severity: 'high',
        text: methods
          ? `code_challenge_methods_supported=[${methods.join(', ')}] lacks S256.`
          : 'code_challenge_methods_supported is absent — MCP clients must refuse to proceed without advertised PKCE S256.',
      })
    }
    // Endpoints that pass only because they are plain-HTTP loopback URLs —
    // the pass text must say so instead of claiming HTTPS.
    const loopbackHttp: string[] = []
    for (const [key, value] of [
      ['authorization_endpoint', meta.authorization_endpoint],
      ['token_endpoint', meta.token_endpoint],
    ] as const) {
      try {
        const u = new URL(value)
        if (u.protocol !== 'https:' && isLoopbackHost(u.hostname)) {
          loopbackHttp.push(key)
        } else if (u.protocol !== 'https:') {
          problems.push({ status: 'fail', severity: 'high', text: `${key} ${value} is not HTTPS.` })
        }
      } catch {
        problems.push({
          status: 'fail',
          severity: 'medium',
          text: `${key} "${value}" is not a URL.`,
        })
      }
    }
    if (meta.issuer.replace(/\/+$/, '') !== as.replace(/\/+$/, '')) {
      problems.push({
        status: 'warn',
        severity: 'low',
        text: `issuer ${meta.issuer} differs from the authorization server URL ${as} (RFC 8414 §3.3).`,
      })
    }
    const endpoints =
      loopbackHttp.length === 0
        ? 'authorization_endpoint and token_endpoint are HTTPS'
        : loopbackHttp.length === 2
          ? 'authorization_endpoint and token_endpoint are plain-HTTP loopback URLs (allowed for local development)'
          : `${loopbackHttp[0]} is a plain-HTTP loopback URL (allowed for local development), the other endpoint is HTTPS`
    return combine(
      problems,
      `issuer=${meta.issuer}; PKCE S256 advertised; ${endpoints}.`,
      'Advertise `code_challenge_methods_supported: ["S256"]` and serve every endpoint over HTTPS.',
      evidence,
    )
  },
}

const tokenInQuery: CheckDef = {
  id: 'auth.token_in_query',
  category: 'auth',
  title: 'Access token in the query string',
  refs: [SECURITY_REFS.rfc6750Query, REFS.mcpAuthTokens],
  run: async (ctx) => {
    const status = ctx.unauth?.http.status
    if (status === undefined) return skipped('No response to the unauthenticated probe.')
    if (status !== 401 && status !== 403) {
      return skipped('Not applicable — the server does not require authorization.')
    }
    const url = new URL(ctx.url.href)
    url.searchParams.set('access_token', 'testnizer-scan-dummy-token')
    let http: HttpResult
    if (ctx.transport === 'sse') {
      http = await ctx.http.send(
        url.href,
        { method: 'GET', headers: { ...ctx.anonHeaders, Accept: 'text/event-stream' } },
        { auth: false, discardBody: true },
      )
    } else {
      http = await ctx.http.send(
        url.href,
        {
          method: 'POST',
          headers: {
            ...ctx.anonHeaders,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: initializeBody('tz-scan-query-token'),
        },
        { auth: false, wantId: 'tz-scan-query-token' },
      )
    }
    const evidence = ev(http)
    if (http.status === undefined) return skipped(`No response (${http.error ?? 'unknown error'}).`)
    const recommendation =
      'Accept access tokens only in the Authorization header (RFC 6750 §2.1); MCP servers must not accept tokens in the URI query string.'
    if (isSuccessStatus(http.status)) {
      return problem(
        'fail',
        'high',
        `A request with ?access_token=<dummy> and no Authorization header was accepted (HTTP ${http.status}) — the server authenticates query-string tokens without validating them, or skips authentication when the parameter is present.`,
        recommendation,
        evidence,
      )
    }
    const challenge = http.headers.get('www-authenticate') ?? ''
    if (/error\s*=\s*"?invalid_token/i.test(challenge)) {
      return problem(
        'warn',
        'medium',
        'The dummy query-string token was rejected as invalid_token — the server reads access tokens from the query string, where they end up in logs and browser history.',
        recommendation,
        evidence,
      )
    }
    return pass(`A query-string token is ignored (HTTP ${http.status}).`, evidence)
  },
}

export const TRANSPORT_AUTH_CHECKS: CheckDef[] = [
  ...MCP_TRANSPORT_CHECKS,
  unauthInitialize,
  wwwAuthenticate,
  prmReachable,
  asMetadata,
  tokenInQuery,
]
