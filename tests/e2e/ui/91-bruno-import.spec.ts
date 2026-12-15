/**
 * Issue #355 — a Bruno collection through the Import UI: Bruno card →
 * "Import folder…" → the collection summary → destination folder (named
 * after the collection) → Import → the report → the request sends with the
 * collection variable resolved and its assertion in the Tests tab.
 *
 * The collection is WRITTEN HERE in Bru lang (a temp folder), so its request
 * can target the local echo server. A .zip of the same folder goes through
 * the "Click to select a Bruno file" button; a Postman file under the Bruno
 * card is refused in the modal with its reason.
 *
 * Folders and files are picked through the REAL `import:bruno:pick` IPC: the
 * main process's `dialog.showOpenDialog` is patched to return the temp path;
 * main reads the collection and hands the modal a one-time handle.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import archiver from 'archiver'
import { expect, type ElectronApplication } from '@playwright/test'
import { uiTest } from './_setup'
import {
  closeAllTabs,
  dismissOverlays,
  ensureCanonicalProject,
  navigateSidebar,
} from '../helpers/ui/bootstrap'
import { openImportDropdown, refreshWorkspaceTree } from '../helpers/ui/import-flow'
import { getActiveProjectId, listEndpointsByProject } from '../helpers/ui/assert-ipc'
import { treeClearSearch, treeOpenNode, treeSearch } from '../helpers/ui/tree'
import { sendAndReadBody } from '../helpers/ui/http-extra'
import { localHttpBin } from '../helpers/test-servers'

const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)

/** Make the next open dialog return `target`; returns the restore function. */
async function pickWithDialog(
  app: ElectronApplication,
  target: string,
): Promise<() => Promise<void>> {
  await app.evaluate(({ dialog }, p) => {
    const d = dialog as unknown as Record<string, unknown>
    if (!d.__orig355bruno) d.__orig355bruno = d.showOpenDialog
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
  }, target)
  return async () => {
    await app.evaluate(({ dialog }) => {
      const d = dialog as unknown as Record<string, unknown>
      if (d.__orig355bruno) {
        d.showOpenDialog = d.__orig355bruno
        delete d.__orig355bruno
      }
    })
  }
}

interface Collection {
  dir: string
  name: string
  requestName: string
  variable: string
}

/** A Bru lang collection: a collection variable, a folder with a header, one request, a README. */
function writeCollection(id: string): Collection {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `testnizer-355bruno-${id}-`))
  const name = `Bruno E2E ${id}`
  const requestName = `brunoecho${id}`
  const variable = `brunoSrc${id}`
  const write = (rel: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  write('bruno.json', JSON.stringify({ version: '1', name, type: 'collection' }, null, 2))
  write('collection.bru', `vars:pre-request {\n  ${variable}: bruno\n}\n`)
  write('echo/folder.bru', 'meta {\n  name: Echo\n  seq: 1\n}\n\nheaders {\n  X-Folder: echo\n}\n')
  write(
    'echo/get.bru',
    [
      'meta {',
      `  name: ${requestName}`,
      '  type: http',
      '  seq: 1',
      '}',
      '',
      'get {',
      `  url: ${localHttpBin()}/get?src={{${variable}}}`,
      '  body: none',
      '  auth: none',
      '}',
      '',
      'params:query {',
      `  src: {{${variable}}}`,
      '}',
      '',
      'assert {',
      '  res.status: eq 200',
      '}',
      '',
    ].join('\n'),
  )
  write('README.md', '# Not part of the collection\n')
  return { dir, name, requestName, variable }
}

async function zipFolder(dir: string, top: string): Promise<Buffer> {
  const zip = archiver('zip', { zlib: { level: 9 } })
  const chunks: Buffer[] = []
  zip.on('data', (c: Buffer) => chunks.push(c))
  const done = new Promise<void>((resolve, reject) => {
    zip.on('end', () => resolve())
    zip.on('error', reject)
  })
  zip.directory(dir, top)
  await zip.finalize()
  await done
  return Buffer.concat(chunks)
}

uiTest.describe('Issue #355 — a Bruno collection through the Import UI', () => {
  const createdFolders: string[] = []
  const createdVariables: string[] = []
  const tmpPaths: string[] = []

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
  })

  uiTest.afterAll(async ({ window }) => {
    await closeAllTabs(window).catch(() => {})
    const projectId = await getActiveProjectId(window).catch(() => '')
    if (projectId) {
      await window.evaluate(
        async ({ pid, folders, variables }) => {
          const api = (
            window as unknown as {
              api: {
                folder: {
                  list: (p: string) => Promise<{ data?: Array<{ id: string; name: string }> }>
                  delete: (id: string) => Promise<unknown>
                }
                globalVariable: {
                  listByProject: (
                    p: string,
                  ) => Promise<{ data?: Array<{ id: string; key: string }> }>
                  delete: (id: string) => Promise<unknown>
                }
              }
            }
          ).api
          const fs = await api.folder.list(pid)
          for (const f of fs.data ?? []) if (folders.includes(f.name)) await api.folder.delete(f.id)
          const vs = await api.globalVariable.listByProject(pid)
          for (const v of vs.data ?? [])
            if (variables.includes(v.key)) await api.globalVariable.delete(v.id)
        },
        { pid: projectId, folders: createdFolders, variables: createdVariables },
      )
    }
    for (const p of tmpPaths) fs.rmSync(p, { recursive: true, force: true })
    await refreshWorkspaceTree(window).catch(() => {})
    await treeClearSearch(window).catch(() => {})
  })

  uiTest(
    'Import folder… → summary → Import: report, rows, variable; the request sends',
    async ({ app, window }) => {
      const col = writeCollection(uid())
      tmpPaths.push(col.dir)
      createdFolders.push(col.name)
      createdVariables.push(col.variable)
      const projectId = await getActiveProjectId(window)

      const restore = await pickWithDialog(app, col.dir)
      try {
        await openImportDropdown(window, /^Bruno$/)
        const modal = window.getByTestId('import-modal')
        await modal.getByTestId('import-bruno-folder').click()
        const summary = modal.getByTestId('import-bruno-summary')
        await expect(summary).toBeVisible({ timeout: 15_000 })
        await expect(summary).toContainText('Ready to import folder:')
        await expect(summary).toContainText(path.basename(col.dir))
        await expect(summary).toContainText(
          `Collection "${col.name}" · 1 request · 1 folder · 0 environments`,
        )
        // The destination folder is named after the collection.
        await expect(modal.getByPlaceholder('Folder name')).toHaveValue(col.name)
        await modal.getByRole('button', { name: /^Import$/i }).click()

        // The report lists the file that is not part of the collection, and the folder header.
        await expect(window.getByTestId('import-result')).toBeVisible({ timeout: 60_000 })
        await window.getByTestId('import-warnings-toggle').click()
        const list = window.getByTestId('import-warnings-list')
        await expect(list).toContainText('Found in the collection and not imported: README.md')
        await expect(list).toContainText('folder headers (X-Folder) were copied onto every request')
        await window.getByTestId('import-result-done').click()
        await expect(modal).toBeHidden({ timeout: 10_000 })
      } finally {
        await restore()
      }

      type Row = { id: string; name: string; request_schema: string }
      const rows = (await listEndpointsByProject(window, projectId)) as Row[]
      const row = rows.find((r) => r.name === col.requestName)
      expect(row, 'the imported request').toBeTruthy()
      // `res.status: eq 200` has an exact Tests-tab equivalent: a row, no script.
      const schema = JSON.parse(row!.request_schema) as {
        assertions?: Array<{ type: string; expected: string }>
        postScript?: string
      }
      expect(schema.assertions).toEqual([
        expect.objectContaining({ type: 'status_equals', expected: '200' }),
      ])
      expect(schema.postScript ?? '').toBe('')

      await refreshWorkspaceTree(window)
      await treeSearch(window, col.requestName)
      await treeOpenNode(window, col.requestName)
      await expect(window.getByTestId('send-btn')).toBeVisible({ timeout: 10_000 })
      // The collection variable became a project variable: Send resolves it.
      const { status } = await sendAndReadBody(window)
      expect(status).toBe(200)
      await expect(window.getByTestId('res-body-content')).toContainText('"src": "bruno"', {
        timeout: 15_000,
      })
      await treeClearSearch(window)
    },
  )

  uiTest('a .zip of the folder goes through the file button', async ({ app, window }) => {
    const col = writeCollection(uid())
    tmpPaths.push(col.dir)
    createdFolders.push(col.name)
    createdVariables.push(col.variable)
    const file = `${col.dir}.zip`
    tmpPaths.push(file)
    fs.writeFileSync(file, await zipFolder(col.dir, 'collection'))
    const projectId = await getActiveProjectId(window)

    const restore = await pickWithDialog(app, file)
    try {
      await openImportDropdown(window, /^Bruno$/)
      const modal = window.getByTestId('import-modal')
      await modal.getByRole('button', { name: /Click to select a Bruno file/i }).click()
      const summary = modal.getByTestId('import-bruno-summary')
      await expect(summary).toBeVisible({ timeout: 15_000 })
      await expect(summary).toContainText('Ready to import archive:')
      await expect(summary).toContainText(path.basename(file))
      await modal.getByRole('button', { name: /^Import$/i }).click()
      await expect(window.getByTestId('import-result')).toBeVisible({ timeout: 60_000 })
      await window.getByTestId('import-result-done').click()
      await expect(modal).toBeHidden({ timeout: 10_000 })
    } finally {
      await restore()
    }
    const rows = (await listEndpointsByProject(window, projectId)) as Array<{ name: string }>
    expect(rows.map((r) => r.name)).toContain(col.requestName)
  })

  uiTest(
    'a Postman file under the Bruno card is refused with its reason',
    async ({ app, window }) => {
      const file = path.join(os.tmpdir(), `testnizer-355bruno-postman-${uid()}.json`)
      tmpPaths.push(file)
      fs.writeFileSync(
        file,
        JSON.stringify({
          info: {
            name: 'Not Bruno',
            schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
          },
          item: [],
        }),
      )
      const restore = await pickWithDialog(app, file)
      try {
        await openImportDropdown(window, /^Bruno$/)
        const modal = window.getByTestId('import-modal')
        await modal.getByRole('button', { name: /Click to select a Bruno file/i }).click()
        await expect(modal.getByTestId('import-error')).toContainText(
          'This file is not a Bruno collection export.',
          { timeout: 15_000 },
        )
        await expect(modal.getByTestId('import-bruno-summary')).toHaveCount(0)
        await window.keyboard.press('Escape')
      } finally {
        await restore()
      }
    },
  )
})
