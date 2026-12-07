/**
 * Issue #327 — `initDatabase()` reports whether this launch created the
 * database. `auth:launchState` shows the Welcome screen only on that launch,
 * so the report must be false for every later launch of the same profile.
 *
 * Real files in a temp userData folder (electron mocked so
 * `app.getPath('userData')` points there), like pre-migration-backup.test.ts.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = mkdtempSync(path.join(os.tmpdir(), 'testnizer-db-created-'))
const state = { dir: root }

vi.mock('electron', () => ({
  app: { getPath: (_: string): string => state.dir },
  ipcMain: { handle: (): void => {} },
  dialog: {},
  safeStorage: { isEncryptionAvailable: (): boolean => false },
}))

import { initDatabase, closeDatabase } from '../../src/main/db/database'

const BUILD = { version: '1.6.0', build: 'abcdef0' }

let counter = 0
function freshDir(): string {
  counter += 1
  const dir = path.join(root, `case-${counter}`)
  mkdirSync(dir, { recursive: true })
  state.dir = dir
  return dir
}

beforeEach(() => {
  closeDatabase()
})

afterAll(() => {
  closeDatabase()
  rmSync(root, { recursive: true, force: true })
})

describe('initDatabase().created (issue #327)', () => {
  it('true when there was no database file, false on every later launch', () => {
    freshDir()
    expect(initDatabase({ build: BUILD }).created).toBe(true)
    closeDatabase()
    expect(initDatabase({ build: BUILD }).created).toBe(false)
    closeDatabase()
    // An update (another build) is not a new profile either.
    expect(initDatabase({ build: { version: '1.6.1', build: 'fedcba9' } }).created).toBe(false)
  })

  it('true for an empty file (SQLite opens it as a new database)', () => {
    const dir = freshDir()
    writeFileSync(path.join(dir, 'testnizer.db'), '')
    expect(initDatabase({ build: BUILD }).created).toBe(true)
  })

  it('true when a corrupt file was quarantined and recreated', () => {
    const dir = freshDir()
    writeFileSync(path.join(dir, 'testnizer.db'), Buffer.from('NOT_A_VALID_SQLITE_FILE_XYZ'))
    const result = initDatabase({ build: BUILD })
    expect(result.recovered).toBe(true)
    expect(result.created).toBe(true)
  })
})
