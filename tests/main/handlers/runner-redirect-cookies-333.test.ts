/**
 * Issue #333 on the Run path (Send≡Run): Run, Test Suite and Scheduler send
 * HTTP rows through the same `executeHttpRequest` as Send, so a cookie set by
 * a redirect hop must reach the next hop and the next row of the run too.
 *
 * Driven through `runner:execute` against a real local server — the engine is
 * NOT mocked.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  createTestDb,
  makeElectronMock,
  seedProject,
  seedWorkspace,
  setupHandlerHarness,
} from './helpers'

const harness = setupHandlerHarness()
vi.mock('electron', () => ({ ...makeElectronMock() }))

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

class FakeStore {
  get(): unknown {
    return undefined
  }
  set(): void {}
}
vi.mock('electron-store', () => ({ default: FakeStore }))

const { registerRunnerHandlers } = await import('../../../src/main/ipc/runner.handler')

let server: Server
let base = ''
/** The Cookie header each `/check` call carried, in order. */
const checks: Array<string | undefined> = []

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/set') {
      res.writeHead(302, { Location: '/check', 'Set-Cookie': 'session=abc123; Path=/' })
      res.end()
      return
    }
    checks.push(req.headers.cookie)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ cookies: req.headers.cookie ?? null }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

let workspaceId: string
let projectId: string

beforeEach(() => {
  harness.reset()
  testDb = createTestDb()
  workspaceId = seedWorkspace(testDb)
  projectId = seedProject(testDb, workspaceId)
  checks.length = 0
  registerRunnerHandlers()
})
afterEach(() => {
  testDb.close()
})

function seedGet(url: string, sortOrder: number): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  testDb
    .prepare(
      `INSERT INTO endpoints
        (id, project_id, folder_id, name, protocol, method, path, status,
         request_schema, sort_order, created_at, updated_at)
       VALUES (?, ?, NULL, ?, 'http', 'GET', ?, 'developing', ?, ?, ?, ?)`,
    )
    .run(id, projectId, url, url, JSON.stringify({ method: 'GET', url }), sortOrder, now, now)
  return id
}

describe('issue #333 — Run: cookies set by a redirect hop', () => {
  it('the 302 cookie reaches the redirected /check and the next row of the run', async () => {
    const ids = [seedGet(`${base}/set`, 0), seedGet(`${base}/check`, 1)]
    const res = (await harness.invoke('runner:execute', {
      projectId,
      workspaceId,
      endpointIds: ids,
    })) as { success: boolean; data?: { results: Array<{ status: number | null }> } }
    expect(res.success).toBe(true)
    expect(res.data!.results.map((r) => r.status)).toEqual([200, 200])
    expect(checks).toEqual(['session=abc123', 'session=abc123'])
  })
})
