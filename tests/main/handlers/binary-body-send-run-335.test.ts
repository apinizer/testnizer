/**
 * Issue #335 — a binary body reaches the server as the file's bytes, on Send
 * (`request:send`) AND Run (`runner:execute`): both go through
 * `executeHttpRequest`, so Send ≡ Run.
 *
 * And what is RECORDED about that body: the Console entry, the Run result and
 * its `runner_history` row carry the engine's summary (`<file name, N bytes>`),
 * the History row keeps the configured body (type + path). None of them may
 * hold base64 or the raw bytes decoded as text.
 *
 * Real handlers, real engine, a local server that captures the raw bytes; a
 * fake window captures `console:log`; electron-store is a fake so the
 * (machine-local) "read files outside the working directory" setting is on.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createTestDb,
  makeElectronMock,
  seedProject,
  seedWorkspace,
  setupHandlerHarness,
} from './helpers'

interface ConsoleEntry {
  category: string
  details?: { requestBody?: string }
}
let consoleEntries: ConsoleEntry[] = []

const harness = setupHandlerHarness()
vi.mock('electron', () => ({
  ...makeElectronMock(),
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, entry: unknown) => {
            if (channel === 'console:log') consoleEntries.push(entry as ConsoleEntry)
          },
        },
      },
    ],
    fromWebContents: () => null,
    fromId: () => null,
  },
}))

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

const storeState = vi.hoisted(() => ({ values: {} as Record<string, unknown> }))
class FakeStore {
  get(key: string): unknown {
    return storeState.values[key]
  }
  set(): void {}
}
vi.mock('electron-store', () => ({ default: FakeStore }))

const { registerRequestHandlers } = await import('../../../src/main/ipc/request.handler')
const { registerRunnerHandlers } = await import('../../../src/main/ipc/runner.handler')

const dir = mkdtempSync(join(tmpdir(), 'testnizer-335h-'))
// "Hello Testnizer" + bytes that are not valid UTF-8 (0xff, 0x80) and a NUL.
const BYTES = Buffer.concat([
  Buffer.from('Hello Testnizer', 'utf8'),
  Buffer.from([0x00, 0xff, 0x10, 0x80, 0x0a]),
])
const FILE = join(dir, 'upload.bin')
writeFileSync(FILE, BYTES)
const SUMMARY = `<file upload.bin, ${BYTES.length} bytes>`
const BASE64 = BYTES.toString('base64')

let server: Server
let base = ''
let received: { bytes: Buffer; contentLength?: string } | null = null

beforeAll(
  () =>
    new Promise<void>((resolve) => {
      server = createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          received = { bytes: Buffer.concat(chunks), contentLength: req.headers['content-length'] }
          res.writeHead(200, { 'Content-Type': 'text/plain' })
          res.end('ok')
        })
      })
      server.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        resolve()
      })
    }),
)
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

let projectId = ''

beforeEach(() => {
  harness.reset()
  testDb = createTestDb()
  projectId = seedProject(testDb, seedWorkspace(testDb))
  storeState.values = {
    [`project.${projectId}.settings`]: { readFilesOutsideWorkingDirectory: true },
  }
  received = null
  consoleEntries = []
  registerRequestHandlers()
  registerRunnerHandlers()
})

const BODY = { type: 'binary', binaryPath: FILE }

/** No recorded text may carry the payload as base64 or as decoded bytes. */
function expectNoPayload(text: string | undefined | null): void {
  expect(text ?? '').not.toContain(BASE64)
  expect(text ?? '').not.toContain('Hello Testnizer')
}

describe('Send (request:send) — binary body (issue #335)', () => {
  it('the server receives the file bytes; Content-Length is the file size', async () => {
    const res = (await harness.invoke('request:send', {
      method: 'POST',
      url: `${base}/upload`,
      body: BODY,
      _projectId: projectId,
    })) as { success: boolean; data?: { status?: number; actualRequest?: { body?: string } } }
    expect(res.data?.status).toBe(200)
    expect(received?.bytes.equals(BYTES)).toBe(true)
    expect(received?.contentLength).toBe(String(BYTES.length))
    // What the renderer keeps as the sent request (and a saved example's `sent`).
    expect(res.data?.actualRequest?.body).toBe(SUMMARY)
  })

  it('Console and History record the summary / configured body, never the payload', async () => {
    await harness.invoke('request:send', {
      method: 'POST',
      url: `${base}/upload`,
      body: BODY,
      _projectId: projectId,
    })
    const entry = consoleEntries.find((e) => e.category === 'response')
    expect(entry?.details?.requestBody).toBe(SUMMARY)

    const row = testDb.prepare('SELECT request_snapshot FROM history').get() as {
      request_snapshot: string
    }
    expectNoPayload(row.request_snapshot)
    expect(JSON.parse(row.request_snapshot).body).toEqual(BODY)
  })
})

function seedEndpoint(url = `${base}/upload`, body: unknown = BODY): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  testDb
    .prepare(
      `INSERT INTO endpoints (id, project_id, folder_id, name, protocol, method, path, status,
         request_schema, sort_order, created_at, updated_at)
       VALUES (?, ?, NULL, 'Upload', 'http', 'POST', '/upload', 'developing', ?, 0, ?, ?)`,
    )
    .run(
      id,
      projectId,
      JSON.stringify({ method: 'POST', url, body, auth: { type: 'none' } }),
      now,
      now,
    )
  return id
}

describe('Run (runner:execute) — the same bytes (Send ≡ Run)', () => {
  it('the server receives the file bytes; the result and run history carry the summary', async () => {
    const res = (await harness.invoke('runner:execute', {
      projectId,
      endpointIds: [seedEndpoint()],
    })) as {
      data?: { results: Array<{ status: number | null; error?: string; requestBody?: string }> }
    }
    const result = res.data!.results[0]
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(200)
    expect(received?.bytes.equals(BYTES)).toBe(true)
    expect(received?.contentLength).toBe(String(BYTES.length))
    expect(result.requestBody).toBe(SUMMARY)

    const entry = consoleEntries.find((e) => e.category === 'response')
    expect(entry?.details?.requestBody).toBe(SUMMARY)

    const runRow = testDb.prepare('SELECT results_json FROM runner_history').get() as {
      results_json: string
    }
    expect(runRow.results_json).toContain(SUMMARY)
    expectNoPayload(runRow.results_json)
  })
})

/** A port nothing listens on — the request fails at the transport layer. */
async function deadPort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

type RunResult = {
  status: number | null
  error?: string
  errorInfo?: { kind: string; detail?: string; code?: string; message: string }
  requestBody?: string
}

async function runOne(url: string, body: unknown = BODY): Promise<RunResult> {
  const res = (await harness.invoke('runner:execute', {
    projectId,
    endpointIds: [seedEndpoint(url, body)],
  })) as { data?: { results: RunResult[] } }
  return res.data!.results[0]
}

/**
 * No response → no engine `actualRequest`: the Run record falls back to the
 * configured body (`requestBodyToString`), which had no binary branch and
 * recorded nothing. It now records the engine's summary.
 */
describe('Run — a binary request that got no response still records the summary', () => {
  it('unreachable target: the error is the transport failure, the body is `<file name, N bytes>`', async () => {
    const r = await runOne(`http://127.0.0.1:${await deadPort()}/upload`)
    expect(r.status).toBeNull()
    expect(r.error).toBeTruthy()
    expect(r.requestBody).toBe(SUMMARY)
    const runRow = testDb.prepare('SELECT results_json FROM runner_history').get() as {
      results_json: string
    }
    expect(runRow.results_json).toContain(SUMMARY)
    expectNoPayload(runRow.results_json)
  })

  it('an unreadable file: the read error, and the name without a size', async () => {
    const missing = join(dir, 'missing.bin')
    const r = await runOne(`${base}/upload`, { type: 'binary', binaryPath: missing })
    // English by design: the report / History text is main's one-liner.
    expect(r.error).toContain(`Cannot read the body file: ${missing}.`)
    expect(r.requestBody).toBe('<file missing.bin>')
    expect(received).toBeNull()
  })

  /*
   * Review 342-1 follow-up: the Run row carries the CLASSIFIED error too, so the
   * results pane writes it in the UI language exactly like the Send response
   * pane (renderer half: `tests/renderer/binary-body-read-error-i18n-335.test.tsx`).
   */
  it('an unreadable file: the row and its run history carry the classified error', async () => {
    const missing = join(dir, 'missing.bin')
    const r = await runOne(`${base}/upload`, { type: 'binary', binaryPath: missing })
    expect(r.errorInfo).toMatchObject({ kind: 'body-file', detail: missing, code: 'ENOENT' })
    const runRow = testDb.prepare('SELECT results_json FROM runner_history').get() as {
      results_json: string
    }
    const stored = JSON.parse(runRow.results_json) as RunResult[]
    expect(stored[0].errorInfo).toMatchObject({ kind: 'body-file', detail: missing })
  })

  it('a transport failure: the row carries the classified connection error', async () => {
    const r = await runOne(`http://127.0.0.1:${await deadPort()}/upload`)
    expect(r.errorInfo?.kind).toBe('refused')
  })

  it('a secret value inside the classified error is masked like the error text', async () => {
    const SECRET = 'Sekr3tFolderName'
    const now = Date.now()
    const wsId = (
      testDb.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(projectId) as {
        workspace_id: string
      }
    ).workspace_id
    testDb
      .prepare(
        `INSERT INTO environments (id, workspace_id, project_id, name, is_active, created_at, updated_at)
         VALUES ('env1', ?, ?, 'Dev', 1, ?, ?)`,
      )
      .run(wsId, projectId, now, now)
    testDb
      .prepare(
        `INSERT INTO environment_variables (id, environment_id, key, value, enabled, secret, initial_value)
         VALUES ('v1', 'env1', 'secret', ?, 1, 1, NULL)`,
      )
      .run(SECRET)
    const missing = join(dir, SECRET, 'missing.bin')
    const r = await runOne(`${base}/upload`, { type: 'binary', binaryPath: missing })
    expect(r.errorInfo?.kind).toBe('body-file')
    expect(JSON.stringify(r)).not.toContain(SECRET)
    const runRow = testDb.prepare('SELECT results_json FROM runner_history').get() as {
      results_json: string
    }
    expect(runRow.results_json).not.toContain(SECRET)
  })
})

/**
 * Issue #357 — rows older builds imported from Postman keep the file path in
 * `content`, not `binaryPath`. Send and Run read it as the file and send its
 * bytes (both go through `executeHttpRequest`, so Send ≡ Run).
 */
describe('issue #357 — a row whose file path is in content (older Postman imports)', () => {
  const LEGACY = { type: 'binary', content: FILE }

  it('Send: the server receives the file bytes', async () => {
    const res = (await harness.invoke('request:send', {
      method: 'POST',
      url: `${base}/upload`,
      body: LEGACY,
      _projectId: projectId,
    })) as { success: boolean; data?: { status?: number; actualRequest?: { body?: string } } }
    expect(res.data?.status).toBe(200)
    expect(received?.bytes.equals(BYTES)).toBe(true)
    expect(res.data?.actualRequest?.body).toBe(SUMMARY)
  })

  it('Run: the server receives the same bytes', async () => {
    const r = await runOne(`${base}/upload`, LEGACY)
    expect(r.error).toBeUndefined()
    expect(r.status).toBe(200)
    expect(received?.bytes.equals(BYTES)).toBe(true)
    expect(r.requestBody).toBe(SUMMARY)
  })
})
