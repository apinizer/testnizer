/**
 * The Import result panel words the coded import warnings (Insomnia templates
 * kept as written — issue #337; an OpenAPI API key in a cookie — issue #336)
 * in the UI language. A coded entry with a known code →
 * `t('importWarning.<code>', params)`; an unknown code → its `text` (the
 * English line main wrote); plain-string warnings from other importers stay
 * as they are. The modal passes the importer's `importWarnings` to the panel.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ImportModal from '../../src/renderer/components/modals/ImportModal'
import ImportResultPanel, {
  type ImportReport,
} from '../../src/renderer/components/modals/ImportResultPanel'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import { useEnvironmentStore } from '../../src/renderer/stores/environment.store'

const COOKIE_EN =
  'Security scheme "c": the API key "session" goes in a cookie, which API Key auth cannot send. ' +
  'Requests that use it were imported without auth; add the cookie as a Cookie header.'
const TEMPLATES_EN =
  '"$& odd": kept as written, Testnizer cannot evaluate these Insomnia templates: ' +
  '{% uuid %}, {{ _.a.b }}. Replace them with a value or a pre-request script.'
const PLAIN = 'Skipped a tag with no name.'
const FUTURE = 'A line from a code this build does not know.'

const coded = [
  { code: 'openApiCookieApiKey', params: { scheme: 'c', name: 'session' }, text: COOKIE_EN },
  {
    code: 'insomniaTemplatesKept',
    params: { name: '$& odd', templates: '{% uuid %}, {{ _.a.b }}' },
    text: TEMPLATES_EN,
  },
  { code: 'someFutureCode', params: { x: '1' }, text: FUTURE },
]

function lines(): string[] {
  fireEvent.click(screen.getByTestId('import-warnings-toggle'))
  return screen.getAllByTestId('import-warning').map((li) => li.textContent ?? '')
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
  act(() => useUIStore.setState({ locale: 'en' }))
  useUIStore.setState({ showImportModal: false, importModalInitialFormatId: null })
})

describe('ImportResultPanel — coded warnings', () => {
  const report = {
    endpointCount: 1,
    warnings: [PLAIN, COOKIE_EN, TEMPLATES_EN, FUTURE],
    importWarnings: coded,
  } as ImportReport

  it('Turkish: the coded lines are translated, the plain and unknown ones are shown as sent', () => {
    useUIStore.setState({ locale: 'tr' })
    render(<ImportResultPanel report={report} onDone={() => {}} />)
    const shown = lines()
    expect(shown).toHaveLength(4)
    expect(shown[0]).toBe(PLAIN)
    expect(shown[1]).toContain('Güvenlik şeması "c"')
    expect(shown[1]).toContain('"session"')
    expect(shown[1]).not.toBe(COOKIE_EN)
    // User text goes in verbatim: a `$&` in a request name is not expanded.
    expect(shown[2]).toContain('"$& odd"')
    expect(shown[2]).toContain('{% uuid %}, {{ _.a.b }}')
    expect(shown[2]).not.toBe(TEMPLATES_EN)
    expect(shown[3]).toBe(FUTURE)
  })

  it('English: the coded lines read as main wrote them', () => {
    render(<ImportResultPanel report={report} onDone={() => {}} />)
    expect(lines()).toEqual([PLAIN, COOKIE_EN, TEMPLATES_EN, FUTURE])
  })

  it('the same line twice (two requests with the same name) is translated twice', () => {
    useUIStore.setState({ locale: 'tr' })
    render(
      <ImportResultPanel
        report={
          {
            warnings: [TEMPLATES_EN, TEMPLATES_EN],
            importWarnings: [coded[1], coded[1]],
          } as ImportReport
        }
        onDone={() => {}}
      />,
    )
    const shown = lines()
    expect(shown).toHaveLength(2)
    for (const l of shown) expect(l).not.toBe(TEMPLATES_EN)
  })
})

describe('ImportModal passes the coded warnings to the result step', () => {
  it('an import that returns importWarnings shows them translated', async () => {
    const api = {
      importExport: {
        openFile: vi.fn(async () => ({
          success: true,
          data: { content: JSON.stringify({ info: { name: 'P' }, item: [] }), filePath: '/x.json' },
        })),
        importPostman: vi.fn(async () => ({
          success: true,
          data: {
            success: true,
            endpointCount: 1,
            warnings: [COOKIE_EN],
            importWarnings: [coded[0]],
          },
        })),
      },
      folder: {
        create: vi.fn(async () => ({ success: true, data: { id: 'f' } })),
        delete: vi.fn(async () => ({ success: true })),
      },
    }
    ;(window as unknown as { api: typeof api }).api = api
    useWorkspaceStore.setState({
      activeProjectId: 'proj-1',
      treeData: [],
      refreshTree: vi.fn().mockResolvedValue(undefined),
    })
    useEnvironmentStore.setState({
      fetchEnvironments: vi.fn().mockResolvedValue(undefined),
      fetchGlobalVariables: vi.fn().mockResolvedValue(undefined),
    })
    useUIStore.setState({ showImportModal: true, importModalInitialFormatId: 'postman' })
    render(<ImportModal />)
    fireEvent.click(await screen.findByRole('button', { name: /Click to select a Postman file/i }))
    fireEvent.click(await screen.findByRole('button', { name: /^Import$/ }))
    await screen.findByTestId('import-result')
    act(() => useUIStore.setState({ locale: 'tr' }))
    fireEvent.click(screen.getByTestId('import-warnings-toggle'))
    await waitFor(() =>
      expect(screen.getByTestId('import-warning')).toHaveTextContent('Güvenlik şeması "c"'),
    )
  })
})
