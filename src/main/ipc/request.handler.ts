import { ipcMain } from 'electron'
import {
  executeHttpRequest,
  HttpRequestOptions,
  stripUrlCredentials,
  fetchOAuth2Token,
  type OAuth2GrantConfig,
} from '../protocols/http.engine'
import * as historyRepo from '../db/history.repo'
import { listCertificates, listCertificatesForHost } from '../db/certificate.repo'
import { URL } from 'url'
import { readFileSync } from 'fs'
import { resolve, extname } from 'path'
import { realpathSync, statSync } from 'fs'
import { withDefaultRoots } from '../lib/default-roots'
import { decryptSecret } from '../lib/secure-storage'
import { logRequestResponse } from '../lib/console-logger'
import { resolveTlsPayload, type TlsPayload } from '../lib/tls-presets'
import { resolveKeyMaterial } from '../lib/keystore-bridge'
import { authSecretValues, cookieSecretValues, proxySecretValues } from '../lib/sensitive-scrub'
import { applySoapWsSecurityToBody, wsSecuritySecretValues } from '../lib/soap-wsse'
import type { HistoryConfigured } from '../../shared/history-snapshot'
import type { CertificateRow } from '../db/certificate.repo'

// Whitelist of extensions we are willing to read as certificate material.
// Anything else is rejected outright — even if a malicious DB row points
// at a system file, we simply refuse to touch it.
const ALLOWED_CERT_EXTS = new Set(['.crt', '.cer', '.pem', '.key', '.pfx', '.p12'])

// Cap cert file size so a corrupted DB row pointing at e.g. a multi-GB log
// file can't OOM the main process.
const MAX_CERT_BYTES = 1024 * 1024 // 1 MiB

type CertReadResult = { buf: Buffer } | { error: string }

/** Human-readable, actionable reason for a filesystem error on a cert path. */
function describeCertFsError(err: NodeJS.ErrnoException, filePath: string): string {
  if (err?.code === 'ENOENT') return `file not found: ${filePath}`
  if (err?.code === 'EPERM' || err?.code === 'EACCES') {
    return (
      `permission denied reading ${filePath}. On macOS an app cannot read ` +
      `~/Downloads, ~/Desktop or ~/Documents without access — re-select the ` +
      `certificate in Project Settings (Testnizer copies it into its own storage ` +
      `on pick), move it to another folder, or grant Testnizer access under ` +
      `System Settings › Privacy & Security › Files and Folders.`
    )
  }
  return `cannot read ${filePath}: ${err?.message ?? String(err)}`
}

/**
 * Read certificate/key material with safety rails (symlink resolution,
 * extension whitelist, size cap) but return a DESCRIPTIVE reason on failure
 * instead of a bare null. A configured client cert that silently failed to load
 * used to send the request with NO certificate at all, so the server answered
 * with a confusing "missing credential" error and the user never learned their
 * .pem was unreadable (e.g. it sat in a macOS-protected folder).
 */
function readCertFile(filePath: string): CertReadResult {
  let abs: string
  try {
    // Resolve symlinks first so an attacker can't bypass the extension
    // whitelist by symlinking `attack.pem -> /etc/passwd` (the *target* is what
    // matters for file content, not the link name).
    abs = realpathSync(resolve(filePath))
  } catch (e) {
    return { error: describeCertFsError(e as NodeJS.ErrnoException, filePath) }
  }
  const ext = extname(abs).toLowerCase()
  if (!ALLOWED_CERT_EXTS.has(ext)) {
    return {
      error: `unsupported file type "${ext || '(none)'}" — expected one of ${[...ALLOWED_CERT_EXTS].join(', ')} (${filePath})`,
    }
  }
  try {
    const st = statSync(abs)
    if (!st.isFile()) return { error: `not a regular file: ${filePath}` }
    if (st.size > MAX_CERT_BYTES) {
      return {
        error: `certificate file is larger than the ${MAX_CERT_BYTES}-byte limit: ${filePath}`,
      }
    }
    return { buf: readFileSync(abs) }
  } catch (e) {
    return { error: describeCertFsError(e as NodeJS.ErrnoException, filePath) }
  }
}

/**
 * Exactly the shape `http.engine.ts` maps onto `https.Agent` (`cert`/`key`/
 * `pfx`/`passphrase`). Every source arm below produces THIS — which is why the
 * keystore branch needs zero engine changes.
 */
type ClientCertMaterial = { cert?: Buffer; key?: Buffer; pfx?: Buffer; passphrase?: string }

/**
 * Key Material Provider branch (#60, design §2.5 EDIT 1).
 *
 * A `source='keystore'` certificate row carries no crt/key/pfx path — it points
 * at a `keystores` library entry + alias, and the ONE resolver materialises the
 * PEM in main. ADDITIVE by construction: rows written before the provider (and
 * everything the classic file picker writes) carry `source='file'` and never
 * reach this function.
 *
 * R11 double-password: the row's `keystore_key_password` is the per-alias ENTRY
 * password and is threaded into the resolver — NOT down to `https.Agent`. What
 * comes back is already-decrypted PKCS#8, so `clientCert.passphrase` carries
 * only the resolver's own `passphrase` (undefined for keystore-exported
 * material). The row's `passphrase` column belongs to the FILE path (PFX) and
 * is deliberately not read here, so trying the keystore option can never
 * disturb a working file-backed configuration.
 *
 * BLOCKER (design §6): the resolved `chainBuffers` are client-chain
 * intermediates, NOT CA trust anchors. They are deliberately dropped here —
 * `certBuffer` already carries leaf+intermediates as ONE concatenated PEM
 * bundle (what a TLS peer consumes for client auth), and `caCerts` (→ Node's
 * `ca`, which REPLACES the root store used to validate the SERVER cert) is left
 * untouched.
 */
function loadKeystoreClientCert(
  r: Pick<CertificateRow, 'id' | 'keystore_id' | 'keystore_alias' | 'keystore_key_password'>,
  keyPassword: string | undefined,
): { clientCert: ClientCertMaterial } | { error: string } {
  if (!r.keystore_id || !r.keystore_alias) {
    return { error: `certificate ${r.id} is keystore-backed but has no keystore/alias link` }
  }
  try {
    const material = resolveKeyMaterial(
      {
        kind: 'keystore',
        keystoreId: r.keystore_id,
        alias: r.keystore_alias,
        keyPassword,
      },
      'buffer',
    )
    if (!material.certBuffer || !material.keyBuffer) {
      return {
        error: `keystore alias "${r.keystore_alias}" holds no usable certificate/private key`,
      }
    }
    return {
      clientCert: {
        cert: material.certBuffer,
        key: material.keyBuffer,
        passphrase: material.passphrase,
      },
    }
  } catch (e) {
    // FAIL LOUD — an unopenable alias / wrong or missing store password must
    // surface, never let the request go out silently unauthenticated.
    return { error: (e as Error).message }
  }
}

export interface CertLoadResult {
  certificates?: HttpRequestOptions['certificates']
  /**
   * Set when a matched, ENABLED client cert could not be loaded. The request
   * must then fail fast with this message rather than silently go out
   * unauthenticated (which the server rejects with a cryptic error).
   */
  error?: string
}

/**
 * Resolve the CA + client certificates configured for a request's host. Exported
 * so the mTLS pipeline is exercised by the REAL code in tests (previously the
 * tests reimplemented this inline, which is exactly why the host-match /
 * silent-read-failure bugs slipped through).
 *
 * THE single cert-attach function — Send calls it from `request:send` below and
 * the Runner reuses this same export. Do NOT fork a Runner-only copy (the
 * Send≡Run parity class CLAUDE.md keeps flagging). Adding the keystore branch
 * here therefore lights up provider-backed client certs on BOTH paths at once.
 */
export function loadCertificatesFor(projectId: string | undefined, url: string): CertLoadResult {
  if (!projectId) return {}
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    return {}
  }
  const rows = listCertificatesForHost(projectId, host)
  if (rows.length === 0) return {}
  const caCerts: Buffer[] = []
  let clientCert: ClientCertMaterial | undefined
  for (const r of rows) {
    const passphrase = decryptSecret(r.passphrase) ?? undefined
    if (r.kind === 'ca') {
      if (r.source === 'keystore') {
        // A trust anchor from a keystore is not wired yet. Say so rather than
        // silently attaching nothing — a missing anchor shows up much later as
        // an opaque handshake failure.
        return {
          error: `CA certificate for ${host} could not be loaded — keystore-backed CA rows are not supported yet; point the row at a .crt file`,
        }
      }
      if (r.crt_path) {
        // CA certs are additive trust anchors — a read failure is non-fatal (the
        // connection may still verify against the system trust store).
        const res = readCertFile(r.crt_path)
        if ('buf' in res) caCerts.push(res.buf)
      }
    } else if (r.kind === 'client') {
      if (r.source === 'keystore') {
        // Provider branch (#60) — resolved in main, never in the renderer.
        // R11: the per-alias ENTRY password has its OWN column; `passphrase`
        // stays the file path's PFX passphrase and is not consulted here.
        const res = loadKeystoreClientCert(r, decryptSecret(r.keystore_key_password) ?? undefined)
        if ('error' in res)
          return { error: `Client certificate for ${host} could not be loaded — ${res.error}` }
        clientCert = res.clientCert
      } else if (r.pfx_path) {
        const res = readCertFile(r.pfx_path)
        if ('error' in res)
          return { error: `Client certificate for ${host} could not be loaded — ${res.error}` }
        clientCert = { pfx: res.buf, passphrase }
      } else if (r.crt_path && r.key_path) {
        const certRes = readCertFile(r.crt_path)
        if ('error' in certRes)
          return { error: `Client certificate for ${host} could not be loaded — ${certRes.error}` }
        const keyRes = readCertFile(r.key_path)
        if ('error' in keyRes)
          return {
            error: `Client certificate key for ${host} could not be loaded — ${keyRes.error}`,
          }
        clientCert = { cert: certRes.buf, key: keyRes.buf, passphrase }
      }
    }
  }
  return { certificates: { caCerts: caCerts.length ? caCerts : undefined, clientCert } }
}

/**
 * The project's certificates as Node TLS options (`https.Agent`, `ws`, MQTT.js).
 * `ca` holds the default roots too (`withDefaultRoots`); the client chain stays
 * out of it, or the client's own CA would become a trusted server CA.
 */
export function certificateTlsMaterial(certificates: NonNullable<CertLoadResult['certificates']>): {
  ca?: Buffer[]
  pfx?: Buffer
  cert?: Buffer
  key?: Buffer
  passphrase?: string
} {
  const c = certificates.clientCert
  return {
    ...(certificates.caCerts?.length ? { ca: withDefaultRoots(certificates.caCerts) } : {}),
    ...(c?.pfx ? { pfx: c.pfx } : {}),
    ...(c?.cert ? { cert: c.cert } : {}),
    ...(c?.key ? { key: c.key } : {}),
    ...(c?.passphrase ? { passphrase: c.passphrase } : {}),
  }
}

/**
 * `certificateTlsMaterial` for the host of a TLS `url`; `{}` when the project has
 * nothing for it. Throws when a configured client certificate cannot be read: the
 * connection must not go out without it.
 */
export function projectTlsMaterial(
  projectId: string | undefined,
  url: string,
): ReturnType<typeof certificateTlsMaterial> {
  const { certificates, error } = loadCertificatesFor(projectId, url)
  if (error) throw new Error(error)
  return certificates ? certificateTlsMaterial(certificates) : {}
}

/**
 * The engine's `certificatesFor`: what a redirect to another host gets. Absent
 * when the project has no client certificate, so there is nothing to tell apart.
 */
export function redirectCertificates(
  projectId: string,
): Pick<HttpRequestOptions, 'certificatesFor'> {
  const hasClient = listCertificates(projectId).some((r) => r.kind === 'client' && r.enabled)
  return hasClient ? { certificatesFor: (url) => loadCertificatesFor(projectId, url) } : {}
}

// Map of in-flight request IDs → AbortController, so the renderer can call
// request:cancel(id) to abort a long-running request (e.g. a user-initiated
// "cancel" during a slow response).
const pendingRequests = new Map<string, AbortController>()

export function registerRequestHandlers(): void {
  // OAuth 2.0 "Get New Access Token" — used by the Auth tab button. Performs a
  // client_credentials / password grant and returns the token so the UI can
  // store it. The same grant runs automatically at request time, but this lets
  // users fetch + inspect a token up front.
  ipcMain.handle('oauth2:getToken', async (_event, config: OAuth2GrantConfig) => {
    try {
      const res = await fetchOAuth2Token(config)
      return {
        success: true,
        data: {
          accessToken: res.accessToken,
          tokenType: res.tokenType,
          expiresIn: res.expiresIn,
        },
      }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle(
    'request:send',
    async (
      _event,
      options: HttpRequestOptions & {
        _workspaceId?: string
        _projectId?: string
        _endpointId?: string
        _protocol?: string
        _requestId?: string
        _tabId?: string
        /**
         * The request as the editor holds it — `{{var}}` kept (issue #195).
         * Stored as the History row's `configured` so reopening / re-sending a
         * row resolves the variables again; never sent to the engine.
         */
        _configured?: HistoryConfigured
        /**
         * SOAP editor WS-Security config, `{{var}}` already resolved (tester
         * report 2026-10-30). Applied to the envelope here, in main — key
         * material never leaves this process — and never sent to the engine.
         */
        _wsSecurity?: unknown
        /** Renderer-side TLS payload — resolved into engine-shaped `tls` here. */
        tls?: TlsPayload | HttpRequestOptions['tls']
      },
    ) => {
      const requestId = options._requestId
      let controller: AbortController | undefined
      // WS-Security rides along for main only; its password lands in the
      // envelope, so it joins the auth secrets every sink scrubs — also on the
      // error path below.
      const wsSecurity = options._protocol === 'soap' ? options._wsSecurity : undefined
      const wsseSecrets = wsSecuritySecretValues(wsSecurity)
      if ('_wsSecurity' in options) {
        const { _wsSecurity: _omitWsse, ...rest } = options
        void _omitWsse
        options = rest
      }
      try {
        // If a project is known and no certificates were explicitly provided,
        // attempt to pull matching CA / client certs from the project config.
        // A configured-but-unreadable client cert throws here so the request
        // fails fast with a clear message instead of silently going out
        // without the certificate (the reported mTLS bug).
        if (options._projectId && !options.certificates) {
          const { certificates, error } = loadCertificatesFor(options._projectId, options.url)
          if (error) throw new Error(error)
          options = {
            ...options,
            ...(certificates ? { certificates } : {}),
            ...redirectCertificates(options._projectId),
          }
        }
        // Scope the engine's cookie jar to the active project (issue #104).
        // The renderer sends the project as `_projectId` (history metadata);
        // without mapping it onto the engine's `projectId`, every Send
        // read/wrote the shared "_default" jar while the Runner used the
        // per-project jar — a login cookie stored by Send never reached a
        // Run (and vice versa), and two projects' Send cookies bled into
        // each other. Quick Test sends no `_projectId` and stays on
        // "_default" by design.
        if (options.projectId == null && options._projectId) {
          options = { ...options, projectId: options._projectId }
        }
        // Renderer sends `cipherPreset` / `ciphersCustom`; resolve to the actual
        // OpenSSL cipher string here so the engine never has to know about
        // presets.
        if (options.tls && 'cipherPreset' in (options.tls as TlsPayload)) {
          const resolved = resolveTlsPayload(options.tls as TlsPayload)
          options = { ...options, tls: resolved }
        }
        if (requestId) {
          controller = new AbortController()
          pendingRequests.set(requestId, controller)
          options = { ...options, signal: controller.signal }
        }

        // Postman-style console: a single entry per request/response cycle
        // (logRequestResponse below). The previous "log request before send" call
        // produced an extra row that had only the URL — no headers / body
        // visible when expanded — and was the most common confusion in user
        // testing. Keeping just the response entry mirrors Postman's
        // Console which collapses request + response into one collapsible
        // log line.
        const protocolName: 'http' | 'soap' | 'graphql' =
          options._protocol === 'soap' || options._protocol === 'graphql'
            ? options._protocol
            : 'http'

        // The template rides along for History only — the engine never sees it.
        const configured = options._configured
        if (configured !== undefined) {
          const { _configured: _omit, ...rest } = options
          void _omit
          options = rest
        }
        // The resolved auth's secrets (bearer token, basic password, API key
        // value, …) — scrubbed from the Console entry and the History row
        // wherever they appear, on top of the variables marked secret.
        // The proxy credential too (plain + base64 `Proxy-Authorization`): a
        // 407 proxy may echo it back (review of issue #287).
        const requestSecrets = [
          ...authSecretValues(options.auth),
          ...wsseSecrets,
          ...proxySecretValues(options.proxy),
        ]

        // SOAP WS-Security goes into the user's envelope LAST — after every
        // variable is resolved — so a signature covers the bytes on the wire.
        // History below records this secured body (masked), like any other
        // body that was sent.
        if (wsSecurity !== undefined) {
          options = {
            ...options,
            body: (await applySoapWsSecurityToBody(
              options.body,
              wsSecurity,
            )) as HttpRequestOptions['body'],
          }
        }

        const { sentCookies, ...result } = await executeHttpRequest(options)
        // The Cookie values that went out on any hop — a redirect hop's jar
        // cookie is in no configured header (issue #333, review 345-2). The
        // live response stays as received; History and the Console scrub
        // them like the auth secrets. Not part of the IPC reply.
        const sentSecrets = [...requestSecrets, ...cookieSecretValues(sentCookies)]

        // … and the response (or error). Use the actualRequest that was
        // built by the engine so we report exactly what hit the wire.
        logRequestResponse({
          protocol: protocolName,
          method: result.actualRequest?.method ?? options.method,
          url: result.actualRequest?.url ?? options.url,
          status: result.status,
          statusText: result.statusText,
          durationMs: result.timing?.total,
          sizeBytes: result.bodySize,
          requestHeaders: result.actualRequest?.headers,
          requestBody: result.actualRequest?.body,
          responseHeaders: result.headers,
          responseBody: result.body,
          error: result.error ? { message: result.error } : undefined,
          tabId: options._tabId,
          secrets: sentSecrets,
        })

        // Auto-save to history
        try {
          // Strip `user:pass@host` credentials from the persisted URL.
          // The runtime/UI already sanitise actualRequest.url, but the
          // history table and the request_snapshot blob were keeping the
          // raw user-typed URL — which means a `https://admin:secret@…`
          // URL bar entry leaked to disk and was visible in History panel
          // exports forever. Credentials should ride on the Authorization
          // header (auth.basic), not in the URL.
          const sanitizedUrl = stripUrlCredentials(options.url)
          historyRepo.addHistory({
            workspace_id: options._workspaceId,
            project_id: options._projectId,
            endpoint_id: options._endpointId,
            protocol: options._protocol || 'http',
            method: options.method,
            url: sanitizedUrl,
            status_code: result.status,
            duration_ms: result.timing?.total ? Math.round(result.timing.total) : undefined,
            // Flat fields = what was sent (masked in `addHistory`);
            // `configured` = the `{{var}}` template re-send uses (issue #195).
            request_snapshot: JSON.stringify({
              method: options.method,
              url: sanitizedUrl,
              params: options.params,
              headers: options.headers,
              body: options.body,
              auth: options.auth,
              ...(configured !== undefined ? { configured } : {}),
            }),
            extra_secrets: sentSecrets,
            response_snapshot: JSON.stringify({
              status: result.status,
              statusText: result.statusText,
              headers: result.headers,
              body: result.body && result.body.length <= 500_000 ? result.body : undefined,
              // Persist the binary flag so a base64 image / PDF body restored
              // from history previews as the original file instead of showing
              // its base64 as plain text (issue #25 follow-up).
              bodyEncoding: result.bodyEncoding,
              bodySize: result.bodySize,
              timing: result.timing,
              error: result.error,
            }),
          })
        } catch {
          // History save failure should not affect request result
        }

        return { success: true, data: result }
      } catch (e) {
        // Even when the engine throws (e.g. invalid URL/cert), surface a
        // response-style error log so the user sees the failure in the
        // Postman-style console.
        const protocolName: 'http' | 'soap' | 'graphql' =
          options._protocol === 'soap' || options._protocol === 'graphql'
            ? options._protocol
            : 'http'
        try {
          logRequestResponse({
            protocol: protocolName,
            method: options.method,
            url: options.url,
            error: { message: (e as Error).message },
            tabId: options._tabId,
            secrets: [
              ...authSecretValues(options.auth),
              ...wsseSecrets,
              ...proxySecretValues(options.proxy),
            ],
          })
        } catch {
          /* logger must never break the request */
        }
        return { success: false, error: (e as Error).message }
      } finally {
        if (requestId) pendingRequests.delete(requestId)
      }
    },
  )

  ipcMain.handle('request:cancel', async (_event, requestId: string) => {
    try {
      const controller = pendingRequests.get(requestId)
      if (!controller) return { success: true, data: false }
      controller.abort()
      pendingRequests.delete(requestId)
      return { success: true, data: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })
}
