/**
 * Issue #236 Phase 0 — the protocol-neutral scan result UI
 * (`components/security-scan/`) renders a non-MCP report with a non-MCP
 * label map and test-id prefix: every string and id comes from the
 * protocol's `ScanUi`, nothing from MCP. What Phase 1 (issue #231) plugs into.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import ScanSummary from '../../src/renderer/components/security-scan/ScanSummary'
import ScanCategory from '../../src/renderer/components/security-scan/ScanCategory'
import ScanFindingRow from '../../src/renderer/components/security-scan/ScanFindingRow'
import ScanProgress from '../../src/renderer/components/security-scan/ScanProgress'
import {
  categoryViews,
  requestText,
  responseText,
  type ScanUi,
} from '../../src/renderer/components/security-scan/scan-ui'
import type {
  SecurityFinding,
  SecurityReport,
  SecurityTarget,
} from '../../src/shared/security-scan/types'

type HttpCategory = 'tls' | 'headers'

const UI: ScanUi = {
  testIdPrefix: 'http-security',
  labels: {
    grade: 'HTTP-GRADE',
    score: 'HTTP-SCORE',
    export: 'HTTP-EXPORT',
    exportSaved: 'HTTP-SAVED',
    exportFailed: 'HTTP-FAILED',
    cancelled: 'HTTP-CANCELLED',
    truncated: 'HTTP-TRUNCATED',
    recommendation: 'HTTP-REC',
    matches: 'HTTP-MATCHES',
    request: 'HTTP-REQUEST',
    response: 'HTTP-RESPONSE',
    refs: 'HTTP-REFS',
    progress: (done, total) => `step ${done} of ${total}`,
    summary: (key) => `S:${key}`,
    warnCount: (n) => `W:${n}`,
    status: (s) => `ST:${s}`,
    severity: (s) => `SEV:${s}`,
    category: (id, fallback) => (id === 'tls' ? 'Transport Layer' : fallback),
    check: (id, fallback) => `${fallback} [${id}]`,
  },
}

const HSTS: SecurityFinding<HttpCategory> = {
  id: 'headers.hsts',
  category: 'headers',
  title: 'HSTS',
  severity: 'medium',
  status: 'warn',
  detail: 'Missing HSTS.',
  recommendation: 'Send it.',
  refs: ['https://www.rfc-editor.org/rfc/rfc6797', 'ftp://not-a-link'],
  evidence: {
    request: { method: 'GET', url: 'https://api.test/', headers: { accept: '*/*' } },
    response: { status: 200, headers: { server: 'nginx' }, bodyPreview: '{}' },
    matches: ['no header'],
  },
}
const HTTPS: SecurityFinding<HttpCategory> = {
  id: 'tls.https',
  category: 'tls',
  title: 'HTTPS',
  severity: 'critical',
  status: 'fail',
  detail: 'Plain HTTP.',
}
const SKIP: SecurityFinding<HttpCategory> = {
  id: 'headers.csp',
  category: 'headers',
  title: 'CSP',
  severity: 'info',
  status: 'skipped',
  detail: 'Not run.',
}

const REPORT: SecurityReport<HttpCategory, SecurityTarget> = {
  id: 'h1',
  startedAt: 0,
  finishedAt: 1,
  target: { url: 'http://api.test/', host: 'api.test', scheme: 'http' },
  grade: 'C',
  score: 71,
  categories: [
    { id: 'tls', title: 'TLS', score: 75, findings: [HTTPS] },
    { id: 'headers', title: 'Headers', score: 96, findings: [HSTS, SKIP] },
  ],
  summary: { pass: 0, warn: 1, fail: 1, info: 0, skipped: 1 },
  truncated: true,
  error: 'boom',
}

afterEach(() => cleanup())

describe('ScanSummary', () => {
  it('renders grade, score, counts, flags and the protocol info slot from the label map', () => {
    render(
      <ScanSummary
        report={REPORT}
        ui={UI}
        info={<span data-testid="http-info">nginx</span>}
        onExport={async () => ({ ok: true, path: null })}
      />,
    )
    const summary = screen.getByTestId('http-security-summary')
    const grade = screen.getByTestId('http-security-grade')
    expect(grade).toHaveAttribute('data-grade', 'C')
    expect(grade).toHaveAttribute('aria-label', 'HTTP-GRADE C')
    expect(summary).toHaveTextContent('HTTP-SCORE: 71/100')
    expect(summary).toHaveTextContent('1 S:fail')
    expect(summary).toHaveTextContent('W:1')
    expect(summary).toHaveTextContent('0 S:pass')
    expect(summary).toHaveTextContent('1 S:skipped')
    expect(summary).toHaveTextContent('boom')
    expect(summary).toHaveTextContent('HTTP-TRUNCATED')
    expect(within(summary).getByTestId('http-info')).toHaveTextContent('nginx')
    expect(summary.innerHTML).not.toMatch(/mcp/i)
  })

  it('"export" calls the protocol callback and shows its result note', async () => {
    const onExport = vi.fn(async () => ({ ok: true as const, path: '/tmp/http.html' }))
    render(<ScanSummary report={REPORT} ui={UI} onExport={onExport} />)
    fireEvent.click(screen.getByTestId('http-security-export'))
    await waitFor(() =>
      expect(screen.getByTestId('http-security-export-note')).toHaveTextContent(
        'HTTP-SAVED: /tmp/http.html',
      ),
    )
    expect(onExport).toHaveBeenCalledTimes(1)
  })

  it('a failed or throwing export shows the failure label', async () => {
    const { unmount } = render(
      <ScanSummary
        report={REPORT}
        ui={UI}
        onExport={async () => ({ ok: false, error: 'disk full' })}
      />,
    )
    fireEvent.click(screen.getByTestId('http-security-export'))
    await waitFor(() =>
      expect(screen.getByTestId('http-security-export-note')).toHaveTextContent(
        'HTTP-FAILED: disk full',
      ),
    )
    unmount()
    render(
      <ScanSummary
        report={{ ...REPORT, cancelled: true }}
        ui={UI}
        onExport={async () => {
          throw new Error('no bridge')
        }}
      />,
    )
    expect(screen.getByTestId('http-security-summary')).toHaveTextContent('HTTP-CANCELLED')
    expect(screen.getByTestId('http-security-summary')).not.toHaveTextContent('HTTP-TRUNCATED')
    fireEvent.click(screen.getByTestId('http-security-export'))
    await waitFor(() =>
      expect(screen.getByTestId('http-security-export-note')).toHaveTextContent(
        'HTTP-FAILED: no bridge',
      ),
    )
  })
})

describe('ScanCategory and ScanFindingRow', () => {
  it('category title, counts and score come from the label map; rows use the prefix', () => {
    const [tls, headers] = categoryViews(REPORT, [], ['tls', 'headers'])
    render(
      <>
        <ScanCategory view={tls} ui={UI} />
        <ScanCategory view={headers} ui={UI} />
      </>,
    )
    const tlsSection = screen.getByTestId('http-security-category-tls')
    expect(tlsSection).toHaveTextContent('Transport Layer')
    expect(tlsSection).toHaveTextContent('1 S:fail')
    expect(tlsSection).toHaveTextContent('75/100')
    // No label for `headers` → the engine title is the fallback.
    const headerSection = screen.getByTestId('http-security-category-headers')
    expect(headerSection).toHaveTextContent('Headers')
    expect(headerSection).toHaveTextContent('W:1')

    const row = screen.getByTestId('http-security-finding-tls.https')
    expect(row).toHaveAttribute('data-status', 'fail')
    expect(row).toHaveAttribute('data-severity', 'critical')
    expect(row).toHaveTextContent('HTTPS [tls.https]')
    expect(row).toHaveTextContent('SEV:critical')
    expect(row).toHaveTextContent('ST:fail')
    // Nothing to expand: no evidence, recommendation or refs.
    expect(within(row).getByRole('button')).toBeDisabled()

    // A skipped row shows no severity chip.
    expect(screen.getByTestId('http-security-finding-headers.csp')).not.toHaveTextContent('SEV:')

    // Collapsing a category hides its rows.
    fireEvent.click(within(tlsSection).getAllByRole('button')[0])
    expect(screen.queryByTestId('http-security-finding-tls.https')).toBeNull()
  })

  it('evidence, recommendation and http(s) references open on demand with the protocol labels', () => {
    render(
      <ul>
        <ScanFindingRow finding={HSTS} ui={UI} />
      </ul>,
    )
    const row = screen.getByTestId('http-security-finding-headers.hsts')
    expect(screen.queryByTestId('http-security-finding-headers.hsts-details')).toBeNull()
    fireEvent.click(within(row).getByRole('button'))
    const details = screen.getByTestId('http-security-finding-headers.hsts-details')
    expect(details).toHaveTextContent('HTTP-REC: Send it.')
    expect(details).toHaveTextContent('HTTP-MATCHES')
    expect(details).toHaveTextContent('HTTP-REQUEST')
    expect(details).toHaveTextContent('GET https://api.test/')
    expect(details).toHaveTextContent('HTTP-RESPONSE')
    expect(details).toHaveTextContent('server: nginx')
    expect(details).toHaveTextContent('HTTP-REFS')
    const links = within(details).getAllByRole('link')
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      'https://www.rfc-editor.org/rfc/rfc6797',
    ])
  })
})

describe('ScanProgress and categoryViews', () => {
  it('progress uses the protocol label and prefix', () => {
    render(<ScanProgress progress={{ done: 3, total: 12, current: 'HSTS' }} ui={UI} />)
    const p = screen.getByTestId('http-security-progress')
    expect(p).toHaveTextContent('step 3 of 12 · HSTS')
    expect(within(p).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '3')
  })

  it('while scanning, streamed findings group in the protocol order, empty groups dropped, no score', () => {
    const views = categoryViews<HttpCategory>(null, [HSTS, HTTPS, SKIP], ['tls', 'headers'])
    expect(views.map((v) => [v.id, v.title, v.score, v.findings.map((x) => x.id)])).toEqual([
      ['tls', 'tls', undefined, ['tls.https']],
      ['headers', 'headers', undefined, ['headers.hsts', 'headers.csp']],
    ])
    expect(categoryViews<HttpCategory>(null, [HTTPS], ['headers', 'tls']).map((v) => v.id)).toEqual(
      ['tls'],
    )
  })

  it('request / response text of a piece of evidence', () => {
    expect(requestText(HSTS.evidence!)).toBe('GET https://api.test/\naccept: */*')
    expect(responseText(HSTS.evidence!)).toBe('HTTP 200\nserver: nginx\n\n{}')
    expect(responseText({ error: 'reset' })).toBe('Error: reset')
    expect(requestText({})).toBe('')
  })
})
