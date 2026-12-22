/**
 * Issue #374 — MCP connections ignored "SSL certificate verification" and the
 * project's certificates, so a server with a self-signed or internal-CA
 * certificate could not be reached at all.
 *
 * Real handlers, real MCP engine, real TLS: the servers below are MCP servers
 * on `https`, one with a self-signed certificate (for another host name, like
 * the report's), one with a certificate issued by the fixture CA. Every way the
 * app opens an MCP connection is driven: Connect (Streamable HTTP and SSE),
 * OAuth (discovery, token, refresh), Security Scan, AI Chat and Run.
 */
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import tls from 'node:tls'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { z } from 'zod'
import {
  createTestDb,
  makeElectronMock,
  seedProject,
  seedWorkspace,
  setupHandlerHarness,
} from './helpers'
import { mockMcpServerManager } from '../../../src/main/mock-mcp/server'

const harness = setupHandlerHarness()
const sent = vi.hoisted(() => [] as Array<{ channel: string; payload: Record<string, unknown> }>)
const openExternal = vi.hoisted(() => vi.fn(async (_url: string): Promise<void> => {}))
vi.mock('electron', () => ({
  ...makeElectronMock(),
  shell: { openExternal },
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: Record<string, unknown>) =>
            sent.push({ channel, payload }),
        },
      },
    ],
    fromWebContents: () => null,
    fromId: () => null,
  },
}))

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

/** The `settings` electron-store: app Settings at the top, `project.<id>.settings` per project. */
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

const { registerMcpHandlers } = await import('../../../src/main/ipc/mcp.handler')
const { registerMcpOAuthHandlers } = await import('../../../src/main/ipc/mcp-oauth.handler')
const { registerMcpSecurityHandlers } = await import('../../../src/main/ipc/mcp-security.handler')
const { registerAiChatHandlers } = await import('../../../src/main/ipc/ai-chat.handler')
const { registerRunnerHandlers } = await import('../../../src/main/ipc/runner.handler')
const { createProjectFetch } = await import('../../../src/main/ipc/project-fetch')
const { createCertificate } = await import('../../../src/main/db/certificate.repo')
const { mcpDisconnect, mcpConnectionIds } = await import('../../../src/main/protocols/mcp.engine')

const CERTS = resolve(__dirname, '../../fixtures/certs')
const cert = (name: string): string => join(CERTS, name)
const pem = (name: string): Buffer => readFileSync(cert(name))

// ─── Servers ─────────────────────────────────────────────────────

const closers: Array<() => Promise<void>> = []

async function startHttps(
  options: https.ServerOptions,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<number> {
  const server = https.createServer(options, handler)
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

function mcpNodeHandler(): (req: IncomingMessage, res: ServerResponse) => void {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: 'tls-mcp', version: '1.0.0' })
      server.registerTool(
        'echo',
        { description: 'Echo', inputSchema: z.object({ text: z.string() }) },
        async ({ text }) => ({ content: [{ type: 'text', text }] }),
      )
      return server
    },
    { legacy: 'stateless' },
  )
  const node = toNodeHandler(handler)
  return (req, res) => void node(req, res).catch(() => res.end())
}

const SELF_SIGNED = { cert: pem('selfsigned.crt'), key: pem('selfsigned.key') }
const CA_ISSUED = { cert: pem('server.crt'), key: pem('server.key') }

let selfSignedUrl: string
let caIssuedUrl: string
/** Issued by the same CA, and answers only a client that presents a certificate. */
let mtlsPort: number

beforeAll(async () => {
  selfSignedUrl = `https://127.0.0.1:${await startHttps(SELF_SIGNED, mcpNodeHandler())}/mcp`
  caIssuedUrl = `https://127.0.0.1:${await startHttps(CA_ISSUED, mcpNodeHandler())}/mcp`
  mtlsPort = await startHttps(
    { ...CA_ISSUED, ca: pem('ca.crt'), requestCert: true, rejectUnauthorized: true },
    mcpNodeHandler(),
  )
})

afterAll(async () => {
  await mockMcpServerManager.stopAll()
  for (const close of closers) await close()
})

// ─── Project and settings ────────────────────────────────────────

let workspaceId: string
let projectId: string

beforeEach(() => {
  harness.reset()
  testDb = createTestDb()
  workspaceId = seedWorkspace(testDb)
  projectId = seedProject(testDb, workspaceId)
  settings.values = {}
  sent.length = 0
  registerMcpHandlers()
  registerMcpOAuthHandlers()
  registerMcpSecurityHandlers()
  registerAiChatHandlers()
  registerRunnerHandlers()
})

afterEach(async () => {
  for (const id of mcpConnectionIds()) await mcpDisconnect(id)
  vi.restoreAllMocks()
  testDb.close()
})

const projectSettings = (value: Record<string, unknown>): void => {
  settings.values[`project.${projectId}.settings`] = value
}
const verificationOff = (): void => projectSettings({ sslVerification: false })
const trustCa = (): unknown =>
  createCertificate({ project_id: projectId, kind: 'ca', crt_path: cert('ca.crt') })

interface Reply<T = Record<string, unknown>> {
  success: boolean
  error?: string
  errorInfo?: { kind: string }
  data?: T
}

const connect = (url: string, extra: Record<string, unknown> = {}): Promise<Reply> =>
  harness.invoke('mcp:connect', { transport: 'http', url, projectId, ...extra }) as Promise<Reply>

async function waitForEvent(channel: string): Promise<Record<string, unknown>> {
  await vi.waitFor(() => expect(sent.some((e) => e.channel === channel)).toBe(true), 20_000)
  return sent.find((e) => e.channel === channel)!.payload
}

const untrusted = (res: Reply): void => {
  expect(res.success).toBe(false)
  expect(res.errorInfo?.kind).toBe('tls-untrusted')
}

// ─── Connect ─────────────────────────────────────────────────────

describe('mcp:connect applies "SSL certificate verification" (issue #374)', () => {
  it('on (the default): a self-signed server is refused', async () => {
    untrusted(await connect(selfSignedUrl))
  })

  it('off in the project: connects, and later requests work too', async () => {
    verificationOff()
    const res = await connect(selfSignedUrl)
    expect(res.error).toBeUndefined()
    const connectionId = res.data?.connectionId
    const call = (await harness.invoke('mcp:callTool', connectionId, 'echo', {
      text: 'over tls',
    })) as Reply<{ content: unknown }>
    expect(call.data?.content).toEqual([{ type: 'text', text: 'over tls' }])
  })

  it.each(['legacy', '2026-07-28'])(
    'off in the project, protocol %s: connects',
    async (protocol) => {
      verificationOff()
      expect((await connect(selfSignedUrl, { protocol })).success).toBe(true)
    },
  )

  it('off in the app Settings: connects, also from a tab with no project', async () => {
    settings.values.sslVerification = false
    expect((await connect(selfSignedUrl)).success).toBe(true)
    expect((await connect(selfSignedUrl, { projectId: undefined })).success).toBe(true)
  })

  it('on in the project wins over off in the app Settings', async () => {
    settings.values.sslVerification = false
    projectSettings({ sslVerification: true })
    untrusted(await connect(selfSignedUrl))
  })

  it('off in the project: a legacy SSE server connects', async () => {
    const mock = await mockMcpServerManager.start({
      id: 'sse-374',
      name: 'sse',
      description: '',
      host: '127.0.0.1',
      port: 0,
      path: '/mcp',
      legacySse: true,
      authMode: 'none',
      bearerToken: null,
      latencyMs: 0,
      errorMode: { kind: 'none' },
      protocolPin: null,
      tools: [],
      resources: [],
      prompts: [],
    })
    if (!mock.ok || !mock.state.sseUrl) throw new Error('mock MCP server did not start')
    const target = new URL(mock.state.sseUrl)
    // TLS in front of the plain mock.
    const port = await startHttps(SELF_SIGNED, (req, res) => {
      const upstream = http.request(
        {
          host: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers)
          r.pipe(res)
        },
      )
      upstream.on('error', () => res.destroy())
      res.on('close', () => upstream.destroy())
      req.pipe(upstream)
    })
    const url = `https://127.0.0.1:${port}${target.pathname}`
    untrusted(await connect(url, { transport: 'sse' }))
    verificationOff()
    const res = await connect(url, { transport: 'sse' })
    expect(res.error).toBeUndefined()
    expect(res.success).toBe(true)
  })
})

describe("mcp:connect applies the project's certificates (issue #374)", () => {
  it('a server issued by an imported CA is trusted with verification on', async () => {
    untrusted(await connect(caIssuedUrl))
    trustCa()
    expect((await connect(caIssuedUrl)).success).toBe(true)
  })

  it('the imported CA does not make any other certificate trusted', async () => {
    trustCa()
    untrusted(await connect(selfSignedUrl))
  })

  it("another project's CA does not count", async () => {
    trustCa()
    const other = seedProject(testDb, workspaceId, 'Other')
    untrusted(await connect(caIssuedUrl, { projectId: other }))
  })

  it('a client certificate goes to its own host only', async () => {
    trustCa()
    createCertificate({
      project_id: projectId,
      kind: 'client',
      host: 'localhost',
      crt_path: cert('client.crt'),
      key_path: cert('client.key'),
    })
    expect((await connect(`https://localhost:${mtlsPort}/mcp`)).error).toBeUndefined()
    expect((await connect(`https://127.0.0.1:${mtlsPort}/mcp`)).success).toBe(false)
  })

  it('a client certificate that cannot be read stops the connect and says why', async () => {
    trustCa()
    createCertificate({
      project_id: projectId,
      kind: 'client',
      host: '127.0.0.1',
      crt_path: cert('missing.crt'),
      key_path: cert('client.key'),
    })
    const res = await connect(caIssuedUrl)
    expect(res.success).toBe(false)
    expect(res.error).toContain('Client certificate for 127.0.0.1 could not be loaded')
  })
})

describe('createProjectFetch', () => {
  const undici = createRequire(import.meta.url)('undici') as typeof import('undici')

  it('adds the CA to the built-in roots, so public servers stay trusted', async () => {
    trustCa()
    const RealAgent = undici.Agent
    const Agent = vi.spyOn(undici, 'Agent').mockImplementation(function (options) {
      return new RealAgent(options)
    } as never)
    const res = await createProjectFetch({ projectId, sslVerification: true })(caIssuedUrl)
    await res.body?.cancel()
    const { connect: options } = Agent.mock.calls[0][0] as { connect: tls.ConnectionOptions }
    const roots = tls.getCACertificates('default').map((c) => Buffer.from(c))
    expect(roots.length).toBeGreaterThan(50)
    expect(options.ca).toEqual([...roots, pem('ca.crt')])
    expect(options).not.toHaveProperty('rejectUnauthorized')
  })

  it('with nothing configured, and for http://, uses the global fetch', async () => {
    const Agent = vi.spyOn(undici, 'Agent')
    const global = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'))
    await createProjectFetch({ projectId, sslVerification: true })('https://mcp.example.test/mcp')
    await createProjectFetch({ projectId, sslVerification: false })('http://mcp.example.test/mcp')
    expect(global).toHaveBeenCalledTimes(2)
    expect(Agent).not.toHaveBeenCalled()
  })
})

// ─── OAuth ───────────────────────────────────────────────────────

/** One https origin that is the MCP server, its authorization server and its token endpoint. */
async function startOAuthMcp(): Promise<{ url: string; grants: string[] }> {
  const grants: string[] = []
  const mcp = mcpNodeHandler()
  let origin = ''
  const port = await startHttps(SELF_SIGNED, (req, res) => {
    const url = new URL(req.url ?? '/', origin)
    const json = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/mcp') {
      // The first token is refused, so the connect has to refresh it.
      if (req.headers.authorization === 'Bearer fresh-token-374') return mcp(req, res)
      return json(
        401,
        {},
        {
          'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        },
      )
    }
    if (url.pathname === '/.well-known/oauth-protected-resource')
      return json(200, { resource: `${origin}/mcp`, authorization_servers: [origin] })
    if (url.pathname === '/.well-known/oauth-authorization-server')
      return json(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      })
    let raw = ''
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')))
    req.on('end', () => {
      if (url.pathname === '/register')
        return json(201, { ...(JSON.parse(raw) as object), client_id: 'client-374' })
      if (url.pathname === '/token') {
        const grant = new URLSearchParams(raw).get('grant_type') ?? ''
        grants.push(grant)
        return json(200, {
          access_token: grant === 'refresh_token' ? 'fresh-token-374' : 'stale-token-374',
          refresh_token: 'refresh-token-374',
          token_type: 'Bearer',
          expires_in: 3600,
        })
      }
      json(404, {})
    })
  })
  origin = `https://127.0.0.1:${port}`
  return { url: `${origin}/mcp`, grants }
}

describe('MCP OAuth applies the same settings (issue #374)', () => {
  beforeEach(() => {
    // The "browser": signs in and comes back on the loopback redirect.
    openExternal.mockImplementation(async (target: string) => {
      const q = new URL(target).searchParams
      const back = new URL(q.get('redirect_uri') ?? '')
      back.searchParams.set('code', 'code-374')
      back.searchParams.set('state', q.get('state') ?? '')
      await (await fetch(back)).text()
    })
  })

  it('off in the project: discovery, registration, token, connect and refresh all work', async () => {
    const server = await startOAuthMcp()
    verificationOff()
    const start = (await harness.invoke('mcp:oauth:start', { url: server.url, projectId })) as Reply
    const done = await waitForEvent('mcp:oauth:done')
    expect(done).toMatchObject({ ok: true })
    const res = await connect(server.url, { oauthSessionId: start.data?.oauthSessionId })
    expect(res.error).toBeUndefined()
    expect(server.grants).toEqual(['authorization_code', 'refresh_token'])
  })

  it('on: the flow stops at the first request', async () => {
    const server = await startOAuthMcp()
    await harness.invoke('mcp:oauth:start', { url: server.url, projectId })
    const done = await waitForEvent('mcp:oauth:done')
    expect(done).toMatchObject({ ok: false, failedStep: 'probe' })
    expect(server.grants).toEqual([])
  })
})

// ─── Security Scan, AI Chat, Run ─────────────────────────────────

describe('the other MCP connections apply the same settings (issue #374)', () => {
  const scan = async (): Promise<{ error?: string; serverInfo?: { name: string } }> => {
    await harness.invoke('mcp:security:scan', {
      url: selfSignedUrl,
      transport: 'http',
      projectId,
      options: { rateLimitProbe: false, timeoutMs: 5_000 },
    })
    return (await waitForEvent('mcp:security:done')).report as { error?: string }
  }

  it('Security Scan: refused with verification on', async () => {
    expect((await scan()).error).toContain('Could not reach')
  })

  it('Security Scan: off in the project, the server is scanned', async () => {
    verificationOff()
    const report = await scan()
    expect(report.error).toBeUndefined()
    expect(report.serverInfo?.name).toBe('tls-mcp')
  })

  it('AI Chat "Load tools"', async () => {
    const load = (): Promise<Reply> =>
      harness.invoke(
        'aichat:listServerTools',
        {
          id: 's',
          name: 'S',
          connect: { transport: 'http', url: selfSignedUrl, protocol: 'auto' },
          disabledTools: [],
        },
        { projectId },
      ) as Promise<Reply>
    expect((await load()).success).toBe(false)
    verificationOff()
    expect((await load()).data?.tools).toEqual([{ name: 'echo', description: 'Echo' }])
  })

  it('Run gives the same answer as Connect', async () => {
    const id = crypto.randomUUID()
    const url = selfSignedUrl
    const schema = {
      url,
      method: 'GET',
      metadata: {
        mcp: {
          transport: 'http',
          url,
          customHeaders: [],
          envVars: [],
          auth: { type: 'none' },
          protocol: 'auto',
          call: { capabilityTab: 'tools', selectedTool: 'echo', toolArgs: '{"text":"from a run"}' },
        },
      },
    }
    testDb
      .prepare(
        `INSERT INTO endpoints
          (id, project_id, folder_id, name, protocol, method, path, status,
           request_schema, sort_order, created_at, updated_at)
         VALUES (?, ?, NULL, 'Echo', 'mcp', 'GET', ?, 'developing', ?, 0, 1, 1)`,
      )
      .run(id, projectId, url, JSON.stringify(schema))
    const run = async (): Promise<{ error?: string; responseBody?: string }> => {
      const res = (await harness.invoke('runner:execute', {
        projectId,
        workspaceId,
        endpointIds: [id],
        persistResponses: true,
      })) as Reply<{ results: Array<{ error?: string; responseBody?: string }> }>
      return res.data!.results[0]
    }
    expect((await run()).error).toContain('TLS certificate not trusted')
    verificationOff()
    const row = await run()
    expect(row.error).toBeUndefined()
    expect(row.responseBody).toContain('from a run')
  })
})
