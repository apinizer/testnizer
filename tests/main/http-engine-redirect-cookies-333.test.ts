/**
 * Issue #333 — cookies set by a redirect hop.
 *
 * With "Follow redirects" on, the redirect chain is followed inside ONE
 * transport call (axios → follow-redirects, or curl -L on the legacy-TLS
 * sidecar). Before the fix only the FINAL response's Set-Cookie reached the
 * project jar, and the Cookie header computed for the first URL rode on every
 * hop — so `GET /cookies/set?session=abc123` (302 → /cookies) answered
 * `{"cookies":{}}` and a later request had no session either. Postman stores
 * every hop's cookie and sends the jar's matching cookies on the next hop.
 *
 * Driven through the public `executeHttpRequest` against a local server — no
 * httpbin. Each test uses its own project id (the jar is module state keyed by
 * project), so tests are order-independent.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeHttpRequest, storeResponseCookies } from '../../src/main/protocols/http.engine'
import { isCurlAvailable } from '../../src/main/protocols/curl-shim'

let server: Server
let proxy: Server
let port = 0
let proxyPort = 0

/** What `/check` saw, newest last: the Cookie header and how many lines carried it. */
const seen: Array<{ host: string; cookie: string | undefined; lines: number }> = []

function cookieLines(rawHeaders: string[]): number {
  return rawHeaders.filter((h, i) => i % 2 === 0 && h.toLowerCase() === 'cookie').length
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const redirect = (location: string, setCookie?: string): void => {
      res.writeHead(302, {
        Location: location,
        ...(setCookie ? { 'Set-Cookie': setCookie } : {}),
      })
      res.end()
    }
    switch (url.pathname) {
      case '/set':
        return redirect('/check', 'session=abc123; Path=/')
      case '/chain1':
        return redirect('/chain2', 'c1=one; Path=/')
      case '/chain2':
        return redirect('/check', 'c2=two; Path=/')
      // 127.0.0.1 → localhost: a different host for the jar and for
      // follow-redirects' / curl's credential stripping.
      case '/xhost':
        return redirect(`http://localhost:${port}/check`, 'hostA=1; Path=/')
      case '/xhost-final':
        return redirect(`http://localhost:${port}/final-sets`)
      case '/final-sets':
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Set-Cookie': 'hostB=1; Path=/' })
        res.end('ok')
        return
      default:
        seen.push({
          host: String(req.headers.host).split(':')[0],
          cookie: req.headers.cookie,
          lines: cookieLines(req.rawHeaders),
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ cookie: req.headers.cookie ?? null }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port

  // A plain forward proxy: absolute-form request line → the origin server.
  proxy = createServer((req, res) => {
    const target = new URL(String(req.url))
    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: req.method,
        headers: req.headers,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers)
        up.pipe(res)
      },
    )
    upstream.on('error', () => {
      res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  proxyPort = (proxy.address() as AddressInfo).port
})

afterAll(async () => {
  await Promise.all(
    [server, proxy].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  )
})

const at = (path: string, host = '127.0.0.1'): string => `http://${host}:${port}${path}`

type Extra = Partial<Parameters<typeof executeHttpRequest>[0]>

async function get(url: string, projectId: string, extra: Extra = {}) {
  return executeHttpRequest({ method: 'GET', url, timeout: 5000, projectId, ...extra })
}

/** The Cookie header `/check` got on the most recent call. */
function lastSeen(): { host: string; cookie: string | undefined; lines: number } {
  const last = seen[seen.length - 1]
  expect(last).toBeDefined()
  return last
}

// The legacy-TLS bounds route the request through the curl sidecar (plain
// http here, so the TLS flags do nothing but pick the transport). Skipped only
// when no curl binary is found.
const curlOk = await isCurlAvailable()
const CURL: Extra = { tls: { minVersion: 'TLSv1' } }
const TRANSPORTS: Array<[string, Extra]> = [
  ['axios', {}],
  ['curl', CURL],
]

for (const [name, extra] of TRANSPORTS) {
  describe.skipIf(name === 'curl' && !curlOk)(`issue #333 — redirect hop cookies (${name})`, () => {
    it('follow on: the 302 cookie reaches /check and a later request to /check', async () => {
      const project = `p333-${randomUUID()}`
      seen.length = 0
      const res = await get(at('/set'), project, extra)
      expect(res.status).toBe(200)
      expect(lastSeen().cookie).toBe('session=abc123')

      seen.length = 0
      await get(at('/check'), project, extra)
      expect(lastSeen().cookie).toBe('session=abc123')
    })

    it('follow off: the 302 comes back and its cookie is stored (unchanged)', async () => {
      const project = `p333-${randomUUID()}`
      const res = await get(at('/set'), project, { ...extra, followRedirects: false })
      expect(res.status).toBe(302)

      seen.length = 0
      await get(at('/check'), project, extra)
      expect(lastSeen().cookie).toBe('session=abc123')
    })

    it('two hops each setting a cookie: the final hop receives both', async () => {
      const project = `p333-${randomUUID()}`
      seen.length = 0
      const res = await get(at('/chain1'), project, extra)
      expect(res.status).toBe(200)
      const cookie = lastSeen().cookie ?? ''
      expect(cookie).toContain('c1=one')
      expect(cookie).toContain('c2=two')
    })

    it('cross-host hop: host A cookies stay on A, the jar cookies of host B are sent to B', async () => {
      const project = `p333-${randomUUID()}`
      await storeResponseCookies(at('/'), { 'set-cookie': ['preA=1; Path=/'] }, project)
      await storeResponseCookies(
        at('/', 'localhost'),
        { 'set-cookie': ['preB=1; Path=/'] },
        project,
      )
      seen.length = 0
      const res = await get(at('/xhost'), project, extra)
      expect(res.status).toBe(200)
      const hop = lastSeen()
      expect(hop.host).toBe('localhost')
      expect(hop.cookie).toBe('preB=1')

      // The hop's own cookie was stored for host A, not for B.
      seen.length = 0
      await get(at('/check'), project, extra)
      expect(lastSeen().cookie ?? '').toContain('hostA=1')
    })

    it("the user's Cookie header and the jar cookie both reach the redirected hop", async () => {
      const project = `p333-${randomUUID()}`
      seen.length = 0
      await get(at('/set'), project, {
        ...extra,
        headers: [{ id: 'c', key: 'cookie', value: 'mine=1', enabled: true }],
      })
      const hop = lastSeen()
      expect(hop.cookie ?? '').toContain('mine=1')
      expect(hop.cookie ?? '').toContain('session=abc123')
    })
  })
}

describe('issue #333 — axios-only redirect details', () => {
  it('user Cookie + jar cookie on a redirected hop: ONE header, user value first', async () => {
    const project = `p333-${randomUUID()}`
    seen.length = 0
    await get(at('/set'), project, {
      headers: [{ id: 'c', key: 'Cookie', value: 'mine=1', enabled: true }],
    })
    expect(lastSeen()).toMatchObject({ lines: 1, cookie: 'mine=1; session=abc123' })
  })

  it("the user's Cookie header is NOT carried to another host", async () => {
    const project = `p333-${randomUUID()}`
    seen.length = 0
    await get(at('/xhost'), project, {
      headers: [{ id: 'c', key: 'Cookie', value: 'mine=1', enabled: true }],
    })
    expect(lastSeen().cookie ?? '').not.toContain('mine=1')
  })

  it("the final response's Set-Cookie is stored for the FINAL host, not the first", async () => {
    const project = `p333-${randomUUID()}`
    const res = await get(at('/xhost-final'), project)
    expect(res.status).toBe(200)
    expect(res.cookies?.map((c) => [c.name, c.domain])).toContainEqual(['hostB', 'localhost'])

    seen.length = 0
    await get(at('/check'), project)
    expect(lastSeen().cookie ?? '').not.toContain('hostB')
    seen.length = 0
    await get(at('/check', 'localhost'), project)
    expect(lastSeen().cookie ?? '').toContain('hostB=1')
  })

  it('maxRedirects still caps the chain', async () => {
    const project = `p333-${randomUUID()}`
    const res = await get(at('/chain1'), project, { maxRedirects: 1 })
    expect(res.status).toBeUndefined()
    expect(res.error).toBeTruthy()
  })

  it('through an HTTP proxy: the hop cookie reaches /check', async () => {
    const project = `p333-${randomUUID()}`
    seen.length = 0
    const res = await get(at('/set'), project, {
      proxy: { mode: 'custom', host: '127.0.0.1', port: proxyPort },
    })
    expect(res.status).toBe(200)
    expect(lastSeen().cookie).toBe('session=abc123')
  })
})

describe.skipIf(!curlOk)('issue #333 — curl sidecar details', () => {
  it('jar cookies of host A are not sent to host B on a cross-host hop', async () => {
    const project = `p333-${randomUUID()}`
    await storeResponseCookies(at('/'), { 'set-cookie': ['onlyA=1; Path=/'] }, project)
    seen.length = 0
    await get(at('/xhost'), project, CURL)
    expect(lastSeen().host).toBe('localhost')
    expect(lastSeen().cookie ?? '').not.toContain('onlyA')
  })

  /**
   * Review 345-3: curl reads a `-b` argument WITH an "=" as a literal cookie
   * string, so the sidecar used to drop the jar file whenever the system temp
   * dir's path held one (`/tmp/team=a`) — the session cookie silently stopped
   * going out. The file is now named relative to curl's working directory
   * (the request's temp dir), so the temp path never reaches `-b`.
   */
  it.skipIf(process.platform === 'win32')(
    'a temp dir with "=" in its path still hands curl the jar',
    async () => {
      const project = `p333-${randomUUID()}`
      await storeResponseCookies(at('/'), { 'set-cookie': ['session=eqdir1; Path=/'] }, project)
      const root = mkdtempSync(join(tmpdir(), 'testnizer-333-'))
      const eqTmp = join(root, 'team=a')
      mkdirSync(eqTmp)
      const saved = process.env.TMPDIR
      process.env.TMPDIR = eqTmp
      try {
        expect(tmpdir()).toBe(eqTmp)
        seen.length = 0
        const res = await get(at('/check'), project, CURL)
        expect(res.error).toBeUndefined()
        expect(lastSeen().cookie).toBe('session=eqdir1')
        // The request's temp dir (cookie file included) is still cleaned up.
        expect(readdirSync(eqTmp)).toEqual([])
      } finally {
        if (saved === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = saved
        rmSync(root, { recursive: true, force: true })
      }
    },
  )
})
