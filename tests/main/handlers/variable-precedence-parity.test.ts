/**
 * Issue #334 — Run half of the `{{var}}` precedence parity proof.
 *
 * The SAME cases as tests/renderer/variable-precedence-parity.test.ts (HTTP and
 * MCP Send), here through `runner:execute`: the URL handed to the HTTP engine
 * after the endpoint's pre-request script. Both halves green ⇒ Send and Run
 * resolve a pre-request write with one precedence (local > environment >
 * globals), whatever scope the write went to.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import crypto from 'node:crypto'
import {
  setupHandlerHarness,
  makeElectronMock,
  createTestDb,
  seedProject,
  seedWorkspace,
} from './helpers'
import { precedenceCases, type PrecedenceCase } from '../../fixtures/variable-precedence-parity'

const harness = setupHandlerHarness()
vi.mock('electron', () => ({
  ...makeElectronMock(),
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => [],
    fromWebContents: () => null,
    fromId: () => null,
  },
}))

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

const sent: string[] = []
vi.mock('../../../src/main/protocols/http.engine', () => ({
  stripUrlCredentials: (u: string) => u,
  executeHttpRequest: vi.fn(async (opts: { url: string }) => {
    sent.push(opts.url)
    return {
      status: 200,
      statusText: 'OK',
      headers: {},
      body: '{}',
      bodySize: 2,
      timing: { total: 1 },
      actualRequest: { method: 'GET', url: opts.url, headers: {}, body: '' },
    }
  }),
}))

const { registerRunnerHandlers } = await import('../../../src/main/ipc/runner.handler')

let projectId: string
let workspaceId: string

function seedCase(c: PrecedenceCase): { envId: string; endpointId: string } {
  const now = Date.now()
  const envId = crypto.randomUUID()
  testDb
    .prepare(
      `INSERT INTO environments (id, workspace_id, project_id, name, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 'Env', 1, ?, ?)`,
    )
    .run(envId, workspaceId, projectId, now, now)
  for (const [key, value] of Object.entries(c.seedEnv)) {
    testDb
      .prepare(
        `INSERT INTO environment_variables (id, environment_id, key, value, enabled) VALUES (?, ?, ?, ?, 1)`,
      )
      .run(crypto.randomUUID(), envId, key, value)
  }
  for (const [key, value] of Object.entries(c.seedGlobals)) {
    testDb
      .prepare(
        `INSERT INTO global_variables (id, workspace_id, project_id, key, value, enabled, secret, initial_value)
         VALUES (?, ?, ?, ?, ?, 1, 0, ?)`,
      )
      .run(crypto.randomUUID(), workspaceId, projectId, key, value, value)
  }
  const endpointId = crypto.randomUUID()
  testDb
    .prepare(
      `INSERT INTO endpoints (id, project_id, folder_id, name, protocol, method, path, status, request_schema, sort_order, created_at, updated_at)
       VALUES (?, ?, NULL, 'A', 'http', 'GET', '/x', 'developing', ?, 0, ?, ?)`,
    )
    .run(
      endpointId,
      projectId,
      JSON.stringify({ url: c.url, method: 'GET', preScript: c.preScript }),
      now,
      now,
    )
  return { envId, endpointId }
}

beforeEach(() => {
  harness.reset()
  sent.length = 0
  testDb = createTestDb()
  workspaceId = seedWorkspace(testDb)
  projectId = seedProject(testDb, workspaceId)
  registerRunnerHandlers()
})

describe('Run — {{var}} precedence after pre-request writes (issue #334)', () => {
  for (const c of precedenceCases) {
    it(c.name, async () => {
      const { envId, endpointId } = seedCase(c)
      const res = (await harness.invoke('runner:execute', {
        projectId,
        environmentId: envId,
        endpointIds: [endpointId],
      })) as { success: boolean; error?: string }
      expect(res.success, res.error).toBe(true)
      expect(sent).toEqual([c.expectUrl])
    })
  }
})
