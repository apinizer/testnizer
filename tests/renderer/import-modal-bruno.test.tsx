/**
 * Issue #355 — the Bruno card of the Import modal: main picks and reads the
 * collection (folder, .zip or export file), the modal keeps only the one-time
 * handle, shows what the collection holds, names the destination folder after
 * the collection and imports into it. A failed import sends the user back to
 * pick again (the handle is spent). Same anatomy as the Postman folder card.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ImportModal from '../../src/renderer/components/modals/ImportModal'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import { useEnvironmentStore } from '../../src/renderer/stores/environment.store'
import type { BrunoPick } from '../../src/shared/bruno-import'

const PICK: BrunoPick = {
  handle: 'h-bruno',
  name: 'shop-collection',
  source: 'folder',
  format: 'bru',
  collectionName: 'Bruno Shop',
  requestCount: 12,
  folderCount: 1,
  environmentCount: 2,
}

let api: {
  importExport: Record<string, ReturnType<typeof vi.fn>>
  folder: Record<string, ReturnType<typeof vi.fn>>
}
let fetchEnvironments: ReturnType<typeof vi.fn>
let fetchGlobalVariables: ReturnType<typeof vi.fn>

function setup(pick: unknown, importResult: unknown): void {
  api = {
    importExport: {
      openFile: vi.fn(),
      pickBruno: vi.fn(async () => pick),
      importBruno: vi.fn(async () => importResult),
    },
    folder: {
      create: vi.fn(async () => ({ success: true, data: { id: 'new-folder' } })),
      delete: vi.fn(async () => ({ success: true })),
    },
  }
  ;(window as unknown as { api: unknown }).api = api
  useWorkspaceStore.setState({
    activeProjectId: 'proj-1',
    treeData: [],
    refreshTree: vi.fn().mockResolvedValue(undefined),
  })
  fetchEnvironments = vi.fn().mockResolvedValue(undefined)
  fetchGlobalVariables = vi.fn().mockResolvedValue(undefined)
  useEnvironmentStore.setState({ fetchEnvironments, fetchGlobalVariables })
  useUIStore.setState({ showImportModal: true, importModalInitialFormatId: 'bruno' })
  render(<ImportModal />)
}

beforeEach(() => {
  if (!('ResizeObserver' in globalThis)) {
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
})
afterEach(() => {
  cleanup()
  useUIStore.setState({ showImportModal: false, importModalInitialFormatId: null })
})

describe('issue #355 — the Bruno card', () => {
  it('Import folder… → summary → import into a folder named after the collection', async () => {
    setup(
      { success: true, data: PICK },
      { success: true, data: { success: true, endpointCount: 12 } },
    )
    fireEvent.click(await screen.findByTestId('import-bruno-folder'))
    expect(api.importExport.pickBruno).toHaveBeenCalledWith({ kind: 'folder' })
    const summary = await screen.findByTestId('import-bruno-summary')
    expect(summary).toHaveTextContent('Ready to import folder: shop-collection')
    expect(summary).toHaveTextContent(
      'Collection "Bruno Shop" · 12 requests · 1 folder · 2 environments',
    )
    expect(screen.getByPlaceholderText('Folder name')).toHaveValue('Bruno Shop')
    fireEvent.click(screen.getByRole('button', { name: /^Import$/ }))
    await waitFor(() => expect(api.importExport.importBruno).toHaveBeenCalled())
    expect(api.importExport.importBruno.mock.calls[0][0]).toEqual({
      projectId: 'proj-1',
      handle: 'h-bruno',
      folderId: 'new-folder',
    })
    // Environments and collection variables (project Globals) show without a reload.
    expect(fetchEnvironments).toHaveBeenCalled()
    expect(fetchGlobalVariables).toHaveBeenCalled()
    await waitFor(() => expect(useUIStore.getState().showImportModal).toBe(false))
  })

  it('the file button picks through main too (a .zip / export file), never openFile', async () => {
    setup(
      { success: true, data: { ...PICK, source: 'zip', name: 'shop.zip' } },
      { success: true, data: { success: true } },
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Click to select a Bruno file' }))
    expect(api.importExport.pickBruno).toHaveBeenCalledWith({ kind: 'file' })
    expect(api.importExport.openFile).not.toHaveBeenCalled()
    expect(await screen.findByTestId('import-bruno-summary')).toHaveTextContent(
      'Ready to import archive: shop.zip',
    )
  })

  it('a pick main refuses shows its reason and stays on the source step', async () => {
    setup({ success: false, error: 'This file is not a Bruno collection export.' }, null)
    fireEvent.click(await screen.findByTestId('import-bruno-folder'))
    expect(await screen.findByTestId('import-error')).toHaveTextContent(
      'This file is not a Bruno collection export.',
    )
    expect(screen.queryByTestId('import-bruno-summary')).toBeNull()
  })

  it('a failed import removes the created folder and asks for the collection again', async () => {
    setup({ success: true, data: PICK }, { success: true, data: { success: false, error: 'boom' } })
    fireEvent.click(await screen.findByTestId('import-bruno-folder'))
    await screen.findByTestId('import-bruno-summary')
    fireEvent.click(screen.getByRole('button', { name: /^Import$/ }))
    await waitFor(() => expect(api.folder.delete).toHaveBeenCalledWith('new-folder'))
    expect(await screen.findByTestId('import-bruno-folder')).toBeInTheDocument()
    expect(screen.getByTestId('import-error')).toHaveTextContent('boom')
  })

  it('a report with coded notes is shown in the UI language before closing', async () => {
    setup(
      { success: true, data: PICK },
      {
        success: true,
        data: {
          success: true,
          endpointCount: 12,
          warnings: ['Found in the collection and not imported: README.md.'],
          importWarnings: [
            {
              code: 'brunoNotImported',
              params: { files: 'README.md' },
              text: 'Found in the collection and not imported: README.md.',
            },
          ],
        },
      },
    )
    fireEvent.click(await screen.findByTestId('import-bruno-folder'))
    await screen.findByTestId('import-bruno-summary')
    fireEvent.click(screen.getByRole('button', { name: /^Import$/ }))
    expect(await screen.findByTestId('import-result')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('import-warnings-toggle'))
    expect(screen.getByTestId('import-warnings-list')).toHaveTextContent(
      'Found in the collection and not imported: README.md.',
    )
  })
})
