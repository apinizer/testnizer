/**
 * Project settings → Certificates, where it did not reach or reached too far:
 *
 *  - A project with an imported CA refused every publicly trusted server:
 *    Node's `ca` option (and curl's `--cacert`) replaces the default roots.
 *  - AI Chat's calls to the model provider ignored the SSL setting and the
 *    certificates.
 *  - The Security Scan reported a server issued by an imported CA as untrusted,
 *    and could not inspect a server that requires a client certificate.
 *
 * Real handlers, engines and TLS servers. The "public" server is the fixture
 * CA's: the default roots are replaced with that CA for the test.
 */
import { readFileSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import tls from 'node:tls'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createTestDb,
  makeElectronMock,
  seedProject,
  seedWorkspace,
  setupHandlerHarness,
} from './helpers'

const harness = setupHandlerHarness()
const sent = vi.hoisted(() => [] as Array<{ channel: string; payload: Record<string, unknown> }>)
vi.mock('electron', () => {
  const win = {
    id: 1,
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }),
    },
  }
  return {
    ...makeElectronMock(),
    BrowserWindow: {
      getFocusedWindow: () => null,
      getAllWindows: () => [win],
      fromWebContents: () => win,
      fromId: () => win,
    },
  }
})

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

const settings = vi.hoisted(() => ({ values: {} as Record<string, unknown> }))
class FakeStore {
  get(key: string): unknown {
    return settings.values[key]
  }
  set(key: string, value: unknown): void {
    settings.values[key] = value
  }
}
vi.mock('electron-store', () => ({ default: FakeStore }))

const { registerRequestHandlers, certificateTlsMaterial } =
  await import('../../../src/main/ipc/request.handler')
const { registerAiChatHandlers } = await import('../../../src/main/ipc/ai-chat.handler')
const { registerMcpSecurityHandlers } = await import('../../../src/main/ipc/mcp-security.handler')
const { projectInspectTls } = await import('../../../src/main/ipc/project-fetch')
const { executeViaCurl } = await import('../../../src/main/protocols/curl-shim')
const { createCertificate } = await import('../../../src/main/db/certificate.repo')

const CERTS = resolve(__dirname, '../../fixtures/certs')
const cert = (name: string): string => join(CERTS, name)
const pem = (name: string): Buffer => readFileSync(cert(name))

const closers: Array<() => Promise<void>> = []

async function start(
  server: http.Server | https.Server,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<number> {
  server.on('request', handler)
  server.on('tlsClientError', () => {})
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  closers.push(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections()
        server.close(() => done())
      }),
  )
  return (server.address() as AddressInfo).port
}

/** Answers GET with JSON and a chat completion POST with a one-word stream. */
function answer(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"ok":true}')
    return
  }
  req.resume()
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n')
}

const CA_ISSUED = { cert: pem('server.crt'), key: pem('server.key') }
let caIssuedPort: number
let selfSignedPort: number
let mtlsPort: number

beforeAll(async () => {
  caIssuedPort = await start(https.createServer(CA_ISSUED), answer)
  selfSignedPort = await start(
    https.createServer({ cert: pem('selfsigned.crt'), key: pem('selfsigned.key') }),
    answer,
  )
  mtlsPort = await start(
    https.createServer({
      ...CA_ISSUED,
      ca: pem('ca.crt'),
      requestCert: true,
      rejectUnauthorized: true,
      // TLS 1.3 reports the missing client certificate only after the handshake.
      maxVersion: 'TLSv1.2',
    }),
    answer,
  )
})

afterAll(async () => {
  for (const close of closers) await close()
})

let projectId: string

beforeEach(() => {
  harness.reset()
  testDb = createTestDb()
  projectId = seedProject(testDb, seedWorkspace(testDb))
  settings.values = {}
  sent.length = 0
  registerRequestHandlers()
  registerAiChatHandlers()
  registerMcpSecurityHandlers()
})

afterEach(() => {
  vi.restoreAllMocks()
  testDb.close()
})

const addCa = (file: string): unknown =>
  createCertificate({ project_id: projectId, kind: 'ca', crt_path: cert(file) })
const addClientCert = (): unknown =>
  createCertificate({
    project_id: projectId,
    kind: 'client',
    host: '127.0.0.1',
    crt_path: cert('client.crt'),
    key_path: cert('client.key'),
  })

async function waitForEvent(...channels: string[]): Promise<(typeof sent)[number]> {
  await vi.waitFor(() => expect(sent.some((e) => channels.includes(e.channel))).toBe(true), 20_000)
  return sent.find((e) => channels.includes(e.channel))!
}

// ─── An imported CA is added to the default roots ────────────────

describe('an imported CA does not replace the default roots', () => {
  /** The fixture CA plays the public one; the project imports an unrelated CA. */
  beforeEach(() => {
    vi.spyOn(tls, 'getCACertificates').mockReturnValue([pem('ca.crt').toString()])
    addCa('selfsigned.crt')
  })

  it('Send still reaches a publicly trusted server', async () => {
    const res = (await harness.invoke('request:send', {
      method: 'GET',
      url: `https://127.0.0.1:${caIssuedPort}/`,
      headers: [],
      params: [],
      sslVerification: true,
      _projectId: projectId,
    })) as { success: boolean; data?: { status: number; error?: string } }
    expect(res.data?.error).toBeUndefined()
    expect(res.data?.status).toBe(200)
  })

  it('so does a request on the curl path (legacy TLS)', async () => {
    const res = await executeViaCurl({
      method: 'GET',
      url: `https://127.0.0.1:${caIssuedPort}/`,
      headers: [],
      timeout: 10_000,
      sslVerification: true,
      certificates: { caCerts: [pem('selfsigned.crt')] },
    })
    expect(res.error).toBeUndefined()
    expect(res.status).toBe(200)
  })

  it('MQTT and GraphQL subscriptions get the same list', () => {
    const material = certificateTlsMaterial({ caCerts: [pem('selfsigned.crt')] })
    expect(material.ca).toEqual([pem('ca.crt'), pem('selfsigned.crt')])
    expect(certificateTlsMaterial({})).toEqual({})
  })
})

// ─── AI Chat provider calls ──────────────────────────────────────

describe('AI Chat provider calls follow the project', () => {
  const ask = async (port: number): Promise<{ channel: string; error?: unknown }> => {
    sent.length = 0
    await harness.invoke('aichat:send', {
      provider: 'custom',
      url: `https://127.0.0.1:${port}/v1/chat/completions`,
      model: 'm',
      prompt: 'hi',
      projectId,
    })
    const { channel, payload } = await waitForEvent('aichat:done', 'aichat:error')
    return { channel, error: payload.error }
  }

  it('SSL certificate verification: on refuses a self-signed gateway, off reaches it', async () => {
    expect((await ask(selfSignedPort)).channel).toBe('aichat:error')
    settings.values[`project.${projectId}.settings`] = { sslVerification: false }
    expect(await ask(selfSignedPort)).toEqual({ channel: 'aichat:done' })
    expect(sent.find((e) => e.channel === 'aichat:chunk')?.payload.delta).toBe('hello')
  })

  it('an imported CA and a client certificate are used', async () => {
    expect((await ask(caIssuedPort)).channel).toBe('aichat:error')
    addCa('ca.crt')
    expect(await ask(caIssuedPort)).toEqual({ channel: 'aichat:done' })
    expect((await ask(mtlsPort)).channel).toBe('aichat:error')
    addClientCert()
    expect(await ask(mtlsPort)).toEqual({ channel: 'aichat:done' })
  })
})

// ─── Security Scan: the TLS check ────────────────────────────────

describe('the Security Scan inspects TLS with the project’s certificates', () => {
  const tlsFinding = async (port: number): Promise<Record<string, unknown>> => {
    settings.values[`project.${projectId}.settings`] = { sslVerification: false }
    await harness.invoke('mcp:security:scan', {
      url: `https://127.0.0.1:${port}/mcp`,
      transport: 'http',
      projectId,
      options: { rateLimitProbe: false, timeoutMs: 5_000 },
    })
    await vi.waitFor(() => {
      expect(
        sent.some(
          (e) =>
            e.channel === 'mcp:security:finding' &&
            (e.payload.finding as { id: string }).id === 'transport.tls',
        ),
      ).toBe(true)
    }, 20_000)
    return sent
      .map((e) => e.payload.finding as Record<string, unknown>)
      .find((f) => f?.id === 'transport.tls')!
  }

  it('a server issued by an imported CA is trusted', async () => {
    addCa('ca.crt')
    expect(await tlsFinding(caIssuedPort)).toMatchObject({ status: 'pass' })
  })

  it('without the CA it is still reported, even with verification off', async () => {
    const finding = await tlsFinding(caIssuedPort)
    expect(finding.status).toBe('fail')
    expect(finding.detail).toContain('The chain is not trusted')
  })

  it('a server that requires a client certificate can be inspected with one', async () => {
    addCa('ca.crt')
    const inspect = projectInspectTls(projectId)
    const target = { host: '127.0.0.1', port: mtlsPort, timeoutMs: 5_000 }
    expect((await inspect(target)).ok).toBe(false)
    addClientCert()
    expect(await inspect(target)).toMatchObject({ ok: true, authorized: true })
  })
})
