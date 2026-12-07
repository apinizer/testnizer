/**
 * Issue #330 — a WSDL-imported SOAP operation opens in the SOAP editor, on its
 * WSDL service / port / operation, and keeps them through Cmd+S.
 *
 * Before: the import stored its SOAP block where the editor does not read it,
 * and the APIs tree opened such a row in the HTTP editor (POST, URL bar,
 * Params / Headers / Body). A Cmd+S there wrote the row back without the
 * block, and the next open landed on the SOAP Manual form with the sample
 * "Echo" operation and "http://example.com/echo" namespace.
 *
 * The issue's repro, offline: Import → WSDL → a URL (the local echo server
 * serves `tests/fixtures/import-export/sample.wsdl`) → single click "Add" →
 * edit the body → Cmd+S → close → double click "Add" → same operation, WSDL
 * mode, the edit kept. Manual's fields hold the operation, not the sample.
 *
 * Cleanup: the imported folder is deleted via IPC; tabs are closed.
 */
import { expect, type Page } from '@playwright/test'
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
import { pressModShortcut } from '../helpers/ui/keyboard'
import { treeClearSearch, treeSearch } from '../helpers/ui/tree'
import { localHttpBin } from '../helpers/test-servers'

const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)
const SAMPLE_NS = 'http://example.com/e2e'
const MARKER = 'issue330edit'

type Api = {
  folder: {
    list: (
      p: string,
    ) => Promise<{ data?: Array<{ id: string; name: string; parent_id: string | null }> }>
    delete: (id: string) => Promise<unknown>
  }
  endpoint: {
    listByProject: (
      p: string,
    ) => Promise<{ data?: Array<{ id: string; name: string; folder_id: string | null }> }>
    get: (id: string) => Promise<{ data?: { request_schema?: string } | null }>
  }
}

/**
 * The id of the "Add" row the import put anywhere under `folderName`. The
 * Import modal creates that folder itself, so the importer keeps its service
 * and port folders inside it (`folderName > E2ECalculator > CalculatorPort >
 * Add`): the whole subtree is searched, not a fixed depth.
 */
async function importedAddId(page: Page, projectId: string, folderName: string): Promise<string> {
  return page.evaluate(
    async ({ pid, name }) => {
      const api = (window as unknown as { api: Api }).api
      const folders = (await api.folder.list(pid)).data ?? []
      const root = folders.find((f) => f.name === name)
      if (!root) throw new Error(`folder ${name} not imported`)
      const inside = new Set([root.id])
      for (let grew = true; grew; ) {
        grew = false
        for (const f of folders) {
          if (f.parent_id !== null && inside.has(f.parent_id) && !inside.has(f.id)) {
            inside.add(f.id)
            grew = true
          }
        }
      }
      const rows = (await api.endpoint.listByProject(pid)).data ?? []
      const add = rows.find(
        (r) => r.name === 'Add' && r.folder_id !== null && inside.has(r.folder_id),
      )
      if (!add) throw new Error('Add operation not imported')
      return add.id
    },
    { pid: projectId, name: folderName },
  )
}

/** The row's `metadata.soap` — what the SOAP editor reads back. */
async function storedSoapBlock(page: Page, id: string): Promise<Record<string, unknown>> {
  return page.evaluate(async (eid) => {
    const api = (window as unknown as { api: Api }).api
    const row = (await api.endpoint.get(eid)).data
    const schema = JSON.parse(row?.request_schema ?? '{}') as {
      metadata?: { soap?: Record<string, unknown> }
    }
    return schema.metadata?.soap ?? {}
  }, id)
}

async function soapBodyText(page: Page): Promise<string> {
  return page
    .locator('.monaco-editor .view-lines')
    .first()
    .innerText()
    .catch(() => '')
}

/** The SOAP editor, not the HTTP one, showing the imported Add operation in WSDL mode. */
async function expectSoapEditorOnAdd(page: Page, wsdlUrl: string): Promise<void> {
  await expect(page.getByTestId('soap-send')).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('url-input')).toHaveCount(0)
  await expect(page.getByTestId('soap-mode-wsdl')).toHaveAttribute('data-active', 'true')
  await expect(page.getByTestId('soap-wsdl-url')).toHaveValue(wsdlUrl)
  await expect(page.getByTestId('soap-service-select')).toHaveValue('E2ECalculator')
  await expect(page.getByTestId('soap-port-select')).toHaveValue('CalculatorPort')
  await expect(page.getByTestId('soap-operation-select')).toHaveValue('Add')
  await expect(page.getByTestId('soap-selected-operation')).toHaveText('Add')
}

uiTest.describe('Issue #330 — a WSDL-imported operation in the SOAP editor', () => {
  const createdFolders: string[] = []

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
  })

  uiTest.afterAll(async ({ window }) => {
    await closeAllTabs(window).catch(() => {})
    const projectId = await getActiveProjectId(window).catch(() => '')
    if (projectId) {
      await window.evaluate(
        async ({ pid, names }) => {
          const api = (window as unknown as { api: Api }).api
          for (const f of (await api.folder.list(pid)).data ?? []) {
            if (names.includes(f.name)) await api.folder.delete(f.id)
          }
        },
        { pid: projectId, names: createdFolders },
      )
    }
    await refreshWorkspaceTree(window).catch(() => {})
    await treeClearSearch(window).catch(() => {})
  })

  uiTest(
    'Import → WSDL (URL) → click Add: SOAP editor on the operation; Cmd+S keeps it; reopened the same',
    async ({ window }) => {
      const folderName = `Calc330 ${uid()}`
      createdFolders.push(folderName)
      const wsdlUrl = `${localHttpBin()}/fixtures/sample.wsdl`

      await openImportDropdown(window, /^WSDL/)
      const modal = window.getByTestId('import-modal')
      await modal.getByLabel('Import URL').fill(wsdlUrl)
      await modal.getByRole('button', { name: /^Next$/i }).click()
      await expect(modal.getByText('WSDL Parsed Successfully')).toBeVisible({ timeout: 60_000 })
      await modal.getByPlaceholder('Folder name').fill(folderName)
      await modal.getByRole('button', { name: /^Import$/i }).click()
      await finishImportWizard(window)

      const projectId = await getActiveProjectId(window)
      const addId = await importedAddId(window, projectId, folderName)

      // The imported folder's subtree, searched by its unique name.
      await refreshWorkspaceTree(window)
      await treeSearch(window, folderName)
      const addRow = window
        .locator('[data-testid="tree-node"][data-node-type="endpoint"]')
        .filter({ hasText: 'Add' })
      await expect(addRow).toHaveCount(1, { timeout: 15_000 })

      try {
        // Single click → the SOAP editor, on the WSDL operation.
        await addRow.click()
        await expectSoapEditorOnAdd(window, wsdlUrl)
        await expect.poll(() => soapBodyText(window), { timeout: 15_000 }).toMatch(/ns1:Add/)

        // Edit the body, Cmd+S: an in-place save, the WSDL link stays on the row.
        const envelope = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="${SAMPLE_NS}">
  <soap:Body><ns1:Add><ns1:a>${MARKER}</ns1:a><ns1:b>2</ns1:b></ns1:Add></soap:Body>
</soap:Envelope>`
        await window.locator('.monaco-editor').first().click()
        await pressModShortcut(window, 'a')
        await window.keyboard.insertText(envelope)
        await pressModShortcut(window, 's')
        await expect
          .poll(async () => String((await storedSoapBlock(window, addId)).rawXml ?? ''), {
            timeout: 15_000,
          })
          .toContain(MARKER)
        expect(await storedSoapBlock(window, addId)).toMatchObject({
          mode: 'wsdl',
          wsdlUrl,
          selectedService: 'E2ECalculator',
          selectedPort: 'CalculatorPort',
          selectedOperation: 'Add',
          soapAction: `${SAMPLE_NS}/Add`,
        })
        await expect(window.getByTestId('tab-dirty')).toHaveCount(0)

        // Close, then double click: the same operation, WSDL mode, the edit kept.
        await closeAllTabs(window)
        await addRow.dblclick()
        await expectSoapEditorOnAdd(window, wsdlUrl)
        await expect.poll(() => soapBodyText(window), { timeout: 15_000 }).toContain(MARKER)
        await expect(window.getByTestId('endpoint-tab')).toHaveCount(1)

        // Manual's Generate Envelope inputs hold the operation, not the "Echo" sample.
        await window.getByTestId('soap-mode-manual').click()
        await expect(window.getByPlaceholder(/^Echo$/)).toHaveValue('Add')
        await expect(window.getByPlaceholder('http://example.com/echo')).toHaveValue(SAMPLE_NS)
        await window.getByTestId('soap-mode-wsdl').click()
      } finally {
        await closeAllTabs(window)
        await treeClearSearch(window)
      }
    },
  )
})
