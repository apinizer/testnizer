/**
 * Issue #335 — a "binary" body was sent as the base64 TEXT of the picked file:
 * a 15-byte hello.txt arrived as 20 bytes ("SGVsbG8gVGVzdG5pemVy"), and every
 * image / PDF / archive upload arrived corrupted.
 *
 * The issue's repro through the UI: a file with known bytes, including bytes
 * that are not valid UTF-8, is written to a temp folder; a new HTTP request
 * POSTs to the local echo's `/raw-body` (it reports the received body's length,
 * SHA-256 and hex, byte for byte); Body → binary → "Select File" (the native
 * dialog is patched in main to return the file, as the import specs do) →
 * Send. The response shows the file's exact length and bytes — not the length
 * of its base64 text.
 *
 * Picking a file outside the Working directory turns on the project's "read
 * files outside" setting (issue #290), so the project settings are restored as
 * they were. Cleanup: settings, the temp folder, the tab.
 */
import crypto from 'node:crypto'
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
  openHttpRequestTab,
} from '../helpers/ui/bootstrap'
import {
  clickRequestTab,
  clickSend,
  fillUrl,
  setHttpMethod,
  waitForResponseStatus,
} from '../helpers/ui/request-flow'
import { getActiveProjectId } from '../helpers/ui/assert-ipc'
import { localHttpBin } from '../helpers/test-servers'

// 0x00, 0xff, 0xfe, 0x80, 0xc3 0x28 (a broken UTF-8 pair), text, then a PNG signature.
const BYTES = Buffer.concat([
  Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28]),
  Buffer.from('Hello Testnizer', 'utf8'),
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
])

type SettingsApi = {
  settings: {
    get: (k: string) => Promise<{ data?: Record<string, unknown> }>
    set: (k: string, v: unknown) => Promise<unknown>
  }
}

async function projectSettings(page: Page, pid: string): Promise<Record<string, unknown>> {
  return page.evaluate(async (id) => {
    const api = (window as unknown as { api: SettingsApi }).api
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
      const api = (window as unknown as { api: SettingsApi }).api
      await api.settings.set(`project.${id}.settings`, v)
    },
    { id: pid, v: value },
  )
}

/** Make main's next open dialogs return `picked`; returns the restore. */
async function pickWithDialog(
  app: ElectronApplication,
  picked: string,
): Promise<() => Promise<void>> {
  await app.evaluate(({ dialog }, p) => {
    const d = dialog as unknown as Record<string, unknown>
    if (!d.__orig335) d.__orig335 = d.showOpenDialog
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
  }, picked)
  return async () => {
    await app.evaluate(({ dialog }) => {
      const d = dialog as unknown as Record<string, unknown>
      if (d.__orig335) {
        d.showOpenDialog = d.__orig335
        delete d.__orig335
      }
    })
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
  return text.replace(/\u00a0/g, ' ')
}

uiTest.describe('Issue #335 — a binary body is sent as the file bytes', () => {
  let dir = ''
  let projectId = ''
  let savedSettings: Record<string, unknown> | null = null

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
    projectId = await getActiveProjectId(window)
    savedSettings = await projectSettings(window, projectId)
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-335-')))
  })

  uiTest.afterEach(async ({ window }) => {
    await closeAllTabs(window).catch(() => {})
    if (savedSettings) await writeProjectSettings(window, projectId, savedSettings).catch(() => {})
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  uiTest(
    'Body → binary → Select File → Send: the server gets the exact bytes',
    async ({ app, window }) => {
      const file = path.join(dir, 'blob-335.bin')
      fs.writeFileSync(file, BYTES)
      const base64Length = BYTES.toString('base64').length
      expect(base64Length).not.toBe(BYTES.length)

      await openHttpRequestTab(window)
      await setHttpMethod(window, 'POST')
      await fillUrl(window, `${localHttpBin()}/raw-body`)
      await clickRequestTab(window, 'body')
      await window.getByTestId('body-type-binary').click()

      const restore = await pickWithDialog(app, file)
      try {
        await window.getByRole('button', { name: 'Select File', exact: true }).click()
        await expect(window.getByText(file, { exact: true })).toBeVisible({ timeout: 10_000 })
        await expect(window.getByRole('button', { name: 'Change File', exact: true })).toBeVisible()
      } finally {
        await restore()
      }

      await clickSend(window)
      expect(await waitForResponseStatus(window)).toBe(200)
      await window.getByTestId('res-tab-body').click()

      const sha256 = crypto.createHash('sha256').update(BYTES).digest('hex')
      await expect
        .poll(() => responseBodyText(window), { timeout: 15_000 })
        .toContain(`"length": ${BYTES.length}`)
      const body = await responseBodyText(window)
      expect(body).toContain(`"hex": "${BYTES.toString('hex')}"`)
      expect(body).toContain(`"sha256": "${sha256}"`)
      expect(body).toContain('"method": "POST"')
      // The bug: the base64 text of the file went out instead.
      expect(body).not.toContain(`"length": ${base64Length}`)
      expect(body).not.toContain(Buffer.from(BYTES.toString('base64')).toString('hex'))
    },
  )
})
