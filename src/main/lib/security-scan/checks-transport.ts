/**
 * Security scan — the `transport.*` checks every HTTP-based protocol's scan
 * registers (issue #142 for MCP, shared for issue #231): HTTPS, the TLS
 * version and certificate, the plain-HTTP downgrade, and a cross-origin
 * redirect of the endpoint itself.
 *
 * They read only the target URL, the anonymous header set and the shared
 * fetch (`TransportCheckContext`). A protocol supplies what differs
 * (`TransportCheckSpec`): its name in the findings, its references, its
 * recommendation for plain HTTP and the anonymous probe request. The probes
 * never carry credentials: they are sent with `anonHeaders` and
 * `{ auth: false }`.
 */

import { isIP } from 'node:net'
// The engine's own "same party" rule (issue #154): the scan flags exactly the
// hops on which the client drops credential headers.
import { isSameParty } from '../../protocols/mcp.engine'
import type { TlsInspectOptions, TlsInspectResult } from '../../protocols/tls-inspect.engine'
import {
  combine,
  ev,
  info,
  isSuccessStatus,
  pass,
  problem,
  skipped,
  type ScanCheckDef,
} from './checks'
import type { HttpResult, ScanHttp } from './scan-http'

/** What the transport checks read from a protocol's scan context. */
export interface TransportCheckContext {
  /** The scan target. */
  url: URL
  /** The target is 127.0.0.0/8, ::1, localhost or *.localhost. */
  loopback: boolean
  /** The user's headers minus every credential header — what the probes send. */
  anonHeaders: Record<string, string>
  http: ScanHttp
  inspectTls: (opts: TlsInspectOptions) => Promise<TlsInspectResult>
}

/** An anonymous probe: its headers go on top of `anonHeaders`. */
export interface TransportProbe {
  method: string
  headers?: Record<string, string>
  body?: string
}

export interface TransportCheckSpec<C extends string, Ctx extends TransportCheckContext> {
  /** The category the four checks are filed under. */
  category: C
  /**
   * The protocol's name in the findings — `'MCP'`: "The MCP endpoint …",
   * "the final MCP URL"; `''`: "The endpoint …", "the final URL".
   */
  protocol: string
  /** What crosses the network unencrypted over plain HTTP, e.g. "access tokens, …". */
  plainHttpExposes: string
  /** Recommendation of a failing `transport.https`. */
  httpsRecommendation: string
  refs: Readonly<Record<'https' | 'tls' | 'downgrade' | 'crossOriginRedirect', string[]>>
  /**
   * The anonymous request of `transport.downgrade` (sent to the http:// URL)
   * and `transport.cross_origin_redirect` (sent to the target URL), both
   * with `redirect: 'manual'`.
   */
  probe: (ctx: Ctx, check: 'downgrade' | 'crossOriginRedirect') => TransportProbe
  /**
   * A plain-HTTP 2xx that speaks the protocol is high, not medium — `matches`
   * recognises it, `operation` names what it answered (MCP: an `initialize`
   * result). Absent: every plain-HTTP 2xx is medium.
   */
  plainHttpServes?: { operation: string; matches: (http: HttpResult) => boolean }
}

/** The four `transport.*` checks, in report order: https, tls, downgrade, cross-origin redirect. */
export function transportChecks<C extends string, Ctx extends TransportCheckContext>(
  spec: TransportCheckSpec<C, Ctx>,
): ScanCheckDef<C, Ctx>[] {
  const named = (noun: string): string => (spec.protocol ? `${spec.protocol} ${noun}` : noun)
  const endpoint = named('endpoint')

  const probeInit = (ctx: Ctx, check: 'downgrade' | 'crossOriginRedirect'): RequestInit => {
    const probe = spec.probe(ctx, check)
    return {
      method: probe.method,
      redirect: 'manual',
      headers: { ...ctx.anonHeaders, ...(probe.headers ?? {}) },
      ...(probe.body !== undefined ? { body: probe.body } : {}),
    }
  }

  const https: ScanCheckDef<C, Ctx> = {
    id: 'transport.https',
    category: spec.category,
    title: 'HTTPS',
    refs: spec.refs.https,
    offline: true,
    run: (ctx) => {
      if (ctx.url.protocol === 'https:') return pass('The server is reached over HTTPS.')
      if (ctx.loopback) {
        return info(
          'Plain HTTP on a loopback address — acceptable for local development. Use HTTPS for any server reachable from other machines.',
        )
      }
      return problem(
        'fail',
        'high',
        `The server is reached over plain HTTP: ${spec.plainHttpExposes} cross the network unencrypted.`,
        spec.httpsRecommendation,
      )
    },
  }

  const tls: ScanCheckDef<C, Ctx> = {
    id: 'transport.tls',
    category: spec.category,
    title: 'TLS version and certificate',
    refs: spec.refs.tls,
    run: async (ctx) => {
      if (ctx.url.protocol !== 'https:') {
        return skipped('Not applicable — the server is not reached over HTTPS.')
      }
      const host = ctx.url.hostname.replace(/^\[|\]$/g, '')
      const r = await ctx.inspectTls({
        host,
        port: ctx.url.port ? Number(ctx.url.port) : 443,
        ...(isIP(host) ? {} : { servername: host }),
        timeoutMs: ctx.http.timeoutMs,
      })
      if (!r.ok) {
        return skipped(
          `TLS handshake did not complete: ${r.error}. A server that requires mTLS can be inspected only with a client certificate for its host in Project settings → Certificates.`,
        )
      }
      const leaf = r.chain[0]
      const facts = [
        `protocol ${r.protocol ?? 'unknown'}`,
        r.cipher ? `cipher ${r.cipher.name}` : '',
        leaf ? `subject ${leaf.subjectDN}` : '',
        leaf ? `issuer ${leaf.issuerDN}` : '',
        leaf ? `valid until ${leaf.notAfter} (${r.daysToExpiry} days)` : '',
        `hostname ${r.hostnameValid ? 'matches' : 'does NOT match'}`,
        `chain ${r.authorized ? 'trusted' : `not trusted (${r.authorizationError ?? 'unknown reason'})`}`,
      ].filter(Boolean)
      const problems: Parameters<typeof combine>[0] = []
      if (r.protocol && /^(SSLv|TLSv1(\.1)?$)/.test(r.protocol)) {
        problems.push({ status: 'fail', severity: 'high', text: `${r.protocol} is obsolete.` })
      }
      if (r.expired)
        problems.push({ status: 'fail', severity: 'high', text: 'The certificate has expired.' })
      if (r.notYetValid) {
        problems.push({
          status: 'fail',
          severity: 'high',
          text: 'The certificate is not valid yet.',
        })
      }
      if (!r.hostnameValid) {
        problems.push({
          status: 'fail',
          severity: 'high',
          text: `The certificate does not cover ${host}.`,
        })
      }
      if (!r.authorized && !r.expired && r.hostnameValid) {
        problems.push({
          status: 'fail',
          severity: ctx.loopback ? 'low' : 'medium',
          text: `The chain is not trusted (${r.authorizationError ?? (r.selfSigned ? 'self-signed' : 'unknown')}).`,
        })
      }
      if (!r.expired && r.daysToExpiry <= 14) {
        problems.push({
          status: 'warn',
          severity: 'low',
          text: `The certificate expires in ${r.daysToExpiry} days.`,
        })
      }
      return combine(
        problems,
        `TLS looks good: ${facts.join('; ')}.`,
        'Use TLS 1.2+ with a certificate from a trusted CA that covers the host name, and renew it before it expires.',
        { matches: facts },
      )
    },
  }

  const downgrade: ScanCheckDef<C, Ctx> = {
    id: 'transport.downgrade',
    category: spec.category,
    title: 'Plain-HTTP downgrade',
    refs: spec.refs.downgrade,
    run: async (ctx) => {
      if (ctx.url.protocol !== 'https:') {
        return skipped('Not applicable — the server URL is already plain HTTP.')
      }
      // `https://host:8443` → `http://host:8443` would probe the TLS listener
      // (and always read "refused"); the plain-HTTP port of a custom HTTPS port
      // is unknowable. Default port 443 → probe port 80.
      if (ctx.url.port !== '') {
        return skipped(
          `Not tested — the server uses an explicit HTTPS port (${ctx.url.port}), so the plain-HTTP port cannot be inferred; probing http:// on the same port would only reach the TLS listener.`,
        )
      }
      const plain = new URL(ctx.url.href)
      plain.protocol = 'http:'
      // Never send credentials over plain HTTP: anonymous headers only.
      const http = await ctx.http.send(plain.href, probeInit(ctx, 'downgrade'), { auth: false })
      const status = http.status
      if (status === undefined) {
        return pass(`Plain HTTP is refused (${http.error ?? 'no response'}).`, ev(http))
      }
      if (status >= 300 && status < 400) {
        const location = http.headers.get('location') ?? ''
        if (/^https:\/\//i.test(location)) {
          return pass(`Plain HTTP redirects to HTTPS (${status} → ${location}).`, ev(http))
        }
        return problem(
          'fail',
          'medium',
          `Plain HTTP answers ${status} with Location "${location || '(none)'}" — not a redirect to HTTPS.`,
          'Refuse plain HTTP or redirect it to the HTTPS URL, and send Strict-Transport-Security.',
          ev(http),
        )
      }
      if (isSuccessStatus(status)) {
        const serves = spec.plainHttpServes?.matches(http) === true
        return problem(
          'fail',
          serves ? 'high' : 'medium',
          serves
            ? `The ${endpoint} also answers ${spec.plainHttpServes?.operation} over plain HTTP (${plain.href} → ${status}).`
            : `${plain.href} answers ${status} over plain HTTP instead of refusing or redirecting.`,
          'Refuse plain HTTP or redirect it to HTTPS, and send Strict-Transport-Security so clients never retry over HTTP.',
          ev(http),
        )
      }
      if (status === 401 || status === 403) {
        return problem(
          'warn',
          'medium',
          `The endpoint is served over plain HTTP too and asks for credentials (HTTP ${status}) — a client pointed at http:// would send its token unencrypted.`,
          'Refuse plain HTTP or redirect it to HTTPS.',
          ev(http),
        )
      }
      return pass(`Plain HTTP answers ${status} — the ${endpoint} is not served over it.`, ev(http))
    },
  }

  /**
   * Issue #169: the endpoint itself redirects to another origin. A client
   * that follows it must either replay its credential headers to that origin
   * or drop them (Testnizer drops them since issue #154 — and then fails to
   * authenticate). One anonymous probe with `redirect: 'manual'`; never
   * carries credentials.
   */
  const crossOriginRedirect: ScanCheckDef<C, Ctx> = {
    id: 'transport.cross_origin_redirect',
    category: spec.category,
    title: 'Cross-origin redirect',
    refs: spec.refs.crossOriginRedirect,
    run: async (ctx) => {
      const http = await ctx.http.send(ctx.url.href, probeInit(ctx, 'crossOriginRedirect'), {
        auth: false,
        discardBody: true,
      })
      const status = http.status
      if (status === undefined) {
        return skipped(`The endpoint did not answer: ${http.error ?? 'no response'}.`)
      }
      const location = status >= 300 && status < 400 ? http.headers.get('location') : null
      if (!location)
        return pass(`The ${endpoint} answers without a redirect (HTTP ${status}).`, ev(http))
      let target: URL
      try {
        target = new URL(location, ctx.url)
      } catch {
        return pass(`HTTP ${status} with an unusable Location — no redirect is followed.`, ev(http))
      }
      if (isSameParty(ctx.url, target)) {
        return pass(
          `The ${endpoint} redirects within its own origin (${status} → ${target.pathname}); clients keep their credentials.`,
          ev(http),
        )
      }
      return problem(
        'warn',
        'medium',
        `The ${endpoint} redirects to another origin (${ctx.url.origin} → ${target.origin}, HTTP ${status}). A client following it must either send its credential headers to ${target.origin} or drop them and fail to authenticate.`,
        `Configure clients with the final ${named('URL')} (${target.origin}${target.pathname}), or keep the redirect within ${ctx.url.origin}.`,
        ev(http),
      )
    },
  }

  return [https, tls, downgrade, crossOriginRedirect]
}
