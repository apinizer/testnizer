/**
 * Issue #333 (review 345-1, BLOCKER) — the user's own `Cookie` header stays
 * with the origin it was typed for, across a multi-hop redirect chain.
 *
 * Fail-before: the redirect hook decided "may the user's cookie ride?" from
 * whether a Cookie header was still present on the next hop's options. After
 * a cross-host hop follow-redirects drops the header, the hook then wrote the
 * NEW host's jar cookies under `Cookie` — so on the next same-host hop the
 * header "existed" again and the hook re-added the user's value: host A's
 * `auth=SECRET` reached host B (and, after an https → http downgrade, went out
 * in clear text).
 *
 * The rule now (explicit per-request state, not header presence): the user's
 * Cookie value goes only on hops whose origin (scheme + host + port) equals the
 * first request's, and never again once a hop has left that origin — not even
 * when the chain comes back to it (A → B → A). Jar cookies keep following
 * RFC 6265 matching on every hop.
 *
 * 127.0.0.1 and localhost are two hosts for the jar and for follow-redirects;
 * the https server is a second origin on 127.0.0.1.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { executeHttpRequest, storeResponseCookies } from '../../src/main/protocols/http.engine'
import { isCurlAvailable } from '../../src/main/protocols/curl-shim'

const CERTS = join(__dirname, '../fixtures/certs')
const SECRET = 'auth=SECRET-333-user-cookie'

let server: Server
let tls: HttpsServer
let port = 0
let tlsPort = 0

/** Every request any server got: scheme, host, path and the Cookie header. */
const seen: Array<{ scheme: string; host: string; path: string; cookie: string | undefined }> = []

function handler(scheme: 'http' | 'https') {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://x')
    seen.push({
      scheme,
      host: String(req.headers.host).split(':')[0],
      path: url.pathname,
      cookie: req.headers.cookie,
    })
    const redirect = (location: string): void => {
      res.writeHead(302, { Location: location })
      res.end()
    }
    switch (url.pathname) {
      // A → B/one → B/two
      case '/xchain':
        return redirect(`http://localhost:${port}/one`)
      case '/one':
        return redirect('/two')
      // A → A/same2 → A/check
      case '/same1':
        return redirect('/same2')
      case '/same2':
        return redirect('/check')
      // A → B/back → A/check
      case '/xback':
        return redirect(`http://localhost:${port}/back`)
      case '/back':
        return redirect(`http://127.0.0.1:${port}/check`)
      // https A → http A/same1 → /same2 → /check (a downgrade, then same-host hops)
      case '/down':
        return redirect(`http://127.0.0.1:${port}/same1`)
      default:
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
    }
  }
}

beforeAll(async () => {
  server = createServer(handler('http'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
  tls = createHttpsServer(
    {
      key: readFileSync(join(CERTS, 'server.key')),
      cert: readFileSync(join(CERTS, 'server.crt')),
    },
    handler('https'),
  )
  await new Promise<void>((resolve) => tls.listen(0, '127.0.0.1', resolve))
  tlsPort = (tls.address() as AddressInfo).port
})

afterAll(async () => {
  await Promise.all(
    [server, tls].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  )
})

type Extra = Partial<Parameters<typeof executeHttpRequest>[0]>

const at = (path: string, host = '127.0.0.1'): string => `http://${host}:${port}${path}`

/** A request carrying the user's own Cookie header. */
async function getWithUserCookie(url: string, project: string, extra: Extra = {}) {
  seen.length = 0
  return executeHttpRequest({
    method: 'GET',
    url,
    timeout: 5000,
    projectId: project,
    sslVerification: false,
    headers: [{ id: 'c', key: 'Cookie', value: SECRET, enabled: true }],
    ...extra,
  })
}

/** Jar cookies the redirect hook writes under `Cookie` on the new host's hops. */
async function seedJar(project: string): Promise<void> {
  await storeResponseCookies(at('/'), { 'set-cookie': ['preA=1; Path=/'] }, project)
  await storeResponseCookies(at('/', 'localhost'), { 'set-cookie': ['preB=1; Path=/'] }, project)
}

const curlOk = await isCurlAvailable()
const TRANSPORTS: Array<[string, Extra]> = [
  ['axios', {}],
  // Legacy-TLS bounds pick the curl sidecar (no effect on plain http).
  ['curl', { tls: { minVersion: 'TLSv1' } }],
]

for (const [name, extra] of TRANSPORTS) {
  describe.skipIf(name === 'curl' && !curlOk)(`user Cookie scope on redirects (${name})`, () => {
    it('A → B/one → B/two: host B never receives the user cookie', async () => {
      const project = `p333-scope-${randomUUID()}`
      await seedJar(project)
      const res = await getWithUserCookie(at('/xchain'), project, extra)
      expect(res.status).toBe(200)
      const onB = seen.filter((s) => s.host === 'localhost')
      expect(onB.map((s) => s.path)).toEqual(['/one', '/two'])
      for (const hop of onB) {
        expect(hop.cookie ?? '', `${hop.path}`).not.toContain('SECRET-333')
        // B's own jar cookie still goes to B.
        expect(hop.cookie ?? '', `${hop.path}`).toContain('preB=1')
      }
      // The record is what the FINAL hop sent (review 345-2) — B's cookie
      // only — and the scrubbers get every Cookie value of every hop.
      const recorded = res.actualRequest?.headers ?? {}
      const cookieKey = Object.keys(recorded).find((k) => k.toLowerCase() === 'cookie')
      expect(cookieKey && recorded[cookieKey]).toBe(onB[1].cookie)
      const sentCookies = (res as { sentCookies?: string[] }).sentCookies ?? []
      expect(sentCookies).toContain(seen[0].cookie)
      expect(sentCookies).toContain(onB[1].cookie)
    })

    it('A → A/same2 → A/check: the same origin keeps the user cookie on every hop', async () => {
      const project = `p333-scope-${randomUUID()}`
      await seedJar(project)
      const res = await getWithUserCookie(at('/same1'), project, extra)
      expect(res.status).toBe(200)
      expect(seen.map((s) => s.path)).toEqual(['/same1', '/same2', '/check'])
      for (const hop of seen) expect(hop.cookie ?? '', hop.path).toContain(SECRET)
    })
  })
}

describe('user Cookie scope on redirects — axios only', () => {
  // https on the curl sidecar needs a curl whose TLS library takes the
  // legacy cipher list (`DEFAULT@SECLEVEL=0`); macOS' system curl does not.
  // curl's own rule drops a custom Cookie header on a scheme change.
  it('https → http downgrade, then same-host hops: the user cookie never goes out in clear', async () => {
    const project = `p333-scope-${randomUUID()}`
    await seedJar(project)
    const res = await getWithUserCookie(`https://127.0.0.1:${tlsPort}/down`, project)
    expect(res.error).toBeUndefined()
    expect(res.status).toBe(200)
    expect(seen[0]).toMatchObject({ scheme: 'https', path: '/down' })
    expect(seen[0].cookie ?? '').toContain(SECRET)
    const plain = seen.filter((s) => s.scheme === 'http')
    expect(plain.map((s) => s.path)).toEqual(['/same1', '/same2', '/check'])
    for (const hop of plain) expect(hop.cookie ?? '', hop.path).not.toContain('SECRET-333')
  })
  /**
   * Decision (conservative): once the chain has left the first origin, the
   * user's Cookie value is not re-sent even when a later hop returns to it —
   * host B chose that return. curl ≥ 7.83 (CVE-2022-27776) re-sends a custom
   * Cookie header on a hop back to the first host, so the legacy-TLS sidecar
   * differs here; jar cookies for A go to A on both transports.
   */
  it('A → B → A: the user cookie is not re-sent after the chain left A; A jar cookies are', async () => {
    const project = `p333-scope-${randomUUID()}`
    await seedJar(project)
    const res = await getWithUserCookie(at('/xback'), project)
    expect(res.status).toBe(200)
    expect(seen.map((s) => `${s.host}${s.path}`)).toEqual([
      '127.0.0.1/xback',
      'localhost/back',
      '127.0.0.1/check',
    ])
    expect(seen[0].cookie ?? '').toContain(SECRET)
    expect(seen[1].cookie ?? '').not.toContain('SECRET-333')
    expect(seen[2].cookie ?? '').not.toContain('SECRET-333')
    expect(seen[2].cookie ?? '').toContain('preA=1')
  })
})
