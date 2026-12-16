/**
 * Issue #236 Phase 0 — the protocol-neutral security-scan model works for a
 * protocol that is not MCP. A made-up "HTTP" scan (its own category ids,
 * target without `transport`, an `info` extension instead of `serverInfo`)
 * goes through the same check shape, grading, category assembly, redaction
 * and HTML report the MCP scan uses — what Phase 1 (issue #231) plugs into.
 */
import { describe, expect, it } from 'vitest'
import {
  GRADE_THRESHOLDS,
  SEVERITY_WEIGHT,
  STATUS_FACTOR,
  assembleCategories,
  deduction,
  gradeOf,
  overallGrade,
  scoreOf,
  summarize,
} from '../../src/main/lib/security-scan/grading'
import { redactReport } from '../../src/main/lib/security-scan/redact'
import {
  buildSecurityHtmlReport,
  escapeHtml,
  type SecurityHtmlReportSpec,
} from '../../src/main/lib/security-scan/report-html'
import {
  EVIDENCE_PREVIEW_CHARS,
  bodyPreview,
  redactUrl,
  withoutCredentials,
} from '../../src/main/lib/security-scan/evidence'
import {
  ev,
  info,
  isLoopbackHost,
  pass,
  problem,
  skipped,
  type CheckOutcome,
  type ScanCheckDef,
} from '../../src/main/lib/security-scan/checks'
import { REDACTED } from '../../src/main/lib/credential-headers'
import { REDACTED as OAUTH_REDACTED } from '../../src/main/protocols/mcp-oauth.engine'
import type {
  SecurityEvidence,
  SecurityFinding,
  SecurityReport,
  SecuritySeverity,
  SecurityStatus,
  SecurityTarget,
} from '../../src/shared/security-scan/types'

// ─── A non-MCP protocol ─────────────────────────────────────

type HttpCategory = 'tls' | 'headers' | 'cookies'
interface HttpInfo {
  server?: string
}
type HttpReport = SecurityReport<HttpCategory, SecurityTarget, { info?: HttpInfo }>
interface HttpCtx {
  url: URL
  responseHeaders: Record<string, string>
}

const HTTP_CHECKS: ScanCheckDef<HttpCategory, HttpCtx>[] = [
  {
    id: 'headers.hsts',
    category: 'headers',
    title: 'Strict-Transport-Security',
    refs: ['https://www.rfc-editor.org/rfc/rfc6797'],
    run: (ctx) =>
      ctx.responseHeaders['strict-transport-security']
        ? pass('HSTS is set.')
        : problem('warn', 'low', 'No HSTS header.', 'Send Strict-Transport-Security.'),
  },
  {
    id: 'tls.https',
    category: 'tls',
    title: 'HTTPS',
    run: (ctx) =>
      ctx.url.protocol === 'https:'
        ? pass('HTTPS.')
        : isLoopbackHost(ctx.url.hostname)
          ? info('Plain HTTP on loopback.')
          : problem('fail', 'critical', 'Plain HTTP.', 'Serve the API over HTTPS.'),
  },
  {
    id: 'headers.nosniff',
    category: 'headers',
    title: 'X-Content-Type-Options',
    run: async () => skipped('Not applicable.'),
  },
]
const HTTP_ORDER: readonly HttpCategory[] = ['tls', 'headers', 'cookies']
const HTTP_TITLES: Record<HttpCategory, string> = {
  tls: 'TLS',
  headers: 'Security headers',
  cookies: 'Cookies',
}

async function runHttpScan(url: string, headers: Record<string, string>): Promise<HttpReport> {
  const ctx: HttpCtx = { url: new URL(url), responseHeaders: headers }
  const findings = new Map<string, SecurityFinding<HttpCategory>>()
  for (const def of HTTP_CHECKS) {
    const outcome: CheckOutcome = await def.run(ctx)
    findings.set(def.id, {
      id: def.id,
      category: def.category,
      title: def.title,
      ...outcome,
      ...(def.refs?.length ? { refs: def.refs } : {}),
    })
  }
  const categories = assembleCategories(HTTP_ORDER, HTTP_TITLES, HTTP_CHECKS, findings)
  const all = categories.flatMap((c) => c.findings)
  const { score, grade } = overallGrade(all, false)
  return {
    id: 'http-scan-1',
    startedAt: 0,
    finishedAt: 1_000,
    target: { url: ctx.url.href, host: ctx.url.host, scheme: 'http' },
    grade,
    score,
    categories,
    summary: summarize(all),
    info: { server: 'nginx' },
  }
}

const f = (severity: SecuritySeverity, status: SecurityStatus) => ({ severity, status })

// ─── Grading ────────────────────────────────────────────────

describe('grading (one table for every protocol)', () => {
  it('weights, factors and thresholds are the documented ones', () => {
    expect(SEVERITY_WEIGHT).toEqual({ critical: 25, high: 15, medium: 8, low: 3, info: 0 })
    expect(STATUS_FACTOR).toEqual({ fail: 1, warn: 0.5, pass: 0, info: 0, skipped: 0 })
    expect(GRADE_THRESHOLDS).toEqual([
      [90, 'A'],
      [80, 'B'],
      [65, 'C'],
      [50, 'D'],
    ])
  })

  it.each([
    ['critical', 'fail', 25],
    ['critical', 'warn', 12.5],
    ['high', 'fail', 15],
    ['medium', 'warn', 4],
    ['low', 'fail', 3],
    ['info', 'fail', 0],
    ['critical', 'pass', 0],
    ['critical', 'info', 0],
    ['critical', 'skipped', 0],
  ] as const)('deduction(%s, %s) = %d', (severity, status, expected) => {
    expect(deduction(f(severity, status))).toBe(expected)
  })

  it.each([
    [100, 'A'],
    [90, 'A'],
    [89, 'B'],
    [80, 'B'],
    [79, 'C'],
    [65, 'C'],
    [64, 'D'],
    [50, 'D'],
    [49, 'F'],
    [0, 'F'],
  ] as const)('gradeOf(%d) = %s', (score, grade) => {
    expect(gradeOf(score)).toBe(grade)
  })

  it('scoreOf clamps at 0 and rounds', () => {
    expect(scoreOf(Array.from({ length: 5 }, () => f('critical', 'fail')))).toBe(0)
    expect(scoreOf([f('high', 'warn')])).toBe(93)
  })

  it('overallGrade: an unreachable target is F / 0 whatever its findings say', () => {
    expect(overallGrade([f('info', 'pass')], false)).toEqual({ score: 100, grade: 'A' })
    expect(overallGrade([f('info', 'pass')], true)).toEqual({ score: 0, grade: 'F' })
    expect(overallGrade([f('high', 'fail'), f('high', 'fail')], false)).toEqual({
      score: 70,
      grade: 'C',
    })
  })

  it('summarize counts every status', () => {
    expect(
      summarize([f('info', 'pass'), f('low', 'warn'), f('low', 'warn'), f('info', 'skipped')]),
    ).toEqual({ pass: 1, warn: 2, fail: 0, info: 0, skipped: 1 })
  })
})

// ─── A non-MCP scan end to end ──────────────────────────────

describe('a non-MCP protocol plugs into the neutral model', () => {
  it('categories follow the protocol order, keep check order and drop empty ones', async () => {
    const report = await runHttpScan('http://api.example.test/v1', {})
    expect(report.categories.map((c) => c.id)).toEqual(['tls', 'headers'])
    expect(report.categories[1].findings.map((x) => x.id)).toEqual([
      'headers.hsts',
      'headers.nosniff',
    ])
    // tls: critical fail → 75; headers: low warn → 98.5 → 99.
    expect(report.categories.map((c) => c.score)).toEqual([75, 99])
    expect(report.score).toBe(74) // 100 - 25 - 1.5 = 73.5 → 74
    expect(report.grade).toBe('C')
    expect(report.summary).toEqual({ pass: 0, warn: 1, fail: 1, info: 0, skipped: 1 })
    expect(report.categories[1].findings[0].refs).toEqual([
      'https://www.rfc-editor.org/rfc/rfc6797',
    ])
  })

  it('loopback plain HTTP is info, not a failure', async () => {
    const report = await runHttpScan('http://127.0.0.1:8080/', {
      'strict-transport-security': 'max-age=1',
    })
    expect(report.categories[0].findings[0]).toMatchObject({ status: 'info', severity: 'info' })
    expect(report.grade).toBe('A')
  })

  it('the HTML report uses the protocol spec, never MCP wording', async () => {
    const report = await runHttpScan('http://api.example.test/v1?q=<x>', {})
    const spec: SecurityHtmlReportSpec<HttpReport> = {
      title: 'HTTP Security Scan Report',
      disclaimer: 'Scan only APIs you are authorized to test.',
      infoHtml: (r) =>
        r.info?.server ? `<p data-role="http-info">Server: ${escapeHtml(r.info.server)}</p>` : '',
    }
    const html = buildSecurityHtmlReport(report, spec)
    expect(html).toContain('<title>Testnizer - HTTP Security Scan Report</title>')
    expect(html).toContain('>HTTP Security Scan Report</h2>')
    expect(html).toContain('Scan only APIs you are authorized to test.')
    expect(html).toContain('<p data-role="http-info">Server: nginx</p>')
    // No target label hook → no "(…)" after the URL; the URL is escaped.
    expect(html).toContain(
      '<p style="margin:8px 0 0;font-size:13px;font-family:monospace">http://api.example.test/v1?q=%3Cx%3E</p>',
    )
    expect(html).toContain('data-role="grade" style="background:#b35a00">C</div>')
    expect(html).toContain('>Security headers</span>')
    expect(html).not.toMatch(/MCP|serverInfo|Protocol era/)
  })

  it('a target label hook adds "(label)"; an empty label still prints "()"', async () => {
    const report = await runHttpScan('https://api.example.test/', {})
    const withLabel = buildSecurityHtmlReport(report, {
      title: 'T',
      disclaimer: 'D',
      targetLabel: () => 'REST',
    })
    expect(withLabel).toContain('https://api.example.test/ (REST)</p>')
    const empty = buildSecurityHtmlReport(report, {
      title: 'T',
      disclaimer: 'D',
      targetLabel: () => '',
    })
    expect(empty).toContain('https://api.example.test/ ()</p>')
  })

  it('evidence headers are re-redacted in the HTML and attacker text is escaped', () => {
    const report: HttpReport = {
      id: 'r',
      startedAt: 0,
      finishedAt: 0,
      target: { url: 'https://a.test/', host: 'a.test', scheme: 'https' },
      grade: 'B',
      score: 85,
      categories: [
        {
          id: 'headers',
          title: '<b>Headers</b>',
          score: 85,
          findings: [
            {
              id: 'headers.x',
              category: 'headers',
              title: 'X',
              severity: 'high',
              status: 'fail',
              detail: '<img src=x onerror=alert(1)>',
              refs: ['javascript:alert(1)', 'https://ok.test/'],
              evidence: {
                request: {
                  method: 'GET',
                  url: 'https://a.test/',
                  headers: { Authorization: 'Bearer raw-token-value', Accept: '*/*' },
                },
              },
            },
          ],
        },
      ],
      summary: { pass: 0, warn: 0, fail: 1, info: 0, skipped: 0 },
    }
    const html = buildSecurityHtmlReport(report, { title: 'T', disclaimer: 'D' })
    expect(html).not.toContain('raw-token-value')
    expect(html).toContain(`Authorization: Bearer ${REDACTED}`)
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('&lt;b&gt;Headers&lt;/b&gt;')
    expect(html).toContain('href="https://ok.test/"')
    expect(html).not.toContain('javascript:')
  })

  it('rejects what is not a report', () => {
    const spec = { title: 'T', disclaimer: 'D' }
    expect(() => buildSecurityHtmlReport(undefined, spec)).toThrow('Not a security scan report')
    expect(() => buildSecurityHtmlReport({ target: {} }, spec)).toThrow(
      'Not a security scan report',
    )
  })
})

// ─── Redaction ──────────────────────────────────────────────

describe('redactReport (any protocol)', () => {
  const evidence = (
    req: Record<string, string>,
    res: Record<string, string>,
  ): SecurityEvidence => ({
    request: { method: 'GET', url: 'https://a.test/', headers: req },
    response: { status: 200, headers: res },
  })
  const report = (e: SecurityEvidence): HttpReport => ({
    id: 'r',
    startedAt: 0,
    finishedAt: 0,
    target: { url: 'https://a.test/', host: 'a.test', scheme: 'https' },
    grade: 'A',
    score: 100,
    categories: [
      {
        id: 'cookies',
        title: 'Cookies',
        score: 100,
        findings: [
          {
            id: 'c',
            category: 'cookies',
            title: 'C',
            severity: 'info',
            status: 'pass',
            detail: '',
            evidence: e,
          },
        ],
      },
    ],
    summary: { pass: 1, warn: 0, fail: 0, info: 0, skipped: 0 },
    info: { server: 'x' },
  })

  it('masks credential headers by name, keeps the scheme, leaves others and masked values alone', () => {
    const input = report(
      evidence(
        {
          Authorization: 'Bearer abc.def',
          'X-Api-Key': 'k-123',
          Cookie: `sid ${REDACTED}`,
          Accept: '*/*',
        },
        { 'Set-Cookie': 'sid=1; HttpOnly', 'Content-Type': 'application/json' },
      ),
    )
    const out = redactReport(input)
    const e = out.categories[0].findings[0].evidence!
    expect(e.request!.headers).toEqual({
      Authorization: `Bearer ${REDACTED}`,
      'X-Api-Key': REDACTED,
      Cookie: `sid ${REDACTED}`,
      Accept: '*/*',
    })
    expect(e.response!.headers).toEqual({
      'Set-Cookie': REDACTED,
      'Content-Type': 'application/json',
    })
    // A deep copy: the input is untouched and protocol extensions survive.
    expect(input.categories[0].findings[0].evidence!.request!.headers.Authorization).toBe(
      'Bearer abc.def',
    )
    expect(out.info).toEqual({ server: 'x' })
  })

  it('tolerates a malformed report', () => {
    const bad = { categories: [{ findings: [null, { evidence: { request: {} } }] }, null] }
    expect(() => redactReport(bad as unknown as HttpReport)).not.toThrow()
    expect(redactReport({ categories: 'nope' } as unknown as HttpReport)).toEqual({
      categories: 'nope',
    })
  })

  it('the evidence mask is one constant shared with the OAuth debugger', () => {
    expect(REDACTED).toBe('••••')
    expect(OAUTH_REDACTED).toBe(REDACTED)
  })
})

// ─── Evidence helpers and check outcomes ────────────────────

describe('evidence helpers', () => {
  it('redactUrl masks secret-looking query values only', () => {
    expect(redactUrl('https://a.test/p?access_token=t&sig=s&code=c&page=2')).toBe(
      `https://a.test/p?access_token=${encodeURIComponent(REDACTED)}&sig=${encodeURIComponent(REDACTED)}&code=${encodeURIComponent(REDACTED)}&page=2`,
    )
    expect(redactUrl('not a url')).toBe('not a url')
  })

  it('bodyPreview cuts at the limit and says so', () => {
    expect(bodyPreview('short')).toBe('short')
    const long = 'x'.repeat(EVIDENCE_PREVIEW_CHARS + 10)
    expect(bodyPreview(long)).toBe(
      `${'x'.repeat(EVIDENCE_PREVIEW_CHARS)}… (${EVIDENCE_PREVIEW_CHARS + 10} chars, truncated)`,
    )
  })

  it('withoutCredentials drops every credential header', () => {
    expect(
      withoutCredentials({
        Authorization: 'a',
        'Ocp-Apim-Subscription-Key': 'b',
        Cookie: 'c',
        Accept: 'd',
        'WWW-Authenticate': 'e',
      }),
    ).toEqual({ Accept: 'd', 'WWW-Authenticate': 'e' })
  })
})

describe('check outcome builders', () => {
  const evidence: SecurityEvidence = { error: 'x' }

  it('builds the documented shapes', () => {
    expect(pass('ok')).toEqual({ status: 'pass', severity: 'info', detail: 'ok' })
    expect(pass('ok', evidence)).toEqual({
      status: 'pass',
      severity: 'info',
      detail: 'ok',
      evidence,
    })
    expect(info('i')).toEqual({ status: 'info', severity: 'info', detail: 'i' })
    expect(skipped('s')).toEqual({ status: 'skipped', severity: 'info', detail: 's' })
    expect(problem('fail', 'high', 'd', 'r', evidence)).toEqual({
      status: 'fail',
      severity: 'high',
      detail: 'd',
      recommendation: 'r',
      evidence,
    })
  })

  it('ev copies the exchange so later mutation does not leak in', () => {
    const exchange: SecurityEvidence = {
      request: { method: 'GET', url: 'u', headers: { a: '1' } },
      response: { status: 200, headers: { b: '2' } },
    }
    const copy = ev({ exchange }, ['m'])!
    exchange.request!.headers.a = 'changed'
    exchange.response!.headers.b = 'changed'
    expect(copy).toEqual({
      request: { method: 'GET', url: 'u', headers: { a: '1' } },
      response: { status: 200, headers: { b: '2' } },
      matches: ['m'],
    })
    expect(ev(undefined)).toBeUndefined()
    expect(ev(undefined, ['only'])).toEqual({ matches: ['only'] })
  })

  it.each([
    ['localhost', true],
    ['api.localhost', true],
    ['127.0.0.1', true],
    ['127.10.20.30', true],
    ['[::1]', true],
    ['::1', true],
    ['0:0:0:0:0:0:0:1', true],
    ['10.0.0.1', false],
    ['example.com', false],
    ['localhost.example.com', false],
  ] as const)('isLoopbackHost(%s) = %s', (host, expected) => {
    expect(isLoopbackHost(host)).toBe(expected)
  })
})
