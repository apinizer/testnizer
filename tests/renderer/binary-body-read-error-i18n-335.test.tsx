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
import { readBinaryBody } from '../../src/main/protocols/http.engine'
import {
  classifyTransportError,
  formatConnectionError,
} from '../../src/main/lib/error-classifier'
import type { ApiResponse, Tab } from '../../src/renderer/types'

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
