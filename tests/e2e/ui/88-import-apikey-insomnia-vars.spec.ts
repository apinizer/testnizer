/**
 * Issues #336 + #337 — two imports that lost what made the requests work.
 *
 * #336: an OpenAPI `apiKey` security scheme imported as auth type `apiKey`,
 * a type no reader knew — the endpoint opened with an empty Authorization tab
 * and no key was sent. Bearer endpoints in the same spec were fine.
 * Repro through the UI: an OpenAPI 3 file (written to a temp folder) with an
 * `X-API-Key` header scheme on GET /headers and a bearer scheme on GET /bearer;
 * Import → OpenAPI → the file → open the endpoints: the apiKey one shows
 * API Key, key `X-API-Key`, Add to: Header; with a value typed in, Send makes
 * the local echo report the `X-Api-Key` header. The bearer one shows Bearer.
 *
 * #337: Insomnia `{{ _.name }}` references stayed as written and never
 * resolved. Repro: an Insomnia v4 export with a base environment (`baseUrl` =
 * the local echo) and a sub-environment "Dev" (`token = dev-token-123`), a
 * request `{{ _.baseUrl }}/get?token={{ _.token }}`; Import → Insomnia → select
 * Dev → open the request: the URL reads `{{baseUrl}}/get?token={{token}}`, the
 * URL Preview resolves it, Send answers 200 with the token echoed.
 * Variable and environment names carry a per-run stamp, so a `baseUrl` some
 * other spec left in the shared project cannot shadow this one's.
 *
 * The native dialog is patched in main to return the temp file (as specs
 * 46/82 do). Cleanup: imported folders, the project variables and the "Dev"
 * environment the import wrote, the previously active environment, temp files.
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
import {
  getActiveProjectId,
  listEnvironmentsByProject,
  listGlobalVariablesByProject,
} from '../helpers/ui/assert-ipc'
import { clickRequestTab, clickSend, waitForResponseStatus } from '../helpers/ui/request-flow'
import { expectAuthTypeActive } from '../helpers/ui/assertions'
import {
  closeEnvModal,
  openEnvModal,
  selectEnvironmentInModal,
  switchEnvironment,
} from '../helpers/ui/env'
import { treeClearSearch, treeSearch } from '../helpers/ui/tree'
import { localHttpBin } from '../helpers/test-servers'

const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)

type EnvRow = { id: string; name: string; is_active: number }
type FolderApi = {
  folder: {
    list: (p: string) => Promise<{ data?: Array<{ id: string; name: string }> }>
    delete: (id: string) => Promise<unknown>
  }
}

/** Make main's next open dialogs return `picked`; returns the restore. */
async function pickWithDialog(
  app: ElectronApplication,
  picked: string,
): Promise<() => Promise<void>> {
  await app.evaluate(({ dialog }, p) => {
    const d = dialog as unknown as Record<string, unknown>
    if (!d.__orig336) d.__orig336 = d.showOpenDialog
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
  }, picked)
  return async () => {
    await app.evaluate(({ dialog }) => {
      const d = dialog as unknown as Record<string, unknown>
      if (d.__orig336) {
        d.showOpenDialog = d.__orig336
        delete d.__orig336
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

/** Open the imported endpoint `name` under `folderName` from the APIs tree. */
async function openImported(page: Page, folderName: string, name: string): Promise<void> {
  await refreshWorkspaceTree(page)
  await treeSearch(page, folderName)
  const row = page
    .locator('[data-testid="tree-node"][data-node-type="endpoint"]')
    .filter({ hasText: name })
  await expect(row).toHaveCount(1, { timeout: 15_000 })
  await row.click()
  await expect(page.getByTestId('url-input')).toBeVisible({ timeout: 10_000 })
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

async function deleteFolders(page: Page, projectId: string, names: string[]): Promise<void> {
  await page.evaluate(
    async ({ pid, list }) => {
      const api = (window as unknown as { api: FolderApi }).api
      for (const f of (await api.folder.list(pid)).data ?? []) {
        if (list.includes(f.name)) await api.folder.delete(f.id)
      }
    },
    { pid: projectId, list: names },
  )
}

/** Delete an environment through the modal (store and DB stay in step). */
async function deleteEnvViaUi(page: Page, name: string): Promise<void> {
  await openEnvModal(page)
  await selectEnvironmentInModal(page, name)
  await page.getByTestId('env-delete').click()
  await page.getByTestId('delete-confirm-btn').click()
  await expect(
    page.getByTestId('environment-modal').getByRole('button', { name, exact: true }),
  ).toHaveCount(0, { timeout: 8_000 })
  await closeEnvModal(page)
}

uiTest.describe('Issues #336 + #337 — imported auth and Insomnia variables keep working', () => {
  let dir = ''
  let projectId = ''

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
    projectId = await getActiveProjectId(window)
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'testnizer-336-')))
  })

  uiTest.afterEach(async ({ window }) => {
    await closeAllTabs(window).catch(() => {})
    await treeClearSearch(window).catch(() => {})
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  uiTest(
    '#336 OpenAPI: the apiKey endpoint opens with API Key / X-API-Key / Header',
    async ({ app, window }) => {
      const stamp = uid()
      const folderName = `OpenAPI336 ${stamp}`
      const apiKeyName = `ApiKey endpoint ${stamp}`
      const bearerName = `Bearer endpoint ${stamp}`
      const file = path.join(dir, 'auth-336.openapi.json')
      fs.writeFileSync(
        file,
        JSON.stringify(
          {
            openapi: '3.0.3',
            info: { title: `Auth 336 ${stamp}`, version: '1.0.0' },
            servers: [{ url: localHttpBin() }],
            components: {
              securitySchemes: {
                apiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
                bearerAuth: { type: 'http', scheme: 'bearer' },
              },
            },
            paths: {
              '/headers': {
                get: {
                  summary: apiKeyName,
                  security: [{ apiKeyAuth: [] }],
                  responses: { '200': { description: 'ok' } },
                },
              },
              '/bearer': {
                get: {
                  summary: bearerName,
                  security: [{ bearerAuth: [] }],
                  responses: { '200': { description: 'ok' } },
                },
              },
            },
          },
          null,
          2,
        ),
      )

      try {
        await importFile(app, window, /^OpenAPI/, file, folderName)

        // Bearer endpoint: Bearer Token selected (this worked before the fix too).
        await openImported(window, folderName, bearerName)
        await clickRequestTab(window, 'auth')
        await expectAuthTypeActive(window.getByTestId('auth-type-bearer'))
        await expect(window.getByTestId('auth-bearer-token')).toBeVisible()
        await closeAllTabs(window)

        // ApiKey endpoint: API Key, key X-API-Key, Add to: Header.
        await openImported(window, folderName, apiKeyName)
        await clickRequestTab(window, 'auth')
        await expectAuthTypeActive(window.getByTestId('auth-type-apiKey'))
        await expect(window.getByTestId('auth-apikey-key')).toHaveValue('X-API-Key')
        await expectAuthTypeActive(window.getByTestId('auth-apikey-in-header'))
        await expect(window.getByTestId('auth-apikey-value')).toHaveValue('')

        // Ready to use: type the value, Send — the echo reports the header.
        await window.getByTestId('auth-apikey-value').fill('k336-value')
        await clickSend(window)
        expect(await waitForResponseStatus(window)).toBe(200)
        await window.getByTestId('res-tab-body').click()
        await expect
          .poll(() => responseBodyText(window), { timeout: 15_000 })
          .toContain('"X-Api-Key": "k336-value"')
      } finally {
        await closeAllTabs(window).catch(() => {})
        await deleteFolders(window, projectId, [folderName]).catch(() => {})
      }
    },
  )

  uiTest(
    '#337 Insomnia: {{ _.var }} imports as {{var}} and resolves with the Dev environment',
    async ({ app, window }) => {
      const stamp = uid()
      const folderName = `Insomnia337 ${stamp}`
      const requestName = `Underscore syntax ${stamp}`
      const devName = `Dev ${stamp}`
      const baseKey = `baseUrl${stamp}`
      const tokenKey = `token${stamp}`
      const echo = localHttpBin()
      const previouslyActive = (
        (await listEnvironmentsByProject(window, projectId)) as EnvRow[]
      ).find((e) => e.is_active === 1)?.name
      const file = path.join(dir, 'vars-337.insomnia.json')
      fs.writeFileSync(
        file,
        JSON.stringify(
          {
            _type: 'export',
            __export_format: 4,
            __export_date: '2026-12-07T10:00:00.000Z',
            __export_source: 'insomnia.desktop.app:v8.6.0',
            resources: [
              { _id: 'wrk_337', _type: 'workspace', name: `Workspace 337 ${stamp}` },
              {
                _id: 'env_337_base',
                _type: 'environment',
                parentId: 'wrk_337',
                name: 'Base Environment',
                data: { [baseKey]: echo },
              },
              {
                _id: 'env_337_dev',
                _type: 'environment',
                parentId: 'env_337_base',
                name: devName,
                data: { [tokenKey]: 'dev-token-123' },
              },
              {
                _id: 'req_337',
                _type: 'request',
                parentId: 'wrk_337',
                name: requestName,
                method: 'GET',
                url: `{{ _.${baseKey} }}/get?token={{ _.${tokenKey} }}`,
                headers: [],
                parameters: [],
              },
            ],
          },
          null,
          2,
        ),
      )

      let imported = false
      try {
        await importFile(app, window, /^Insomnia/, file, folderName)
        imported = true
        await expect
          .poll(async () =>
            ((await listEnvironmentsByProject(window, projectId)) as EnvRow[]).some(
              (e) => e.name === devName,
            ),
          )
          .toBe(true)

        // Select Dev, open the request.
        await switchEnvironment(window, devName)
        await openImported(window, folderName, requestName)
        await expect(window.getByTestId('url-input')).toHaveValue(
          `{{${baseKey}}}/get?token={{${tokenKey}}}`,
        )
        const preview = window.getByText('URL PREVIEW', { exact: true }).locator('..')
        await expect(preview).toContainText(`${echo}/get?token=dev-token-123`)

        await clickSend(window)
        expect(await waitForResponseStatus(window)).toBe(200)
        await window.getByTestId('res-tab-body').click()
        await expect
          .poll(() => responseBodyText(window), { timeout: 15_000 })
          .toContain('"token": "dev-token-123"')
      } finally {
        await closeAllTabs(window).catch(() => {})
        await deleteFolders(window, projectId, [folderName]).catch(() => {})
        const globals = (await listGlobalVariablesByProject(window, projectId).catch(
          () => [],
        )) as Array<{ id: string; key: string }>
        await window
          .evaluate(
            async (ids) => {
              const api = (
                window as unknown as {
                  api: { globalVariable: { delete: (id: string) => Promise<unknown> } }
                }
              ).api
              for (const id of ids) await api.globalVariable.delete(id)
            },
            globals.filter((g) => g.key === baseKey).map((g) => g.id),
          )
          .catch(() => {})
        if (imported) await deleteEnvViaUi(window, devName).catch(() => {})
        if (previouslyActive) await switchEnvironment(window, previouslyActive).catch(() => {})
      }
    },
  )
})
