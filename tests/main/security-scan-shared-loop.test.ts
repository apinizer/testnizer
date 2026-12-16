/**
 * Issue #231 preparation (security-scan Phase 1a) — the check loop
 * (`lib/security-scan/run-scan.ts`) and the recorded fetch
 * (`lib/security-scan/scan-http.ts`) lifted out of the MCP scan work for a
 * protocol that is not MCP. A made-up "Ping" protocol (its own categories,
 * context and checks) runs the shared loop: concurrency, exclusive checks,
 * progress, a throwing check, Cancel, an unreachable target, the value scrub
 * and the per-request timeout. `ScanHttp` is exercised against local
 * `node:http` servers: evidence recording, the concurrency limit, the
 * cross-origin redirect rule, the auth wrapper, event streams, Cancel.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_SCAN_TIMEOUT_MS,
  SCAN_CONCURRENCY,
  runScanChecks,
  type ScanRunSpec,
} from '../../src/main/lib/security-scan/run-scan'
import { ScanHttp, type Exchange, type FetchLike } from '../../src/main/lib/security-scan/scan-http'
import { pass, problem, type ScanCheckDef } from '../../src/main/lib/security-scan/checks'
import { REDACTED } from '../../src/main/lib/credential-headers'
import type { SecurityFinding, SecurityProgress } from '../../src/shared/security-scan/types'

// ─── A made-up protocol ─────────────────────────────────────

type PingCategory = 'reach' | 'shape' | 'load'
interface PingCtx {
  url: URL
}
type PingCheck = ScanCheckDef<PingCategory, PingCtx>

const ORDER: readonly PingCategory[] = ['reach', 'shape', 'load']
const TITLES: Record<PingCategory, string> = {
  reach: 'Reachability',
  shape: 'Response shape',
  load: 'Load',
}
const CTX: PingCtx = { url: new URL('https://ping.example.test/') }

function spec(
  checks: PingCheck[],
  extra: Partial<ScanRunSpec<PingCategory, PingCtx>> = {},
): ScanRunSpec<PingCategory, PingCtx> {
  return {
    checks,
    ctx: CTX,
    signal: new AbortController().signal,
    secrets: new Set(),
    categoryOrder: ORDER,
    categoryTitles: TITLES,
    ...extra,
  }
}

function check(id: string, run: PingCheck['run'], extra: Partial<PingCheck> = {}): PingCheck {
  const category = id.split('.')[0] as PingCategory
  return { id, category, title: `Title of ${id}`, run, ...extra }
}

// ─── Local servers ──────────────────────────────────────────

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function scanHttp(opts: Partial<ConstructorParameters<typeof ScanHttp>[0]> = {}): ScanHttp {
  return new ScanHttp({
    fetchFn: (url, init) => fetch(url, init),
    signal: new AbortController().signal,
    timeoutMs: 5_000,
    maxConcurrent: 4,
    ...opts,
  })
}

// ─── The loop ───────────────────────────────────────────────

describe('runScanChecks (any protocol)', () => {
  it('the defaults are the documented ones', () => {
    expect(DEFAULT_SCAN_TIMEOUT_MS).toBe(15_000)
    expect(SCAN_CONCURRENCY).toBe(5)
  })

  it('runs at most `concurrency` checks at once; the report keeps check order, not finish order', async () => {
    let active = 0
    let peak = 0
    const checks = Array.from({ length: 7 }, (_, i) =>
      check(`shape.c${i}`, async () => {
        active++
        peak = Math.max(peak, active)
        await delay((7 - i) * 4) // later checks finish first
        active--
        return pass(`c${i} ok`)
      }),
    )
    const finished: string[] = []
    const result = await runScanChecks(
      spec(checks, { concurrency: 3, onFinding: (f) => finished.push(f.id) }),
    )
    expect(peak).toBe(3)
    expect(finished).not.toEqual(checks.map((c) => c.id))
    expect(result.categories.map((c) => c.id)).toEqual(['shape'])
    expect(result.categories[0].title).toBe('Response shape')
    expect(result.categories[0].findings.map((f) => f.id)).toEqual(checks.map((c) => c.id))
    expect(result).toMatchObject({ grade: 'A', score: 100 })
    expect(result.summary.pass).toBe(7)
    expect(result.unreachable).toBeUndefined()
  })

  it('without `concurrency`, SCAN_CONCURRENCY checks run at once', async () => {
    let active = 0
    let peak = 0
    const checks = Array.from({ length: SCAN_CONCURRENCY + 3 }, (_, i) =>
      check(`reach.c${i}`, async () => {
        active++
        peak = Math.max(peak, active)
        await delay(5)
        active--
        return pass('ok')
      }),
    )
    await runScanChecks(spec(checks))
    expect(peak).toBe(SCAN_CONCURRENCY)
  })

  it('exclusive checks run alone, after every other check, in check order', async () => {
    const events: string[] = []
    let active = 0
    const exclusiveActive: number[] = []
    const work = (id: string, ms: number, exclusive = false): PingCheck =>
      check(
        id,
        async () => {
          active++
          if (exclusive) exclusiveActive.push(active)
          events.push(`start ${id}`)
          await delay(ms)
          events.push(`end ${id}`)
          active--
          return pass(id)
        },
        exclusive ? { exclusive: true } : {},
      )
    const checks = [
      work('load.burst1', 5, true),
      work('reach.a', 15),
      work('shape.b', 5),
      work('load.burst2', 5, true),
      work('shape.c', 10),
    ]
    const result = await runScanChecks(spec(checks))
    const lastOrdinary = Math.max(
      ...['reach.a', 'shape.b', 'shape.c'].map((id) => events.indexOf(`end ${id}`)),
    )
    expect(events.indexOf('start load.burst1')).toBeGreaterThan(lastOrdinary)
    expect(events.indexOf('start load.burst2')).toBeGreaterThan(events.indexOf('end load.burst1'))
    expect(exclusiveActive).toEqual([1, 1])
    // Report: protocol category order, check order inside a category.
    expect(result.categories.map((c) => [c.id, c.findings.map((f) => f.id)])).toEqual([
      ['reach', ['reach.a']],
      ['shape', ['shape.b', 'shape.c']],
      ['load', ['load.burst1', 'load.burst2']],
    ])
  })

  it('progress: Connecting, each title as it starts, "" as it ends, and a final ""', async () => {
    const events: SecurityProgress[] = []
    let foundationSaw: SecurityProgress | undefined
    await runScanChecks(
      spec([check('reach.a', () => pass('a')), check('shape.b', () => pass('b'))], {
        concurrency: 1,
        onProgress: (p) => events.push(p),
        foundation: async () => {
          foundationSaw = events[events.length - 1]
          return undefined
        },
      }),
    )
    expect(foundationSaw).toEqual({ done: 0, total: 2, current: 'Connecting' })
    expect(events).toEqual([
      { done: 0, total: 2, current: 'Connecting' },
      { done: 0, total: 2, current: 'Title of reach.a' },
      { done: 1, total: 2, current: '' },
      { done: 1, total: 2, current: 'Title of shape.b' },
      { done: 2, total: 2, current: '' },
      { done: 2, total: 2, current: '' },
    ])
  })

  it('a throwing check is skipped with the reason; throwing consumers do not break the scan', async () => {
    const result = await runScanChecks(
      spec(
        [
          check('reach.boom', () => {
            throw new Error('socket hang up')
          }),
          check('shape.ok', () => pass('fine')),
        ],
        {
          onFinding: () => {
            throw new Error('consumer bug')
          },
          onProgress: () => {
            throw new Error('consumer bug')
          },
        },
      ),
    )
    const all = result.categories.flatMap((c) => c.findings)
    expect(all.map((f) => [f.id, f.status, f.detail])).toEqual([
      ['reach.boom', 'skipped', 'The check could not run: socket hang up'],
      ['shape.ok', 'pass', 'fine'],
    ])
  })

  it('every finding is value-scrubbed and carries id, category, title and refs', async () => {
    const SECRET = 'ping-secret-0123456789'
    const streamed: SecurityFinding<PingCategory>[] = []
    const result = await runScanChecks(
      spec(
        [
          check(
            'shape.leak',
            () =>
              problem('fail', 'high', `The body echoes ${SECRET}.`, `Do not echo ${SECRET}.`, {
                matches: [`raw ${SECRET}`],
              }),
            { refs: ['https://ping.example.test/spec'] },
          ),
          check('reach.norefs', () => pass('ok'), { refs: [] }),
        ],
        { secrets: new Set([SECRET]), onFinding: (f) => streamed.push(f) },
      ),
    )
    const leak = result.categories.flatMap((c) => c.findings).find((f) => f.id === 'shape.leak')!
    expect(leak).toMatchObject({
      id: 'shape.leak',
      category: 'shape',
      title: 'Title of shape.leak',
      status: 'fail',
      severity: 'high',
      detail: `The body echoes ${REDACTED}.`,
      recommendation: `Do not echo ${REDACTED}.`,
      refs: ['https://ping.example.test/spec'],
    })
    expect(JSON.stringify(streamed)).not.toContain(SECRET)
    expect(JSON.stringify(result)).not.toContain(SECRET)
    // Empty refs are not copied onto the finding.
    expect(streamed.find((f) => f.id === 'reach.norefs')).not.toHaveProperty('refs')
    expect(result).toMatchObject({ grade: 'B', score: 85 })
  })

  it('Cancel: the running check and every unstarted one are skipped; cleanup still runs', async () => {
    const ac = new AbortController()
    const ran: string[] = []
    let cleaned = 0
    const result = await runScanChecks(
      spec(
        [
          check('reach.first', () => {
            ran.push('first')
            return pass('done before Cancel')
          }),
          check('shape.second', () => {
            ran.push('second')
            ac.abort()
            return problem('fail', 'critical', 'seen with aborted requests', 'n/a')
          }),
          check('shape.third', () => {
            ran.push('third')
            return pass('never')
          }),
        ],
        {
          concurrency: 1,
          signal: ac.signal,
          cleanup: async () => {
            cleaned++
          },
        },
      ),
    )
    expect(ran).toEqual(['first', 'second'])
    expect(cleaned).toBe(1)
    const byId = Object.fromEntries(
      result.categories.flatMap((c) => c.findings).map((f) => [f.id, [f.status, f.detail]]),
    )
    expect(byId).toEqual({
      'reach.first': ['pass', 'done before Cancel'],
      'shape.second': ['skipped', 'Cancelled while this check was running.'],
      'shape.third': ['skipped', 'Cancelled before this check ran.'],
    })
    expect(result.grade).toBe('A')
  })

  it('an unreachable target: only offline checks run, the rest is skipped, the grade is F / 0', async () => {
    const ran: string[] = []
    let cleaned = 0
    const result = await runScanChecks(
      spec(
        [
          check(
            'reach.url',
            () => {
              ran.push('url')
              return pass('URL looks fine')
            },
            { offline: true },
          ),
          check('shape.body', () => {
            ran.push('body')
            return pass('never')
          }),
        ],
        {
          foundation: async () => 'Could not reach https://ping.example.test/: ECONNREFUSED',
          cleanup: async () => {
            cleaned++
          },
        },
      ),
    )
    expect(ran).toEqual(['url'])
    expect(cleaned).toBe(1)
    expect(result.unreachable).toBe('Could not reach https://ping.example.test/: ECONNREFUSED')
    expect(result).toMatchObject({ grade: 'F', score: 0 })
    expect(
      result.categories.flatMap((c) => c.findings).map((f) => [f.id, f.status, f.detail]),
    ).toEqual([
      ['reach.url', 'pass', 'URL looks fine'],
      ['shape.body', 'skipped', 'Not run — the server could not be reached.'],
    ])
  })

  it('a foundation that throws runs no check, still cleans up, and rejects', async () => {
    let cleaned = 0
    let ran = false
    await expect(
      runScanChecks(
        spec(
          [
            check('reach.a', () => {
              ran = true
              return pass('a')
            }),
          ],
          {
            foundation: async () => {
              throw new Error('foundation bug')
            },
            cleanup: async () => {
              cleaned++
              throw new Error('cleanup failures are ignored')
            },
          },
        ),
      ),
    ).rejects.toThrow('foundation bug')
    expect(ran).toBe(false)
    expect(cleaned).toBe(1)
  })

  it('a check is as long as its requests: ScanHttp’s per-request timeout ends a hanging one', async () => {
    const origin = await listen((req) => req.resume()) // never answers
    const fetcher = scanHttp({ timeoutMs: 250 })
    const started = Date.now()
    const result = await runScanChecks(
      spec([
        check('reach.hang', async () => {
          const r = await fetcher.send(`${origin}/slow`, { method: 'GET' }, { auth: false })
          return r.status === undefined
            ? problem('fail', 'low', `No answer: ${r.error}`, 'Answer faster.')
            : pass(`HTTP ${r.status}`)
        }),
      ]),
    )
    expect(Date.now() - started).toBeLessThan(4_000)
    const finding = result.categories[0].findings[0]
    expect(finding).toMatchObject({ status: 'fail', severity: 'low' })
    expect(finding.detail).toMatch(/^No answer: \S/)
    expect(fetcher.exchanges).toHaveLength(1)
    expect(fetcher.exchanges[0].error).toBeTruthy()
  })
})

// ─── The recorded fetch ─────────────────────────────────────

describe('ScanHttp (any protocol)', () => {
  it('records each exchange redacted, notes credential values and parses JSON', async () => {
    const seen: http.IncomingHttpHeaders[] = []
    const origin = await listen((req, res) => {
      seen.push(req.headers)
      req.resume()
      res.writeHead(200, { 'Content-Type': 'application/json', Server: 'Ping/1.0' })
      res.end(JSON.stringify({ ok: true, access_token: 'body-token-value' }))
    })
    const h = scanHttp()
    h.noteUrlSecrets(`${origin}/?api_key=query-key-123456`)
    const r = await h.send(
      `${origin}/v1?api_key=query-key-123456&page=2`,
      {
        method: 'post',
        headers: {
          Authorization: 'Bearer header-token-123456',
          'X-Api-Key': 'gw-key-123456',
          Accept: 'application/json',
        },
        body: '{}',
      },
      { auth: false },
    )
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ ok: true, access_token: 'body-token-value' })
    expect(seen[0].authorization).toBe('Bearer header-token-123456')
    expect(h.requestCount).toBe(1)
    expect(h.exchanges).toEqual([r.exchange])
    expect(r.exchange.request).toEqual({
      method: 'POST',
      url: `${origin}/v1?api_key=${encodeURIComponent(REDACTED)}&page=2`,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${REDACTED}`,
        'x-api-key': REDACTED,
      },
    })
    expect(r.exchange.response?.status).toBe(200)
    expect(r.exchange.response?.headers.server).toBe('Ping/1.0')
    expect(r.exchange.response?.bodyPreview).toContain(`"access_token": "${REDACTED}"`)
    expect([...h.secrets]).toEqual(
      expect.arrayContaining([
        'query-key-123456',
        'Bearer header-token-123456',
        'header-token-123456',
        'gw-key-123456',
      ]),
    )
  })

  it('holds at most maxConcurrent requests in flight', async () => {
    let active = 0
    let peak = 0
    const fetchFn: FetchLike = async () => {
      active++
      peak = Math.max(peak, active)
      await delay(10)
      active--
      return new Response('ok')
    }
    const h = scanHttp({ fetchFn, maxConcurrent: 2 })
    const all = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        h.send(`https://ping.example.test/${i}`, {}, { auth: false }),
      ),
    )
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200])
    expect(peak).toBe(2)
  })

  it('follows redirects itself: a cross-origin hop drops credential headers, a same-origin one keeps them', async () => {
    const atB: http.IncomingHttpHeaders[] = []
    const b = await listen((req, res) => {
      atB.push(req.headers)
      req.resume()
      res.end('b')
    })
    const atA: Array<{ url?: string; key?: string | string[] }> = []
    const a = await listen((req, res) => {
      atA.push({ url: req.url, key: req.headers['x-api-key'] })
      req.resume()
      if (req.url === '/away') res.writeHead(307, { Location: `${b}/landing` })
      else if (req.url === '/move') res.writeHead(302, { Location: '/moved' })
      res.end('a')
    })
    const h = scanHttp()
    const headers = { 'X-Api-Key': 'gw-key-abcdef', 'X-Trace': 't1' }

    const away = await h.send(`${a}/away`, { headers }, { auth: false })
    expect(away.status).toBe(200)
    expect(atB[0]['x-api-key']).toBeUndefined()
    expect(atB[0]['x-trace']).toBe('t1')

    await h.send(`${a}/move`, { headers }, { auth: false })
    expect(atA.map((x) => [x.url, x.key])).toEqual([
      ['/away', 'gw-key-abcdef'],
      ['/move', 'gw-key-abcdef'],
      ['/moved', 'gw-key-abcdef'],
    ])

    // `redirect: 'manual'` gets the raw 3xx and nothing reaches the target.
    const manual = await h.send(`${a}/away`, { headers, redirect: 'manual' }, { auth: false })
    expect(manual.status).toBe(307)
    expect(manual.headers.get('location')).toBe(`${b}/landing`)
    expect(atB).toHaveLength(1)
  })

  it('authFetch wraps only authenticated requests; what it adds is redacted and scrubbed', async () => {
    const seen: Array<string | undefined> = []
    const origin = await listen((req, res) => {
      seen.push(req.headers.authorization)
      req.resume()
      res.end()
    })
    const h = scanHttp({
      authFetch: (recorder) => (url, init) => {
        const headers = new Headers(init?.headers)
        headers.set('Authorization', 'Bearer injected-token-abcdef')
        return recorder(url, { ...init, headers })
      },
    })
    const authed = await h.send(origin, {}, { auth: true })
    const anon = await h.send(origin, {}, { auth: false })
    expect(seen).toEqual(['Bearer injected-token-abcdef', undefined])
    expect(authed.exchange.request?.headers.authorization).toBe(`Bearer ${REDACTED}`)
    expect(anon.exchange.request?.headers.authorization).toBeUndefined()
    expect(h.secrets.has('injected-token-abcdef')).toBe(true)
  })

  it('reads an event stream until the awaited message (default: the first JSON one)', async () => {
    const origin = await listen((req, res) => {
      req.resume()
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(': comment\n\n')
      res.write('data: not json\n\n')
      res.write('event: tick\ndata: {"n":1}\n\n')
      res.write('data: {"n":2,"final":true}\n\n')
      // The stream stays open: the reader must stop on its own.
    })
    const first = await scanHttp().send(origin, {}, { auth: false })
    expect(first.json).toEqual({ n: 1 })
    expect(first.exchange.response?.bodyPreview).toMatch(/^\(event stream\) /)

    const awaited = await scanHttp({
      streamMessage: (m) => typeof m === 'object' && m !== null && 'final' in m,
    }).send(origin, {}, { auth: false })
    expect(awaited.json).toEqual({ n: 2, final: true })
    expect(awaited.text).toContain('data: not json')
  })

  it('discardBody returns status and headers without reading the body', async () => {
    const origin = await listen((req, res) => {
      req.resume()
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.write('never read')
    })
    const r = await scanHttp().send(origin, {}, { auth: false, discardBody: true })
    expect(r.status).toBe(200)
    expect(r.text).toBe('')
    expect(r.exchange.response?.bodyPreview).toBe('(body not read)')
  })

  it('Cancel aborts requests in flight; a detached (clean-up) request still goes out', async () => {
    const seen: string[] = []
    const origin = await listen((req, res) => {
      seen.push(`${req.method} ${req.url}`)
      req.resume()
      if (req.url === '/hang') return // never answers
      res.end()
    })
    const ac = new AbortController()
    const h = scanHttp({ signal: ac.signal })
    const pending = h.send(`${origin}/hang`, {}, { auth: false })
    for (let i = 0; i < 200 && seen.length === 0; i++) await delay(10)
    ac.abort()
    const hung = await pending
    expect(hung.status).toBeUndefined()
    expect(hung.error).toBeTruthy()
    const cleanup = await h.send(
      `${origin}/session`,
      { method: 'DELETE' },
      { auth: false, detached: true },
    )
    expect(cleanup.status).toBe(200)
    expect(seen).toEqual(['GET /hang', 'DELETE /session'])
  })

  it('fetchLike records into the caller’s sink with a body preview', async () => {
    const origin = await listen((req, res) => {
      req.resume()
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end('{"error":"not_found","client_secret":"cs-123456"}')
    })
    const h = scanHttp()
    const sink: Exchange[] = []
    const res = await h.fetchLike(sink)(`${origin}/.well-known/x`)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_found', client_secret: 'cs-123456' })
    expect(sink).toHaveLength(1)
    expect(sink[0].response?.bodyPreview).toContain(`"client_secret": "${REDACTED}"`)
    expect(h.exchanges).toEqual(sink)
  })
})
