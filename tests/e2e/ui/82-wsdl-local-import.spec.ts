/**
 * Issue #339 — a WSDL from disk through the Import UI: the WSDL card's
 * "Click to select a WSDL file" (a file, or a .zip) and "Choose folder" go
 * through main's dialog; main reads the WSDL and the XSDs it references,
 * the modal shows the step-3 summary, and the imported operation opens in
 * the SOAP editor with the XSD-defined elements in its envelope.
 *
 * Fixture: `tests/fixtures/wsdl-local/calc` — `service.wsdl` imports
 * `calc-interface.wsdl` and includes / imports three XSDs; the `Add`
 * envelope holds `firstOperand`, `secondOperand`, `amount`, `currency` only
 * when every reference was followed. The files are copied under a temp
 * folder that becomes the project's Working directory for the spec, so a
 * file / folder import stores the link `wsdl/calc/service.wsdl` and the
 * SOAP editor shows it (`soap-wsdl-link-note`). The .zip is built here with
 * archiver.
 *
 * The native dialog is patched in the main process to return the path (the
 * Postman folder / zip specs do the same). Cleanup: imported folders, the
 * temp files, the project settings as they were.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import archiver from 'archiver'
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
import { treeClearSearch, treeSearch } from '../helpers/ui/tree'

const FIX = path.resolve(__dirname, '../../fixtures/wsdl-local')
const LINK = 'wsdl/calc/service.wsdl'
const XSD_ELEMENTS = ['firstOperand', 'secondOperand', 'amount', 'currency']
const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)

type SettingsApi = {
  settings: {
    get: (k: string) => Promise<{ data?: Record<string, unknown> }>
    set: (k: string, v: unknown) => Promise<unknown>
  }
}
type FolderApi = {
  folder: {
    list: (p: string) => Promise<{ data?: Array<{ id: string; name: string }> }>
    delete: (id: string) => Promise<unknown>
  }
}

async function projectSettings(window: Page, pid: string): Promise<Record<string, unknown>> {
  return window.evaluate(async (id) => {
    const api = (window as unknown as { api: SettingsApi }).api
    return (await api.settings.get(`project.${id}.settings`)).data ?? {}
  }, pid)
}

async function writeProjectSettings(
  window: Page,
  pid: string,
  value: Record<string, unknown>,
): Promise<void> {
  await window.evaluate(
    async ({ id, v }) => {
      const api = (window as unknown as { api: SettingsApi }).api
      await api.settings.set(`project.${id}.settings`, v)
    },
    { id: pid, v: value },
  )
}

/** Make main's next open dialogs return `picked` (a file or a folder); returns the restore. */
async function pickWithDialog(
  app: ElectronApplication,
  picked: string,
): Promise<() => Promise<void>> {
  await app.evaluate(({ dialog }, p) => {
    const d = dialog as unknown as Record<string, unknown>
    if (!d.__orig339) d.__orig339 = d.showOpenDialog
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
  }, picked)
  return async () => {
    await app.evaluate(({ dialog }) => {
      const d = dialog as unknown as Record<string, unknown>
      if (d.__orig339) {
        d.showOpenDialog = d.__orig339
        delete d.__orig339
      }
    })
  }
}

/** Every file under `dir` into a .zip under the top folder `top/` (as a zip tool writes it). */
async function zipFolder(dir: string, top: string, out: string): Promise<void> {
  const zip = archiver('zip', { zlib: { level: 9 } })
  const chunks: Buffer[] = []
  zip.on('data', (c: Buffer) => chunks.push(c))
  const done = new Promise<void>((resolve, reject) => {
    zip.on('end', () => resolve())
    zip.on('error', reject)
  })
  const walk = (abs: string, rel: string): void => {
    for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = `${rel}/${d.name}`
      if (d.isDirectory()) walk(path.join(abs, d.name), childRel)
      else zip.append(fs.readFileSync(path.join(abs, d.name)), { name: childRel })
    }
  }
  walk(dir, top)
  await zip.finalize()
  await done
  fs.writeFileSync(out, Buffer.concat(chunks))
}

async function soapBodyText(page: Page): Promise<string> {
  return page
    .locator('.monaco-editor .view-lines')
    .first()
    .innerText()
    .catch(() => '')
}

/** Destination step → Import → the modal closes (or its report is dismissed). */
async function importInto(page: Page, folderName: string): Promise<void> {
  const modal = page.getByTestId('import-modal')
  await modal.getByPlaceholder('Folder name').fill(folderName)
  await modal.getByRole('button', { name: /^Import$/i }).click()
  await finishImportWizard(page)
}

/** Open the imported operation from the APIs tree: the SOAP editor with the XSD types. */
async function openOperation(page: Page, folderName: string, operation: string): Promise<void> {
  await refreshWorkspaceTree(page)
  await treeSearch(page, folderName)
  const row = page
    .locator('[data-testid="tree-node"][data-node-type="endpoint"]')
    .filter({ hasText: operation })
  await expect(row).toHaveCount(1, { timeout: 15_000 })
  await row.click()
  await expect(page.getByTestId('soap-send')).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('soap-mode-wsdl')).toHaveAttribute('data-active', 'true')
  await expect(page.getByTestId('soap-selected-operation')).toHaveText(operation)
}

async function expectXsdTypesInEnvelope(page: Page): Promise<void> {
  for (const el of XSD_ELEMENTS) {
    await expect.poll(() => soapBodyText(page), { timeout: 15_000 }).toContain(el)
  }
}

uiTest.describe('Issue #339 — a WSDL from disk through the Import UI', () => {
  const createdFolders: string[] = []
  let base = ''
  let calcDir = ''
  let projectId = ''
  let savedSettings: Record<string, unknown> = {}

  uiTest.beforeAll(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    projectId = await getActiveProjectId(window)
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-339-')))
    calcDir = path.join(base, 'wsdl/calc')
    fs.cpSync(path.join(FIX, 'calc'), calcDir, { recursive: true })
    fs.cpSync(path.join(FIX, 'two-roots'), path.join(base, 'two-roots'), { recursive: true })
    savedSettings = await projectSettings(window, projectId)
    await writeProjectSettings(window, projectId, { ...savedSettings, workingDirectory: base })
  })

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
  })

  uiTest.afterAll(async ({ window }) => {
    await closeAllTabs(window).catch(() => {})
    if (projectId) {
      await writeProjectSettings(window, projectId, savedSettings).catch(() => {})
      await window
        .evaluate(
          async ({ pid, names }) => {
            const api = (window as unknown as { api: FolderApi }).api
            for (const f of (await api.folder.list(pid)).data ?? []) {
              if (names.includes(f.name)) await api.folder.delete(f.id)
            }
          },
          { pid: projectId, names: createdFolders },
        )
        .catch(() => {})
    }
    await refreshWorkspaceTree(window).catch(() => {})
    await treeClearSearch(window).catch(() => {})
    if (base) fs.rmSync(base, { recursive: true, force: true })
  })

  uiTest(
    'file: the root WSDL → summary (4 referenced files, the link) → Add opens with the XSD types and its link',
    async ({ app, window }) => {
      const folderName = `WSDL file ${uid()}`
      createdFolders.push(folderName)
      const restore = await pickWithDialog(app, path.join(calcDir, 'service.wsdl'))
      try {
        await openImportDropdown(window, /^WSDL/)
        const modal = window.getByTestId('import-modal')
        await modal.getByRole('button', { name: /Click to select a WSDL file/i }).click()
        const summary = modal.getByTestId('import-wsdl-summary')
        await expect(summary).toBeVisible({ timeout: 30_000 })
        await expect(summary).toContainText('Ready to import file: service.wsdl')
        await expect(summary).toContainText('CalculatorService · CalculatorPort — 1 operation')
        await expect(summary).toContainText('4 referenced files read')
        await expect(modal.getByTestId('import-wsdl-summary-link')).toContainText(
          `The WSDL path will be stored relative to the Working directory: ${LINK}`,
        )
        await importInto(window, folderName)
      } finally {
        await restore()
      }

      try {
        await openOperation(window, folderName, 'Add')
        await expectXsdTypesInEnvelope(window)
        const note = window.getByTestId('soap-wsdl-link-note')
        await expect(note).toHaveAttribute('role', 'status')
        await expect(note).toContainText(`From file: ${LINK}, relative to the Working directory`)
      } finally {
        await closeAllTabs(window)
        await treeClearSearch(window)
      }
    },
  )

  uiTest(
    'folder: "Choose folder" → the same operation, the same XSD types, the same link',
    async ({ app, window }) => {
      const folderName = `WSDL folder ${uid()}`
      createdFolders.push(folderName)
      const restore = await pickWithDialog(app, calcDir)
      try {
        await openImportDropdown(window, /^WSDL/)
        const modal = window.getByTestId('import-modal')
        await modal.getByTestId('import-wsdl-folder').click()
        const summary = modal.getByTestId('import-wsdl-summary')
        await expect(summary).toBeVisible({ timeout: 30_000 })
        await expect(summary).toContainText('Ready to import folder: calc')
        await expect(modal.getByTestId('import-wsdl-summary-path')).toContainText('service.wsdl')
        await expect(summary).toContainText('4 referenced files read')
        await importInto(window, folderName)
      } finally {
        await restore()
      }

      try {
        await openOperation(window, folderName, 'Add')
        await expectXsdTypesInEnvelope(window)
        await expect(window.getByTestId('soap-wsdl-link-note')).toContainText(LINK)
      } finally {
        await closeAllTabs(window)
        await treeClearSearch(window)
      }
    },
  )

  uiTest(
    '.zip: the same operation and XSD types; no link, the note says it came from an archive',
    async ({ app, window }) => {
      const folderName = `WSDL zip ${uid()}`
      createdFolders.push(folderName)
      const zipFile = path.join(base, `calc-${uid()}.zip`)
      await zipFolder(calcDir, 'calc', zipFile)
      const restore = await pickWithDialog(app, zipFile)
      try {
        await openImportDropdown(window, /^WSDL/)
        const modal = window.getByTestId('import-modal')
        await modal.getByRole('button', { name: /Click to select a WSDL file/i }).click()
        const summary = modal.getByTestId('import-wsdl-summary')
        await expect(summary).toBeVisible({ timeout: 30_000 })
        await expect(summary).toContainText(`Ready to import archive: ${path.basename(zipFile)}`)
        await expect(summary).toContainText('4 referenced files read')
        // The preview says what the import will store; the editor's note (below) what it did.
        await expect(modal.getByTestId('import-wsdl-summary-link')).toContainText(
          'No WSDL link will be stored: the WSDL comes from a .zip archive.',
        )
        await importInto(window, folderName)
      } finally {
        await restore()
      }

      try {
        await openOperation(window, folderName, 'Add')
        await expectXsdTypesInEnvelope(window)
        const note = window.getByTestId('soap-wsdl-link-note')
        await expect(note).toHaveAttribute('role', 'status')
        await expect(note).toContainText('it came from a .zip archive')
      } finally {
        await closeAllTabs(window)
        await treeClearSearch(window)
      }
    },
  )

  uiTest(
    'a folder with two root WSDLs: the chooser, Next waits for a choice, the chosen one imports',
    async ({ app, window }) => {
      const folderName = `WSDL roots ${uid()}`
      createdFolders.push(folderName)
      const restore = await pickWithDialog(app, path.join(base, 'two-roots'))
      try {
        await openImportDropdown(window, /^WSDL/)
        const modal = window.getByTestId('import-modal')
        await modal.getByTestId('import-wsdl-folder').click()
        const list = modal.getByTestId('import-wsdl-root-list')
        await expect(list).toBeVisible({ timeout: 30_000 })
        await expect(list.getByRole('radio')).toHaveCount(2)
        await expect(list).toContainText('billing.wsdl')
        await expect(list).toContainText('orders.wsdl')
        const next = modal.getByTestId('import-wsdl-root-next')
        await expect(next).toBeDisabled()

        await list.getByRole('radio').filter({ hasText: 'orders.wsdl' }).click()
        await expect(next).toBeEnabled()
        await next.click()
        const summary = modal.getByTestId('import-wsdl-summary')
        await expect(summary).toBeVisible({ timeout: 30_000 })
        await expect(modal.getByTestId('import-wsdl-summary-path')).toContainText('orders.wsdl')
        await expect(summary).toContainText('OrderService')
        await importInto(window, folderName)
      } finally {
        await restore()
      }

      try {
        await openOperation(window, folderName, 'PlaceOrder')
        await expect.poll(() => soapBodyText(window), { timeout: 15_000 }).toContain('sku')
      } finally {
        await closeAllTabs(window)
        await treeClearSearch(window)
      }
    },
  )
})
