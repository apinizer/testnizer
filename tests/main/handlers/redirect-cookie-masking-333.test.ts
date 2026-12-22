/**
 * Issue #333 (review 345-2) — a cookie that went out on a redirect hop is
 * masked like every other credential the request carried.
 *
 * Canary: `/login` answers 302 + `Set-Cookie: sid=CANARY-333-<uuid>` → the
 * engine stores it and sends it on the `/echo` hop → `/echo` returns the
 * Cookie it received in its body (whole header and parsed, like httpbin's
 * `/cookies`). The final response sets no cookie.
 *
 * Fail-before: the hop's Cookie lived only in the redirect options. The
 * engine's `actualRequest.headers` was the FIRST hop's header set (no Cookie
 * at all here), and the request's secret list held auth / WS-Security / proxy
 * values only — so the single scrubber never learned the cookie value and the
 * echoed body went to the History row, the Console entry and the Run result
 * as is.
 *
 * Real engine (axios and the curl sidecar), real `request:send` /
 * `runner:execute` handlers, real History / Console / runner_history sinks.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import {
  createTestDb,
  makeElectronMock,
  seedProject,
  seedWorkspace,
  setupHandlerHarness,
} from './helpers'
import { HISTORY_MASK } from '../../../src/shared/credential-headers'

const sent: Array<{ channel: string; payload: unknown }> = []

const harness = setupHandlerHarness()
vi.mock('electron', () => ({
  ...makeElectronMock(),
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
        },
      },
    ],
    fromWebContents: () => null,
    fromId: () => null,
  },
}))

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

class FakeStore {
  get(): unknown {
    return undefined
  }
  set(): void {}
}
vi.mock('electron-store', () => ({ default: FakeStore }))

vi.mock('../../../src/main/db/certificate.repo', () => ({
  listCertificatesForHost: () => [],
  listCertificates: () => [],
  getCertificate: () => undefined,
}))

const { registerRequestHandlers } = await import('../../../src/main/ipc/request.handler')
const { registerRunnerHandlers } = await import('../../../src/main/ipc/runner.handler')
const { registerConsoleHandlers } = await import('../../../src/main/ipc/console.handler')
const consoleLogger = await import('../../../src/main/lib/console-logger')
const { isCurlAvailable } = await import('../../../src/main/protocols/curl-shim')

let server: Server
let base = ''
let canary = ''
/** The Cookie header `/echo` received — proves the hop cookie really went out. */
let echoed: string | undefined
/** When `/login-expiring`'s cookie expires (ms). */
let expiresAt = 0

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    if (path === '/login') {
      res.writeHead(302, { Location: '/echo', 'Set-Cookie': `sid=${canary}; Path=/` })
      res.end()
      return
    }
    if (path === '/login-expiring') {
      // Review 345-2, round 2: an ABSOLUTE expiry (second granularity) about
      // two seconds ahead — valid when the next hop goes out at once.
      expiresAt = Date.now() + 2000
      res.writeHead(302, {
        Location: '/echo-slow',
        'Set-Cookie': `sid=${canary}; Path=/; Expires=${new Date(expiresAt).toUTCString()}`,
      })
      res.end()
      return
    }
    if (path === '/echo-slow') {
      // Answer only once the cookie has expired: anything that works out what
      // was sent from the jar AFTER the response no longer finds it.
      setTimeout(() => respondEcho(req, res), Math.max(0, expiresAt + 300 - Date.now()))
      return
    }
    respondEcho(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

/** `/echo`: the Cookie header received, whole and parsed (like httpbin `/cookies`). */
function respondEcho(req: IncomingMessage, res: ServerResponse): void {
  echoed = req.headers.cookie
  const parsed = Object.fromEntries(
    (req.headers.cookie ?? '')
      .split(';')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]),
  )
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ received: req.headers.cookie ?? null, cookies: parsed }))
}

let workspaceId: string
let projectId: string

beforeEach(() => {
  harness.reset()
  sent.length = 0
  echoed = undefined
  canary = `CANARY-333-${randomUUID()}`
  testDb = createTestDb()
  workspaceId = seedWorkspace(testDb)
  // A fresh project = a fresh cookie jar (the jar is keyed by project id).
  projectId = seedProject(testDb, workspaceId)
  consoleLogger.setConsoleShowSecrets(false)
  registerRequestHandlers()
  registerRunnerHandlers()
  registerConsoleHandlers()
})
afterEach(() => {
  testDb.close()
})

const consoleEntries = (): Array<Record<string, unknown>> =>
  sent.filter((s) => s.channel === 'console:log').map((s) => s.payload as Record<string, unknown>)

function historyText(): string {
  return JSON.stringify(
    testDb.prepare('SELECT url, request_snapshot, response_snapshot FROM history').all(),
  )
}

/** The recorded request headers show the final hop's Cookie — masked. */
function expectMaskedCookieHeader(headers: unknown): void {
  const record = (headers ?? {}) as Record<string, string>
  const key = Object.keys(record).find((k) => k.toLowerCase() === 'cookie')
  expect(key, 'the final hop sent a Cookie header').toBeDefined()
  expect(record[key!]).toBe(HISTORY_MASK)
}

const curlOk = await isCurlAvailable()
const TRANSPORTS: Array<[string, Record<string, unknown>]> = [
  ['axios', {}],
  // Legacy-TLS bounds pick the curl sidecar (no effect on plain http).
  ['curl', { tls: { minVersion: 'TLSv1' } }],
]

for (const [name, extra] of TRANSPORTS) {
  describe.skipIf(name === 'curl' && !curlOk)(`Send — redirect hop cookie masked (${name})`, () => {
    async function send(): Promise<{ success: boolean; data?: Record<string, unknown> }> {
      return (await harness.invoke('request:send', {
        method: 'GET',
        url: `${base}/login`,
        headers: [],
        timeout: 5000,
        _projectId: projectId,
        _workspaceId: workspaceId,
        ...extra,
      })) as { success: boolean; data?: Record<string, unknown> }
    }

    it('the cookie went out on the hop and came back in the body (canary is live)', async () => {
      const res = await send()
      expect(res.success).toBe(true)
      expect(res.data?.status).toBe(200)
      expect(echoed).toBe(`sid=${canary}`)
      // The live response panel shows the body as received (by design).
      expect(String(res.data?.body)).toContain(canary)
    })

    it('History row: no canary anywhere', async () => {
      await send()
      expect(historyText()).not.toContain('CANARY-333')
    })

    it('Console entry: no canary; the request headers show the hop Cookie, masked', async () => {
      await send()
      const entries = consoleEntries()
      expect(entries).toHaveLength(1)
      expect(JSON.stringify(entries)).not.toContain('CANARY-333')
      const details = entries[0].details as { requestHeaders?: Record<string, string> }
      expectMaskedCookieHeader(details.requestHeaders)
    })
  })
}

describe('Run — redirect hop cookie masked', () => {
  async function run(): Promise<{ success: boolean; data?: { results: unknown[] } }> {
    const id = randomUUID()
    const now = Date.now()
    const url = `${base}/login`
    testDb
      .prepare(
        `INSERT INTO endpoints
          (id, project_id, folder_id, name, protocol, method, path, status,
           request_schema, sort_order, created_at, updated_at)
         VALUES (?, ?, NULL, 'Login', 'http', 'GET', ?, 'developing', ?, 0, ?, ?)`,
      )
      .run(id, projectId, url, JSON.stringify({ method: 'GET', url }), now, now)
    return (await harness.invoke('runner:execute', {
      projectId,
      workspaceId,
      endpointIds: [id],
    })) as { success: boolean; data?: { results: unknown[] } }
  }

  it('run result, live progress, runner_history, History and Console hold no canary', async () => {
    const res = await run()
    expect(res.success).toBe(true)
    expect(echoed).toBe(`sid=${canary}`)
    const [result] = res.data!.results as Array<{ requestHeaders?: unknown }>
    expect(JSON.stringify(res.data!.results)).not.toContain('CANARY-333')
    expectMaskedCookieHeader(result.requestHeaders)
    const progress = sent.filter((s) => s.channel === 'runner:progress')
    expect(progress.length).toBeGreaterThan(0)
    expect(JSON.stringify(progress)).not.toContain('CANARY-333')
    const runRow = testDb.prepare('SELECT results_json FROM runner_history').get() as {
      results_json: string
    }
    expect(runRow.results_json).not.toContain('CANARY-333')
    expect(historyText()).not.toContain('CANARY-333')
    const entries = consoleEntries()
    expect(entries.length).toBeGreaterThan(0)
    expect(JSON.stringify(entries)).not.toContain('CANARY-333')
  })
})

/*
 * Review 345-2, round 2 — what a hop SENT is fixed at send time.
 *
 * `/login-expiring` sets `sid=<canary>` with an absolute `Expires` ~2 s ahead
 * and redirects at once; `/echo-slow` answers only after that expiry, echoing
 * the Cookie it received. The cookie went out while valid.
 *
 * Fail-before (curl): the sidecar rebuilt each hop's Cookie AFTER curl
 * finished, from the live jar — by then the cookie had expired, the jar no
 * longer returned it, the scrubbers never learned it and the echo reached
 * History, the Console and the Run record unmasked. The axios path records the
 * header in the redirect hook as the hop goes out, so it is the parity row.
 */
const SLOW = 15_000

for (const [name, extra] of TRANSPORTS) {
  describe.skipIf(name === 'curl' && !curlOk)(
    `a hop cookie that expired before the response is still masked (${name})`,
    () => {
      it(
        'Send: History and Console hold no canary; the recorded Cookie is masked',
        async () => {
          const res = (await harness.invoke('request:send', {
            method: 'GET',
            url: `${base}/login-expiring`,
            headers: [],
            timeout: 10_000,
            _projectId: projectId,
            _workspaceId: workspaceId,
            ...extra,
          })) as { success: boolean; data?: Record<string, unknown> }
          expect(res.success).toBe(true)
          expect(res.data?.status).toBe(200)
          // The canary is live: it went out on the hop, and had expired by the answer.
          expect(echoed).toBe(`sid=${canary}`)
          expect(Date.now()).toBeGreaterThan(expiresAt)
          expect(historyText()).not.toContain('CANARY-333')
          const entries = consoleEntries()
          expect(entries).toHaveLength(1)
          expect(JSON.stringify(entries)).not.toContain('CANARY-333')
          expectMaskedCookieHeader(
            (entries[0].details as { requestHeaders?: Record<string, string> }).requestHeaders,
          )
        },
        SLOW,
      )

      it(
        'Run: result, progress, runner_history, History and Console hold no canary',
        async () => {
          if (name === 'curl') {
            // Legacy TLS bounds route the run through the curl sidecar too.
            testDb
              .prepare('UPDATE projects SET shared_settings = ? WHERE id = ?')
              .run(JSON.stringify({ tls: { minVersion: 'TLSv1' } }), projectId)
          }
          const id = randomUUID()
          const now = Date.now()
          const url = `${base}/login-expiring`
          testDb
            .prepare(
              `INSERT INTO endpoints
                (id, project_id, folder_id, name, protocol, method, path, status,
                 request_schema, sort_order, created_at, updated_at)
               VALUES (?, ?, NULL, 'Login', 'http', 'GET', ?, 'developing', ?, 0, ?, ?)`,
            )
            .run(id, projectId, url, JSON.stringify({ method: 'GET', url }), now, now)
          const res = (await harness.invoke('runner:execute', {
            projectId,
            workspaceId,
            endpointIds: [id],
          })) as {
            success: boolean
            data?: {
              results: Array<{ requestHeaders?: unknown; responseHeaders?: Record<string, string> }>
            }
          }
          expect(res.success).toBe(true)
          expect(echoed).toBe(`sid=${canary}`)
          expect(Date.now()).toBeGreaterThan(expiresAt)
          const [result] = res.data!.results
          // The transport really was the one named: curl's `-D` dump keeps the
          // server's header case, Node (axios) lower-cases every name.
          expect(Object.keys(result.responseHeaders ?? {})).toContain(
            name === 'curl' ? 'Content-Type' : 'content-type',
          )
          expect(JSON.stringify(res.data!.results)).not.toContain('CANARY-333')
          expectMaskedCookieHeader(result.requestHeaders)
          expect(JSON.stringify(sent.filter((s) => s.channel === 'runner:progress'))).not.toContain(
            'CANARY-333',
          )
          const runRow = testDb.prepare('SELECT results_json FROM runner_history').get() as {
            results_json: string
          }
          expect(runRow.results_json).not.toContain('CANARY-333')
          expect(historyText()).not.toContain('CANARY-333')
          expect(JSON.stringify(consoleEntries())).not.toContain('CANARY-333')
        },
        SLOW,
      )
    },
  )
}
