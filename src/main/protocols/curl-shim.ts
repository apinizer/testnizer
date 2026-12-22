// src/main/protocols/curl-shim.ts
//
// Legacy-TLS sidecar. Electron ships with BoringSSL, which dropped TLS
// 1.0 / 1.1 at build time — passing `minVersion: 'TLSv1'` to `https.Agent`
// fails fast with ERR_SSL_INVALID_COMMAND. Several Apinizer customers
// (banks, government API gateways) still operate backends that only speak
// these protocols, and Testnizer ships as a client tool, so we cannot
// dictate the server side.
//
// The fix: detect a TLS 1.0/1.1 request at the HTTP engine entry point and
// route it through the operating system's `curl` binary, which links
// against whichever TLS stack the OS provides (Schannel on Windows, Secure
// Transport / OpenSSL on macOS, OpenSSL/GnuTLS on Linux) — all three keep
// TLS 1.0/1.1 negotiable. curl is bundled with Windows 10 1803+, macOS, and
// every modern Linux distro, so the dependency footprint is zero.
//
// This module is intentionally self-contained so the main code path stays
// on axios for the 99% case.

import { spawn } from 'node:child_process'
import { writeFile, mkdtemp, rm, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { app } from 'electron'
import { isProxyBypassed } from '../../shared/proxy-bypass'
import { proxyCredentials } from '../../shared/request-settings'
import type { HttpRequestOptions } from './http.engine'
import type { Cookie } from 'tough-cookie'
import {
  binaryBodySummary,
  getJarCookieHeader,
  listJarCookies,
  originOf,
  readBinaryBody,
  storeResponseCookies,
  withFinalHopCookie,
} from './http.engine'
import { findHeaderKey } from '../../shared/http-auto-headers'
import {
  classifyTransportError,
  formatConnectionError,
  type ConnectionErrorInfo,
} from '../lib/error-classifier'
import { withDefaultRoots } from '../lib/default-roots'
import { followRedirects } from './curl-redirects'

/**
 * Locate the curl binary to spawn. Packaged installs ship a per-platform
 * static curl under `resources/curl/{platform}-{arch}/curl(.exe)` (see
 * scripts/download-curl-binaries.js) so end users never need a system curl
 * even on locked-down enterprise Windows images. Dev / unit-test runs
 * resolve the same path inside the repo; if neither exists we fall back to
 * `'curl'` and let PATH resolution try (CI bootstrap, contributors who
 * skipped `npm run download:curl`).
 */
let cachedCurlPath: string | null = null

export function getCurlPath(): string {
  if (cachedCurlPath !== null) return cachedCurlPath
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const targetDir = `${process.platform}-${arch}`
  const binaryName = process.platform === 'win32' ? 'curl.exe' : 'curl'

  // Packaged Electron: extraResources are unpacked under
  // process.resourcesPath. The per-platform extraResources override in
  // package.json strips the `{platform}-{arch}/` prefix so the binary
  // lands directly at `resources/curl/{binaryName}`.
  const isPackaged = app?.isPackaged ?? false
  if (isPackaged) {
    const packagedPath = join(process.resourcesPath, 'curl', binaryName)
    if (existsSync(packagedPath)) {
      cachedCurlPath = packagedPath
      return packagedPath
    }
  }

  // Dev / e2e: walk up from this compiled file's location to the repo root.
  // The compiled main bundle lives at out/main/index.js, so two levels up
  // lands at the repo root regardless of how Electron is invoked (vite
  // dev, packaged --user-data-dir override, playwright spawn). Matches
  // the pattern src/main/index.ts uses for its own resources lookups.
  const devPath = join(__dirname, '..', '..', 'resources', 'curl', targetDir, binaryName)
  if (existsSync(devPath)) {
    cachedCurlPath = devPath
    return devPath
  }

  // Unit-test runner (vitest, no Electron): walk to repo root from this
  // .ts file. tsx/ts-node leave __dirname pointing at src/main/protocols/,
  // so three levels up is the repo root.
  const repoRootGuess = join(
    __dirname,
    '..',
    '..',
    '..',
    'resources',
    'curl',
    targetDir,
    binaryName,
  )
  if (existsSync(repoRootGuess)) {
    cachedCurlPath = repoRootGuess
    return repoRootGuess
  }

  // Last resort: hope a system curl is on PATH. isCurlAvailable() will
  // probe and surface a clear error to the user if the spawn fails.
  cachedCurlPath = 'curl'
  return cachedCurlPath
}

/** Test seam — invalidate the cached resolution between unit-test cases. */
export function resetCurlPathCache(): void {
  cachedCurlPath = null
}

// Local type mirrors — the renderer types live outside the main-process
// tsconfig's include list, so we duplicate the small subset we need
// (matches http.engine.ts's own local mirror pattern).
interface CurlResponseCookie {
  name: string
  value: string
  domain?: string
  path?: string
  expires?: string
  httpOnly?: boolean
  secure?: boolean
  sameSite?: string
}

interface CurlResponseTiming {
  total: number
  dns?: number
  tcp?: number
  tls?: number
  ttfb?: number
  download?: number
}

interface CurlConsoleLog {
  level: 'log' | 'warn' | 'error'
  message: string
  timestamp: number
}

/**
 * Mirror of the local `ApiResponse` shape used inside http.engine.ts.
 * Defined here with `protocol: 'http'` (literal) so the engine's stricter
 * return type accepts our value without a cast at the route site.
 */
export interface CurlApiResponse {
  requestId: string
  protocol: 'http'
  status?: number
  statusText?: string
  headers?: Record<string, string>
  body?: string
  bodySize?: number
  timing: CurlResponseTiming
  error?: string
  /** Set with `error` when the request failed before curl ran — as the axios path does. */
  errorInfo?: ConnectionErrorInfo
  cookies?: CurlResponseCookie[]
  actualRequest?: {
    method: string
    url: string
    headers: Record<string, string>
    body?: string
  }
  /** Every Cookie header value sent on any leg — for the scrubbers (see the engine's). */
  sentCookies?: string[]
  consoleLogs?: CurlConsoleLog[]
}

/**
 * Memoised availability probe. Spawning curl --version once is cheap (~5ms)
 * but cacheing avoids the syscall on every legacy-TLS request thereafter.
 */
let curlAvailable: boolean | null = null
let curlVersion: string | null = null

export async function isCurlAvailable(): Promise<boolean> {
  if (curlAvailable !== null) return curlAvailable
  curlAvailable = await new Promise<boolean>((resolve) => {
    try {
      const proc = spawn(getCurlPath(), ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      proc.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString()
      })
      proc.on('error', () => resolve(false))
      proc.on('exit', (code) => {
        if (code === 0) {
          // First line: `curl 7.x.y (...)` — keep for diagnostics.
          curlVersion = out.split('\n')[0]?.trim() ?? null
          resolve(true)
        } else {
          resolve(false)
        }
      })
    } catch {
      resolve(false)
    }
  })
  return curlAvailable
}

export function getCurlVersion(): string | null {
  return curlVersion
}

/**
 * Returns true when this request can only complete through the curl sidecar
 * (its TLS bounds touch the BoringSSL-disabled versions). Used at engine
 * entry to decide routing.
 */
export function shouldUseCurlSidecar(tls?: { minVersion?: string; maxVersion?: string }): boolean {
  if (!tls) return false
  const legacy = (v: string | undefined): boolean => v === 'TLSv1' || v === 'TLSv1.1'
  return legacy(tls.minVersion) || legacy(tls.maxVersion)
}

interface CurlStats {
  http_code: number
  size_download: number
  time_total: number
  time_namelookup: number
  time_connect: number
  time_appconnect: number
  time_starttransfer: number
}

/**
 * Build the argv passed to `curl`. Pure function — no I/O, no temp files —
 * so it's covered by unit tests. The caller is responsible for translating
 * file-backed options (CA bundle, client cert, request body) into temp
 * files first, then handing the paths to this function.
 */
export function buildCurlArgs(input: {
  url: string
  method: string
  headers: Record<string, string>
  /**
   * Netscape cookie file holding the project jar, NAMED RELATIVE TO CURL'S
   * WORKING DIRECTORY (`executeViaCurl` runs curl in the request's temp dir);
   * absent = engine on, no cookies. Never an absolute path: curl reads a `-b`
   * argument containing "=" as a literal cookie string, so a temp dir like
   * `/tmp/team=a` would turn the jar into a bogus cookie (review 345-3).
   */
  cookieFile?: string
  bodyMode: 'none' | 'stdin' | 'formdata' | 'urlencoded'
  formdataFields?: Array<
    { type: 'text'; name: string; value: string } | { type: 'file'; name: string; filePath: string }
  >
  urlencodedFields?: Array<{ name: string; value: string }>
  tls: { minVersion?: string; maxVersion?: string; ciphers?: string }
  sslVerification: boolean
  followRedirects: boolean
  timeoutMs: number
  proxy?: { host: string; port: number; auth?: { username: string; password: string } } | null
  proxyDisabled: boolean
  caCertPath?: string
  clientCertPath?: string
  clientCertType?: 'PEM' | 'P12'
  clientKeyPath?: string
  clientCertPassphrase?: string
  basicAuth?: { username: string; password: string }
  digestAuth?: { username: string; password: string }
  ntlmAuth?: { username: string; password: string; domain?: string }
  headersDumpPath: string
  bodyOutputPath: string
}): string[] {
  const args: string[] = [
    '-sS', // silent; show errors on stderr
    '-X',
    input.method.toUpperCase(),
    '-D',
    input.headersDumpPath, // dump response headers
    '-o',
    input.bodyOutputPath, // dump response body
    '--no-buffer',
    '--no-progress-meter',
    // The trace on stderr is how the record learns which Cookie each request
    // REALLY sent (`cookiesSentByCurl`). It holds request headers: it stays in
    // memory, and `describeCurlExit` never quotes a trace line.
    '-v',
    '--max-time',
    String(Math.max(1, Math.round(input.timeoutMs / 1000))),
  ]

  // `-w` stat format. Stable JSON keys so we can JSON.parse stdout — no
  // locale weirdness from comma-as-decimal Windows builds of curl.
  args.push(
    '-w',
    '{"http_code":%{http_code},"size_download":%{size_download},"time_total":%{time_total},"time_namelookup":%{time_namelookup},"time_connect":%{time_connect},"time_appconnect":%{time_appconnect},"time_starttransfer":%{time_starttransfer}}',
  )

  // TLS protocol pins. `--tlsv1.0` forces the FLOOR; `--tls-max 1.0` caps.
  // We translate min/max independently so callers can request e.g. a server
  // restricted to TLS 1.0 only by setting both to TLSv1.
  const tlsFlag = (v: string | undefined): string | undefined => {
    if (v === 'TLSv1') return '1.0'
    if (v === 'TLSv1.1') return '1.1'
    if (v === 'TLSv1.2') return '1.2'
    if (v === 'TLSv1.3') return '1.3'
    return undefined
  }
  const tlsMin = tlsFlag(input.tls.minVersion)
  const tlsMax = tlsFlag(input.tls.maxVersion)
  if (tlsMin) args.push(`--tlsv${tlsMin}`)
  if (tlsMax) args.push('--tls-max', tlsMax)

  // OpenSSL 3.x+ (and BoringSSL) reject TLS 1.0/1.1 + legacy ciphers under
  // the default SECLEVEL=2 policy with "no protocols available". Force
  // SECLEVEL=0 on the cipher string when the user pins a legacy protocol
  // so the static curl shipped with the app (OpenSSL 4.x) can actually
  // complete the handshake. If the user supplied their own ciphers we
  // append @SECLEVEL=0 only when it isn't already there, so explicit
  // configs win.
  const isLegacy =
    input.tls.minVersion === 'TLSv1' ||
    input.tls.minVersion === 'TLSv1.1' ||
    input.tls.maxVersion === 'TLSv1' ||
    input.tls.maxVersion === 'TLSv1.1'
  const userCiphers = input.tls.ciphers?.trim()
  let effectiveCiphers: string | undefined
  if (userCiphers) {
    effectiveCiphers =
      isLegacy && !/@SECLEVEL=/.test(userCiphers) ? `${userCiphers}@SECLEVEL=0` : userCiphers
  } else if (isLegacy) {
    effectiveCiphers = 'DEFAULT@SECLEVEL=0'
  }
  if (effectiveCiphers) {
    args.push('--ciphers', effectiveCiphers)
  }

  if (!input.sslVerification) args.push('-k')

  if (input.followRedirects) {
    args.push('-L', '--max-redirs', '5')
  }

  // Proxy. `--noproxy '*'` tells curl to bypass system env vars (mirrors
  // axios `proxy: false`). Custom proxy URL is constructed cleanly so an
  // auth string with `@` in the username doesn't break the parse.
  if (input.proxyDisabled) {
    args.push('--noproxy', '*')
  } else if (input.proxy) {
    args.push('-x', `${input.proxy.host}:${input.proxy.port}`)
    const login = proxyCredentials(input.proxy.auth)
    if (login) args.push('--proxy-user', `${login.username}:${login.password}`)
  }

  if (input.caCertPath) args.push('--cacert', input.caCertPath)

  if (input.clientCertPath) {
    if (input.clientCertType === 'P12') {
      args.push('--cert-type', 'P12')
      const cert = input.clientCertPassphrase
        ? `${input.clientCertPath}:${input.clientCertPassphrase}`
        : input.clientCertPath
      args.push('--cert', cert)
    } else {
      const cert = input.clientCertPassphrase
        ? `${input.clientCertPath}:${input.clientCertPassphrase}`
        : input.clientCertPath
      args.push('--cert', cert)
      if (input.clientKeyPath) args.push('--key', input.clientKeyPath)
    }
  }

  if (input.basicAuth) {
    args.push('-u', `${input.basicAuth.username}:${input.basicAuth.password}`, '--basic')
  } else if (input.digestAuth) {
    args.push('-u', `${input.digestAuth.username}:${input.digestAuth.password}`, '--digest')
  } else if (input.ntlmAuth) {
    const user = input.ntlmAuth.domain
      ? `${input.ntlmAuth.domain}\\${input.ntlmAuth.username}`
      : input.ntlmAuth.username
    args.push('-u', `${user}:${input.ntlmAuth.password}`, '--ntlm')
  }

  // Headers. Curl drops Content-Length if we set body via stdin; let it
  // recompute by NOT forwarding a user-supplied Content-Length when we
  // pipe a body.
  for (const [k, v] of Object.entries(input.headers)) {
    if (k.toLowerCase() === 'content-length' && input.bodyMode !== 'none') continue
    args.push('-H', `${k}: ${v}`)
  }
  // Cookies go through curl's cookie ENGINE, never `-b "a=1"` (issue #333).
  // A literal `-b` string is sent on every redirect hop, other hosts included,
  // and curl drops it entirely next to a user Cookie header. The engine (a
  // `-b` argument without `=` is a cookie file; "" = engine on, no cookies)
  // matches domain/path/secure per hop and sends a hop's Set-Cookie on the
  // next hop. A user Cookie header (-H) stays a separate line, which curl
  // stops sending when the redirect leaves the host.
  // A name with "=" (or "-", stdin) would not be read as a file: refused
  // loudly — silently dropping it would send the request without its session.
  if (input.cookieFile && (input.cookieFile.includes('=') || input.cookieFile === '-')) {
    throw new Error(`curl cookie file name must not contain "=" or be "-": ${input.cookieFile}`)
  }
  args.push('-b', input.cookieFile ?? '')

  // Body
  switch (input.bodyMode) {
    case 'stdin':
      // The body is piped to curl's stdin; @- tells it to read from there.
      // Use --data-binary so newlines aren't stripped (which `-d` does).
      args.push('--data-binary', '@-')
      break
    case 'urlencoded':
      if (input.urlencodedFields) {
        for (const f of input.urlencodedFields) {
          args.push('--data-urlencode', `${f.name}=${f.value}`)
        }
      }
      break
    case 'formdata':
      if (input.formdataFields) {
        for (const f of input.formdataFields) {
          if (f.type === 'text') {
            args.push('-F', `${f.name}=${f.value}`)
          } else {
            // Wrap with @ to upload as file. Quoting the path with semicolons
            // is unnecessary because we hand args verbatim to spawn (no shell).
            args.push('-F', `${f.name}=@${f.filePath}`)
          }
        }
      }
      break
    case 'none':
    default:
      break
  }

  // URL must come AFTER all option args.
  args.push(input.url)
  return args
}

/** One response in curl's `-D` dump: a redirect hop, a 100 / proxy CONNECT / auth leg, or the final one. */
export interface CurlLeg {
  status: number
  location?: string
  setCookieHeaders: string[]
}

/**
 * Parse the headers file curl dumps via `-D`. Curl writes a status line for
 * every leg of the redirect chain, blank lines between them; the FINAL leg
 * is what we want to surface as the response. Returns the parsed headers
 * plus the status line of the final leg, and every leg's status, Location and
 * Set-Cookie (`legs`, oldest first) so each hop's cookies reach the jar.
 */
export function parseCurlHeaders(rawDump: string): {
  statusLine: string
  status: number
  statusText: string
  headers: Record<string, string>
  setCookieHeaders: string[]
  legs: CurlLeg[]
} {
  // Split into legs by blank line. The first non-empty line of each leg is
  // its `HTTP/x y Reason` status line.
  const normalised = rawDump.replace(/\r\n/g, '\n')
  const legs = normalised.split(/\n\n+/).filter((leg) => leg.trim().length > 0)
  const finalLeg = legs[legs.length - 1] ?? ''
  const lines = finalLeg.split('\n').filter((l) => l.length > 0)
  const legInfo = legs.map(parseLeg)

  let statusLine = ''
  const headers: Record<string, string> = {}
  const setCookieHeaders: string[] = []
  for (const line of lines) {
    if (line.startsWith('HTTP/')) {
      statusLine = line
      continue
    }
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const value = line.slice(idx + 1).trim()
    if (key.toLowerCase() === 'set-cookie') {
      setCookieHeaders.push(value)
    }
    // Keep the LAST occurrence for simple keys (consistent with axios shape).
    // Multi-value semantics for Set-Cookie are preserved separately above.
    headers[key] = value
  }

  let status = 0
  let statusText = ''
  if (statusLine) {
    const m = /^HTTP\/[\d.]+\s+(\d+)(?:\s+(.+))?$/.exec(statusLine)
    if (m) {
      status = parseInt(m[1], 10)
      statusText = m[2] ?? ''
    }
  }
  return { statusLine, status, statusText, headers, setCookieHeaders, legs: legInfo }
}

function parseLeg(leg: string): CurlLeg {
  const out: CurlLeg = { status: 0, setCookieHeaders: [] }
  for (const line of leg.split('\n')) {
    const status = /^HTTP\/[\d.]+\s+(\d+)/.exec(line)
    if (status) {
      out.status = parseInt(status[1], 10)
      continue
    }
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (key === 'set-cookie') out.setCookieHeaders.push(value)
    else if (key === 'location') out.location = value
  }
  return out
}

/**
 * Store every leg's Set-Cookie against the URL that leg answered. A leg moves
 * the URL only when it is a followed redirect: a 3xx with Location that is not
 * the last leg (100 Continue, a proxy CONNECT and an auth challenge are
 * answered at the same URL).
 *
 * Also returns what each leg SENT as Cookie, for the record and the scrubbers
 * (review 345-2). `sentByCurl` is curl's own report of it (`cookiesSentByCurl`,
 * fixed as each request went out) and wins whenever curl gave one. Without it
 * — curl reported no request (failed before sending, a build without verbose
 * output) — the Cookie is worked out from the jar as it stood before each
 * leg's own Set-Cookie, plus the user's `-H Cookie` only on legs at the first
 * request's origin (curl ≥ 7.83, CVE-2022-27776); with no leg at all, the
 * first request's. That reconstruction runs AFTER curl finished, so a cookie
 * that expired meanwhile is missing from it (review 345-2, round 2) — which is
 * why it is only the fallback.
 */
async function storeLegCookies(
  legs: CurlLeg[],
  startUrl: string,
  projectId: string | null | undefined,
  userCookie: string | undefined,
  sentByCurl: string[] | null,
): Promise<{ finalUrl: string; sentCookies: string[]; finalCookie: string }> {
  const startOrigin = originOf(startUrl)
  const reconstructed: string[] = []
  const sentTo = async (legUrl: string): Promise<string> => {
    if (sentByCurl) return ''
    const user = userCookie && originOf(legUrl) === startOrigin ? userCookie : undefined
    // curl writes its engine's Cookie line before the custom one: that order.
    const cookie = [await getJarCookieHeader(legUrl, projectId), user].filter(Boolean).join('; ')
    if (cookie) reconstructed.push(cookie)
    return cookie
  }
  let legUrl = startUrl
  let finalCookie = legs.length === 0 ? await sentTo(startUrl) : ''
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i]
    finalCookie = await sentTo(legUrl)
    if (leg.setCookieHeaders.length > 0) {
      await storeResponseCookies(legUrl, { 'set-cookie': leg.setCookieHeaders }, projectId)
    }
    if (i < legs.length - 1 && leg.location && leg.status >= 300 && leg.status < 400) {
      try {
        legUrl = new URL(leg.location, legUrl).toString()
      } catch {
        // An unparseable Location: curl could not have followed it either.
      }
    }
  }
  if (sentByCurl) {
    return {
      finalUrl: legUrl,
      sentCookies: [...new Set(sentByCurl.filter(Boolean))],
      finalCookie: sentByCurl[sentByCurl.length - 1] ?? '',
    }
  }
  return { finalUrl: legUrl, sentCookies: [...new Set(reconstructed)], finalCookie }
}

/**
 * The Cookie header of every request curl sent, oldest first, from its `-v`
 * trace on stderr — written by curl as each request went out, so it is what
 * really went on the wire whatever the jar holds by the time the response
 * ends (review 345-2, round 2: a cookie that expired before the answer).
 *
 * curl's documented `-v` prefixes: '>' = header data curl sent, '<' = header
 * data received, '*' = info. A request's block opens with its request line and
 * ends with a bare '>'. Several Cookie lines in one request (the engine's, then
 * the user's `-H Cookie`) are joined with "; ", as the server reads them. A
 * proxy CONNECT block is the tunnel, not a request. A block the trace cuts off
 * (an abort mid-request) still counts. `null` when curl reported no request.
 */
export function cookiesSentByCurl(stderr: string): string[] | null {
  const sent: string[] = []
  let block: { cookies: string[]; tunnel: boolean } | null = null
  const close = (): void => {
    if (block && !block.tunnel) sent.push(block.cookies.join('; '))
    block = null
  }
  for (const raw of stderr.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line !== '>' && !line.startsWith('> ')) continue
    const text = line.slice(2).trim()
    if (!block) {
      block = { cookies: [], tunnel: /^CONNECT\s/i.test(text) }
      continue
    }
    if (!text) {
      close()
      continue
    }
    const cookie = /^cookie:\s*(.*)$/i.exec(text)
    if (cookie && cookie[1]) block.cookies.push(cookie[1])
  }
  close()
  return sent.length > 0 ? sent : null
}

/**
 * The project jar as a Netscape cookie file for curl's cookie engine
 * (docs/HTTP-COOKIES.md: 7 TAB-separated fields, `#HttpOnly_` prefix,
 * expiry 0 = session). Host-only cookies keep the bare host, domain cookies
 * get the leading dot + include-subdomains. Expired cookies and any field with
 * a TAB / line break (it would split the line) are left out.
 */
export function netscapeCookieFile(cookies: Cookie[], now = Date.now()): string {
  const lines: string[] = []
  for (const c of cookies) {
    const domain = c.domain ?? ''
    const path = c.path ?? '/'
    const expiry = c.expiryTime()
    if (!domain || !c.key) continue
    if (typeof expiry === 'number' && expiry <= now) continue
    if ([domain, path, c.key, c.value].some((f) => /[\t\r\n]/.test(f))) continue
    const hostOnly = c.hostOnly !== false
    const fields = [
      `${c.httpOnly ? '#HttpOnly_' : ''}${hostOnly ? domain : `.${domain}`}`,
      hostOnly ? 'FALSE' : 'TRUE',
      path,
      c.secure ? 'TRUE' : 'FALSE',
      typeof expiry === 'number' && Number.isFinite(expiry)
        ? String(Math.floor(expiry / 1000))
        : '0',
      c.key,
      c.value,
    ]
    lines.push(fields.join('\t'))
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}

interface CurlExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

function spawnCurl(
  args: string[],
  stdinBody: Buffer | null,
  signal: AbortSignal | undefined,
  /** curl's working directory — the request's temp dir, where `-b <name>` is read. */
  cwd: string,
): Promise<CurlExecResult> {
  return new Promise((resolve) => {
    const proc = spawn(getCurlPath(), args, { stdio: ['pipe', 'pipe', 'pipe'], cwd })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    proc.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    proc.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

    if (signal) {
      const abort = (): void => {
        try {
          proc.kill('SIGTERM')
        } catch {
          /* ignore */
        }
      }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }

    proc.on('error', (err) => {
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: (err as Error).message,
        exitCode: -1,
      })
    })
    proc.on('exit', (code) => {
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: code,
      })
    })

    if (stdinBody) {
      proc.stdin.end(stdinBody)
    } else {
      proc.stdin.end()
    }
  })
}

/**
 * Map a curl exit code to a human-readable error. Curl's exit codes are
 * documented at https://curl.se/libcurl/c/libcurl-errors.html; we surface
 * the most common ones with clearer text so users see "Connection refused"
 * rather than "exit 7".
 */
/**
 * A `-v` trace line: '*' info, '>' / '<' header data sent / received, '{' / '}'
 * body data notes. They carry request headers — credentials, cookies — so the
 * error text is never taken from one.
 */
const CURL_TRACE_LINE = /^[*<>{}](\s|$)/

export function describeCurlExit(code: number | null, stderr: string): string {
  if (code === 0) return ''
  const tail =
    stderr
      .split('\n')
      .map((l) => l.replace(/\r$/, '').trim())
      .filter((l) => l && !CURL_TRACE_LINE.test(l))
      .pop() ?? ''
  const friendly = (msg: string): string => (tail ? `${msg} — ${tail}` : msg)
  switch (code) {
    case 6:
      return friendly('DNS lookup failed')
    case 7:
      return friendly('Connection refused')
    case 28:
      return friendly('Request timed out')
    case 35:
      return friendly('TLS handshake failed')
    case 51:
    case 60:
      return friendly('TLS certificate verification failed')
    case 56:
      return friendly('Network read error')
    case 58:
      return friendly('Could not load client certificate')
    case 59:
      return friendly('Could not use specified cipher')
    case 77:
      return friendly('Could not load CA bundle')
    default:
      return tail || `curl exited with status ${code}`
  }
}

/**
 * Execute an HttpRequestOptions through the system curl. Returns the same
 * ApiResponse shape the axios path produces so callers don't have to know
 * which sidecar handled the request.
 */
export async function executeViaCurl(options: HttpRequestOptions): Promise<CurlApiResponse> {
  return options.certificatesFor && options.followRedirects !== false
    ? followRedirects(options, runCurl)
    : runCurl(options)
}

async function runCurl(options: HttpRequestOptions): Promise<CurlApiResponse> {
  const requestId = randomUUID()
  const t0 = performance.now()

  if (!(await isCurlAvailable())) {
    return {
      requestId,
      protocol: 'http',
      timing: { total: Math.round(performance.now() - t0) },
      error:
        'TLS 1.0/1.1 requires the system `curl` binary, which was not found on this machine. Install curl (https://curl.se/download.html) and restart Testnizer.',
    }
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'testnizer-curl-'))
  const headersDumpPath = join(tempDir, 'response-headers.txt')
  const bodyOutputPath = join(tempDir, 'response-body.bin')
  // Cert / key / CA temp files are written under `tempDir` and cleaned up
  // wholesale by the recursive rm in the finally block — no per-file
  // bookkeeping needed.

  try {
    // ── URL + query params ───────────────────────────────────
    const url = new URL(options.url)
    if (options.params) {
      for (const p of options.params) {
        if (p.enabled && p.key) url.searchParams.append(p.key, p.value)
      }
    }

    // ── Headers (cookies join with the jar later) ────────────
    const headers: Record<string, string> = {}
    if (options.headers) {
      for (const h of options.headers) {
        if (h.enabled && h.key) headers[h.key] = h.value
      }
    }

    // ── Auth ─────────────────────────────────────────────────
    let basicAuth: { username: string; password: string } | undefined
    let digestAuth: { username: string; password: string } | undefined
    let ntlmAuth: { username: string; password: string; domain?: string } | undefined
    if (options.auth && options.auth.type !== 'none') {
      const a = options.auth
      if (a.type === 'basic' && a.basic) basicAuth = a.basic
      else if (a.type === 'digest' && a.digest) digestAuth = a.digest
      else if (a.type === 'ntlm' && a.ntlm) ntlmAuth = a.ntlm
      else if (a.type === 'bearer' && a.bearer) {
        const prefix = a.bearer.prefix || 'Bearer'
        headers['Authorization'] = `${prefix} ${a.bearer.token}`
      } else if (a.type === 'oauth2' && a.oauth2?.token) {
        headers['Authorization'] = `Bearer ${a.oauth2.token}`
      } else if (a.type === 'api-key' && a.apiKey) {
        if (a.apiKey.in === 'header') headers[a.apiKey.key] = a.apiKey.value
        else url.searchParams.append(a.apiKey.key, a.apiKey.value)
      }
      // Hawk + AWS signature: not auto-handled here. Users picking TLS 1.0
      // with those auth schemes are vanishingly rare; they can pre-compute
      // the Authorization header in a pre-request script.
    }

    // ── Body ─────────────────────────────────────────────────
    let bodyMode: 'none' | 'stdin' | 'formdata' | 'urlencoded' = 'none'
    let stdinBody: Buffer | null = null
    let formdataFields:
      | Array<
          | { type: 'text'; name: string; value: string }
          | { type: 'file'; name: string; filePath: string }
        >
      | undefined
    let urlencodedFields: Array<{ name: string; value: string }> | undefined

    if (options.body && options.body.type !== 'none') {
      switch (options.body.type) {
        case 'json':
          stdinBody = Buffer.from(options.body.content ?? '', 'utf8')
          bodyMode = 'stdin'
          if (!headers['Content-Type']) headers['Content-Type'] = 'application/json'
          break
        case 'xml':
          stdinBody = Buffer.from(options.body.content ?? '', 'utf8')
          bodyMode = 'stdin'
          if (!headers['Content-Type']) headers['Content-Type'] = 'application/xml'
          break
        case 'text':
          stdinBody = Buffer.from(options.body.content ?? '', 'utf8')
          bodyMode = 'stdin'
          if (!headers['Content-Type']) headers['Content-Type'] = 'text/plain'
          break
        case 'html':
          stdinBody = Buffer.from(options.body.content ?? '', 'utf8')
          bodyMode = 'stdin'
          if (!headers['Content-Type']) headers['Content-Type'] = 'text/html'
          break
        case 'javascript':
          stdinBody = Buffer.from(options.body.content ?? '', 'utf8')
          bodyMode = 'stdin'
          if (!headers['Content-Type']) headers['Content-Type'] = 'application/javascript'
          break
        case 'urlencoded': {
          urlencodedFields = []
          if (options.body.urlEncoded) {
            for (const item of options.body.urlEncoded) {
              if (item.enabled) urlencodedFields.push({ name: item.key, value: item.value })
            }
          }
          bodyMode = 'urlencoded'
          break
        }
        case 'form-data': {
          formdataFields = []
          if (options.body.formData) {
            for (const item of options.body.formData) {
              if (!item.enabled || !item.key) continue
              if (item.type === 'file' && item.filePath) {
                try {
                  const st = await stat(item.filePath)
                  if (!st.isFile()) continue
                } catch {
                  continue
                }
                formdataFields.push({ type: 'file', name: item.key, filePath: item.filePath })
              } else {
                formdataFields.push({ type: 'text', name: item.key, value: item.value ?? '' })
              }
            }
          }
          bodyMode = 'formdata'
          break
        }
        case 'binary':
          if (options.body.binaryPath) {
            // An unreadable file fails the request, worded as the axios path
            // words it — it used to go out with no body at all.
            try {
              stdinBody = readBinaryBody(options.body.binaryPath)
            } catch (e) {
              const classified = classifyTransportError(e, { protocol: 'http' })
              return {
                requestId,
                protocol: 'http',
                timing: { total: Math.round(performance.now() - t0) },
                error: formatConnectionError(classified),
                errorInfo: classified,
              }
            }
            bodyMode = 'stdin'
            if (!headers['Content-Type']) headers['Content-Type'] = 'application/octet-stream'
          }
          break
      }
    }
    // What `actualRequest.body` reports: a binary file is summarised the same
    // way the axios path does it (issue #335), not its bytes decoded as UTF-8.
    const sentBody =
      stdinBody && options.body?.type === 'binary'
        ? binaryBodySummary(options.body.binaryPath ?? '', stdinBody.length)
        : stdinBody?.toString('utf8')

    const proxyBypassed =
      options.proxy?.mode === 'custom' && isProxyBypassed(options.proxy.bypass, url.toString())

    // ── Cert / CA / cookie temp files ────────────────────────
    // mode 0o600 keeps private keys (and the jar's session cookies) readable
    // only by our process owner — important on multi-user hosts where /tmp is
    // world-readable. The wrapping mkdtemp dir gets nuked by the finally block
    // on the way out.
    const CERT_MODE = 0o600
    // The whole project jar: curl's engine picks the cookies of each hop's
    // host itself, so a redirect to another known host gets that host's
    // cookies, and never the first host's (issue #333).
    // Handed to curl by NAME, curl running in `tempDir`: the temp path itself
    // may contain "=", which makes curl read `-b` as a cookie string (345-3).
    const cookieFile = 'cookies.txt'
    await writeFile(
      join(tempDir, cookieFile),
      netscapeCookieFile(await listJarCookies(options.projectId)),
      { mode: CERT_MODE },
    )
    let caCertPath: string | undefined
    if (options.certificates?.caCerts?.length) {
      caCertPath = join(tempDir, 'ca.pem')
      const bundle = withDefaultRoots(options.certificates.caCerts)
      await writeFile(caCertPath, bundle.join('\n'), { mode: CERT_MODE })
    }
    const cc = options.certificates?.clientCert
    let clientCertPath: string | undefined
    let clientCertType: 'PEM' | 'P12' | undefined
    let clientKeyPath: string | undefined
    if (cc) {
      if (cc.pfx) {
        clientCertPath = join(tempDir, 'client.p12')
        await writeFile(clientCertPath, cc.pfx, { mode: CERT_MODE })
        clientCertType = 'P12'
      } else if (cc.cert) {
        clientCertPath = join(tempDir, 'client.pem')
        await writeFile(clientCertPath, cc.cert, { mode: CERT_MODE })
        clientCertType = 'PEM'
        if (cc.key) {
          clientKeyPath = join(tempDir, 'client.key')
          await writeFile(clientKeyPath, cc.key, { mode: CERT_MODE })
        }
      }
    }

    // ── Build args ───────────────────────────────────────────
    const args = buildCurlArgs({
      url: url.toString(),
      method: options.method,
      headers,
      cookieFile,
      bodyMode,
      formdataFields,
      urlencodedFields,
      tls: {
        minVersion: options.tls?.minVersion,
        maxVersion: options.tls?.maxVersion,
        ciphers: options.tls?.ciphers,
      },
      sslVerification: options.sslVerification !== false,
      followRedirects: options.followRedirects !== false,
      timeoutMs: options.timeout ?? 30000,
      proxy:
        options.proxy?.mode === 'custom' && options.proxy.host && !proxyBypassed
          ? {
              host: options.proxy.host,
              port: options.proxy.port ?? 8080,
              auth: options.proxy.auth,
            }
          : null,
      proxyDisabled: options.proxy?.mode === 'none' || proxyBypassed,
      caCertPath,
      clientCertPath,
      clientCertType,
      clientKeyPath,
      clientCertPassphrase: cc?.passphrase,
      basicAuth,
      digestAuth,
      ntlmAuth,
      headersDumpPath,
      bodyOutputPath,
    })

    // ── Run curl ─────────────────────────────────────────────
    const { stdout, stderr, exitCode } = await spawnCurl(args, stdinBody, options.signal, tempDir)

    // What each request sent as Cookie, as curl reported it while sending; the
    // user's own Cookie header (-H) for the fallback when it reported nothing.
    const sentByCurl = cookiesSentByCurl(stderr)
    const userCookieKey = findHeaderKey(headers, 'Cookie')
    const userCookie = userCookieKey ? headers[userCookieKey] : undefined

    if (exitCode !== 0) {
      // Hops that answered before the failure still set their cookies — as
      // on the axios path, whose redirect hook stores them as they arrive.
      const sent = await storeLegCookies(
        parseCurlHeaders(await readFile(headersDumpPath, 'utf8').catch(() => '')).legs,
        url.toString(),
        options.projectId,
        userCookie,
        sentByCurl,
      )
      return {
        requestId,
        protocol: 'http',
        timing: { total: Math.round(performance.now() - t0) },
        error: describeCurlExit(exitCode, stderr),
        actualRequest: {
          method: options.method,
          url: url.toString(),
          headers: withFinalHopCookie(headers, sent.finalCookie),
          body: sentBody,
        },
        ...(sent.sentCookies.length > 0 ? { sentCookies: sent.sentCookies } : {}),
      }
    }

    // ── Parse outputs ────────────────────────────────────────
    let stats: CurlStats | null = null
    try {
      stats = JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as CurlStats
    } catch {
      stats = null
    }

    let rawHeaders = ''
    try {
      rawHeaders = await readFile(headersDumpPath, 'utf8')
    } catch {
      rawHeaders = ''
    }
    const parsed = parseCurlHeaders(rawHeaders)

    let rawBody = ''
    try {
      rawBody = await readFile(bodyOutputPath, 'utf8')
    } catch {
      rawBody = ''
    }

    // Push every leg's cookies into the jar, each against the URL that set
    // it, so subsequent requests inherit them (issue #333: only the final
    // leg's were stored, and against the FIRST url).
    const sent = await storeLegCookies(
      parsed.legs,
      url.toString(),
      options.projectId,
      userCookie,
      sentByCurl,
    )

    const cookies: CurlResponseCookie[] = parsed.setCookieHeaders.map((sc) => {
      const parts = sc.split(';').map((p) => p.trim())
      const [first, ...rest] = parts
      const eqIdx = first.indexOf('=')
      const name = eqIdx >= 0 ? first.slice(0, eqIdx) : first
      const value = eqIdx >= 0 ? first.slice(eqIdx + 1) : ''
      const cookie: CurlResponseCookie = { name, value }
      for (const part of rest) {
        const [k, v] = part.split('=').map((s) => s.trim())
        const lower = k.toLowerCase()
        if (lower === 'domain') cookie.domain = v
        else if (lower === 'path') cookie.path = v
        else if (lower === 'expires') cookie.expires = v
        else if (lower === 'httponly') cookie.httpOnly = true
        else if (lower === 'secure') cookie.secure = true
        else if (lower === 'samesite') cookie.sameSite = v
      }
      return cookie
    })

    const total = stats ? Math.round(stats.time_total * 1000) : Math.round(performance.now() - t0)
    const dns = stats ? Math.round(stats.time_namelookup * 1000) : undefined
    const tcp = stats ? Math.round((stats.time_connect - stats.time_namelookup) * 1000) : undefined
    const tls = stats
      ? Math.round(Math.max(0, (stats.time_appconnect - stats.time_connect) * 1000))
      : undefined
    const ttfb = stats
      ? Math.round(
          Math.max(
            0,
            (stats.time_starttransfer - (stats.time_appconnect || stats.time_connect)) * 1000,
          ),
        )
      : undefined
    const download = stats
      ? Math.round(Math.max(0, (stats.time_total - stats.time_starttransfer) * 1000))
      : undefined

    return {
      requestId,
      protocol: 'http',
      status: parsed.status || stats?.http_code,
      statusText: parsed.statusText,
      headers: parsed.headers,
      body: rawBody,
      bodySize: stats?.size_download ?? Buffer.byteLength(rawBody),
      timing: { total, dns, tcp, tls, ttfb, download },
      cookies,
      actualRequest: {
        method: options.method,
        url: url.toString(),
        // The Cookie the final leg sent (jar + the user's, by curl's rules) —
        // curl's engine took the jar from the cookie file, not from `headers`.
        headers: withFinalHopCookie(headers, sent.finalCookie),
        body: sentBody,
      },
      ...(sent.sentCookies.length > 0 ? { sentCookies: sent.sentCookies } : {}),
      consoleLogs: [
        {
          level: 'log',
          message: `[curl sidecar] ${curlVersion ?? 'curl'} — TLS min=${options.tls?.minVersion ?? '-'} max=${options.tls?.maxVersion ?? '-'}`,
          timestamp: Date.now(),
        },
      ],
    }
  } finally {
    // Best-effort cleanup. `mkdtemp` returns a unique directory so removing
    // it recursively is safe even if individual files are missing.
    try {
      await rm(tempDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}
