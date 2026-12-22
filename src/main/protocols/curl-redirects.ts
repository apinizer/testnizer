/**
 * Redirects of the curl sidecar, one curl per hop. `curl -L` offers `--cert` to
 * every host it is sent to, so a project with client certificates follows them
 * here instead, each hop with the certificate configured for its host.
 */
import { findHeaderKey } from '../../shared/http-auto-headers'
import { originOf, withFinalHopCookie, type HttpRequestOptions } from './http.engine'
import type { CurlApiResponse } from './curl-shim'

/** What `curl -L` was given (`--max-redirs`). */
const MAX_REDIRECTS = 5

const without = (
  headers: HttpRequestOptions['headers'],
  drop: (name: string) => boolean,
): HttpRequestOptions['headers'] => headers?.filter((h) => !drop(h.key.toLowerCase()))

/** The request a redirect asks for, by the rules the axios path follows (RFC 9110 §15.4). */
export function redirectedRequest(
  options: HttpRequestOptions,
  status: number,
  next: string,
): HttpRequestOptions {
  // The first URL's own query, API key included, is not part of the Location.
  const auth =
    options.auth?.type === 'api-key' && options.auth.apiKey?.in !== 'header'
      ? undefined
      : options.auth
  let hop: HttpRequestOptions = { ...options, url: next, params: undefined, auth }
  const method = options.method.toUpperCase()
  const toGet =
    ((status === 301 || status === 302) && method === 'POST') ||
    (status === 303 && method !== 'GET' && method !== 'HEAD')
  if (toGet) {
    hop = {
      ...hop,
      method: 'GET',
      body: undefined,
      headers: without(hop.headers, (name) => name.startsWith('content-')),
    }
  }
  if (originOf(next) !== originOf(options.url)) {
    // Dropped for good: a later hop back to the first host was the other host's choice.
    hop = {
      ...hop,
      auth: auth?.type === 'api-key' ? auth : undefined,
      headers: without(hop.headers, (name) =>
        ['authorization', 'cookie', 'proxy-authorization', 'host'].includes(name),
      ),
    }
  }
  return hop
}

export async function followRedirects(
  options: HttpRequestOptions,
  send: (options: HttpRequestOptions) => Promise<CurlApiResponse>,
): Promise<CurlApiResponse> {
  const started = performance.now()
  const sentCookies: string[] = []
  let first: CurlApiResponse | undefined
  let hop = options

  for (let followed = 0; ; followed += 1) {
    const elapsed = performance.now() - started
    const res = await send({
      ...hop,
      followRedirects: false,
      ...(options.timeout ? { timeout: Math.max(1, options.timeout - elapsed) } : {}),
    })
    first ??= res
    sentCookies.push(...(res.sentCookies ?? []))

    // The record names the request as configured, with the last hop's Cookie.
    const answer = (last: CurlApiResponse): CurlApiResponse => {
      const sent = last.actualRequest?.headers ?? {}
      const cookieKey = findHeaderKey(sent, 'Cookie')
      return {
        ...last,
        timing: { ...last.timing, total: Math.round(performance.now() - started) },
        ...(first?.actualRequest
          ? {
              actualRequest: {
                ...first.actualRequest,
                headers: withFinalHopCookie(
                  first.actualRequest.headers,
                  cookieKey ? sent[cookieKey] : '',
                ),
              },
            }
          : {}),
        ...(sentCookies.length > 0 ? { sentCookies: [...new Set(sentCookies)] } : {}),
      }
    }

    const status = res.status ?? 0
    const locationKey = findHeaderKey(res.headers ?? {}, 'Location')
    const location = locationKey ? res.headers?.[locationKey] : undefined
    if (res.error || ![301, 302, 303, 307, 308].includes(status) || !location) return answer(res)

    const failed = (error: string): CurlApiResponse =>
      answer({ ...res, status: undefined, statusText: undefined, body: undefined, error })
    if (followed === MAX_REDIRECTS) return failed('Maximum number of redirects exceeded')
    if (!URL.canParse(location, hop.url)) return failed(`Invalid redirect address: ${location}`)
    const next = new URL(location, hop.url)
    if (next.protocol !== 'https:' && next.protocol !== 'http:') {
      return failed(`Unsupported redirect protocol: ${next.protocol}`)
    }
    const { certificates, error } = options.certificatesFor?.(next.href) ?? {}
    if (error) return failed(error)
    hop = { ...redirectedRequest(hop, status, next.href), certificates }
  }
}
