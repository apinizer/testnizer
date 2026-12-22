import type tls from 'node:tls'
import type { Dispatcher } from 'undici'

/** TLS options that differ from the defaults for `url`'s host; `null` = none. */
export type TlsFor = (url: URL) => tls.ConnectionOptions | null

export type TlsFetch = (url: string | URL, init?: RequestInit) => Promise<Response>

/** Loaded only when a host needs it. */
function loadUndici(): typeof import('undici') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('undici') as typeof import('undici')
}

/**
 * Sends each request through the dispatcher `create` makes for its host. `fetch`
 * follows a redirect with the dispatcher it was given, so this is what keeps the
 * client certificate of one host from the host it redirects to.
 */
export function createHostDispatcher(create: (url: URL) => Dispatcher): Dispatcher {
  const hosts = new Map<string, Dispatcher>()
  const forHost = (url: URL): Dispatcher => {
    const key = `${url.protocol}//${url.hostname}`
    const dispatcher = hosts.get(key) ?? create(url)
    hosts.set(key, dispatcher)
    return dispatcher
  }
  class HostDispatcher extends loadUndici().Dispatcher {
    override dispatch(
      options: Dispatcher.DispatchOptions,
      handler: Dispatcher.DispatchHandler,
    ): boolean {
      return forHost(new URL(String(options.origin))).dispatch(options, handler)
    }
    override async destroy(): Promise<void> {
      await Promise.all([...hosts.values()].map((d) => d.destroy()))
    }
  }
  return new HostDispatcher()
}

/**
 * A `fetch` with TLS options per HOST, redirect hops included. A first host with
 * none (and every http:// URL) goes through the global `fetch`.
 *
 * undici's own `fetch` with its own dispatcher: see `openFetchTunnel`
 * (`proxy-tunnel.ts`) for why the global `fetch` cannot take one.
 */
export function createTlsFetch(tlsFor: TlsFor): TlsFetch {
  const known = new Map<string, tls.ConnectionOptions | null>()
  const optionsFor = (url: URL): tls.ConnectionOptions | null => {
    if (url.protocol !== 'https:') return null
    let options = known.get(url.hostname)
    if (options === undefined) {
      options = tlsFor(url)
      known.set(url.hostname, options)
    }
    return options
  }
  let dispatcher: Dispatcher | undefined
  return async (input, init) => {
    const url = new URL(String(input))
    if (!optionsFor(url)) return fetch(input, init)
    const undici = loadUndici()
    dispatcher ??= createHostDispatcher((host) => {
      const connect = optionsFor(host)
      return new undici.Agent(connect ? { connect } : {})
    })
    const res = await undici.fetch(url, { ...init, dispatcher } as never)
    return res as unknown as Response
  }
}
