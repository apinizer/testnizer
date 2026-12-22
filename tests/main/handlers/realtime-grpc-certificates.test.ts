/**
 * Project settings → Certificates on WebSocket, SSE, Socket.IO and gRPC: the
 * project's CA and client certificates were not used there, while the error
 * message told the user to import the CA certificate (the issue #374 defect on
 * the other protocols).
 *
 * Real handlers and engines against real TLS servers: one issued by the fixture
 * CA, one that also requires a client certificate, one self-signed.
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
import { Server as SocketIOServer } from 'socket.io'
import { WebSocketServer } from 'ws'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startConnectProxy, type ConnectProxy } from '../../helpers/connect-proxy'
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

const { registerWebSocketHandlers } = await import('../../../src/main/ipc/websocket.handler')
const { registerSseHandlers } = await import('../../../src/main/ipc/sse.handler')
const { registerSocketIOHandlers } = await import('../../../src/main/ipc/socketio.handler')
const { registerGrpcHandlers } = await import('../../../src/main/ipc/grpc.handler')
const { createCertificate } = await import('../../../src/main/db/certificate.repo')
const { socketIODisconnectAll } = await import('../../../src/main/protocols/socketio.engine')

const CERTS = resolve(__dirname, '../../fixtures/certs')
const cert = (name: string): string => join(CERTS, name)
const pem = (name: string): Buffer => readFileSync(cert(name))
const CA_ISSUED = { cert: pem('server.crt'), key: pem('server.key') }
/** Asks for a client certificate and accepts the connection without one. */
const OBSERVER = { ...CA_ISSUED, ca: pem('ca.crt'), requestCert: true, rejectUnauthorized: false }
/** Common name of the client certificate `OBSERVER` was shown, per request. */
const peers: Array<string | string[] | undefined> = []
const CLIENT_CHECK = { ca: pem('ca.crt'), requestCert: true, rejectUnauthorized: true }

// ─── Servers ─────────────────────────────────────────────────────

const closers: Array<() => Promise<void> | void> = []

/** WebSocket, SSE (GET and POST) and Socket.IO (v2 to v4 clients) on one TLS port. */
async function startWeb(options: https.ServerOptions): Promise<number> {
  const server = https.createServer(options, (req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.startsWith('/socket.io')) return
    req.resume()
    const to = new URL(req.url ?? '/', 'https://x').searchParams.get('to')
    if (to) return void res.writeHead(307, { Location: to }).end()
    if (options === OBSERVER) {
      peers.push((req.socket as TLSSocket).getPeerCertificate().subject?.CN)
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: hello\n\n')
  })
  server.on('tlsClientError', () => {})
  const io = new SocketIOServer(server, { allowEIO3: true })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/ws') wss.handleUpgrade(req, socket, head, () => {})
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  closers.push(async () => {
    for (const c of wss.clients) c.terminate()
    const closed = new Promise<void>((done) => io.close(() => done()))
    server.closeAllConnections()
    await closed
  })
  return (server.address() as AddressInfo).port
}

const PROTO = `syntax = "proto3";
package certs;
service Echo {
  rpc Unary (Msg) returns (Msg);
  rpc Down (Msg) returns (stream Msg);
  rpc Up (stream Msg) returns (Msg);
  rpc Both (stream Msg) returns (stream Msg);
}
message Msg { string text = 1; }
`
let protoPath: string

async function startGrpc(clientCheck: boolean): Promise<number> {
  const loaded = grpc.loadPackageDefinition(protoLoader.loadSync(protoPath)) as unknown as {
    certs: { Echo: grpc.ServiceClientConstructor }
  }
  const server = new grpc.Server()
  const msg = { text: 'hello' }
  server.addService(loaded.certs.Echo.service, {
    Unary: (_call: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, msg),
    Down: (call: grpc.ServerWritableStream<unknown, unknown>) => {
      call.write(msg)
      call.end()
    },
    Up: (call: grpc.ServerReadableStream<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      call.on('data', () => {})
      call.on('end', () => cb(null, msg))
    },
    Both: (call: grpc.ServerDuplexStream<unknown, unknown>) => {
      call.write(msg)
      call.end()
    },
  })
  const credentials = grpc.ServerCredentials.createSsl(
    clientCheck ? pem('ca.crt') : null,
    [{ private_key: CA_ISSUED.key, cert_chain: CA_ISSUED.cert }],
    clientCheck,
  )
  const port = await new Promise<number>((done, fail) =>
    server.bindAsync('127.0.0.1:0', credentials, (err, p) => (err ? fail(err) : done(p))),
  )
  closers.push(() => server.forceShutdown())
  return port
}

/** `[web port, gRPC port]` of the server that asks for no client certificate, and of the one that does. */
let plain: [number, number]
let mtls: [number, number]
let selfSignedPort: number
let observerPort: number
let proxy: ConnectProxy

beforeAll(async () => {
  protoPath = join(mkdtempSync(join(tmpdir(), 'testnizer-certs-')), 'certs.proto')
  writeFileSync(protoPath, PROTO)
  plain = [await startWeb(CA_ISSUED), await startGrpc(false)]
  mtls = [await startWeb({ ...CA_ISSUED, ...CLIENT_CHECK }), await startGrpc(true)]
  selfSignedPort = await startWeb({ cert: pem('selfsigned.crt'), key: pem('selfsigned.key') })
  observerPort = await startWeb(OBSERVER)
  proxy = await startConnectProxy()
  closers.push(() => proxy.close())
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
  registerWebSocketHandlers()
  registerSseHandlers()
  registerSocketIOHandlers()
  registerGrpcHandlers()
})

afterEach(async () => {
  for (const { id, channel } of open.splice(0)) await harness.invoke(channel, id)
  socketIODisconnectAll()
  testDb.close()
})

// ─── Connecting ──────────────────────────────────────────────────

const open: Array<{ id: string; channel: string }> = []

interface Reply {
  success: boolean
  error?: string
  data?: { connectionId?: string; streamId?: string; grpcStatus?: number; error?: string }
}
/** The failure's text; `null` = connected. */
type Attempt = (ports: [number, number], extra?: Record<string, unknown>) => Promise<string | null>

const connecting =
  (channel: string, closeChannel: string, payload: (port: number) => Record<string, unknown>) =>
  async ([port]: [number, number], extra: Record<string, unknown> = {}): Promise<string | null> => {
    const res = (await harness.invoke(channel, {
      ...payload(port),
      _projectId: projectId,
      ...extra,
    })) as Reply
    if (!res.success) return res.error ?? 'failed'
    open.push({ id: res.data!.connectionId!, channel: closeChannel })
    return null
  }

const socketIO = (version: string, transport: string): Attempt =>
  connecting('socketio:connect', 'socketio:disconnect', (port) => ({
    url: `https://127.0.0.1:${port}`,
    settings: { version, transport, retryCount: 0, handshakeTimeout: 4_000 },
  }))

const grpcCall =
  (channel: string, methodName: string): Attempt =>
  async ([, port]) => {
    sent.length = 0
    const res = (await harness.invoke(channel, {
      serverAddress: `127.0.0.1:${port}`,
      protoPath,
      serviceName: 'certs.Echo',
      methodName,
      requestBody: '{"text":"hi"}',
      messages: ['{"text":"hi"}'],
      timeout: 4_000,
      useTls: true,
      responseStream: true,
      _projectId: projectId,
    })) as Reply
    if (!res.success) return res.error ?? 'failed'
    if (!res.data?.streamId)
      return res.data?.grpcStatus === 0 ? null : (res.data?.error ?? 'failed')
    const events = (): Array<Record<string, unknown>> =>
      sent.filter((e) => e.channel === 'grpc:streamEvent').map((e) => e.payload)
    await vi.waitFor(() => expect(events().some((e) => e.type !== 'metadata')).toBe(true), 6_000)
    const first = events().find((e) => e.type !== 'metadata')!
    return first.type === 'data' ? null : JSON.stringify(first)
  }

/** The test server offers no reflection: once TLS is up, that is what the error says. */
const reflect: Attempt = async ([, port]) => {
  const res = (await harness.invoke('grpc:reflect', {
    address: `127.0.0.1:${port}`,
    useTls: true,
    _projectId: projectId,
  })) as Reply
  return res.error?.includes('UNIMPLEMENTED') ? null : (res.error ?? 'failed')
}

const WEB: Array<[string, Attempt]> = [
  [
    'WebSocket',
    connecting('ws:connect', 'ws:disconnect', (p) => ({ url: `wss://127.0.0.1:${p}/ws` })),
  ],
  [
    'SSE (GET)',
    connecting('sse:connect', 'sse:disconnect', (p) => ({ url: `https://127.0.0.1:${p}/sse` })),
  ],
  [
    'SSE (POST)',
    connecting('sse:connect', 'sse:disconnect', (p) => ({
      url: `https://127.0.0.1:${p}/sse`,
      method: 'POST',
      body: '{}',
    })),
  ],
  ['Socket.IO v4 over WebSocket', socketIO('4', 'websocket')],
  ['Socket.IO v4 over polling', socketIO('4', 'polling')],
  ['Socket.IO v2 over WebSocket', socketIO('2', 'websocket')],
  ['Socket.IO v2 over polling', socketIO('2', 'polling')],
]
const GRPC: Array<[string, Attempt]> = [
  ['gRPC unary', grpcCall('grpc:execute', 'Unary')],
  ['gRPC server stream', grpcCall('grpc:serverStream', 'Down')],
  ['gRPC client stream', grpcCall('grpc:clientStream', 'Up')],
  ['gRPC bidi stream', grpcCall('grpc:bidiStream', 'Both')],
  ['gRPC reflection', reflect],
]

const addCa = (): unknown =>
  createCertificate({ project_id: projectId, kind: 'ca', crt_path: cert('ca.crt') })
const addClient = (host: string, files: Record<string, string>): unknown =>
  createCertificate({ project_id: projectId, kind: 'client', host, ...files })
const PEM = { crt_path: cert('client.crt'), key_path: cert('client.key') }

// ─── Tests ───────────────────────────────────────────────────────

describe.each([...WEB, ...GRPC])('%s', (_name, attempt) => {
  it('trusts a server issued by an imported CA, and only then', async () => {
    expect(await attempt(plain)).not.toBeNull()
    addCa()
    expect(await attempt(plain)).toBeNull()
  })

  it('presents the client certificate configured for the host', async () => {
    addCa()
    addClient('localhost', PEM)
    expect(await attempt(mtls)).not.toBeNull()
    addClient('127.0.0.1', PEM)
    expect(await attempt(mtls)).toBeNull()
  })

  it('does not connect without a client certificate it cannot read, and says why', async () => {
    addCa()
    addClient('127.0.0.1', { ...PEM, crt_path: cert('missing.crt') })
    expect(await attempt(plain)).toContain('Client certificate for 127.0.0.1 could not be loaded')
  })
})

describe.each(WEB)('%s through a proxy', (_name, attempt) => {
  it('uses the same certificates', async () => {
    addCa()
    addClient('127.0.0.1', PEM)
    const before = proxy.connects.length
    expect(await attempt(mtls, { proxy: proxy.setting() })).toBeNull()
    expect(proxy.connects.length).toBeGreaterThan(before)
  })
})

describe.each(WEB.slice(1, 3))('%s, redirected to another host', (_name, attempt) => {
  it.each([false, true])('keeps the client certificate from it (proxy: %s)', async (proxied) => {
    addCa()
    addClient('127.0.0.1', PEM)
    peers.length = 0
    const extra = {
      url: `https://127.0.0.1:${mtls[0]}/redirect?to=${encodeURIComponent(`https://localhost:${observerPort}/sse`)}`,
      ...(proxied ? { proxy: proxy.setting() } : {}),
    }
    expect(await attempt(mtls, extra)).toBeNull()
    expect(peers).toEqual([undefined])
  })
})

it('gRPC takes a PKCS#12 client certificate', async () => {
  addCa()
  createCertificate({
    project_id: projectId,
    kind: 'client',
    host: '127.0.0.1',
    pfx_path: cert('client.p12'),
    passphrase: 'testpassword',
  })
  expect(await GRPC[0][1](mtls)).toBeNull()
})

it('SSE, which has no SSL switch of its own, follows "SSL certificate verification"', async () => {
  const [, get] = WEB[1]
  const target: [number, number] = [selfSignedPort, 0]
  expect(await get(target)).toContain('TLS certificate not trusted')
  settings.values[`project.${projectId}.settings`] = { sslVerification: false }
  expect(await get(target)).toBeNull()
  expect(await get(target, { proxy: proxy.setting() })).toBeNull()
})
