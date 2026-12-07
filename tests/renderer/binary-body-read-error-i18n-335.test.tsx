/**
 * Issue #335 (review 342-1) — a binary body whose file cannot be read fails the
 * request with a CODED error the response panel writes in the active locale.
 *
 * Fail-before: the engine threw a plain `Binary body: cannot read "<path>" (…)`
 * Error; the classifier turned it into `unknown` with that English text as the
 * detail, and `describeConnectionError` returns an `unknown` detail as-is → a
 * Turkish UI showed the English sentence.
 *
 * The error comes from the REAL reader (`readBinaryBody`) through the REAL
 * classifier, exactly as both transports build their `ApiResponse`.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../../src/renderer/components/shared/MonacoWrapper', () => ({
  default: ({ value }: { value?: string }) => <div data-testid="monaco">{value}</div>,
}))

import { mockWindowApi } from './screens/_mount'
import { useResponseStore } from '../../src/renderer/stores/response.store'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import ResponsePane from '../../src/renderer/components/response/ResponsePane'
import RunnerResults from '../../src/renderer/components/runner/RunnerResults'
import { keyRunResults } from '../../src/renderer/lib/run-result-key'
import { readBinaryBody } from '../../src/main/protocols/http.engine'
import { classifyTransportError, formatConnectionError } from '../../src/main/lib/error-classifier'
import type { ApiResponse, Tab } from '../../src/renderer/types'
import type { EndpointRunResult } from '../../src/shared/runner-types'

const dir = mkdtempSync(join(tmpdir(), 'testnizer-335-i18n-'))
const MISSING = join(dir, 'missing.bin')

/** What either transport returns for an unreadable binary body. */
function failedResponse(path: string): ApiResponse {
  let thrown: unknown
  try {
    readBinaryBody(path)
  } catch (e) {
    thrown = e
  }
  const info = classifyTransportError(thrown, { protocol: 'http' })
  return {
    requestId: 'r1',
    protocol: 'http',
    timing: { total: 0 },
    error: formatConnectionError(info),
    errorInfo: info,
  } as ApiResponse
}

beforeEach(() => {
  mockWindowApi()
  useTabsStore.setState({
    tabs: [{ id: 't1', name: 'Req', protocol: 'http', method: 'POST', url: '' } as Tab],
    activeTabId: 't1',
  })
})
afterEach(() => {
  cleanup()
  useUIStore.getState().setLocale('en')
})

describe('binary body read error — coded, written in the active locale (issue #335)', () => {
  it('the error is classified as a body-file failure with the path as its detail', () => {
    const res = failedResponse(MISSING)
    expect(res.errorInfo?.kind).toBe('body-file')
    expect(res.errorInfo?.detail).toBe(MISSING)
    expect(res.errorInfo?.code).toBe('ENOENT')
    // A folder is not a file either: same kind, its own code.
    const folder = failedResponse(dir)
    expect(folder.errorInfo?.kind).toBe('body-file')
    expect(folder.errorInfo?.code).toBe('EISDIR')
  })

  it('English: what happened, the path and the next step', () => {
    useResponseStore.setState({ response: failedResponse(MISSING), isLoading: false })
    render(<ResponsePane />)
    expect(screen.getByTestId('response-error')).toHaveTextContent(
      `Cannot read the body file: ${MISSING}. Check that the file exists and can be read, or choose it again in the Body tab`,
    )
  })

  it('Turkish: the same sentence from the connError.body-file keys, path kept', () => {
    useUIStore.getState().setLocale('tr')
    useResponseStore.setState({ response: failedResponse(MISSING), isLoading: false })
    render(<ResponsePane />)
    const panel = screen.getByTestId('response-error')
    expect(panel).toHaveTextContent(
      `Gövde dosyası okunamıyor: ${MISSING}. Dosyanın var olduğunu ve okunabildiğini kontrol edin ya da Body sekmesinde yeniden seçin`,
    )
    expect(panel.textContent).not.toMatch(/cannot read|Binary body|Check that/i)
  })
})

/**
 * Review 342-1 follow-up: the same failure in a Run. The runner copies the
 * engine's `error` + `errorInfo` onto the row (`runner.handler.ts`, asserted in
 * `tests/main/handlers/binary-body-send-run-335.test.ts`); the results detail
 * pane used to print `error` as-is, so a Turkish UI showed the English
 * sentence there while the Send panel showed Turkish.
 */
describe('binary body read error in a Run row — the same translator as the response pane', () => {
  /** A Run row as `runner.handler` builds it from the engine's failed response. */
  function failedRow(path: string): EndpointRunResult {
    const res = failedResponse(path)
    return {
      endpointId: 'e1',
      endpointName: 'Upload',
      method: 'POST',
      url: 'http://127.0.0.1/upload',
      status: null,
      statusText: '',
      duration: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      assertions: [],
      error: res.error,
      errorInfo: res.errorInfo,
      phase: 'main',
      iteration: 1,
    }
  }

  function renderRow(row: EndpointRunResult): ReturnType<typeof render> {
    const noop = (): void => {}
    return render(
      <RunnerResults
        results={[row]}
        report={null}
        isRunning={false}
        currentIndex={1}
        totalCount={1}
        runStartedAt={Date.now()}
        onStop={noop}
        onNewRun={noop}
        onRunAgain={noop}
        onViewAllRuns={noop}
        selectedResultKey={keyRunResults([row])[0].key}
        onSelectResult={noop}
      />,
    )
  }

  /** The detail pane's error line: the only leaf that names the file path. */
  function errorLine(): HTMLElement {
    return screen.getByText(
      (_, el) => !!el && el.children.length === 0 && (el.textContent ?? '').includes(MISSING),
    )
  }

  it('Turkish: the Run detail pane writes the error from the connError.body-file keys', () => {
    useUIStore.getState().setLocale('tr')
    renderRow(failedRow(MISSING))
    const panel = errorLine()
    expect(panel).toHaveTextContent(
      `Gövde dosyası okunamıyor: ${MISSING}. Dosyanın var olduğunu ve okunabildiğini kontrol edin ya da Body sekmesinde yeniden seçin`,
    )
    expect(panel.textContent).not.toMatch(/cannot read|Binary body|Check that/i)
  })

  it("English: the row reads exactly like the response pane (main's English text)", () => {
    const row = failedRow(MISSING)
    renderRow(row)
    expect(errorLine()).toHaveTextContent(row.error!)
  })

  it('a row without errorInfo (older history, script error) still shows its error text', () => {
    useUIStore.getState().setLocale('tr')
    const row = {
      ...failedRow(MISSING),
      error: 'Post-response script error: boom',
      errorInfo: undefined,
    }
    renderRow(row)
    expect(screen.getByText('Post-response script error: boom')).toBeInTheDocument()
  })
})
