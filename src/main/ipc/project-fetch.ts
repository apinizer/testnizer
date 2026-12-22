/**
 * What Project settings → Certificates and the app Settings say about TLS, for
 * the connections that do not go through HTTP Send: MCP (issue #374), AI Chat's
 * provider calls and SSE. "SSL certificate verification" (project → app → on),
 * the project's CA and client certificates, and its TLS version / cipher limits,
 * resolved per host (`createTlsFetch`).
 */
import type tls from 'node:tls'
import { loadAppNetworkDefaults, loadProjectSettings } from '../lib/project-settings'
import { createTlsFetch, type TlsFetch, type TlsFor } from '../lib/tls-fetch'
import { isLegacyTlsVersion, resolveTlsPayload, type TlsOptions } from '../lib/tls-presets'
import { resolveSslVerification } from '../../shared/request-settings'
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

/** A `fetch` with these settings. */
export function createProjectFetch(options: ProjectFetchOptions): ProjectFetch {
  return createTlsFetch((url) => connectOptionsFor(url, options))
}

/** The TLS options of a project's connections, from its saved settings. */
export async function projectTlsFor(projectId: string | undefined): Promise<TlsFor> {
  const [project, app] = await Promise.all([
    projectId ? loadProjectSettings(projectId) : undefined,
    loadAppNetworkDefaults(),
  ])
  const options: ProjectFetchOptions = {
    projectId,
    sslVerification: resolveSslVerification(null, project?.sslVerification, app.sslVerification),
    tls: resolveTlsPayload(project?.tls),
  }
  return (url) => connectOptionsFor(url, options)
}

/** `createTlsFetch` with a project's saved settings. */
export async function projectFetchFor(projectId: string | undefined): Promise<ProjectFetch> {
  return createTlsFetch(await projectTlsFor(projectId))
}

/**
 * `inspectTls` with the project's certificates for the inspected host: a
 * server issued by an imported CA is trusted, one that requires a client
 * certificate can be inspected. "SSL certificate verification" does not count
 * here: the inspection reports what the certificate is.
 */
export function projectInspectTls(
  projectId: string | undefined,
): (opts: TlsInspectOptions) => Promise<TlsInspectResult> {
  return (opts) => {
    const host = opts.host.includes(':') ? `[${opts.host}]` : opts.host
    const { certificates } = loadCertificatesFor(projectId, `https://${host}`)
    return inspectTls({ ...opts, ...certificates })
  }
}
