/**
 * What the certificate work left behind on other paths:
 *
 *  - HTTP Send and Run offered the client certificate of the first host to the
 *    host it redirects to, on both transports (axios and curl).
 *  - MCP, AI Chat and gRPC went out directly past the proxy of the project or
 *    the app.
 *  - AI Chat answered "fetch failed" where every other connection says what
 *    happened and what to do.
 *
 * Real handlers and engines, TLS servers and a CONNECT proxy.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { TLSSocket } from 'node:tls'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closedPort, startConnectProxy, type ConnectProxy } from '../../helpers/connect-proxy'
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

const { registerRequestHandlers, loadCertificatesFor, redirectCertificates } =
  await import('../../../src/main/ipc/request.handler')
const { registerAiChatHandlers } = await import('../../../src/main/ipc/ai-chat.handler')
const { registerMcpHandlers } = await import('../../../src/main/ipc/mcp.handler')
const { registerGrpcHandlers } = await import('../../../src/main/ipc/grpc.handler')
const { registerRunnerHandlers } = await import('../../../src/main/ipc/runner.handler')
const { projectInspectTls } = await import('../../../src/main/ipc/project-fetch')
const { executeViaCurl } = await import('../../../src/main/protocols/curl-shim')
const { createCertificate } = await import('../../../src/main/db/certificate.repo')

const CERTS = resolve(__dirname, '../../fixtures/certs')
const cert = (name: string): string => join(CERTS, name)
const pem = (name: string): Buffer => readFileSync(cert(name))
const CA_ISSUED = { cert: pem('server.crt'), key: pem('server.key') }

const closers: Array<() => Promise<void> | void> = []
/** Common name of the client certificate each request came with. */
const peers: Array<string | string[] | undefined> = []

const mcpServer = toNodeHandler(
  createMcpHandler(() => new McpServer({ name: 'net-mcp', version: '1.0.0' }), {
    legacy: 'stateless',
  }),
)

/** Redirects `/to?url=…`, serves MCP on `/mcp`, answers a chat POST with a one-word stream, else JSON. */
function answer(req: IncomingMessage, res: ServerResponse): void {
  if (req.url === '/mcp') return void mcpServer(req, res).catch(() => res.end())
  req.resume()
  const to = new URL(req.url ?? '/', 'https://x').searchParams.get('url')
  if (to) return void res.writeHead(302, { Location: to }).end()
  peers.push((req.socket as TLSSocket).getPeerCertificate?.().subject?.CN)
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}')
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n')
}

async function start(options: https.ServerOptions): Promise<number> {
  const server = https.createServer(options, answer)
  server.on('tlsClientError', () => {})
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  closers.push(() => {
    server.closeAllConnections()
    server.close()
  })
  return (server.address() as AddressInfo).port
}

let protoPath: string
async function startGrpc(): Promise<number> {
  protoPath = join(mkdtempSync(join(tmpdir(), 'testnizer-net-')), 'net.proto')
  writeFileSync(
    protoPath,
    'syntax = "proto3"; package net; message Msg { string text = 1; }\n' +
      'service Echo { rpc Unary (Msg) returns (Msg); }',
  )
  const loaded = grpc.loadPackageDefinition(protoLoader.loadSync(protoPath)) as unknown as {
    net: { Echo: grpc.ServiceClientConstructor }
  }
  const server = new grpc.Server()
  server.addService(loaded.net.Echo.service, {
    Unary: (_call: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { text: 'hello' }),
  })
  const credentials = grpc.ServerCredentials.createSsl(null, [
    { private_key: CA_ISSUED.key, cert_chain: CA_ISSUED.cert },
  ])
  const port = await new Promise<number>((done, fail) =>
    server.bindAsync('127.0.0.1:0', credentials, (err, p) => (err ? fail(err) : done(p))),
  )
  closers.push(() => server.forceShutdown())
  return port
}

/** Asks for a client certificate, takes the connection without one too. */
let port: number
let mtlsPort: number
let selfSignedPort: number
let grpcPort: number
let proxy: ConnectProxy

beforeAll(async () => {
  const ask = { ...CA_ISSUED, ca: pem('ca.crt'), requestCert: true }
  port = await start({ ...ask, rejectUnauthorized: false })
  mtlsPort = await start({ ...ask, rejectUnauthorized: true })
  selfSignedPort = await start({ cert: pem('selfsigned.crt'), key: pem('selfsigned.key') })
  grpcPort = await startGrpc()
})

afterAll(async () => {
  for (const close of closers) await close()
})

let projectId: string
let workspaceId: string

beforeEach(async () => {
  harness.reset()
  testDb = createTestDb()
  workspaceId = seedWorkspace(testDb)
  projectId = seedProject(testDb, workspaceId)
  settings.values = {}
  sent.length = 0
  peers.length = 0
  proxy = await startConnectProxy()
  registerRequestHandlers()
  registerAiChatHandlers()
  registerMcpHandlers()
  registerGrpcHandlers()
  registerRunnerHandlers()
  createCertificate({ project_id: projectId, kind: 'ca', crt_path: cert('ca.crt') })
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await proxy.close()
  testDb.close()
})

const addClient = (host: string): unknown =>
  createCertificate({
    project_id: projectId,
    kind: 'client',
    host,
    crt_path: cert('client.crt'),
    key_path: cert('client.key'),
  })

// ─── Redirects ───────────────────────────────────────────────────

interface Sent {
  status?: number
  error?: string
}

const redirectUrl = (to: number): string =>
  `https://127.0.0.1:${port}/to?url=${encodeURIComponent(`https://localhost:${to}/`)}`

const sendAxios = async (url: string, extra: Record<string, unknown> = {}): Promise<Sent> => {
  const res = (await harness.invoke('request:send', {
    method: 'GET',
    url,
    headers: [],
    params: [],
    _projectId: projectId,
    ...extra,
  })) as { data?: Sent; error?: string }
  return res.data ?? { error: res.error }
}

/** Runs one saved request, with the project's settings. */
const run = async (saved: {
  protocol: string
  url: string
  schema: Record<string, unknown>
}): Promise<Sent> => {
  const id = crypto.randomUUID()
  testDb
    .prepare(
      `INSERT INTO endpoints
        (id, project_id, folder_id, name, protocol, method, path, status,
         request_schema, sort_order, created_at, updated_at)
       VALUES (?, ?, NULL, 'Saved', ?, 'GET', ?, 'developing', ?, 0, 1, 1)`,
    )
    .run(id, projectId, saved.protocol, saved.url, JSON.stringify(saved.schema))
  const res = (await harness.invoke('runner:execute', {
    projectId,
    workspaceId,
    endpointIds: [id],
    persistResponses: true,
  })) as { data?: { results: Sent[] } }
  return res.data!.results[0]
}

const TRANSPORTS: Array<[string, (url: string) => Promise<Sent>]> = [
  ['axios', (url) => sendAxios(url)],
  ['axios through a proxy', (url) => sendAxios(url, { proxy: proxy.setting() })],
  [
    'Run',
    (url) =>
      run({ protocol: 'http', url, schema: { url, method: 'GET', headers: [], params: [] } }),
  ],
  [
    'curl',
    (url) =>
      executeViaCurl({
        method: 'GET',
        url,
        headers: [],
        timeout: 10_000,
        projectId,
        ...loadCertificatesFor(projectId, url),
        ...redirectCertificates(projectId),
      }) as Promise<Sent>,
  ],
]

describe.each(TRANSPORTS)('HTTP redirect to another host (%s)', (_name, send) => {
  it('does not offer it the client certificate of the first host', async () => {
    addClient('127.0.0.1')
    expect(await send(redirectUrl(port))).toMatchObject({ status: 200 })
    expect(peers).toEqual([undefined])
  })

  it('offers it the client certificate configured for it', async () => {
    addClient('localhost')
    expect(await send(redirectUrl(mtlsPort))).toMatchObject({ status: 200 })
    expect(peers).toEqual(['test-client'])
  })

  it('reports a client certificate of the other host that cannot be read', async () => {
    createCertificate({
      project_id: projectId,
      kind: 'client',
      host: 'localhost',
      crt_path: cert('missing.crt'),
      key_path: cert('client.key'),
    })
    const { error } = await send(redirectUrl(port))
    expect(error).toContain('Client certificate for localhost could not be loaded')
    expect(peers).toEqual([])
  })

  it('keeps the certificate on a redirect within the host', async () => {
    addClient('127.0.0.1')
    const to = encodeURIComponent(`https://127.0.0.1:${mtlsPort}/`)
    expect(await send(`https://127.0.0.1:${port}/to?url=${to}`)).toMatchObject({ status: 200 })
    expect(peers).toEqual(['test-client'])
  })
})

// ─── Proxy ───────────────────────────────────────────────────────

/** `null` = it worked, else the error shown. */
type Outcome = string | null

const aiChat = async (
  to: number,
): Promise<{ channel: string; payload: Record<string, unknown> }> => {
  sent.length = 0
  await harness.invoke('aichat:send', {
    provider: 'custom',
    url: `https://127.0.0.1:${to}/v1/chat/completions`,
    model: 'm',
    prompt: 'hi',
    projectId,
  })
  const ended = (): (typeof sent)[number] | undefined =>
    sent.find((e) => e.channel === 'aichat:done' || e.channel === 'aichat:error')
  await vi.waitFor(() => expect(ended()).toBeDefined(), 20_000)
  return ended()!
}
const CALLS: Array<[string, (to?: number) => Promise<Outcome>, () => number]> = [
  [
    'AI Chat',
    async (to = port) => {
      const { channel, payload } = await aiChat(to)
      return channel === 'aichat:done' ? null : String(payload.error)
    },
    () => port,
  ],
  [
    'MCP',
    async (to = port) => {
      const res = (await harness.invoke('mcp:connect', {
        transport: 'http',
        url: `https://127.0.0.1:${to}/mcp`,
        projectId,
        timeoutMs: 4_000,
      })) as { success: boolean; error?: string; data?: { connectionId: string } }
      if (!res.success) return res.error ?? 'failed'
      await harness.invoke('mcp:disconnect', res.data?.connectionId)
      return null
    },
    () => port,
  ],
  [
    'gRPC',
    async (to = grpcPort) => {
      const res = (await harness.invoke('grpc:execute', {
        serverAddress: `127.0.0.1:${to}`,
        protoPath,
        serviceName: 'net.Echo',
        methodName: 'Unary',
        requestBody: '{"text":"hi"}',
        timeout: 4_000,
        useTls: true,
        _projectId: projectId,
      })) as { data?: { grpcStatus?: number; error?: string }; error?: string }
      return res.data?.grpcStatus === 0 ? null : (res.data?.error ?? res.error ?? 'failed')
    },
    () => grpcPort,
  ],
]

describe.each(CALLS)('%s and the proxy setting', (_name, call, target) => {
  const targets = (): string[] => [...new Set(proxy.connects.map((c) => c.target))]
  const LOGIN = { username: 'user', password: 'p@ss:word' }

  it('goes through the proxy of the project, with its login', async () => {
    settings.values = { [`project.${projectId}.settings`]: { proxy: proxy.setting(LOGIN) } }
    expect(await call()).toBeNull()
    expect(targets()).toEqual([`127.0.0.1:${target()}`])
    const basic = `Basic ${Buffer.from('user:p@ss:word').toString('base64')}`
    expect(proxy.connects[0].authorization).toBe(basic)
  })

  it('goes through the proxy of the app when the project has none', async () => {
    settings.values = { proxy: proxy.setting() }
    expect(await call()).toBeNull()
    expect(targets()).toEqual([`127.0.0.1:${target()}`])
  })

  it('goes out directly to a bypassed host, and with "No proxy" in the project', async () => {
    settings.values = { proxy: { ...proxy.setting(), bypass: '127.0.0.1' } }
    expect(await call()).toBeNull()
    settings.values = {
      proxy: proxy.setting(),
      [`project.${projectId}.settings`]: { proxy: { mode: 'none' } },
    }
    expect(await call()).toBeNull()
    expect(targets()).toEqual([])
  })

  it('names the proxy when the proxy is what fails', async () => {
    proxy.answer = '407'
    settings.values = { proxy: proxy.setting() }
    const refused = await call()
    expect(refused).toContain('Proxy connection failed')
    expect(refused).toContain(`127.0.0.1:${proxy.port}`)
    settings.values = { proxy: { ...proxy.setting(), port: await closedPort() } }
    const down = await call()
    expect(down).toContain('Proxy connection failed')
  })

  it('names the server when the server is what fails', async () => {
    settings.values = { proxy: proxy.setting() }
    const untrusted = await call(selfSignedPort)
    expect(untrusted).not.toMatch(/proxy/i)
  })

  it('refuses a SOCKS proxy instead of going out directly', async () => {
    settings.values = { proxy: { ...proxy.setting(), proxyType: 'socks' } }
    expect(await call()).toContain('SOCKS proxies are not supported yet')
  })
})

it("Run's MCP calls go through the proxy", async () => {
  settings.values = { proxy: proxy.setting() }
  const url = `https://127.0.0.1:${port}/mcp`
  const mcp = {
    transport: 'http',
    url,
    customHeaders: [],
    envVars: [],
    auth: { type: 'none' },
    protocol: 'auto',
    call: { capabilityTab: 'tools', selectedTool: 'echo', toolArgs: '{}' },
  }
  await run({ protocol: 'mcp', url, schema: { url, method: 'GET', metadata: { mcp } } })
  expect(new Set(proxy.connects.map((c) => c.target))).toEqual(new Set([`127.0.0.1:${port}`]))
})

it('gRPC reflection uses the proxy and names it when it fails', async () => {
  settings.values = { proxy: proxy.setting() }
  const reflect = async (): Promise<string | undefined> =>
    (
      (await harness.invoke('grpc:reflect', {
        address: `127.0.0.1:${grpcPort}`,
        useTls: true,
        _projectId: projectId,
      })) as { error?: string }
    ).error
  // The server offers no reflection: its own answer came through the tunnel.
  expect(await reflect()).toContain('UNIMPLEMENTED')
  expect(proxy.connects[0].target).toBe(`127.0.0.1:${grpcPort}`)
  proxy.answer = '502'
  expect(await reflect()).toContain('Proxy connection failed')
})

it('a gRPC stream uses the proxy and names it when it fails', async () => {
  settings.values = { proxy: proxy.setting() }
  proxy.answer = '502'
  await harness.invoke('grpc:bidiStream', {
    serverAddress: `127.0.0.1:${grpcPort}`,
    protoPath,
    serviceName: 'net.Echo',
    methodName: 'Unary',
    timeout: 4_000,
    useTls: true,
    responseStream: false,
    _projectId: projectId,
  })
  const failure = (): unknown =>
    sent.find((e) => e.channel === 'grpc:streamEvent' && e.payload.type === 'error')?.payload.error
  await vi.waitFor(() => expect(failure()).toContain('Proxy connection failed'), 4_000)
  expect(proxy.connects[0].target).toBe(`127.0.0.1:${grpcPort}`)
})

it('the Security Scan inspects TLS through the proxy', async () => {
  settings.values = { proxy: proxy.setting() }
  const inspect = projectInspectTls(projectId)
  const result = await inspect({ host: '127.0.0.1', port, timeoutMs: 4_000 })
  expect(result).toMatchObject({ ok: true, authorized: true })
  expect(proxy.connects.map((c) => c.target)).toEqual([`127.0.0.1:${port}`])
})

it('gRPC still reads the environment when no proxy is configured', async () => {
  vi.stubEnv('grpc_proxy', proxy.origin)
  vi.stubEnv('no_grpc_proxy', '')
  vi.stubEnv('no_proxy', '')
  expect(await CALLS[2][1]()).toBeNull()
  expect(proxy.connects).toHaveLength(1)
  settings.values = { proxy: { mode: 'system' } }
  expect(await CALLS[2][1]()).toBeNull()
  expect(proxy.connects).toHaveLength(2)
  // "No proxy" means none, the environment's included.
  settings.values = { proxy: { mode: 'none' } }
  expect(await CALLS[2][1]()).toBeNull()
  expect(proxy.connects).toHaveLength(2)
})

// ─── AI Chat errors ──────────────────────────────────────────────

describe('AI Chat says what went wrong', () => {
  it('an untrusted certificate', async () => {
    const { payload } = await aiChat(selfSignedPort)
    expect(payload.error).toContain('TLS certificate not trusted')
    expect(payload.errorInfo).toMatchObject({
      kind: 'tls-untrusted',
      target: `127.0.0.1:${selfSignedPort}`,
    })
  })
  it('a refused connection', async () => {
    const { payload } = await aiChat(await closedPort())
    expect(payload.error).toContain('Connection refused')
  })
})
