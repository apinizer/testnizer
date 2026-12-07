/**
 * Issue #339 — the Import modal's WSDL card reads a WSDL from disk through
 * main: "Pick WSDL file" and "Choose folder" open main's dialog
 * (`pickWsdlSource`), the modal keeps only the one-time handle, shows what
 * the chosen root WSDL holds (`inspectWsdlRoot`) and imports `{handle,
 * rootId}`. A folder / .zip with several root WSDLs asks which one first.
 *
 * Before: the file's text was read into the renderer (`openFile`), parsed
 * through `parseWsdlFileForImport` and sent back as `wsdlContent` /
 * `parsedWsdl`; there was no folder button, no root choice, no step-3
 * summary of referenced files, link or warnings.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import ImportModal from '../../src/renderer/components/modals/ImportModal'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import type { WsdlRootDetail, WsdlSourceIssue, WsdlSourcePick } from '../../src/shared/wsdl-source'

const REMOTE: WsdlSourceIssue = {
  code: 'WSDL_REF_REMOTE',
  params: { from: 'service.wsdl', ref: 'http://types.example.test/t.xsd' },
  text: '“service.wsdl” refers to the remote address “http://types.example.test/t.xsd”. Remote references in a local WSDL are not followed; import the WSDL from its URL to follow them.',
}

const FILE_PICK: WsdlSourcePick = {
  handle: 'h-file',
  source: 'file',
  name: 'service.wsdl',
  roots: [{ id: 'r1', path: 'service.wsdl', services: 1, operations: 1 }],
  warnings: [],
}

const DETAIL: WsdlRootDetail = {
  rootId: 'r1',
  path: 'service.wsdl',
  soapVersion: 'soap11',
  services: [
    {
      name: 'CalculatorService',
      ports: [{ name: 'CalculatorPort', endpointUrl: 'http://calc.test', operations: ['Add'] }],
    },
  ],
  referencedFiles: 4,
  warnings: [REMOTE],
  link: 'wsdl/calc/service.wsdl',
}

const FOLDER_PICK: WsdlSourcePick = {
  handle: 'h-folder',
  source: 'folder',
  name: 'two-roots',
  roots: [
    { id: 'rb', path: 'billing.wsdl', services: 1, operations: 1 },
    { id: 'ro', path: 'orders.wsdl', services: 1, operations: 2 },
    {
      id: 'rx',
      path: 'broken.wsdl',
      services: 0,
      operations: 0,
      error: {
        code: 'WSDL_NO_SERVICES',
        params: { path: 'broken.wsdl' },
        text: '“broken.wsdl” defines no service, so there is nothing to import.',
      },
    },
  ],
  warnings: [],
}

let api: {
  importExport: Record<string, ReturnType<typeof vi.fn>>
  folder: Record<string, ReturnType<typeof vi.fn>>
}

function setup(opts: { pick: unknown; detail?: unknown; importResult?: unknown }): void {
  api = {
    importExport: {
      openFile: vi.fn(),
      parseWsdlForImport: vi.fn(),
      pickWsdlSource: vi.fn(async () => opts.pick),
      inspectWsdlRoot: vi.fn(async () => opts.detail ?? { success: true, data: DETAIL }),
      importWsdl: vi.fn(
        async () =>
          opts.importResult ?? { success: true, data: { success: true, endpointCount: 1 } },
      ),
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
  useUIStore.setState({ showImportModal: true, importModalInitialFormatId: 'wsdl' })
  render(<ImportModal />)
}

const pickFile = async (): Promise<void> => {
  fireEvent.click(await screen.findByRole('button', { name: /Click to select a WSDL file/ }))
}

beforeEach(() => {
  useUIStore.setState({ locale: 'en' })
})
afterEach(() => {
  cleanup()
  useUIStore.setState({ showImportModal: false, importModalInitialFormatId: null, locale: 'en' })
})

describe('issue #339 — WSDL card: a file from disk', () => {
  it('file pick → one root → step 3 summary → import sends the handle and root', async () => {
    setup({ pick: { success: true, data: FILE_PICK } })
    await pickFile()
    expect(api.importExport.pickWsdlSource).toHaveBeenCalledWith({ kind: 'file' })
    expect(api.importExport.openFile).not.toHaveBeenCalled()
    expect(api.importExport.inspectWsdlRoot).toHaveBeenCalledWith({
      handle: 'h-file',
      rootId: 'r1',
      projectId: 'proj-1',
    })

    const summary = await screen.findByTestId('import-wsdl-summary')
    expect(summary).toHaveTextContent('Ready to import file: service.wsdl')
    expect(summary).toHaveTextContent('CalculatorService · CalculatorPort — 1 operation')
    expect(summary).toHaveTextContent('4 referenced files read')
    // A preview: what the import WILL store.
    expect(within(summary).getByTestId('import-wsdl-summary-link')).toHaveTextContent(
      'The WSDL path will be stored relative to the Working directory: wsdl/calc/service.wsdl',
    )
    // The folder is named after the service.
    expect(screen.getByPlaceholderText('Folder name')).toHaveValue('CalculatorService')

    fireEvent.click(screen.getByRole('button', { name: /^Import$/ }))
    await waitFor(() => expect(api.importExport.importWsdl).toHaveBeenCalled())
    const payload = api.importExport.importWsdl.mock.calls[0][0] as Record<string, unknown>
    expect(payload).toEqual({
      projectId: 'proj-1',
      targetFolderId: 'new-folder',
      createNewFolder: false,
      handle: 'h-file',
      rootId: 'r1',
    })
    expect(payload).not.toHaveProperty('wsdlContent')
    expect(payload).not.toHaveProperty('parsedWsdl')
    await waitFor(() => expect(useUIStore.getState().showImportModal).toBe(false))
  })

  it('the link note when no link can be stored; the warnings list, collapsed, translated', async () => {
    setup({
      pick: { success: true, data: FILE_PICK },
      detail: { success: true, data: { ...DETAIL, link: null, linkNote: 'noWorkingDirectory' } },
    })
    await pickFile()
    const summary = await screen.findByTestId('import-wsdl-summary')
    const link = within(summary).getByTestId('import-wsdl-summary-link')
    expect(link).toHaveTextContent(
      'No WSDL link will be stored: the project has no Working directory.',
    )
    // Not main's after-the-fact sentence (the result and the SOAP editor keep that).
    expect(link).not.toHaveTextContent('was stored')
    const warnings = within(summary).getByTestId('import-wsdl-warnings')
    expect(warnings).toHaveAttribute('role', 'status')
    expect(warnings).toHaveTextContent('1 warning')
    expect(within(warnings).queryByTestId('import-wsdl-warning')).toBeNull()
    fireEvent.click(within(warnings).getByTestId('import-wsdl-warnings-toggle'))
    expect(within(warnings).getByTestId('import-wsdl-warning')).toHaveTextContent(
      'Remote references in a local WSDL are not followed',
    )
  })

  it.each([
    ['noWorkingDirectory', 'No WSDL link will be stored: the project has no Working directory.'],
    [
      'invalidWorkingDirectory',
      'No WSDL link will be stored: Project Settings → Working directory is not an absolute folder path.',
    ],
    [
      'outsideWorkingDirectory',
      'No WSDL link will be stored: the WSDL is outside Project Settings → Working directory.',
    ],
    ['zipSource', 'No WSDL link will be stored: the WSDL comes from a .zip archive.'],
  ])('preview wording when no link will be stored: %s', async (linkNote, text) => {
    setup({
      pick: { success: true, data: FILE_PICK },
      detail: { success: true, data: { ...DETAIL, link: null, linkNote } },
    })
    await pickFile()
    const link = await screen.findByTestId('import-wsdl-summary-link')
    expect(link).toHaveTextContent(text)
    expect(link).not.toHaveTextContent('was stored')
  })

  it('in Turkish: the summary, the warning and the hint', async () => {
    useUIStore.setState({ locale: 'tr' })
    setup({ pick: { success: true, data: FILE_PICK } })
    expect(
      await screen.findByText('WSDL dosyasının yanındaki XSD dosyaları otomatik okunur.', {
        exact: false,
      }),
    ).toBeInTheDocument()
    expect(screen.getByTestId('import-wsdl-folder')).toHaveTextContent('Klasör seç')
    fireEvent.click(screen.getByRole('button', { name: /WSDL dosyası seçmek için tıklayın/ }))
    const summary = await screen.findByTestId('import-wsdl-summary')
    expect(summary).toHaveTextContent('4 başvurulan dosya okundu')
    expect(within(summary).getByTestId('import-wsdl-summary-link')).toHaveTextContent(
      'WSDL yolu çalışma dizinine göre saklanacak: wsdl/calc/service.wsdl',
    )
    fireEvent.click(within(summary).getByTestId('import-wsdl-warnings-toggle'))
    expect(within(summary).getByTestId('import-wsdl-warning')).toHaveTextContent(
      "Yerel bir WSDL'deki uzak başvurular izlenmez",
    )
  })

  it('a refused pick shows the translated reason as an alert and stays on the source step', async () => {
    useUIStore.setState({ locale: 'tr' })
    setup({
      pick: {
        success: false,
        error: 'English',
        errorCode: 'WSDL_ROOT_ELEMENT',
        errorParams: { name: 'pom.xml', root: 'project' },
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: /WSDL dosyası seçmek için/ }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('“pom.xml” bir WSDL değil: kök öğesi <project>')
    expect(alert).toHaveAttribute('data-testid', 'import-error')
    expect(screen.getByTestId('import-wsdl-folder')).toBeInTheDocument()
    expect(api.importExport.inspectWsdlRoot).not.toHaveBeenCalled()
  })

  it('a dismissed dialog changes nothing', async () => {
    setup({ pick: { success: true, data: null } })
    await pickFile()
    await waitFor(() => expect(api.importExport.pickWsdlSource).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByTestId('import-wsdl-summary')).toBeNull()
    expect(api.importExport.inspectWsdlRoot).not.toHaveBeenCalled()
  })

  it('a failed import shows the coded reason, and the source is picked again', async () => {
    setup({
      pick: { success: true, data: FILE_PICK },
      importResult: {
        success: true,
        data: { success: false, error: 'x', errorCode: 'WSDL_PICK_EXPIRED', errorParams: {} },
      },
    })
    await pickFile()
    await screen.findByTestId('import-wsdl-summary')
    fireEvent.click(screen.getByRole('button', { name: /^Import$/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The picked WSDL expired. Pick it again.',
    )
    expect(api.folder.delete).toHaveBeenCalledWith('new-folder')
    expect(screen.getByTestId('import-wsdl-folder')).toBeInTheDocument()
  })

  it("after import: the result panel lists the WSDL's warnings in the UI language", async () => {
    useUIStore.setState({ locale: 'tr' })
    setup({
      pick: { success: true, data: FILE_PICK },
      importResult: {
        success: true,
        data: {
          success: true,
          endpointCount: 1,
          warnings: [REMOTE.text],
          wsdlIssues: [REMOTE],
          wsdlLink: null,
          wsdlLinkNote: 'noWorkingDirectory',
        },
      },
    })
    fireEvent.click(await screen.findByRole('button', { name: /WSDL dosyası seçmek için/ }))
    await screen.findByTestId('import-wsdl-summary')
    fireEvent.click(screen.getByRole('button', { name: /^İçe Aktar$/ }))
    await screen.findByTestId('import-result')
    fireEvent.click(screen.getByTestId('import-warnings-toggle'))
    expect(screen.getByTestId('import-warning')).toHaveTextContent(
      "Yerel bir WSDL'deki uzak başvurular izlenmez",
    )
  })
})

describe('issue #339 — WSDL card: a folder with several root WSDLs', () => {
  it('Choose folder → the chooser; Next waits for a choice; a broken root is disabled with why', async () => {
    setup({
      pick: { success: true, data: FOLDER_PICK },
      detail: { success: true, data: { ...DETAIL, rootId: 'ro', path: 'orders.wsdl' } },
    })
    fireEvent.click(await screen.findByTestId('import-wsdl-folder'))
    expect(api.importExport.pickWsdlSource).toHaveBeenCalledWith({ kind: 'folder' })

    const list = await screen.findByTestId('import-wsdl-root-list')
    expect(list).toHaveAttribute('role', 'radiogroup')
    expect(screen.getByText('Choose the main WSDL')).toBeInTheDocument()
    const radios = within(list).getAllByRole('radio')
    expect(radios).toHaveLength(3)
    // Nothing preselected: two roots can be imported.
    for (const r of radios) expect(r).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByTestId('import-wsdl-root-1')).toHaveTextContent(
      'orders.wsdl1 service · 2 operations',
    )
    const broken = screen.getByTestId('import-wsdl-root-2')
    expect(broken).toBeDisabled()
    expect(broken).toHaveTextContent('defines no service, so there is nothing to import')
    expect(api.importExport.inspectWsdlRoot).not.toHaveBeenCalled()

    const next = screen.getByTestId('import-wsdl-root-next')
    expect(next).toBeDisabled()
    fireEvent.click(broken)
    expect(next).toBeDisabled()

    fireEvent.click(screen.getByTestId('import-wsdl-root-1'))
    expect(screen.getByTestId('import-wsdl-root-1')).toHaveAttribute('aria-checked', 'true')
    expect(next).toBeEnabled()
    fireEvent.click(next)

    await waitFor(() =>
      expect(api.importExport.inspectWsdlRoot).toHaveBeenCalledWith({
        handle: 'h-folder',
        rootId: 'ro',
        projectId: 'proj-1',
      }),
    )
    const summary = await screen.findByTestId('import-wsdl-summary')
    expect(summary).toHaveTextContent('Ready to import folder: two-roots')
    expect(within(summary).getByTestId('import-wsdl-summary-path')).toHaveTextContent(
      'Main WSDL: orders.wsdl',
    )

    fireEvent.click(screen.getByRole('button', { name: /^Import$/ }))
    await waitFor(() => expect(api.importExport.importWsdl).toHaveBeenCalled())
    expect(api.importExport.importWsdl.mock.calls[0][0]).toMatchObject({
      handle: 'h-folder',
      rootId: 'ro',
    })
  })

  it('arrow keys move among the importable roots and skip the broken one', async () => {
    setup({ pick: { success: true, data: FOLDER_PICK } })
    fireEvent.click(await screen.findByTestId('import-wsdl-folder'))
    await screen.findByTestId('import-wsdl-root-list')
    const first = screen.getByTestId('import-wsdl-root-0')
    expect(first).toHaveAttribute('tabindex', '0')
    expect(screen.getByTestId('import-wsdl-root-2')).toHaveAttribute('tabindex', '-1')
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(screen.getByTestId('import-wsdl-root-1')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('import-wsdl-root-1')).toHaveFocus()
    // Wraps to the first importable root, not to the broken third one.
    fireEvent.keyDown(screen.getByTestId('import-wsdl-root-1'), { key: 'ArrowDown' })
    expect(first).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('import-wsdl-root-2')).toHaveAttribute('aria-checked', 'false')
  })

  it('exactly one importable root is preselected', async () => {
    const onlyOne: WsdlSourcePick = {
      ...FOLDER_PICK,
      roots: [FOLDER_PICK.roots[0], FOLDER_PICK.roots[2]],
    }
    setup({ pick: { success: true, data: onlyOne } })
    fireEvent.click(await screen.findByTestId('import-wsdl-folder'))
    await screen.findByTestId('import-wsdl-root-list')
    expect(screen.getByTestId('import-wsdl-root-0')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('import-wsdl-root-next')).toBeEnabled()
  })

  it('Back from the destination returns to the chooser with the same pick', async () => {
    setup({
      pick: { success: true, data: FOLDER_PICK },
      detail: { success: true, data: { ...DETAIL, rootId: 'rb', path: 'billing.wsdl' } },
    })
    fireEvent.click(await screen.findByTestId('import-wsdl-folder'))
    fireEvent.click(await screen.findByTestId('import-wsdl-root-0'))
    fireEvent.click(screen.getByTestId('import-wsdl-root-next'))
    await screen.findByTestId('import-wsdl-summary')
    fireEvent.click(screen.getByRole('button', { name: /Back/ }))
    expect(await screen.findByTestId('import-wsdl-root-list')).toBeInTheDocument()
    expect(api.importExport.pickWsdlSource).toHaveBeenCalledTimes(1)
  })
})
