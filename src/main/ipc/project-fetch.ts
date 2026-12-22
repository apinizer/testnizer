/**
 * The `fetch` of MCP connections (issue #374): what Project settings →
 * Certificates and the app Settings say about TLS, applied to every https
 * request: "SSL certificate verification" (project → app → on), the project's
 * CA and client certificates, and its TLS version / cipher limits.
 *
 *  - Resolved per HOST, not per connection: a redirect hop or an OAuth
 *    authorization server elsewhere gets its own certificates, never the client
 *    certificate configured for the MCP server.
 *  - A host with nothing configured (and every http:// URL) goes through the
 *    global `fetch`, exactly as before.
 *  - The project's CAs are ADDED to the built-in roots. Node's `ca` option alone
 *    replaces them, which would cut a project with an internal CA off from every
 *    public MCP server.
 *
 * undici's own `fetch` with its own `Agent`: see `openFetchTunnel`
 * (`lib/proxy-tunnel.ts`) for why the global `fetch` cannot take the dispatcher.
 */
import tls from 'node:tls'
import type { Agent } from 'undici'
import { loadAppNetworkDefaults, loadProjectSettings } from '../lib/project-settings'
import { isLegacyTlsVersion, resolveTlsPayload, type TlsOptions } from '../lib/tls-presets'
import { resolveSslVerification } from '../../shared/request-settings'
import { certificateTlsMaterial, loadCertificatesFor } from './request.handler'

export type ProjectFetch = (url: string | URL, init?: RequestInit) => Promise<Response>

export interface ProjectFetchOptions {
  projectId?: string
  /** Already resolved (`resolveSslVerification`). */
  sslVerification: boolean
  /** Already resolved (`resolveTlsPayload`). */
  tls?: TlsOptions
}

/** Loaded only when a host needs it. */
function loadUndici(): typeof import('undici') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('undici') as typeof import('undici')
}

/** TLS options that differ from the defaults for `url`'s host; `null` = none. */
function connectOptionsFor(url: URL, options: ProjectFetchOptions): tls.ConnectionOptions | null {
  const { certificates, error } = loadCertificatesFor(options.projectId, url.href)
  // A configured client certificate that cannot be read stops the request, as in HTTP Send.
  if (error) throw new Error(error)
  const material = certificates ? certificateTlsMaterial(certificates) : {}
  // TLS 1.0 / 1.1 cannot be negotiated here (HTTP Send routes them through curl).
  const { minVersion, maxVersion, ciphers } = options.tls ?? {}
  const connect: tls.ConnectionOptions = {
    ...material,
    ...(material.ca ? { ca: [...tls.rootCertificates, ...material.ca] } : {}),
    ...(minVersion && !isLegacyTlsVersion(minVersion) ? { minVersion } : {}),
    ...(maxVersion && !isLegacyTlsVersion(maxVersion) ? { maxVersion } : {}),
    ...(ciphers ? { ciphers } : {}),
    ...(options.sslVerification ? {} : { rejectUnauthorized: false }),
  }
  return Object.keys(connect).length > 0 ? connect : null
}

/** A `fetch` with these settings. Certificates are read once per host. */
export function createProjectFetch(options: ProjectFetchOptions): ProjectFetch {
  const agents = new Map<string, Agent | null>()
  return async (input, init) => {
    const url = new URL(String(input))
    if (url.protocol !== 'https:') return fetch(input, init)
    let agent = agents.get(url.hostname)
    if (agent === undefined) {
      const connect = connectOptionsFor(url, options)
      agent = connect ? new (loadUndici().Agent)({ connect }) : null
      agents.set(url.hostname, agent)
    }
    if (!agent) return fetch(input, init)
    const res = await loadUndici().fetch(url, { ...init, dispatcher: agent } as never)
    return res as unknown as Response
  }
}

/** The `fetch` for a project's MCP connection, from its saved settings. */
export async function projectFetchFor(projectId: string | undefined): Promise<ProjectFetch> {
  const [project, app] = await Promise.all([
    projectId ? loadProjectSettings(projectId) : undefined,
    loadAppNetworkDefaults(),
  ])
  return createProjectFetch({
    projectId,
    sslVerification: resolveSslVerification(null, project?.sslVerification, app.sslVerification),
    tls: resolveTlsPayload(project?.tls),
  })
}
