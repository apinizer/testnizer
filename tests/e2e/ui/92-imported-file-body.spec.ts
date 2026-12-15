/**
 * Issue #357 — a file (binary) body imported from Postman or Insomnia lost its
 * file: the Postman importer wrote the path into `content` and the Insomnia
 * importer dropped the body, while the Body tab and the engine read
 * `binaryPath`. The request opened with "Select File" and Send went out with
 * an empty body.
 *
 * Repro through the UI: a file with known bytes in a temp folder that is the
 * project's Working directory; a Postman v2.1 collection (and an Insomnia v4
 * export) whose request POSTs that file, by its RELATIVE name, to the local
 * echo's `/raw-body`; Import → the file → open the request: the Body tab shows
 * the file; Send → the echo reports the file's exact length and bytes.
 *
 * The native dialog is patched in main to return the temp file (as specs
 * 46/82/88 do). Cleanup: imported folders, project settings, temp folder, tabs.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import {
  closeAllTabs,
  dismissOverlays,
  ensureCanonicalProject,
  navigateSidebar,
} from '../helpers/ui/bootstrap'
import {
  finishImportWizard,
  openImportDropdown,
  refreshWorkspaceTree,
} from '../helpers/ui/import-flow'
import { getActiveProjectId } from '../helpers/ui/assert-ipc'
import { clickRequestTab, clickSend, waitForResponseStatus } from '../helpers/ui/request-flow'
import { treeSearch } from '../helpers/ui/tree'
import { localHttpBin } from '../helpers/test-servers'

const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)

// Bytes that are not valid UTF-8, so a text round-trip would show.
const BYTES = Buffer.concat([
  Buffer.from([0x00, 0xff, 0xfe, 0x80]),
  Buffer.from('Testnizer 357', 'utf8'),
  Buffer.from([0x89, 0x50, 0x4e, 0x47]),
])
const FILE_NAME = 'blob-357.bin'

type Api = {
  settings: {
    get: (k: string) => Promise<{ data?: Record<string, unknown> }>
    set: (k: string, v: unknown) => Promise<unknown>
  }
  folder: {
    list: (p: string) => Promise<{ data?: Array<{ id: string; name: string }> }>
    delete: (id: string) => Promise<unknown>
  }
}

async function projectSettings(page: Page, pid: string): Promise<Record<string, unknown>> {
  return page.evaluate(async (id) => {
    const api = (window as unknown as { api: Api }).api
    return (await api.settings.get(`project.${id}.settings`)).data ?? {}
  }, pid)
}

async function writeProjectSettings(
  page: Page,
  pid: string,
  value: Record<string, unknown>,
): Promise<void> {
  await page.evaluate(
    async ({ id, v }) => {
      const api = (window as unknown as { api: Api }).api
      await api.settings.set(`project.${id}.settings`, v)
    },
    { id: pid, v: value },
  )
}

async function deleteFolders(page: Page, projectId: string, names: string[]): Promise<void> {
  await page.evaluate(
    async ({ pid, list }) => {
      const api = (window as unknown as { api: Api }).api
      for (const f of (await api.folder.list(pid)).data ?? []) {
        if (list.includes(f.name)) await api.folder.delete(f.id)
      }
    },
    { pid: projectId, list: names },
  )
}

/** Make main's next open dialogs return `picked`; returns the restore. */
async function pickWithDialog(
  app: ElectronApplication,
  picked: string,
): Promise<() => Promise<void>> {
  await app.evaluate(({ dialog }, p) => {
    const d = dialog as unknown as Record<string, unknown>
    if (!d.__orig357) d.__orig357 = d.showOpenDialog
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
  }, picked)
  return async () => {
    await app.evaluate(({ dialog }) => {
      const d = dialog as unknown as Record<string, unknown>
      if (d.__orig357) {
        d.showOpenDialog = d.__orig357
        delete d.__orig357
      }
    })
  }
}

/** Import → <format> → "Click to select a … file" → destination folder → Import. */
async function importFile(
  app: ElectronApplication,
  page: Page,
  format: RegExp,
  file: string,
  folderName: string,
): Promise<void> {
  const restore = await pickWithDialog(app, file)
  try {
    await openImportDropdown(page, format)
    const modal = page.getByTestId('import-modal')
    await modal.getByRole('button', { name: /Click to select a/i }).click()
    await expect(modal.getByText(/Ready to import/i)).toBeVisible({ timeout: 15_000 })
    await modal.getByPlaceholder('Folder name').fill(folderName)
    await modal.getByRole('button', { name: /^Import$/i }).click()
    await finishImportWizard(page)
  } finally {
    await restore()
  }
}

/** The Pretty response body as the user reads it (Monaco renders spaces as NBSP). */
async function responseBodyText(page: Page): Promise<string> {
  const text = await page
    .getByTestId('res-body-content')
    .locator('.view-lines')
    .first()
    .innerText()
    .catch(() => '')
  return text.replace(/ /g, ' ')
}

/** Open the imported request, check the Body tab holds the file, Send, check the bytes. */
async function openSendAndCheck(page: Page, folderName: string, name: string): Promise<void> {
  await refreshWorkspaceTree(page)
  await treeSearch(page, folderName)
  const row = page
    .locator('[data-testid="tree-node"][data-node-type="endpoint"]')
    .filter({ hasText: name })
  await expect(row).toHaveCount(1, { timeout: 15_000 })
  await row.click()
  await expect(page.getByTestId('url-input')).toBeVisible({ timeout: 10_000 })

  await clickRequestTab(page, 'body')
  // The bug: the Body tab offered "Select File", with no file.
  await expect(page.getByText(FILE_NAME, { exact: true })).toBeVisible({ timeout: 10_000 })
  await expect(page.getByRole('button', { name: 'Change File', exact: true })).toBeVisible()

  await clickSend(page)
  expect(await waitForResponseStatus(page)).toBe(200)
  await page.getByTestId('res-tab-body').click()
  await expect
    .poll(() => responseBodyText(page), { timeout: 15_000 })
    .toContain(`"length": ${BYTES.length}`)
  expect(await responseBodyText(page)).toContain(`"hex": "${BYTES.toString('hex')}"`)
}

uiTest.describe('Issue #357 — an imported file body keeps its file and sends its bytes', () => {
  let dir = ''
  let projectId = ''
  let savedSettings: Record<string, unknown> | null = null
  const folders: string[] = []

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
    projectId = await getActiveProjectId(window)
    savedSettings = await projectSettings(window, projectId)
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-357-')))
    fs.writeFileSync(path.join(dir, FILE_NAME), BYTES)
    // The relative path in the collection resolves from the Working directory.
    await writeProjectSettings(window, projectId, { ...savedSettings, workingDirectory: dir })
  })

  uiTest.afterEach(async ({ window }) => {
    await closeAllTabs(window).catch(() => {})
    await deleteFolders(window, projectId, folders.splice(0)).catch(() => {})
    if (savedSettings) await writeProjectSettings(window, projectId, savedSettings).catch(() => {})
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  uiTest(
    'Postman v2.1: mode "file" → the Body tab shows the file, Send sends it',
    async ({ app, window }) => {
      const stamp = uid()
      const folderName = `Postman357 ${stamp}`
      const name = `Upload pm ${stamp}`
      folders.push(folderName)
      const file = path.join(dir, 'files-357.postman_collection.json')
      fs.writeFileSync(
        file,
        JSON.stringify({
          info: {
            name: `Files 357 ${stamp}`,
            schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
          },
          item: [
            {
              name,
              request: {
                method: 'POST',
                url: `${localHttpBin()}/raw-body`,
                body: { mode: 'file', file: { src: FILE_NAME } },
              },
            },
          ],
        }),
      )
      await importFile(app, window, /^Postman/, file, folderName)
      await openSendAndCheck(window, folderName, name)
    },
  )

  uiTest(
    'Insomnia v4: a "Binary File" body → the Body tab shows the file, Send sends it',
    async ({ app, window }) => {
      const stamp = uid()
      const folderName = `Insomnia357 ${stamp}`
      const name = `Upload ins ${stamp}`
      folders.push(folderName)
      const file = path.join(dir, 'files-357.insomnia.json')
      fs.writeFileSync(
        file,
        JSON.stringify({
          _type: 'export',
          __export_format: 4,
          __export_source: 'insomnia.desktop.app:v8.6.0',
          resources: [
            { _id: 'wrk_357', _type: 'workspace', name: `Files 357 ${stamp}` },
            {
              _id: 'req_357',
              _type: 'request',
              parentId: 'wrk_357',
              name,
              method: 'POST',
              url: `${localHttpBin()}/raw-body`,
              body: { mimeType: 'application/octet-stream', fileName: FILE_NAME },
            },
          ],
        }),
      )
      await importFile(app, window, /^Insomnia/, file, folderName)
      await openSendAndCheck(window, folderName, name)
    },
  )
})
