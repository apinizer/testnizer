import tls from 'tls'

/**
 * The trust store for a connection that also trusts `caCerts`.
 *
 * Node's `ca` option (and curl's `--cacert`) REPLACES the default store: with
 * only the project's CA in it, every publicly trusted server is refused. The
 * default store is Node's bundled roots plus `NODE_EXTRA_CA_CERTS`.
 */
export function withDefaultRoots(caCerts: Buffer[]): Buffer[] {
  return [...tls.getCACertificates('default').map((pem) => Buffer.from(pem)), ...caCerts]
}
