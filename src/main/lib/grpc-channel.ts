import * as grpc from '@grpc/grpc-js'
import { createSecureContext, type SecureContextOptions } from 'node:tls'
import { describeGrpcStatus, toConnectionError } from './error-classifier'
import type { ResolvedProxy } from './proxy-tunnel'

/** How a gRPC call reaches its server, besides the address. */
export interface GrpcNetwork {
  useTls?: boolean
  /** The project's certificates for the server's host. */
  certificates?: SecureContextOptions
  /** `null` = go out directly; absent = grpc-js's own rule, the `*_proxy` environment. */
  proxy?: ResolvedProxy | null
}

function credentialsFor({ useTls, certificates }: GrpcNetwork): grpc.ChannelCredentials {
  if (!useTls) return grpc.credentials.createInsecure()
  if (!certificates || Object.keys(certificates).length === 0) return grpc.credentials.createSsl()
  // `createSsl` takes no PFX and no key passphrase.
  return grpc.credentials.createFromSecureContext(createSecureContext(certificates))
}

/**
 * The constructor arguments of a grpc-js client. A proxy is what grpc-js itself
 * makes of `https_proxy` (`http_proxy.js`, `mapProxyName`): the channel dials the
 * proxy and asks it for a tunnel to the server.
 */
export function grpcChannel(
  address: string,
  network: GrpcNetwork,
): [string, grpc.ChannelCredentials, grpc.ChannelOptions] {
  const credentials = credentialsFor(network)
  const { proxy } = network
  if (proxy === undefined) return [address, credentials, {}]
  const direct = { 'grpc.enable_http_proxy': 0 }
  if (proxy === null || /^unix(-abstract)?:/i.test(address)) return [address, credentials, direct]
  const { hostname, port } = new URL(proxy.origin)
  const server = address.replace(/^dns:(\/\/[^/]*\/)?/i, '')
  return [
    `dns:${hostname}:${port || '80'}`,
    credentials,
    {
      ...direct,
      'grpc.default_authority': server,
      'grpc.http_connect_target': `dns:${server}`,
      ...(proxy.auth
        ? { 'grpc.http_connect_creds': `${proxy.auth.username}:${proxy.auth.password}` }
        : {}),
    },
  ]
}

/**
 * The text of a failed call. grpc-js drops the reason when the proxy refuses the
 * tunnel or cannot be reached and reports "Last error: undefined".
 */
export function describeGrpcFailure(err: grpc.ServiceError, { proxy }: GrpcNetwork): string {
  const details = err.details ?? err.message
  if (!proxy || !/Last error: undefined/.test(details)) {
    return describeGrpcStatus(err.code, details).message
  }
  const failure = toConnectionError(new Error('It did not open a tunnel to the server'), {
    url: proxy.origin,
    viaProxy: true,
  })
  return describeGrpcStatus(err.code, failure.message).message
}
