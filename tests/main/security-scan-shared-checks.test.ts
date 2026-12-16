/**
 * Issue #231 preparation (security-scan Phase 1a) — the pieces lifted out of
 * the MCP scan are protocol-neutral:
 *
 *   - the `transport.*` checks (`lib/security-scan/checks-transport.ts`) run
 *     for a made-up API protocol: TLS against local HTTPS servers with the
 *     fixture certificates and the REAL `inspectTls`, the cross-origin
 *     redirect against local `node:http` servers, the downgrade through a
 *     stubbed fetch (it needs the default port 443 / 80); the wording comes
 *     from the protocol's spec, the probes never carry credentials;
 *   - the shared loop + the shared transport checks make a whole non-MCP scan;
 *   - the disclosure heuristics read any server's error text;
 *   - the references are split by owner;
 *   - MCP registers the shared pieces and keeps no copy of them.
 */
import http from 'node:http'
import https from 'node:https'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  transportChecks,
  type TransportCheckContext,
  type TransportCheckSpec,
} from '../../src/main/lib/security-scan/checks-transport'
import { ScanHttp, type FetchLike } from '../../src/main/lib/security-scan/scan-http'
import { runScanChecks } from '../../src/main/lib/security-scan/run-scan'
import { pass, type ScanCheckDef } from '../../src/main/lib/security-scan/checks'
import {
  VERBOSE_ERROR_RULES,
  findVerboseError,
  isVerboseVersion,
} from '../../src/main/lib/security-scan/heuristics'
import { SECURITY_REFS } from '../../src/main/lib/security-scan/refs'
import { REFS as MCP_REFS } from '../../src/main/protocols/mcp-security/refs'
import * as mcpHeuristics from '../../src/main/protocols/mcp-security/heuristics'
import * as mcpWire from '../../src/main/protocols/mcp-security/wire'
import * as mcpEngine from '../../src/main/protocols/mcp-security.engine'
import { inspectTls } from '../../src/main/protocols/tls-inspect.engine'
import { REDACTED } from '../../src/main/lib/credential-headers'

// ─── A made-up API protocol ─────────────────────────────────

type ApiCategory = 'transport' | 'headers'
interface ApiCtx extends TransportCheckContext {
  /** Something only this protocol has — its probes carry it. */
  tag: string
}
type ApiCheck = ScanCheckDef<ApiCategory, ApiCtx>

const API_REFS = {
  https: ['https://api.example.test/docs/https'],
  tls: [SECURITY_REFS.rfc8446],
  downgrade: [SECURITY_REFS.rfc6797],
  crossOriginRedirect: ['https://api.example.test/docs/redirects'],
}

function apiSpec(
  extra: Partial<TransportCheckSpec<ApiCategory, ApiCtx>> = {},
): TransportCheckSpec<ApiCategory, ApiCtx> {
  return {
    category: 'transport',
    protocol: '',
    plainHttpExposes: 'credentials and request and response bodies',
    httpsRecommendation: 'Serve the API over HTTPS only.',
    refs: API_REFS,
    probe: (ctx, check) => ({
      method: check === 'downgrade' ? 'HEAD' : 'GET',
      headers: { Accept: 'application/json', 'X-Probe-Tag': `${ctx.tag}:${check}` },
    }),
    ...extra,
  }
}

const ANON = { 'X-Trace': 'trace-1' }
/** Put on every AUTHENTICATED request — a probe must never carry it. */
const INJECTED = 'Bearer injected-api-token-0123456789'

function fetcher(fetchFn: FetchLike = (url, init) => fetch(url, init)): ScanHttp {
  return new ScanHttp({
    fetchFn,
    signal: new AbortController().signal,
    timeoutMs: 4_000,
    maxConcurrent: 4,
    authFetch: (recorder) => (url, init) => {
      const headers = new Headers(init?.headers)
      headers.set('Authorization', INJECTED)
      return recorder(url, { ...init, headers })
    },
  })
}

function ctxFor(url: string, scanHttp: ScanHttp, loopback?: boolean): ApiCtx {
  const u = new URL(url)
  return {
    url: u,
    loopback: loopback ?? ['127.0.0.1', 'localhost'].includes(u.hostname),
    anonHeaders: { ...ANON },
    http: scanHttp,
    inspectTls,
    tag: 'api',
  }
}

function checkOf(id: string, spec = apiSpec()): ApiCheck {
  const def = transportChecks(spec).find((c) => c.id === id)
  if (!def) throw new Error(`no check ${id}`)
  return def
}

// ─── Local servers ──────────────────────────────────────────

const CERTS = join(__dirname, '..', 'fixtures', 'certs')
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

async function serve(server: http.Server | https.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  )
  return (server.address() as AddressInfo).port
}

interface Seen {
  method?: string
  url?: string
  headers: http.IncomingHttpHeaders
}

async function listen(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const seen: Seen[] = []
  const port = await serve(
    http.createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers })
      req.resume()
      handler(req, res)
    }),
  )
  return { origin: `http://127.0.0.1:${port}`, seen }
}

async function listenTls(cert: 'server' | 'selfsigned'): Promise<string> {
  const port = await serve(
    https.createServer(
      {
        key: readFileSync(join(CERTS, `${cert}.key`)),
        cert: readFileSync(join(CERTS, `${cert}.crt`)),
      },
      (req, res) => {
        req.resume()
        res.end('ok')
      },
    ),
  )
  return `https://127.0.0.1:${port}/api`
}

// ─── Registration ───────────────────────────────────────────

describe('transportChecks (any protocol)', () => {
  it('registers the four checks in report order, under the protocol’s category and refs', () => {
    const defs = transportChecks(apiSpec())
    expect(defs.map((d) => [d.id, d.category, d.title, d.refs])).toEqual([
      ['transport.https', 'transport', 'HTTPS', API_REFS.https],
      ['transport.tls', 'transport', 'TLS version and certificate', API_REFS.tls],
      ['transport.downgrade', 'transport', 'Plain-HTTP downgrade', API_REFS.downgrade],
      [
        'transport.cross_origin_redirect',
        'transport',
        'Cross-origin redirect',
        API_REFS.crossOriginRedirect,
      ],
    ])
    // Only the HTTPS check reads nothing but the URL; none of them is exclusive.
    expect(defs.filter((d) => d.offline).map((d) => d.id)).toEqual(['transport.https'])
    expect(defs.some((d) => d.exclusive)).toBe(false)
  })
})

// ─── transport.https ────────────────────────────────────────

describe('transport.https', () => {
  const run = (url: string) => checkOf('transport.https').run(ctxFor(url, fetcher()))

  it('passes over HTTPS, is info on plain-HTTP loopback', async () => {
    expect(await run('https://api.example.test/')).toEqual(
      pass('The server is reached over HTTPS.'),
    )
    expect(await run('http://127.0.0.1:8080/')).toMatchObject({ status: 'info', severity: 'info' })
  })

  it('fails plain HTTP elsewhere with the protocol’s wording and recommendation', async () => {
    expect(await run('http://api.example.test/')).toEqual({
      status: 'fail',
      severity: 'high',
      detail:
        'The server is reached over plain HTTP: credentials and request and response bodies cross the network unencrypted.',
      recommendation: 'Serve the API over HTTPS only.',
    })
  })
})

// ─── transport.tls (real handshakes) ────────────────────────

describe('transport.tls against local HTTPS servers', () => {
  it('a CA-signed certificate covering the host, CA not trusted: fail, low on loopback', async () => {
    const url = await listenTls('server')
    const out = await checkOf('transport.tls').run(ctxFor(url, fetcher()))
    expect(out).toMatchObject({ status: 'fail', severity: 'low' })
    expect(out.detail).toMatch(/^The chain is not trusted \(\w+\)\.$/)
    expect(out.recommendation).toMatch(/^Use TLS 1\.2\+/)
    expect(out.evidence?.matches).toEqual(
      expect.arrayContaining([
        'subject CN=localhost, O=Testnizer Tests',
        'hostname matches',
        expect.stringMatching(/^protocol TLSv1\.[23]$/),
      ]),
    )
  })

  it('the same untrusted chain is medium when the protocol says the target is not loopback', async () => {
    const url = await listenTls('server')
    const out = await checkOf('transport.tls').run(ctxFor(url, fetcher(), false))
    expect(out).toMatchObject({ status: 'fail', severity: 'medium' })
  })

  it('a self-signed certificate for another name: high, the host is named', async () => {
    const url = await listenTls('selfsigned')
    const out = await checkOf('transport.tls').run(ctxFor(url, fetcher()))
    expect(out).toMatchObject({
      status: 'fail',
      severity: 'high',
      detail: 'The certificate does not cover 127.0.0.1.',
    })
    expect(out.evidence?.matches).toContain('hostname does NOT match')
  })

  it('is skipped over plain HTTP and when the handshake fails', async () => {
    expect(await checkOf('transport.tls').run(ctxFor('http://127.0.0.1:1/', fetcher()))).toEqual({
      status: 'skipped',
      severity: 'info',
      detail: 'Not applicable — the server is not reached over HTTPS.',
    })
    const { origin } = await listen((_req, res) => res.end())
    const plainPort = new URL(origin).port
    const out = await checkOf('transport.tls').run(
      ctxFor(`https://127.0.0.1:${plainPort}/`, fetcher()),
    )
    expect(out.status).toBe('skipped')
    expect(out.detail).toMatch(/^TLS handshake did not complete: /)
  })
})

// ─── transport.downgrade ────────────────────────────────────

describe('transport.downgrade', () => {
  /** The probe goes to http://api.example.test/v1 (port 80) — answered by a stub. */
  async function downgrade(
    answer: (req: Request) => Response | Promise<Response>,
    spec = apiSpec(),
  ): Promise<{ out: Awaited<ReturnType<ApiCheck['run']>>; requests: Request[] }> {
    const requests: Request[] = []
    const h = fetcher(async (url, init) => {
      const req = new Request(url, init)
      requests.push(req)
      return answer(req)
    })
    const out = await checkOf('transport.downgrade', spec).run(
      ctxFor('https://api.example.test/v1', h),
    )
    return { out, requests }
  }

  it('sends the protocol’s probe to http:// with anonymous headers only, never following redirects', async () => {
    const { out, requests } = await downgrade(
      () =>
        new Response(null, { status: 301, headers: { Location: 'https://api.example.test/v1' } }),
    )
    expect(out).toMatchObject({
      status: 'pass',
      detail: 'Plain HTTP redirects to HTTPS (301 → https://api.example.test/v1).',
    })
    expect(requests).toHaveLength(1)
    const [req] = requests
    expect([req.method, req.url, req.redirect]).toEqual([
      'HEAD',
      'http://api.example.test/v1',
      'manual',
    ])
    expect(req.headers.get('x-probe-tag')).toBe('api:downgrade')
    expect(req.headers.get('x-trace')).toBe('trace-1')
    expect(req.headers.get('authorization')).toBeNull()
    expect(out.evidence?.request?.headers).not.toHaveProperty('authorization')
  })

  it.each([
    [
      'a refused connection',
      () => Promise.reject(new TypeError('fetch failed')),
      { status: 'pass', detail: 'Plain HTTP is refused (fetch failed).' },
    ],
    [
      'a redirect elsewhere',
      () => new Response(null, { status: 302, headers: { Location: 'http://other.test/' } }),
      {
        status: 'fail',
        severity: 'medium',
        detail:
          'Plain HTTP answers 302 with Location "http://other.test/" — not a redirect to HTTPS.',
      },
    ],
    [
      'a 2xx',
      () => Response.json({ data: { ok: true } }),
      {
        status: 'fail',
        severity: 'medium',
        detail:
          'http://api.example.test/v1 answers 200 over plain HTTP instead of refusing or redirecting.',
      },
    ],
    [
      'a credential challenge',
      () => new Response(null, { status: 401 }),
      { status: 'warn', severity: 'medium' },
    ],
    [
      'anything else',
      () => new Response('nope', { status: 404 }),
      { status: 'pass', detail: 'Plain HTTP answers 404 — the endpoint is not served over it.' },
    ],
  ] as const)('%s', async (_label, answer, expected) => {
    const { out } = await downgrade(answer)
    expect(out).toMatchObject(expected)
  })

  it('a 2xx that speaks the protocol is high and named after it', async () => {
    const spec = apiSpec({
      protocol: 'GraphQL',
      plainHttpServes: {
        operation: 'a query',
        matches: (r) => typeof r.json === 'object' && r.json !== null && 'data' in r.json,
      },
    })
    const served = await downgrade(() => Response.json({ data: { ok: true } }), spec)
    expect(served.out).toMatchObject({
      status: 'fail',
      severity: 'high',
      detail:
        'The GraphQL endpoint also answers a query over plain HTTP (http://api.example.test/v1 → 200).',
    })
    const other = await downgrade(() => new Response('nope', { status: 404 }), spec)
    expect(other.out.detail).toBe(
      'Plain HTTP answers 404 — the GraphQL endpoint is not served over it.',
    )
  })

  it('is skipped without a request for plain HTTP and for an explicit HTTPS port', async () => {
    const h = fetcher()
    const check = checkOf('transport.downgrade')
    expect((await check.run(ctxFor('http://api.example.test/', h))).detail).toBe(
      'Not applicable — the server URL is already plain HTTP.',
    )
    expect((await check.run(ctxFor('https://api.example.test:8443/', h))).detail).toMatch(
      /^Not tested — the server uses an explicit HTTPS port \(8443\)/,
    )
    expect(h.requestCount).toBe(0)
  })
})

// ─── transport.cross_origin_redirect (real sockets) ─────────

describe('transport.cross_origin_redirect against local servers', () => {
  it('warns about a redirect to another origin; the probe is anonymous and not followed', async () => {
    const target = await listen((_req, res) => res.end('target'))
    const front = await listen((_req, res) => {
      res.writeHead(307, { Location: `${target.origin}/api` })
      res.end()
    })
    const h = fetcher()
    const out = await checkOf('transport.cross_origin_redirect').run(
      ctxFor(`${front.origin}/api`, h),
    )
    expect(out).toMatchObject({
      status: 'warn',
      severity: 'medium',
      detail: `The endpoint redirects to another origin (${front.origin} → ${target.origin}, HTTP 307). A client following it must either send its credential headers to ${target.origin} or drop them and fail to authenticate.`,
      recommendation: `Configure clients with the final URL (${target.origin}/api), or keep the redirect within ${front.origin}.`,
    })
    expect(target.seen).toEqual([])
    expect(front.seen).toHaveLength(1)
    expect(front.seen[0].method).toBe('GET')
    expect(front.seen[0].headers['x-probe-tag']).toBe('api:crossOriginRedirect')
    expect(front.seen[0].headers['x-trace']).toBe('trace-1')
    expect(front.seen[0].headers.authorization).toBeUndefined()
    expect(out.evidence?.response?.bodyPreview).toBe('(body not read)')
  })

  it('passes a same-origin redirect and a direct answer; names the protocol when it has one', async () => {
    const same = await listen((req, res) => {
      if (req.url === '/api') res.writeHead(302, { Location: '/v2/api' })
      res.end()
    })
    const check = checkOf('transport.cross_origin_redirect')
    expect(await check.run(ctxFor(`${same.origin}/api`, fetcher()))).toMatchObject({
      status: 'pass',
      detail:
        'The endpoint redirects within its own origin (302 → /v2/api); clients keep their credentials.',
    })
    expect(await check.run(ctxFor(`${same.origin}/v2/api`, fetcher()))).toMatchObject({
      status: 'pass',
      detail: 'The endpoint answers without a redirect (HTTP 200).',
    })
    const named = checkOf('transport.cross_origin_redirect', apiSpec({ protocol: 'SOAP' }))
    expect((await named.run(ctxFor(`${same.origin}/v2/api`, fetcher()))).detail).toBe(
      'The SOAP endpoint answers without a redirect (HTTP 200).',
    )
  })

  it('is skipped when the endpoint does not answer', async () => {
    const gone = await listen((_req, res) => res.end())
    const port = new URL(gone.origin).port
    await cleanups.splice(0)[0]() // close it: nothing listens there any more
    const out = await checkOf('transport.cross_origin_redirect').run(
      ctxFor(`http://127.0.0.1:${port}/api`, fetcher()),
    )
    expect(out.status).toBe('skipped')
    expect(out.detail).toMatch(/^The endpoint did not answer: /)
  })
})

// ─── A whole non-MCP scan ───────────────────────────────────

describe('shared loop + shared transport checks = a non-MCP scan', () => {
  const ORDER: readonly ApiCategory[] = ['transport', 'headers']
  const TITLES: Record<ApiCategory, string> = { transport: 'Transport', headers: 'Headers' }
  const headerCheck: ApiCheck = {
    id: 'headers.server',
    category: 'headers',
    title: 'Server header',
    run: async (ctx) => {
      const r = await ctx.http.send(ctx.url.href, { method: 'GET' }, { auth: true })
      const server = r.headers.get('server')
      return server ? pass(`Server: ${server}`, { matches: [server] }) : pass('No Server header.')
    },
  }

  it('runs against a local server, value-scrubs what the authenticated request carried', async () => {
    const api = await listen((req, res) => {
      res.writeHead(200, { Server: `echo ${req.headers.authorization ?? ''}` })
      res.end()
    })
    const h = fetcher()
    const ctx = ctxFor(`${api.origin}/api`, h)
    const result = await runScanChecks({
      checks: [...transportChecks(apiSpec()), headerCheck],
      ctx,
      signal: h.signal,
      secrets: h.secrets,
      categoryOrder: ORDER,
      categoryTitles: TITLES,
    })
    const all = result.categories.flatMap((c) => c.findings)
    expect(all.map((f) => [f.id, f.status])).toEqual([
      ['transport.https', 'info'],
      ['transport.tls', 'skipped'],
      ['transport.downgrade', 'skipped'],
      ['transport.cross_origin_redirect', 'pass'],
      ['headers.server', 'pass'],
    ])
    // The value the auth wrapper added was noted on the wire and scrubbed.
    expect(all[4].detail).toBe(`Server: echo ${REDACTED}`)
    expect(JSON.stringify(result)).not.toContain('injected-api-token')
    expect(result.grade).toBe('A')
  })

  it('an unreachable target still grades the URL (transport.https runs offline), F / 0', async () => {
    const h = fetcher()
    const result = await runScanChecks({
      checks: [...transportChecks(apiSpec()), headerCheck],
      ctx: ctxFor('http://api.example.test/', h),
      signal: h.signal,
      secrets: h.secrets,
      categoryOrder: ORDER,
      categoryTitles: TITLES,
      foundation: async () => 'Could not reach http://api.example.test/: ENOTFOUND',
    })
    const all = result.categories.flatMap((c) => c.findings)
    expect(all.map((f) => [f.id, f.status])).toEqual([
      ['transport.https', 'fail'],
      ['transport.tls', 'skipped'],
      ['transport.downgrade', 'skipped'],
      ['transport.cross_origin_redirect', 'skipped'],
      ['headers.server', 'skipped'],
    ])
    expect(h.requestCount).toBe(0)
    expect(result).toMatchObject({ grade: 'F', score: 0 })
  })
})

// ─── Heuristics ─────────────────────────────────────────────

describe('disclosure heuristics read any server’s error text', () => {
  it.each([
    [
      'a Spring error page',
      '<html><body><pre>java.lang.IllegalStateException: boom\n\tat com.acme.api.OrderController.create(OrderController.java:42)</pre></body></html>',
      ['java-stack'],
    ],
    [
      'a PHP warning in HTML',
      '<b>Warning</b>: Undefined index in /var/www/html/api.php on line 17',
      ['php-stack', 'fs-path'],
    ],
    [
      'an ASP.NET yellow page',
      'System.NullReferenceException: x\n   at Acme.Api.Orders.Get(Int32 id) in C:\\src\\Orders.cs:line 42',
      ['dotnet-stack'],
    ],
    [
      'a GraphQL error with a Node stack',
      JSON.stringify({
        errors: [
          {
            message: 'x',
            extensions: { stacktrace: ['    at resolve (/app/src/schema.js:12:7)'] },
          },
        ],
      }),
      ['fs-path'],
    ],
    ['a plain error', '{"error":"invalid_request","message":"Missing field: id"}', []],
  ] as const)('%s', (_label, text, ids) => {
    const found = findVerboseError(text)
    if (ids.length === 0) expect(found).toEqual([])
    else expect(found).toEqual(expect.arrayContaining([...ids]))
  })

  it('every rule id is unique', () => {
    const ids = VERBOSE_ERROR_RULES.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it.each([
    ['1.25.3', false],
    ['nginx/1.25.3', false],
    ['2.4.1-g3f2a9c1d', true],
    ['build 0123456789abcdef0123', true],
  ] as const)('isVerboseVersion(%j) = %s', (version, verbose) => {
    expect(isVerboseVersion(version)).toBe(verbose)
  })
})

// ─── References ─────────────────────────────────────────────

describe('references are split by owner', () => {
  it('the shared table holds only IETF / WHATWG / OWASP links', () => {
    for (const url of Object.values(SECURITY_REFS)) {
      expect(new URL(url).hostname).toMatch(
        /^(www\.rfc-editor\.org|datatracker\.ietf\.org|fetch\.spec\.whatwg\.org|owasp\.org)$/,
      )
    }
  })

  it('MCP keeps only its own links — no key and no URL in both tables', () => {
    const shared = new Set<string>(Object.values(SECURITY_REFS))
    for (const [key, url] of Object.entries(MCP_REFS)) {
      expect(key in SECURITY_REFS).toBe(false)
      expect(shared.has(url)).toBe(false)
    }
  })
})

// ─── MCP uses the shared pieces ─────────────────────────────

describe('MCP registers the shared pieces and keeps no copy', () => {
  it.each([true, false])(
    'rateLimitProbe=%s: shared transport checks first, only transport.https offline, only rate limiting exclusive',
    (rateLimitProbe) => {
      const checks = mcpEngine.checksFor({ rateLimitProbe })
      expect(checks.slice(0, 4).map((c) => c.id)).toEqual(
        transportChecks(apiSpec()).map((c) => c.id),
      )
      expect(checks.filter((c) => c.offline).map((c) => c.id)).toEqual(['transport.https'])
      expect(checks.filter((c) => c.exclusive).map((c) => c.id)).toEqual(
        checks.filter((c) => c.category === 'ratelimit').map((c) => c.id),
      )
    },
  )

  it('the moved symbols live only in the shared modules', () => {
    for (const name of ['findVerboseError', 'isVerboseVersion', 'VERBOSE_ERROR_RULES']) {
      expect(name in mcpHeuristics).toBe(false)
    }
    for (const name of ['ScanHttp', 'parseSseEvents', 'isCredentialHeader']) {
      expect(name in mcpWire).toBe(false)
    }
    for (const name of ['DEFAULT_SCAN_TIMEOUT_MS', 'SCAN_CONCURRENCY']) {
      expect(name in mcpEngine).toBe(false)
    }
    expect(
      new mcpWire.McpScanHttp({
        fetchFn: (url, init) => fetch(url, init),
        signal: new AbortController().signal,
        timeoutMs: 1_000,
        maxConcurrent: 1,
      }),
    ).toBeInstanceOf(ScanHttp)
  })
})
