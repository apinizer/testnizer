/**
 * Issue #236 Phase 0 — golden DOM of the MCP Security result UI.
 *
 * The summary, category and finding-row components were lifted into a
 * protocol-neutral `components/security-scan/` with ZERO visible change.
 * These snapshots were recorded on the code BEFORE that refactor and must
 * never be updated by a refactor: every data-testid, class, text and the
 * evidence blocks must stay DOM-identical for the MCP scan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import McpSecuritySection from '../../src/renderer/components/protocols/mcp/McpSecuritySection'
import { useMcpStore } from '../../src/renderer/stores/mcp.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import type {
  McpSecurityFinding,
  McpSecurityReport,
  McpSecuritySeverity,
  McpSecurityStatus,
} from '../../src/renderer/types/mcp'

function finding(
  id: string,
  category: McpSecurityFinding['category'],
  status: McpSecurityStatus,
  severity: McpSecuritySeverity,
  over: Partial<McpSecurityFinding> = {},
): McpSecurityFinding {
  return {
    id,
    category,
    title: `Title of ${id}`,
    status,
    severity,
    detail: `Detail of ${id}.`,
    ...over,
  }
}

const EVIDENCE_ROW = finding('cors.cors_wildcard_with_credentials', 'cors', 'fail', 'critical', {
  recommendation: 'Send no CORS headers.',
  refs: ['https://fetch.spec.whatwg.org/#http-cors-protocol', 'javascript:alert(1)'],
  evidence: {
    request: {
      method: 'OPTIONS',
      url: 'http://srv.test/mcp',
      headers: { authorization: 'Bearer ••••', origin: 'https://evil.example' },
    },
    response: {
      status: 204,
      headers: { 'access-control-allow-origin': '*' },
      bodyPreview: '{"ok":true}',
    },
    matches: ['tool "x" description: …<IMPORTANT>…', 'second match'],
  },
})

const FINDINGS: McpSecurityFinding[] = [
  // Every status × a spread of severities; known and unknown check ids (i18n fallback).
  finding('transport.https', 'transport', 'pass', 'info'),
  finding('transport.tls', 'transport', 'warn', 'high', {
    recommendation: 'Renew the certificate.',
  }),
  finding('auth.unauth_initialize', 'auth', 'fail', 'medium', {
    evidence: { error: 'socket hang up' },
  }),
  finding('auth.www_authenticate', 'auth', 'warn', 'low', { evidence: {} }),
  finding('protocol.unknown_method', 'protocol', 'info', 'info', { refs: [] }),
  finding('protocol.not_a_known_check', 'protocol', 'skipped', 'info'),
  finding('headers.hsts', 'headers', 'fail', 'low'),
  finding('ratelimit.rate_limited', 'ratelimit', 'warn', 'critical'),
  EVIDENCE_ROW,
]

const REPORT: McpSecurityReport = {
  id: 'golden-ui',
  startedAt: 1,
  finishedAt: 2,
  target: { url: 'http://srv.test/mcp', transport: 'http', host: 'srv.test', scheme: 'http' },
  grade: 'D',
  score: 51,
  categories: [
    {
      id: 'transport',
      title: 'Transport security',
      score: 96,
      findings: FINDINGS.filter((f) => f.category === 'transport'),
    },
    {
      id: 'auth',
      title: 'Authentication & authorization',
      score: 90,
      findings: FINDINGS.filter((f) => f.category === 'auth'),
    },
    {
      id: 'protocol',
      title: 'Protocol conformance',
      score: 100,
      findings: FINDINGS.filter((f) => f.category === 'protocol'),
    },
    { id: 'cors', title: 'CORS', score: 75, findings: [EVIDENCE_ROW] },
    {
      id: 'headers',
      title: 'Security headers',
      score: 97,
      findings: FINDINGS.filter((f) => f.category === 'headers'),
    },
    {
      id: 'ratelimit',
      title: 'Rate limiting',
      score: 88,
      findings: FINDINGS.filter((f) => f.category === 'ratelimit'),
    },
  ],
  summary: { pass: 1, warn: 3, fail: 3, info: 1, skipped: 1 },
  serverInfo: {
    name: 'golden-server',
    version: '2.0.0',
    protocolVersion: '2026-07-28',
    capabilities: {},
    era: 'modern',
    supportedVersions: ['2026-07-28'],
  },
}

/** Open every finding row that has details, so the evidence blocks are in the DOM. */
function expandAll(): void {
  for (const row of screen.getAllByRole('listitem')) {
    const button = row.querySelector('button')
    if (button && !button.disabled) fireEvent.click(button)
  }
}

beforeEach(() => {
  useTabsStore.setState({ tabs: [], activeTabId: null })
  useMcpStore.setState({ _tabStates: new Map(), _currentTabId: null })
  useMcpStore.getState().switchToTab('tab-security-golden')
})

afterEach(() => {
  cleanup()
  ;(window as unknown as { api: unknown }).api = undefined
})

describe('MCP security result UI — golden DOM (identical across the Phase 0 refactor)', () => {
  it('finished report: summary, every category, every status / severity, expanded evidence', () => {
    useMcpStore.setState({
      url: 'http://srv.test/mcp',
      securityReport: REPORT,
      securityFindings: FINDINGS,
    })
    const { container } = render(<McpSecuritySection />)
    expandAll()
    expect(container.innerHTML).toMatchSnapshot()
  })

  it('a collapsed category hides its rows', () => {
    useMcpStore.setState({ url: 'http://srv.test/mcp', securityReport: REPORT })
    const { container } = render(<McpSecuritySection />)
    fireEvent.click(
      screen.getByTestId('mcp-security-category-auth').querySelector('button') as HTMLElement,
    )
    expect(container.innerHTML).toMatchSnapshot()
  })

  it('legacy era, error / partial flags, no warnings', () => {
    useMcpStore.setState({
      url: 'http://srv.test/mcp',
      securityReport: {
        ...REPORT,
        grade: 'F',
        score: 0,
        summary: { pass: 0, warn: 1, fail: 0, info: 0, skipped: 8 },
        serverInfo: {
          name: 'legacy',
          version: '1.0.0',
          protocolVersion: '2025-06-18',
          capabilities: {},
          era: 'legacy',
        },
        truncated: true,
        error: 'Could not reach http://srv.test/mcp: ECONNREFUSED',
      },
    })
    const { container } = render(<McpSecuritySection />)
    expect(container.innerHTML).toMatchSnapshot()
  })

  it('cancelled report without server info, grades A / B / C', () => {
    for (const grade of ['A', 'B', 'C'] as const) {
      useMcpStore.setState({
        url: 'http://srv.test/mcp',
        securityReport: {
          ...REPORT,
          grade,
          score: 91,
          serverInfo: undefined,
          cancelled: true,
          truncated: true,
          categories: REPORT.categories.slice(0, 1),
        },
      })
      const { container, unmount } = render(<McpSecuritySection />)
      expect(container.innerHTML).toMatchSnapshot(`grade ${grade}`)
      unmount()
    }
  })

  it('while scanning: progress, streamed findings grouped without scores', () => {
    useMcpStore.setState({
      url: 'http://srv.test/mcp',
      securityRunning: true,
      securityScanId: 'scan-golden',
      securityProgress: { done: 7, total: 29, current: 'TLS version and certificate' },
      securityFindings: FINDINGS,
      securityReport: null,
    })
    const { container } = render(<McpSecuritySection />)
    expect(container.innerHTML).toMatchSnapshot()
  })

  it('export failure note', async () => {
    ;(window as unknown as { api: unknown }).api = {
      mcp: { securityExportHtml: vi.fn(async () => ({ success: false, error: 'boom' })) },
      importExport: { saveFile: vi.fn() },
    }
    useMcpStore.setState({ url: 'http://srv.test/mcp', securityReport: REPORT })
    const { container } = render(<McpSecuritySection />)
    fireEvent.click(screen.getByTestId('mcp-security-export'))
    await waitFor(() => expect(screen.getByTestId('mcp-security-export-note')).toBeInTheDocument())
    expect(container.innerHTML).toMatchSnapshot()
  })

  it('export success note', async () => {
    ;(window as unknown as { api: unknown }).api = {
      mcp: {
        securityExportHtml: vi.fn(async () => ({ success: true, data: { html: '<html></html>' } })),
      },
      importExport: { saveFile: vi.fn(async () => ({ success: true, data: '/tmp/golden.html' })) },
    }
    useMcpStore.setState({ url: 'http://srv.test/mcp', securityReport: REPORT })
    const { container } = render(<McpSecuritySection />)
    fireEvent.click(screen.getByTestId('mcp-security-export'))
    await waitFor(() => expect(screen.getByTestId('mcp-security-export-note')).toBeInTheDocument())
    expect(container.innerHTML).toMatchSnapshot()
  })

  it('empty and error states', () => {
    useMcpStore.setState({ url: '', securityReport: null, securityFindings: [] })
    const empty = render(<McpSecuritySection />)
    expect(empty.container.innerHTML).toMatchSnapshot('empty, no url')
    empty.unmount()
    useMcpStore.setState({ url: 'http://srv.test/mcp', securityError: 'Invalid MCP server URL' })
    const failed = render(<McpSecuritySection />)
    expect(failed.container.innerHTML).toMatchSnapshot('scan error')
  })
})
