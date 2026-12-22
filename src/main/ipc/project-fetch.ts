/**
 * What the project and app Settings say about TLS and the proxy, for the
 * connections that do not go through HTTP Send: MCP (issue #374), AI Chat's
 * provider calls and SSE (TLS only; its handler resolves the proxy). "SSL certificate verification" (project → app → on),
 * the project's CA and client certificates, and its TLS version / cipher limits,
 * resolved per host (`createTlsFetch`).
 */
import type tls from 'node:tls'
import { loadAppNetworkDefaults, loadProjectSettings } from '../lib/project-settings'
import { createTlsFetch, type TlsFetch, type TlsFor } from '../lib/tls-fetch'
import { isLegacyTlsVersion, resolveTlsPayload, type TlsOptions } from '../lib/tls-presets'
import { resolveSslVerification, type ProxySetting } from '../../shared/request-settings'
import { toConnectionError } from '../lib/error-classifier'
import {
  openFetchTunnel,
  ProxyTunnel,
  resolveConnectionProxy,
  type FetchTunnel,
} from '../lib/proxy-tunnel'
import { loadSavedProxy, savedProxy } from '../lib/saved-proxy'
import {
  inspectTls,
  type TlsInspectOptions,
  type TlsInspectResult,
} from '../protocols/tls-inspect.engine'
import { loadCertificatesFor, projectTlsMaterial } from './request.handler'

export type ProjectFetch = TlsFetch

export interface ProjectFetchOptions {
  projectId?: string
  /** Already resolved (`resolveSslVerification`). */
  sslVerification: boolean
  /** Already resolved (`resolveTlsPayload`). */
  tls?: TlsOptions
  /** Already resolved (`savedProxy`). */
  proxy?: ProxySetting
}

function connectOptionsFor(url: URL, options: ProjectFetchOptions): tls.ConnectionOptions | null {
  // TLS 1.0 / 1.1 cannot be negotiated here (HTTP Send routes them through curl).
  const { minVersion, maxVersion, ciphers } = options.tls ?? {}
  const connect: tls.ConnectionOptions = {
    ...projectTlsMaterial(options.projectId, url.href),
    ...(minVersion && !isLegacyTlsVersion(minVersion) ? { minVersion } : {}),
    ...(maxVersion && !isLegacyTlsVersion(maxVersion) ? { maxVersion } : {}),
    ...(ciphers ? { ciphers } : {}),
    ...(options.sslVerification ? {} : { rejectUnauthorized: false }),
  }
  return Object.keys(connect).length > 0 ? connect : null
}

/**
 * A `fetch` with these settings. Through the proxy unless the URL's host is on
 * its bypass list; a failure of the proxy is reported as the proxy's.
 */
export function createProjectFetch(options: ProjectFetchOptions): ProjectFetch {
  const tlsFor: TlsFor = (url) => connectOptionsFor(url, options)
  const direct = createTlsFetch(tlsFor)
  let tunnel: FetchTunnel | undefined
  return async (input, init) => {
    const url = String(input)
    const proxy = resolveConnectionProxy(options.proxy, url)
    if (!proxy) return direct(input, init)
    tunnel ??= openFetchTunnel(proxy, tlsFor)
    try {
      return await tunnel.fetch(input, init)
    } catch (err) {
      const context = tunnel.errorContext({ url })
      throw context.viaProxy && !init?.signal?.aborted ? toConnectionError(err, context) : err
    }
  }
}

async function savedOptions(projectId: string | undefined): Promise<ProjectFetchOptions> {
  const [project, app] = await Promise.all([
    projectId ? loadProjectSettings(projectId) : undefined,
    loadAppNetworkDefaults(),
  ])
  return {
    projectId,
    sslVerification: resolveSslVerification(null, project?.sslVerification, app.sslVerification),
    tls: resolveTlsPayload(project?.tls),
    proxy: savedProxy(project?.proxy, app.proxy),
  }
}

/** The TLS options of a project's connections, from its saved settings. */
export async function projectTlsFor(projectId: string | undefined): Promise<TlsFor> {
  const options = await savedOptions(projectId)
  return (url) => connectOptionsFor(url, options)
}

/** `createProjectFetch` with a project's saved settings. */
export async function projectFetchFor(projectId: string | undefined): Promise<ProjectFetch> {
  return createProjectFetch(await savedOptions(projectId))
}

/**
 * `inspectTls` with the project's certificates for the inspected host: a
 * server issued by an imported CA is trusted, one that requires a client
 * certificate can be inspected, through the proxy when there is one. "SSL certificate verification" does not count
 * here: the inspection reports what the certificate is.
 */
export function projectInspectTls(
  projectId: string | undefined,
): (opts: TlsInspectOptions) => Promise<TlsInspectResult> {
  return async (opts) => {
    const host = opts.host.includes(':') ? `[${opts.host}]` : opts.host
    const url = `https://${host}:${opts.port ?? 443}`
    const { certificates } = loadCertificatesFor(projectId, url)
    const proxy = resolveConnectionProxy(await loadSavedProxy(projectId), url)
    const tunnel = proxy ? new ProxyTunnel(proxy) : undefined
    return inspectTls({
      ...opts,
      ...certificates,
      ...(tunnel ? { openStream: (to, port) => tunnel.openStream(to, port) } : {}),
    })
  }
}
