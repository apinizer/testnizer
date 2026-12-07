/**
 * MST-074 — WSDL → SOAP endpoints (file-based import via IPC)
 *
 * The local-file path the Import modal takes (issue #339): main's dialog is
 * stubbed to return the fixture, `pickWsdlSource` reads it in main and hands
 * back a one-time handle, `importWsdl` imports that handle. The WSDL's text
 * never travels through the renderer.
 */
import path from 'node:path'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import { dismissOverlays, navigateSidebar } from '../../helpers/ui/bootstrap'
import { getActiveProjectId, listEndpointsByProject } from '../../helpers/ui/assert-ipc'

const FIXTURES = path.resolve(__dirname, '../../../fixtures/import-export')
const SAMPLE_WSDL = path.join(FIXTURES, 'sample.wsdl')
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`

type IpcResult<T> = { success: boolean; data?: T; error?: string }

async function importWsdlFileIpc(
  app: ElectronApplication,
  page: Page,
  wsdlFile: string,
  folderName: string,
): Promise<{
  endpointCount?: number
  folderCount?: number
  warnings?: string[]
  error?: string
}> {
  const projectId = await getActiveProjectId(page)
  await app.evaluate(({ dialog }, p) => {
    const d = dialog as unknown as Record<string, unknown>
    if (!d.__origMst074) d.__origMst074 = d.showOpenDialog
    d.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
  }, wsdlFile)
  try {
    return await page.evaluate(
      async ({ projectId, folderName }) => {
        const w = window as Window & {
          api?: {
            folder?: {
              create: (p: unknown) => Promise<IpcResult<{ id: string }>>
            }
            importExport?: {
              pickWsdlSource: (r: {
                kind: 'file' | 'folder'
              }) => Promise<IpcResult<{ handle: string; roots: Array<{ id: string }> } | null>>
              importWsdl: (p: unknown) => Promise<
                IpcResult<{
                  endpointCount?: number
                  folderCount?: number
                  warnings?: string[]
                  error?: string
                }>
              >
            }
          }
        }

        // Pick the file in main (mirrors the card's "Pick WSDL file").
        const picked = await w.api?.importExport?.pickWsdlSource({ kind: 'file' })
        if (!picked?.success || !picked.data) {
          return { error: picked?.error ?? 'WSDL pick failed' }
        }

        // Create target folder (mirrors UI folder step)
        const folderRes = await w.api?.folder?.create({ project_id: projectId, name: folderName })
        if (!folderRes?.success || !folderRes.data?.id) {
          return { error: folderRes?.error ?? 'folder create failed' }
        }

        // Import the picked source by its handle (mirrors UI import step)
        const importRes = await w.api?.importExport?.importWsdl({
          projectId,
          targetFolderId: folderRes.data.id,
          createNewFolder: false,
          handle: picked.data.handle,
          rootId: picked.data.roots[0]?.id,
        })
        if (!importRes?.success) return { error: importRes?.error ?? 'WSDL import failed' }
        return importRes.data ?? {}
      },
      { projectId, folderName },
    )
  } finally {
    await app.evaluate(({ dialog }) => {
      const d = dialog as unknown as Record<string, unknown>
      if (d.__origMst074) {
        d.showOpenDialog = d.__origMst074
        delete d.__origMst074
      }
    })
  }
}

uiTest.describe('Tur1 — WSDL → SOAP import [MST-074]', () => {
  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await navigateSidebar(window, 'apis')
  })

  uiTest('MST-074 sample.wsdl imports Add operation as SOAP endpoint', async ({ app, window }) => {
    const folder = `WSDL ${uid()}`
    const result = await importWsdlFileIpc(app, window, SAMPLE_WSDL, folder)

    expect(result.error).toBeUndefined()
    expect((result.endpointCount ?? 0)).toBeGreaterThan(0)
  })

  uiTest('MST-074 imported WSDL endpoints have protocol=soap', async ({ app, window }) => {
    const folder = `WSDL2 ${uid()}`
    const result = await importWsdlFileIpc(app, window, SAMPLE_WSDL, folder)
    expect(result.error, 'WSDL import must succeed').toBeUndefined()

    const projectId = await getActiveProjectId(window)
    await expect
      .poll(async () => {
        const rows = (await listEndpointsByProject(window, projectId)) as Array<{
          name: string
          protocol?: string
        }>
        return rows.some((r) => /soap/i.test(r.protocol ?? ''))
      })
      .toBe(true)
  })

  uiTest('MST-074 WSDL endpoint has soapAction metadata in request_schema', async ({ app, window }) => {
    const folder = `WSDL3 ${uid()}`
    const result = await importWsdlFileIpc(app, window, SAMPLE_WSDL, folder)
    expect(result.error, 'WSDL import must succeed').toBeUndefined()

    const projectId = await getActiveProjectId(window)
    const rows = (await listEndpointsByProject(window, projectId)) as Array<{
      name: string
      protocol?: string
      request_schema?: string
    }>
    // Other specs leave SOAP rows of their own (manual ones too) in the shared project.
    const soapRow = rows.find((r) => r.protocol === 'soap' && r.name === 'Add')
    expect(soapRow, 'the imported Add operation').toBeTruthy()
    if (!soapRow) return

    // The SOAP editor's block (issue #330): `metadata.soap`, WSDL mode, with
    // the operation's action — Send and Run derive SOAPAction from it.
    const schema = soapRow.request_schema
      ? (JSON.parse(soapRow.request_schema) as {
          metadata?: { soap?: { mode?: string; soapAction?: string } }
        })
      : {}
    expect(schema.metadata?.soap?.mode).toBe('wsdl')
    expect(schema.metadata?.soap?.soapAction).toBe('http://example.com/e2e/Add')
  })

  uiTest('MST-074 sample.wsdl Add operation endpoint is named correctly', async ({ app, window }) => {
    const folder = `WSDL4 ${uid()}`
    const result = await importWsdlFileIpc(app, window, SAMPLE_WSDL, folder)
    expect(result.error, 'WSDL import must succeed').toBeUndefined()

    const projectId = await getActiveProjectId(window)
    await expect
      .poll(async () => {
        const rows = (await listEndpointsByProject(window, projectId)) as Array<{ name: string }>
        return rows.some((r) => /Add|add/i.test(r.name))
      })
      .toBe(true)
  })
})
