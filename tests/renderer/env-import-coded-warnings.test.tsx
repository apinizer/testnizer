/**
 * Environments → Import Environment words the coded import warnings in the UI
 * language too (issue #337): an Insomnia environment whose templates were
 * kept as written shows its report line in Turkish in the warning toast. The
 * importer returns the English line in `warnings` and the coded entry in
 * `importWarnings`; the toast goes through `importWarningLines` like the
 * Import result panel. Plain lines and unknown codes stay as main wrote them.
 */
import * as React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

vi.mock('../../src/renderer/components/shared/MonacoWrapper', () => ({
  default: () => <div data-testid="monaco" />,
}))
const toastWarning = vi.fn()
vi.mock('../../src/renderer/lib/toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: (...a: unknown[]) => toastWarning(...a),
    custom: vi.fn(),
    dismiss: vi.fn(),
  },
}))

import { mockWindowApi } from './screens/_mount'
import EnvironmentModal from '../../src/renderer/components/modals/EnvironmentModal'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useEnvironmentStore } from '../../src/renderer/stores/environment.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'

const V5_ENV = 'type: environment.insomnia.rest/5.0\nname: Dev\ndata:\n  id: "{% uuid \'v4\' %}"\n'
const KEPT_EN =
  'Insomnia environment "Dev": kept as written, Testnizer cannot evaluate these Insomnia ' +
  'templates: {% uuid %}. Replace them with a value or a pre-request script.'
const PLAIN = 'Insomnia v5 environment had no variables — created an empty environment.'
const FUTURE = 'A line from a code this build does not know.'

let importInsomniaEnvironment: ReturnType<typeof vi.fn>

beforeEach(() => {
  if (!('ResizeObserver' in globalThis)) {
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  HTMLElement.prototype.hasPointerCapture = () => false
  HTMLElement.prototype.scrollIntoView = () => {}
  toastWarning.mockReset()
  importInsomniaEnvironment = vi.fn(async () => ({
    success: true,
    data: {
      success: true,
      environmentName: 'Dev',
      warnings: [KEPT_EN, PLAIN, FUTURE],
      importWarnings: [
        {
          code: 'insomniaEnvTemplatesKept',
          params: { name: 'Dev', templates: '{% uuid %}' },
          text: KEPT_EN,
        },
        { code: 'someFutureCode', params: {}, text: FUTURE },
      ],
    },
  }))
  mockWindowApi({
    importExport: {
      openFile: vi.fn(async () => ({ success: true, data: { content: V5_ENV } })),
      importInsomniaEnvironment,
    },
  })
  useWorkspaceStore.setState({ activeWorkspaceId: 'ws-1', activeProjectId: 'proj-1' })
  useUIStore.setState({ showEnvironmentModal: true })
  useEnvironmentStore.setState({
    environments: [],
    activeEnvironmentId: null,
    globalVariables: [],
    fetchEnvironments: vi.fn().mockResolvedValue(undefined),
    fetchGlobalVariables: vi.fn().mockResolvedValue(undefined),
  })
})

afterEach(() => {
  cleanup()
  useUIStore.setState({ locale: 'en' })
})

async function importAndReadToast(button: RegExp): Promise<string> {
  render(<EnvironmentModal />)
  fireEvent.click(screen.getByRole('button', { name: button }))
  await waitFor(() => expect(toastWarning).toHaveBeenCalled())
  expect(importInsomniaEnvironment).toHaveBeenCalled()
  return String(toastWarning.mock.calls[0][0])
}

describe('Import Environment toast — coded warnings (issue #337)', () => {
  it('Turkish: the Insomnia template line is translated; plain and unknown lines stay', async () => {
    useUIStore.setState({ locale: 'tr' })
    const text = await importAndReadToast(/Ortam İçe Aktar/)
    expect(text).toContain('Insomnia ortamı "Dev"')
    expect(text).toContain('{% uuid %}')
    expect(text).not.toContain(KEPT_EN)
    expect(text).toContain(PLAIN)
    expect(text).toContain(FUTURE)
  })

  it('English: the lines read as main wrote them', async () => {
    const text = await importAndReadToast(/Import Environment/)
    expect(text).toBe([KEPT_EN, PLAIN, FUTURE].join(' · '))
  })
})
