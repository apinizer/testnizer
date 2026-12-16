/**
 * Issue #357 — a file (binary) body survives Postman and Insomnia import and
 * export. The app keeps the file path in `body.binaryPath` (the Body tab writes
 * it, the engine reads it); the converters used to write / read `content`, so
 * the imported row had no file and Send / Run sent an empty body.
 *
 * Also: a Postman form-data file field with several files becomes one row per
 * file (what Postman sends), and a row an older build imported (path in
 * `content`) exports with its path.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'testnizer-357-'))

vi.mock('electron', () => ({
  app: { getPath: (_: string): string => tmpDir },
  ipcMain: { handle: (): void => {} },
  dialog: {},
  safeStorage: { isEncryptionAvailable: (): boolean => false },
}))
vi.mock('../../src/main/protocols/grpc.engine', () => ({ loadProto: () => Promise.resolve({}) }))

import { initDatabase, getDb } from '../../src/main/db/database'
import {
  bodyToPostman,
  exportAsInsomnia,
  exportAsPostman,
  importInsomnia,
  mapInsomniaBodyToUi,
} from '../../src/main/ipc/import-export.handler'
import { mapPostmanBody } from '../../src/main/import/postman/body'
import { importPostman } from '../../src/main/import/postman'
import { normalizeBinaryBody } from '../../src/shared/binary-body'

let projectId = ''

beforeAll(() => {
  initDatabase()
})

beforeEach(() => {
  const db = getDb()
  projectId = randomUUID()
  const ws = db.prepare('SELECT id FROM workspaces LIMIT 1').get() as { id: string }
  const now = Date.now()
  db.prepare(
    `INSERT INTO projects (id, workspace_id, name, description, type, sort_order, created_at, updated_at)
     VALUES (?, ?, 'P357', NULL, 'http', 0, ?, ?)`,
  ).run(projectId, ws.id, now, now)
})

function addEndpoint(name: string, body: unknown): void {
  const now = Date.now()
  getDb()
    .prepare(
      `INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
       VALUES (?, ?, NULL, ?, NULL, 'http', 'POST', '/up', 'developing', ?, NULL, 0, ?, ?)`,
    )
    .run(
      randomUUID(),
      projectId,
      name,
      JSON.stringify({ method: 'POST', url: 'https://x.test/up', body }),
      now,
      now,
    )
}

function bodiesByName(): Record<string, Record<string, unknown>> {
  const rows = getDb()
    .prepare('SELECT name, request_schema FROM endpoints WHERE project_id = ?')
    .all(projectId) as Array<{ name: string; request_schema: string }>
  return Object.fromEntries(
    rows.map((r) => [
      r.name,
      (JSON.parse(r.request_schema) as { body: Record<string, unknown> }).body,
    ]),
  )
}

describe('Postman import — file body (issue #357)', () => {
  it('mode "file" with src → binary body with binaryPath', () => {
    const warnings: string[] = []
    const body = mapPostmanBody({ mode: 'file', file: { src: 'data/upload.bin' } }, 'Up', warnings)
    expect(body).toEqual({ type: 'binary', binaryPath: 'data/upload.bin' })
    expect(warnings).toEqual([])
  })

  it('an absolute src keeps the Working directory note', () => {
    const warnings: string[] = []
    const body = mapPostmanBody({ mode: 'file', file: { src: '/tmp/upload.bin' } }, 'Up', warnings)
    expect(body).toEqual({ type: 'binary', binaryPath: '/tmp/upload.bin' })
    expect(warnings.join('\n')).toContain('"/tmp/upload.bin" is absolute')
  })

  it('no src but inline content → text body with that content, and a note', () => {
    const warnings: string[] = []
    const body = mapPostmanBody({ mode: 'file', file: { content: 'raw bytes' } }, 'Up', warnings)
    expect(body).toEqual({ type: 'text', content: 'raw bytes' })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('"Up"')
  })

  it('no file chosen in Postman → binary body without a file, and a note', () => {
    const warnings: string[] = []
    const body = mapPostmanBody({ mode: 'file', file: {} }, 'Up', warnings)
    expect(body).toEqual({ type: 'binary' })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('Body tab')
  })

  it('a form-data file field with several files → one row per file, same key', () => {
    const body = mapPostmanBody({
      mode: 'formdata',
      formdata: [{ key: 'docs', type: 'file', src: ['a/one.pdf', 'b/two.pdf'] }],
    })
    expect(body.type).toBe('form-data')
    expect(
      body.formData?.map((r) => ({
        key: r.key,
        value: r.value,
        type: r.type,
        filePath: r.filePath,
      })),
    ).toEqual([
      { key: 'docs', value: 'one.pdf', type: 'file', filePath: 'a/one.pdf' },
      { key: 'docs', value: 'two.pdf', type: 'file', filePath: 'b/two.pdf' },
    ])
  })

  it('a whole collection: the imported row carries binaryPath', async () => {
    const collection = {
      info: {
        name: 'Files',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      },
      item: [
        {
          name: 'Upload',
          request: {
            method: 'POST',
            url: 'https://x.test/up',
            body: { mode: 'file', file: { src: 'upload.bin' } },
          },
        },
      ],
    }
    await importPostman(projectId, JSON.stringify(collection))
    expect(bodiesByName().Upload).toEqual({ type: 'binary', binaryPath: 'upload.bin' })
  })
})

describe('Postman v2.1 export — file body (issue #357)', () => {
  it('a file chosen in the app exports as file.src', () => {
    expect(bodyToPostman({ type: 'binary', binaryPath: 'upload.bin' } as never)).toEqual({
      mode: 'file',
      file: { src: 'upload.bin' },
    })
  })

  it('a row an older build imported (path in content) exports with its path', () => {
    expect(bodyToPostman({ type: 'binary', content: 'old/upload.bin' } as never)).toEqual({
      mode: 'file',
      file: { src: 'old/upload.bin' },
    })
  })

  it('export → import keeps the path', async () => {
    addEndpoint('Upload', { type: 'binary', binaryPath: 'data/upload.bin' })
    const doc = exportAsPostman(projectId)
    const before = projectId
    // Fresh project for the re-import.
    const db = getDb()
    projectId = randomUUID()
    const ws = db.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(before) as {
      workspace_id: string
    }
    const now = Date.now()
    db.prepare(
      `INSERT INTO projects (id, workspace_id, name, description, type, sort_order, created_at, updated_at)
       VALUES (?, ?, 'P357b', NULL, 'http', 0, ?, ?)`,
    ).run(projectId, ws.workspace_id, now, now)
    await importPostman(projectId, doc)
    expect(bodiesByName().Upload).toEqual({ type: 'binary', binaryPath: 'data/upload.bin' })
  })
})

describe('Insomnia — file body (issue #357)', () => {
  it('import: { mimeType: application/octet-stream, fileName } → binary body', () => {
    expect(
      mapInsomniaBodyToUi({
        mimeType: 'application/octet-stream',
        fileName: '/tmp/up.bin',
      } as never),
    ).toEqual({ type: 'binary', binaryPath: '/tmp/up.bin' })
  })

  it('import: a fileName body under another content type is still a file body', () => {
    expect(mapInsomniaBodyToUi({ mimeType: 'image/png', fileName: 'logo.png' } as never)).toEqual({
      type: 'binary',
      binaryPath: 'logo.png',
    })
  })

  it('export → import keeps the path, for a new row and for an old (content) row', async () => {
    addEndpoint('New', { type: 'binary', binaryPath: 'data/new.bin' })
    addEndpoint('Old', { type: 'binary', content: 'data/old.bin' })
    const doc = JSON.parse(exportAsInsomnia(projectId)) as {
      resources: Array<{ _type: string; name?: string; body?: Record<string, unknown> }>
    }
    const req = (n: string) => doc.resources.find((r) => r._type === 'request' && r.name === n)
    expect(req('New')?.body).toEqual({
      mimeType: 'application/octet-stream',
      fileName: 'data/new.bin',
    })
    expect(req('Old')?.body).toEqual({
      mimeType: 'application/octet-stream',
      fileName: 'data/old.bin',
    })

    const db = getDb()
    const ws = db.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(projectId) as {
      workspace_id: string
    }
    projectId = randomUUID()
    const now = Date.now()
    db.prepare(
      `INSERT INTO projects (id, workspace_id, name, description, type, sort_order, created_at, updated_at)
       VALUES (?, ?, 'P357c', NULL, 'http', 0, ?, ?)`,
    ).run(projectId, ws.workspace_id, now, now)
    await importInsomnia(projectId, JSON.stringify(doc))
    const bodies = bodiesByName()
    expect(bodies.New).toEqual({ type: 'binary', binaryPath: 'data/new.bin' })
    expect(bodies.Old).toEqual({ type: 'binary', binaryPath: 'data/old.bin' })
  })
})

describe('normalizeBinaryBody — rows older builds wrote (issue #357)', () => {
  it('a binary body with the path in content reads as binaryPath', () => {
    expect(normalizeBinaryBody({ type: 'binary', content: 'up.bin' })).toEqual({
      type: 'binary',
      binaryPath: 'up.bin',
    })
  })

  it('binaryPath wins over content; other bodies are returned unchanged', () => {
    const chosen = { type: 'binary', binaryPath: 'new.bin', content: 'old.bin' }
    expect(normalizeBinaryBody(chosen)).toBe(chosen)
    const text = { type: 'text', content: 'up.bin' }
    expect(normalizeBinaryBody(text)).toBe(text)
    const empty = { type: 'binary', content: '' }
    expect(normalizeBinaryBody(empty)).toBe(empty)
  })

  it('multi-line content is not a path and is left alone', () => {
    const odd = { type: 'binary', content: 'line one\nline two' }
    expect(normalizeBinaryBody(odd)).toBe(odd)
  })
})
