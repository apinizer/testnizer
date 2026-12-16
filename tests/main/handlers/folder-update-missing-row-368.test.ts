/**
 * Issue #368 — Settings on the APIs tree's PROJECT ROOT showed "Folder settings
 * saved" and stored nothing. The root row's id is `project-<id>` (built by
 * `workspace.store` `buildTreeFromDB`), not a `folders` row, so `folder:update`
 * reached `projectRepo.updateFolder`, which returns `undefined` for a missing
 * row, and the handler wrapped that as `{ success: true }`.
 *
 * Same class as issue #269: an update of a row that does not exist is a
 * failure with the `notFound` marker, never a success. The Tests panel's suite
 * folder settings already refused a missing folder; they now carry the same
 * marker so the shared FolderSettingsModal words both the same way.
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

const harness = setupHandlerHarness()
vi.mock('electron', () => makeElectronMock())

let testDb: ReturnType<typeof createTestDb>
vi.mock('../../../src/main/db/database', () => ({ getDb: () => testDb }))

const { registerProjectHandlers } = await import('../../../src/main/ipc/project.handler')
const { registerTestSuiteHandlers } = await import('../../../src/main/ipc/test-suite.handler')

type Res = { success: boolean; data?: unknown; error?: string; notFound?: boolean }

const BEARER = JSON.stringify({ type: 'bearer', bearer: { token: '{{accessToken}}' } })
const SETTINGS = { auth: BEARER, pre_script: "pm.environment.set('a', 1)", post_script: null }

let projectId: string

beforeEach(() => {
  harness.reset()
  testDb = createTestDb()
  projectId = seedProject(testDb, seedWorkspace(testDb))
  registerProjectHandlers()
  registerTestSuiteHandlers()
})

async function createFolder(name: string): Promise<string> {
  const res = (await harness.invoke('folder:create', { project_id: projectId, name })) as {
    success: boolean
    data: { id: string }
  }
  expect(res.success).toBe(true)
  return res.data.id
}

describe('folder:update of a row that does not exist (issue #368)', () => {
  it('the project root id (`project-<id>`) fails with the notFound marker, nothing written', async () => {
    const before = testDb.prepare('SELECT COUNT(*) AS n FROM folders').get() as { n: number }

    const res = (await harness.invoke('folder:update', `project-${projectId}`, SETTINGS)) as Res

    expect(res.success).toBe(false)
    expect(res.notFound).toBe(true)
    expect(res.error).toMatch(/not found/i)
    const after = testDb.prepare('SELECT COUNT(*) AS n FROM folders').get() as { n: number }
    expect(after.n).toBe(before.n)
  })

  it('a folder deleted since the dialog opened fails with the notFound marker', async () => {
    const id = await createFolder('Gone')
    await harness.invoke('folder:delete', id)

    const res = (await harness.invoke('folder:update', id, SETTINGS)) as Res

    expect(res.success).toBe(false)
    expect(res.notFound).toBe(true)
  })

  it('a real folder still saves its auth and scripts (no false notFound)', async () => {
    const id = await createFolder('Payments')

    const res = (await harness.invoke('folder:update', id, SETTINGS)) as Res

    expect(res.success).toBe(true)
    expect(res.notFound).toBeUndefined()
    const row = testDb
      .prepare('SELECT auth, pre_script, post_script FROM folders WHERE id = ?')
      .get(id) as { auth: string | null; pre_script: string | null; post_script: string | null }
    expect(row.auth).toBe(BEARER)
    expect(row.pre_script).toContain("pm.environment.set('a', 1)")
    expect(row.post_script).toBeNull()
  })

  it('a real folder rename still succeeds', async () => {
    const id = await createFolder('Old name')
    const res = (await harness.invoke('folder:update', id, { name: 'New name' })) as Res
    expect(res.success).toBe(true)
    const row = testDb.prepare('SELECT name FROM folders WHERE id = ?').get(id) as { name: string }
    expect(row.name).toBe('New name')
  })
})

describe('testSuiteFolder:updateSettings of a missing folder (issue #368 parity)', () => {
  it('fails with the same notFound marker', async () => {
    const res = (await harness.invoke('testSuiteFolder:updateSettings', 'gone', SETTINGS)) as Res
    expect(res.success).toBe(false)
    expect(res.notFound).toBe(true)
  })

  it('a real suite folder still saves', async () => {
    const now = Date.now()
    const suite = crypto.randomUUID()
    testDb
      .prepare(
        `INSERT INTO test_suites (id, project_id, name, sort_order, created_at, updated_at)
         VALUES (?, ?, 'Suite', 0, ?, ?)`,
      )
      .run(suite, projectId, now, now)
    const folder = crypto.randomUUID()
    testDb
      .prepare(
        `INSERT INTO test_suite_folders (id, suite_id, parent_id, name, sort_order, created_at)
         VALUES (?, ?, NULL, 'Setup', 0, ?)`,
      )
      .run(folder, suite, now)

    const res = (await harness.invoke('testSuiteFolder:updateSettings', folder, SETTINGS)) as Res

    expect(res.success).toBe(true)
    expect(res.notFound).toBeUndefined()
  })
})
