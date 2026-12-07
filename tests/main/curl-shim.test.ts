import { describe, it, expect } from 'vitest'
import { Cookie } from 'tough-cookie'
import {
  buildCurlArgs,
  cookiesSentByCurl,
  describeCurlExit,
  netscapeCookieFile,
  parseCurlHeaders,
  shouldUseCurlSidecar,
} from '../../src/main/protocols/curl-shim'

describe('curl-shim — shouldUseCurlSidecar', () => {
  it('returns false when no tls config supplied', () => {
    expect(shouldUseCurlSidecar(undefined)).toBe(false)
    expect(shouldUseCurlSidecar({})).toBe(false)
  })

  it('returns true when minVersion is TLSv1 or TLSv1.1', () => {
    expect(shouldUseCurlSidecar({ minVersion: 'TLSv1' })).toBe(true)
    expect(shouldUseCurlSidecar({ minVersion: 'TLSv1.1' })).toBe(true)
  })

  it('returns true when maxVersion is TLSv1 or TLSv1.1', () => {
    expect(shouldUseCurlSidecar({ maxVersion: 'TLSv1' })).toBe(true)
    expect(shouldUseCurlSidecar({ maxVersion: 'TLSv1.1' })).toBe(true)
  })

  it('returns false for modern TLS versions', () => {
    expect(shouldUseCurlSidecar({ minVersion: 'TLSv1.2' })).toBe(false)
    expect(shouldUseCurlSidecar({ minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' })).toBe(false)
  })
})

describe('curl-shim — buildCurlArgs', () => {
  const base = {
    url: 'https://legacy.example.com/api',
    method: 'GET',
    headers: {},
    bodyMode: 'none' as const,
    tls: {},
    sslVerification: true,
    followRedirects: true,
    timeoutMs: 30000,
    proxyDisabled: false,
    headersDumpPath: '/tmp/h.txt',
    bodyOutputPath: '/tmp/b.bin',
  }

  it('places URL last and emits -X METHOD up front', () => {
    const args = buildCurlArgs({ ...base, method: 'POST' })
    expect(args[args.length - 1]).toBe('https://legacy.example.com/api')
    expect(args.slice(0, 4)).toEqual(['-sS', '-X', 'POST', '-D'])
  })

  it('uppercases the method', () => {
    const args = buildCurlArgs({ ...base, method: 'patch' })
    expect(args).toContain('PATCH')
  })

  it('dumps response headers via -D and body via -o', () => {
    const args = buildCurlArgs(base)
    const dIdx = args.indexOf('-D')
    const oIdx = args.indexOf('-o')
    expect(args[dIdx + 1]).toBe('/tmp/h.txt')
    expect(args[oIdx + 1]).toBe('/tmp/b.bin')
  })

  it('converts TLSv1 minVersion to --tlsv1.0 and TLSv1.1 to --tlsv1.1', () => {
    const a1 = buildCurlArgs({ ...base, tls: { minVersion: 'TLSv1' } })
    expect(a1).toContain('--tlsv1.0')
    const a2 = buildCurlArgs({ ...base, tls: { minVersion: 'TLSv1.1' } })
    expect(a2).toContain('--tlsv1.1')
  })

  it('emits --tls-max with the bare protocol number for maxVersion', () => {
    const args = buildCurlArgs({ ...base, tls: { maxVersion: 'TLSv1.1' } })
    const idx = args.indexOf('--tls-max')
    expect(args[idx + 1]).toBe('1.1')
  })

  it('passes through OpenSSL cipher string via --ciphers', () => {
    const args = buildCurlArgs({
      ...base,
      tls: { ciphers: 'AES128-SHA:DES-CBC3-SHA' },
    })
    const idx = args.indexOf('--ciphers')
    expect(args[idx + 1]).toBe('AES128-SHA:DES-CBC3-SHA')
  })

  it('auto-injects DEFAULT@SECLEVEL=0 when TLS 1.0/1.1 is selected and no ciphers configured', () => {
    // OpenSSL 4.x bundled with our static curl refuses TLS 1.0/1.1 under
    // SECLEVEL=2 default ("no protocols available"). The shim needs to
    // drop SECLEVEL so the handshake actually completes.
    const a1 = buildCurlArgs({ ...base, tls: { minVersion: 'TLSv1' } })
    const i1 = a1.indexOf('--ciphers')
    expect(a1[i1 + 1]).toBe('DEFAULT@SECLEVEL=0')

    const a2 = buildCurlArgs({ ...base, tls: { maxVersion: 'TLSv1.1' } })
    const i2 = a2.indexOf('--ciphers')
    expect(a2[i2 + 1]).toBe('DEFAULT@SECLEVEL=0')
  })

  it('appends @SECLEVEL=0 to a user cipher string under TLS 1.0/1.1', () => {
    const args = buildCurlArgs({
      ...base,
      tls: { minVersion: 'TLSv1', ciphers: 'AES128-SHA' },
    })
    const idx = args.indexOf('--ciphers')
    expect(args[idx + 1]).toBe('AES128-SHA@SECLEVEL=0')
  })

  it('honours an explicit SECLEVEL in user ciphers (no double-suffix)', () => {
    const args = buildCurlArgs({
      ...base,
      tls: { minVersion: 'TLSv1', ciphers: 'AES128-SHA@SECLEVEL=1' },
    })
    const idx = args.indexOf('--ciphers')
    expect(args[idx + 1]).toBe('AES128-SHA@SECLEVEL=1')
  })

  it('does NOT inject SECLEVEL=0 for modern TLS even when no ciphers given', () => {
    const a1 = buildCurlArgs({ ...base, tls: { minVersion: 'TLSv1.2' } })
    expect(a1).not.toContain('--ciphers')
    const a2 = buildCurlArgs({ ...base, tls: {} })
    expect(a2).not.toContain('--ciphers')
  })

  it('adds -k when SSL verification is disabled', () => {
    expect(buildCurlArgs({ ...base, sslVerification: false })).toContain('-k')
    expect(buildCurlArgs({ ...base, sslVerification: true })).not.toContain('-k')
  })

  it('adds -L with redirect cap when followRedirects is true', () => {
    expect(buildCurlArgs({ ...base, followRedirects: true })).toContain('-L')
    expect(buildCurlArgs({ ...base, followRedirects: false })).not.toContain('-L')
  })

  it('rounds the timeout to whole seconds with a 1-second floor', () => {
    const a1 = buildCurlArgs({ ...base, timeoutMs: 30000 })
    expect(a1[a1.indexOf('--max-time') + 1]).toBe('30')
    const a2 = buildCurlArgs({ ...base, timeoutMs: 500 })
    expect(a2[a2.indexOf('--max-time') + 1]).toBe('1')
  })

  it('emits -x and --proxy-user when a custom proxy is configured', () => {
    const args = buildCurlArgs({
      ...base,
      proxy: { host: '10.0.0.1', port: 8888, auth: { username: 'u', password: 'p' } },
    })
    expect(args[args.indexOf('-x') + 1]).toBe('10.0.0.1:8888')
    expect(args[args.indexOf('--proxy-user') + 1]).toBe('u:p')
  })

  it('emits --noproxy when proxy is explicitly disabled', () => {
    const args = buildCurlArgs({ ...base, proxyDisabled: true })
    expect(args).toContain('--noproxy')
    expect(args).toContain('*')
  })

  it('passes -H for each header except Content-Length when piping a body', () => {
    const args = buildCurlArgs({
      ...base,
      headers: { 'X-Trace': 'abc', 'Content-Length': '999' },
      bodyMode: 'stdin',
    })
    expect(args).toContain('-H')
    expect(args).toContain('X-Trace: abc')
    expect(args).not.toContain('Content-Length: 999')
  })

  // Issue #333: a literal `-b "a=1"` rides on every redirect hop (other hosts
  // too) and curl drops it next to a user Cookie header. The jar goes in as a
  // cookie FILE, which turns curl's cookie engine on.
  it('passes the jar as a cookie file via -b (cookie engine), never a cookie string', () => {
    const args = buildCurlArgs({ ...base, cookieFile: 'cookies.txt' })
    expect(args[args.indexOf('-b') + 1]).toBe('cookies.txt')
  })

  it('turns the cookie engine on even without a jar file (-b "")', () => {
    const args = buildCurlArgs(base)
    expect(args[args.indexOf('-b') + 1]).toBe('')
  })

  // Review 345-3: the old guard turned a temp path with "=" into `-b ""` —
  // the jar was silently off. The sidecar now passes a NAME relative to
  // curl's working directory (the request's temp dir), so the temp path never
  // reaches `-b`; a name curl would not read as a file is a loud error, never
  // a silently empty jar. End-to-end: `http-engine-redirect-cookies-333.test.ts`
  // "a temp dir with "=" in its path still hands curl the jar".
  it('refuses a cookie-file argument curl would not read as a file ("=" or "-")', () => {
    expect(() => buildCurlArgs({ ...base, cookieFile: '/tmp/a=b/cookies.txt' })).toThrow(
      /must not contain "="/,
    )
    expect(() => buildCurlArgs({ ...base, cookieFile: '-' })).toThrow(/must not contain "="/)
  })

  it('uses --data-binary @- for raw body mode', () => {
    const args = buildCurlArgs({ ...base, bodyMode: 'stdin' })
    expect(args[args.indexOf('--data-binary') + 1]).toBe('@-')
  })

  it('emits --data-urlencode for each urlencoded field', () => {
    const args = buildCurlArgs({
      ...base,
      bodyMode: 'urlencoded',
      urlencodedFields: [
        { name: 'a', value: '1' },
        { name: 'b', value: 'two words' },
      ],
    })
    expect(args.filter((a) => a === '--data-urlencode').length).toBe(2)
    expect(args).toContain('a=1')
    expect(args).toContain('b=two words')
  })

  it('emits -F text= for form-data text fields and -F name=@path for file fields', () => {
    const args = buildCurlArgs({
      ...base,
      bodyMode: 'formdata',
      formdataFields: [
        { type: 'text', name: 'note', value: 'hello' },
        { type: 'file', name: 'upload', filePath: '/tmp/data.bin' },
      ],
    })
    expect(args.filter((a) => a === '-F').length).toBe(2)
    expect(args).toContain('note=hello')
    expect(args).toContain('upload=@/tmp/data.bin')
  })

  it('translates basicAuth to -u + --basic', () => {
    const args = buildCurlArgs({ ...base, basicAuth: { username: 'u', password: 'p' } })
    expect(args).toContain('--basic')
    expect(args[args.indexOf('-u') + 1]).toBe('u:p')
  })

  it('translates digestAuth to -u + --digest', () => {
    const args = buildCurlArgs({ ...base, digestAuth: { username: 'u', password: 'p' } })
    expect(args).toContain('--digest')
  })

  it('translates ntlmAuth with optional domain prefix', () => {
    const args = buildCurlArgs({
      ...base,
      ntlmAuth: { username: 'svc', password: 'pw', domain: 'CORP' },
    })
    expect(args).toContain('--ntlm')
    expect(args[args.indexOf('-u') + 1]).toBe('CORP\\svc:pw')
  })

  it('passes CA bundle path via --cacert', () => {
    const args = buildCurlArgs({ ...base, caCertPath: '/tmp/ca.pem' })
    expect(args[args.indexOf('--cacert') + 1]).toBe('/tmp/ca.pem')
  })

  it('emits --cert-type P12 and joins passphrase with colon for PFX client certs', () => {
    const args = buildCurlArgs({
      ...base,
      clientCertPath: '/tmp/client.p12',
      clientCertType: 'P12',
      clientCertPassphrase: 'sekret',
    })
    expect(args).toContain('--cert-type')
    expect(args[args.indexOf('--cert-type') + 1]).toBe('P12')
    expect(args[args.indexOf('--cert') + 1]).toBe('/tmp/client.p12:sekret')
  })

  it('emits --cert / --key separately for PEM client certs', () => {
    const args = buildCurlArgs({
      ...base,
      clientCertPath: '/tmp/client.pem',
      clientCertType: 'PEM',
      clientKeyPath: '/tmp/client.key',
    })
    expect(args[args.indexOf('--cert') + 1]).toBe('/tmp/client.pem')
    expect(args[args.indexOf('--key') + 1]).toBe('/tmp/client.key')
  })
})

describe('curl-shim — parseCurlHeaders', () => {
  it('parses a single-leg HTTP response', () => {
    const raw =
      'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Trace: abc\r\nSet-Cookie: sid=xyz; Path=/\r\n'
    const p = parseCurlHeaders(raw)
    expect(p.status).toBe(200)
    expect(p.statusText).toBe('OK')
    expect(p.headers['Content-Type']).toBe('application/json')
    expect(p.headers['X-Trace']).toBe('abc')
    expect(p.setCookieHeaders).toEqual(['sid=xyz; Path=/'])
  })

  it('returns the FINAL leg when curl followed redirects', () => {
    const raw =
      'HTTP/1.1 301 Moved Permanently\r\nLocation: https://final.example.com/\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: text/html\r\n'
    const p = parseCurlHeaders(raw)
    expect(p.status).toBe(200)
    expect(p.statusText).toBe('OK')
    expect(p.headers['Content-Type']).toBe('text/html')
    // Location from the redirect leg must NOT leak into the final headers.
    expect(p.headers['Location']).toBeUndefined()
  })

  it('handles a 204 No Content with no body and only basic headers', () => {
    const raw = 'HTTP/1.1 204 No Content\r\nDate: Mon, 18 May 2026 21:00:00 GMT\r\n'
    const p = parseCurlHeaders(raw)
    expect(p.status).toBe(204)
    expect(p.statusText).toBe('No Content')
    expect(p.headers['Date']).toContain('2026')
  })

  it('returns status 0 and empty status text when no status line is present', () => {
    const p = parseCurlHeaders('')
    expect(p.status).toBe(0)
    expect(p.statusText).toBe('')
    expect(p.headers).toEqual({})
  })

  it('keeps the last value for duplicate header names (axios-parity)', () => {
    const raw = 'HTTP/1.1 200 OK\r\nX-Multi: first\r\nX-Multi: second\r\n'
    const p = parseCurlHeaders(raw)
    expect(p.headers['X-Multi']).toBe('second')
  })

  it('reports every leg: status, Location and its own Set-Cookie (issue #333)', () => {
    const raw =
      'HTTP/1.1 302 Found\r\nLocation: /two\r\nSet-Cookie: a=1; Path=/\r\n\r\n' +
      'HTTP/1.1 302 Found\r\nlocation: http://other.test/end\r\nSet-Cookie: b=2\r\n\r\n' +
      'HTTP/1.1 200 OK\r\nSet-Cookie: c=3\r\n'
    const p = parseCurlHeaders(raw)
    expect(p.legs).toEqual([
      { status: 302, location: '/two', setCookieHeaders: ['a=1; Path=/'] },
      { status: 302, location: 'http://other.test/end', setCookieHeaders: ['b=2'] },
      { status: 200, setCookieHeaders: ['c=3'] },
    ])
    // The final-leg fields are unchanged.
    expect(p.setCookieHeaders).toEqual(['c=3'])
  })

  it('accumulates EVERY Set-Cookie header (cookie jar semantics)', () => {
    const raw =
      'HTTP/1.1 200 OK\r\nSet-Cookie: a=1; Path=/\r\nSet-Cookie: b=2; HttpOnly\r\nSet-Cookie: c=3; Secure\r\n'
    const p = parseCurlHeaders(raw)
    expect(p.setCookieHeaders).toEqual(['a=1; Path=/', 'b=2; HttpOnly', 'c=3; Secure'])
  })
})

describe('curl-shim — netscapeCookieFile (issue #333)', () => {
  const cookie = (header: string): Cookie => {
    const c = Cookie.parse(header)
    if (!c) throw new Error(`unparseable: ${header}`)
    return c
  }

  it('writes host-only, domain, HttpOnly, Secure and expiring cookies in Netscape form', () => {
    const hostOnly = cookie('sid=abc; Path=/api')
    hostOnly.domain = 'api.test'
    hostOnly.hostOnly = true
    const domain = cookie('d=1; Domain=example.test; Path=/; HttpOnly; Secure')
    domain.domain = 'example.test'
    domain.hostOnly = false
    const persistent = cookie('p=2; Path=/; Expires=Wed, 01 Jan 2100 00:00:00 GMT')
    persistent.domain = 'api.test'
    persistent.hostOnly = true
    expect(netscapeCookieFile([hostOnly, domain, persistent]).split('\n')).toEqual([
      'api.test\tFALSE\t/api\tFALSE\t0\tsid\tabc',
      '#HttpOnly_.example.test\tTRUE\t/\tTRUE\t0\td\t1',
      `api.test\tFALSE\t/\tFALSE\t${Date.UTC(2100, 0, 1) / 1000}\tp\t2`,
      '',
    ])
  })

  it('leaves out expired cookies and fields that would break the line', () => {
    const expired = cookie('old=1; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT')
    expired.domain = 'api.test'
    const tab = cookie('t=1; Path=/')
    tab.domain = 'api.test'
    tab.value = 'a\tb'
    expect(netscapeCookieFile([expired, tab])).toBe('')
  })
})

/*
 * Review 345-2, round 2: what each request sent as Cookie comes from curl's
 * own `-v` trace, written as the request went out — not from the jar after the
 * response, by when a cookie may have expired.
 */
describe('curl-shim — cookiesSentByCurl', () => {
  const H1_REDIRECT = [
    '*   Trying 127.0.0.1:61712...',
    '> GET /login HTTP/1.1',
    '> Host: 127.0.0.1:61712',
    '> Cookie: user=U1',
    '> ',
    '< HTTP/1.1 302 Found',
    '* Added cookie sid="CANARY" for domain 127.0.0.1, path /, expire 1796650990',
    '< Set-Cookie: sid=CANARY; Path=/',
    '< ',
    '> GET /echo HTTP/1.1',
    '> Host: 127.0.0.1:61712',
    '> Cookie: sid=CANARY',
    '> Cookie: user=U1',
    '> ',
    '< HTTP/1.1 200 OK',
  ].join('\r\n')

  it('one entry per request, oldest first; several Cookie lines joined as the server reads them', () => {
    expect(cookiesSentByCurl(H1_REDIRECT)).toEqual(['user=U1', 'sid=CANARY; user=U1'])
  })

  it('a request that sent no Cookie is an empty entry (keeps the final request last)', () => {
    const trace = [
      '> GET /a HTTP/1.1',
      '> Cookie: a=1',
      '>',
      '> GET /b HTTP/1.1',
      '> Host: x',
      '>',
    ].join('\n')
    expect(cookiesSentByCurl(trace)).toEqual(['a=1', ''])
  })

  it('HTTP/2: the header block, not the [HTTP/2] info lines; any header-name case', () => {
    const trace = [
      '* [HTTP/2] [1] [cookie: sid=H2]',
      '> GET / HTTP/2',
      '> Host: example.test',
      '> cookie: sid=H2',
      '> ',
    ].join('\n')
    expect(cookiesSentByCurl(trace)).toEqual(['sid=H2'])
  })

  it('a proxy CONNECT block is the tunnel, not a request', () => {
    const trace = [
      '> CONNECT example.test:443 HTTP/1.1',
      '> Proxy-Authorization: Basic dTpw',
      '> ',
      '> GET / HTTP/1.1',
      '> Cookie: sid=T',
      '> ',
    ].join('\n')
    expect(cookiesSentByCurl(trace)).toEqual(['sid=T'])
  })

  it('a block the trace cuts off (abort mid-request) still counts', () => {
    expect(cookiesSentByCurl('> GET / HTTP/1.1\n> Cookie: sid=CUT')).toEqual(['sid=CUT'])
  })

  it('null when curl reported no request (failed before sending, no trace)', () => {
    expect(cookiesSentByCurl('')).toBeNull()
    expect(
      cookiesSentByCurl(
        '*   Trying 127.0.0.1:1...\n* Closing connection\ncurl: (7) Failed to connect to 127.0.0.1 port 1',
      ),
    ).toBeNull()
  })
})

/*
 * The `-v` trace puts request headers (Authorization, cookies) on stderr. The
 * error text quotes stderr's last line — it must never be a trace line.
 */
describe('curl-shim — describeCurlExit never quotes the -v trace', () => {
  it("keeps curl's own error line when trace lines follow it or precede it", () => {
    const stderr = [
      '*   Trying 127.0.0.1:1...',
      '* Closing connection',
      "curl: (7) Failed to connect to 127.0.0.1 port 1 after 0 ms: Couldn't connect to server",
      '',
    ].join('\n')
    expect(describeCurlExit(7, stderr)).toBe(
      "Connection refused — curl: (7) Failed to connect to 127.0.0.1 port 1 after 0 ms: Couldn't connect to server",
    )
  })

  it('an abort mid-request (only trace on stderr): no header, no cookie in the error', () => {
    const stderr = [
      '> GET /slow HTTP/1.1',
      '> Authorization: Basic c2VjcmV0OnBhc3M=',
      '> Cookie: sid=CANARY-ABORT',
      '> ',
      '{ [5 bytes data]',
      '* Added cookie sid="CANARY-ABORT" for domain x',
    ].join('\r\n')
    const text = describeCurlExit(null, stderr)
    expect(text).not.toMatch(/CANARY-ABORT|c2VjcmV0|Authorization/)
    expect(text).toBe('curl exited with status null')
  })
})
