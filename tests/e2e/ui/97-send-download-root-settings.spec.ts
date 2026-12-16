/**
 * Issue #367 — "Send and Download" saved an image / PDF / any binary response
 * as a broken `response.txt` holding the base64 text the engine stores. The
 * response pane's own Download saved the real file.
 *
 * Issue #368 — Settings on the APIs tree's project root opened the FOLDER
 * dialog with the root's tree id, which is not a folder row: Save toasted
 * "Folder settings saved" and stored nothing.
 *
 * Downloads: the app has no `will-download` handler, so Electron asks with its
 * save dialog. The spec answers it in MAIN, the way the import specs patch the
 * open dialog: a one-shot `will-download` listener on the default session sets
 * the save path to a temp file, then the spec reads the file's BYTES.
 * The local echo serves `/image/png` (a 1×1 PNG) and `/response-headers`
 * (any headers from the query string, body `{"ok":true}`).
 *
 * Cleanup: the temp folder, the download listener, the tabs, the folder.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import type { DownloadItem, Event as ElectronEvent } from 'electron'
import { uiTest } from './_setup'
import {
  E2E_PROJECT_NAME,
  closeAllTabs,
  dismissOverlays,
  ensureCanonicalProject,
  navigateSidebar,
  openHttpRequestTab,
} from '../helpers/ui/bootstrap'
import { fillUrl, waitForResponseStatus } from '../helpers/ui/request-flow'
import { getActiveProjectId } from '../helpers/ui/assert-ipc'
import { restoreEnglishLocale } from '../helpers/ui/locale'
import { treeAddFolder, treeScrollToRow, treeScrollToTop } from '../helpers/ui/tree'
import { localHttpBin } from '../helpers/test-servers'

/** The exact bytes `tests/e2e/servers/http-echo.ts` serves at `/image/png`. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

interface DownloadState {
  state: string
  filename: string
}
type WillDownload = (e: ElectronEvent, item: DownloadItem) => void
type MainGlobal = {
  __e2e367?: DownloadState
  __e2e367Listener?: WillDownload
}

/** Answer the next save dialog in main: the download lands at `target`. */
async function armDownload(app: ElectronApplication, target: string): Promise<void> {
  await app.evaluate(({ session }, savePath) => {
    const g = globalThis as unknown as MainGlobal
    g.__e2e367 = { state: 'waiting', filename: '' }
    const listener: WillDownload = (_e, item) => {
      item.setSavePath(savePath)
      g.__e2e367 = { state: 'progressing', filename: item.getFilename() }
      item.once('done', (_ev, state) => {
        g.__e2e367 = { state, filename: item.getFilename() }
      })
    }
    g.__e2e367Listener = listener
    session.defaultSession.once('will-download', listener)
  }, target)
}

async function disarmDownload(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ session }) => {
    const g = globalThis as unknown as MainGlobal
    if (g.__e2e367Listener)
      session.defaultSession.removeListener('will-download', g.__e2e367Listener)
    delete g.__e2e367Listener
    delete g.__e2e367
  })
}

/** Wait for the armed download to finish; returns the name Electron saved it under. */
async function finishedDownload(app: ElectronApplication): Promise<DownloadState> {
  const read = (): Promise<DownloadState | undefined> =>
    app.evaluate(() => (globalThis as unknown as MainGlobal).__e2e367)
  await expect.poll(async () => (await read())?.state, { timeout: 30_000 }).toBe('completed')
  const done = await read()
  if (!done) throw new Error('download state vanished')
  return done
}

/** Send ▾ → Send and Download. */
async function sendAndDownload(page: Page): Promise<void> {
  await page.getByTestId('send-menu-btn').click()
  await page.getByTestId('send-and-download').click()
}

type FolderApi = {
  folder: {
    list: (pid: string) => Promise<{ data?: Array<{ id: string; name: string }> }>
    update: (
      id: string,
      payload: Record<string, unknown>,
    ) => Promise<{ success: boolean; notFound?: boolean; error?: string }>
    delete: (id: string) => Promise<unknown>
  }
}

async function folderIdByName(page: Page, pid: string, name: string): Promise<string | null> {
  return page.evaluate(
    async ({ projectId, folderName }) => {
      const api = (window as unknown as { api: FolderApi }).api
      const res = await api.folder.list(projectId)
      return res.data?.find((f) => f.name === folderName)?.id ?? null
    },
    { projectId: pid, folderName: name },
  )
}

uiTest.describe('Issue #367 — Send and Download saves the real file', () => {
  let dir = ''

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-367-')))
  })

  uiTest.afterEach(async ({ app, window }) => {
    await disarmDownload(app).catch(() => {})
    await closeAllTabs(window).catch(() => {})
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  uiTest(
    'an image/png response: Send and Download and the pane Download save the same PNG bytes',
    async ({ app, window }) => {
      await openHttpRequestTab(window)
      await fillUrl(window, `${localHttpBin()}/image/png`)

      const viaSend = path.join(dir, 'via-send')
      await armDownload(app, viaSend)
      await sendAndDownload(window)
      expect(await waitForResponseStatus(window)).toBe(200)
      const sent = await finishedDownload(app)
      expect(sent.filename).toBe('response.png')
      const sentBytes = fs.readFileSync(viaSend)
      // The bug saved the base64 TEXT: 96 letters instead of the 70-byte PNG.
      expect(sentBytes.equals(PNG)).toBe(true)
      expect(sentBytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')

      // The pane's Download, for the same response, saves the same file.
      await window.getByTestId('res-tab-body').click()
      const viaPane = path.join(dir, 'via-pane')
      await armDownload(app, viaPane)
      await window.getByTestId('res-binary-download').click()
      const pane = await finishedDownload(app)
      expect(pane.filename).toBe(sent.filename)
      expect(fs.readFileSync(viaPane).equals(sentBytes)).toBe(true)
    },
  )

  uiTest(
    'a binary response with Content-Disposition: the server name, path parts dropped',
    async ({ app, window }) => {
      // `filename="../../report-367.pdf"` must not choose the folder.
      const query = new URLSearchParams({
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="../../report-367.pdf"',
      })
      await openHttpRequestTab(window)
      await fillUrl(window, `${localHttpBin()}/response-headers?${query.toString()}`)

      const target = path.join(dir, 'report')
      await armDownload(app, target)
      await sendAndDownload(window)
      expect(await waitForResponseStatus(window)).toBe(200)
      const done = await finishedDownload(app)
      expect(done.filename).toBe('report-367.pdf')
      // A binary body travels base64 to the renderer; the file holds the bytes.
      expect(fs.readFileSync(target).toString('utf8')).toBe('{"ok":true}')
    },
  )

  uiTest('a JSON response still saves as response.json with its text', async ({ app, window }) => {
    await openHttpRequestTab(window)
    await fillUrl(window, `${localHttpBin()}/get?issue=367`)

    const target = path.join(dir, 'json')
    await armDownload(app, target)
    await sendAndDownload(window)
    expect(await waitForResponseStatus(window)).toBe(200)
    const done = await finishedDownload(app)
    expect(done.filename).toBe('response.json')
    const saved = JSON.parse(fs.readFileSync(target, 'utf8')) as { args: Record<string, string> }
    expect(saved.args).toEqual({ issue: '367' })
  })
})

uiTest.describe('Issue #368 — Settings on the APIs project root', () => {
  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    // The toast assertions read English text.
    await restoreEnglishLocale(window)
    await navigateSidebar(window, 'apis')
  })

  uiTest(
    'the root row opens Project settings on Authorization, and a root "folder" save is refused',
    async ({ window }) => {
      await treeScrollToTop(window)
      const root = window.getByTestId('tree-node').first()
      await expect(root).toContainText(E2E_PROJECT_NAME)
      await root.click({ button: 'right' })

      const menu = window.locator('[data-context-menu]')
      await expect(menu).toBeVisible()
      await expect(menu.getByRole('button', { name: 'Settings', exact: true })).toHaveCount(0)
      const entry = menu.getByTestId('tree-project-settings')
      await expect(entry).toHaveText('Project settings')
      await entry.click()

      await expect(window.getByTestId('project-detail-modal')).toBeVisible({ timeout: 8_000 })
      await expect(window.getByTestId('project-detail-tab-authorization')).toHaveAttribute(
        'aria-current',
        'true',
      )
      // The folder dialog did not open.
      await expect(window.getByText('Folder Settings', { exact: true })).toHaveCount(0)
      await window.keyboard.press('Escape')
      await expect(window.getByTestId('project-detail-modal')).toBeHidden({ timeout: 8_000 })

      // The save the old menu entry made now fails with the #269 marker.
      const pid = await getActiveProjectId(window)
      const res = await window.evaluate(async (projectId) => {
        const api = (window as unknown as { api: FolderApi }).api
        return api.folder.update(`project-${projectId}`, {
          auth: JSON.stringify({ type: 'bearer', bearer: { token: '{{accessToken}}' } }),
          pre_script: null,
          post_script: null,
        })
      }, pid)
      expect(res.success).toBe(false)
      expect(res.notFound).toBe(true)
    },
  )

  uiTest(
    'a folder deleted while its Settings dialog is open: Save says so, never "saved"',
    async ({ window }) => {
      const pid = await getActiveProjectId(window)
      const name = `Gone368 ${Date.now()}`
      await treeAddFolder(window, E2E_PROJECT_NAME, name)
      const folderId = await folderIdByName(window, pid, name)
      expect(folderId).not.toBeNull()

      try {
        const row = await treeScrollToRow(window, name)
        await row.click({ button: 'right' })
        const menu = window.locator('[data-context-menu]')
        await expect(menu.getByTestId('tree-folder-settings')).toHaveText('Settings')
        await menu.getByTestId('tree-folder-settings').click()
        const authTab = window.getByRole('button', { name: /^Authorization$/ })
        await expect(authTab).toBeVisible({ timeout: 8_000 })

        // The row goes away under the open dialog (a git pull, another window).
        await window.evaluate(async (id) => {
          const api = (window as unknown as { api: FolderApi }).api
          await api.folder.delete(id)
        }, folderId as string)

        await window.getByRole('button', { name: /^Save$/ }).click()
        await expect(
          window
            .locator('[data-sonner-toast]')
            .filter({ hasText: 'This folder no longer exists. Nothing was saved.' }),
        ).toBeVisible({ timeout: 8_000 })
        await expect(
          window.locator('[data-sonner-toast]').filter({ hasText: 'Folder settings saved' }),
        ).toHaveCount(0)
        // The dialog stays open: the user still sees what was not saved.
        await expect(authTab).toBeVisible()
        await window.getByRole('button', { name: /^Cancel$/ }).click()
        await expect(authTab).toBeHidden({ timeout: 8_000 })
      } finally {
        const left = await folderIdByName(window, pid, name).catch(() => null)
        if (left) {
          await window.evaluate(async (id) => {
            const api = (window as unknown as { api: FolderApi }).api
            await api.folder.delete(id)
          }, left)
        }
      }
    },
  )
})
