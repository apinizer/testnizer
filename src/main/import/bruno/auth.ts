/**
 * Bruno auth → Testnizer `AuthConfig` (issue #355).
 *
 * Bruno writes `auth: { mode, <mode>: {...} }` (filestore keeps every mode's
 * block, only `mode` is in use). Modes with a Testnizer counterpart map onto
 * it, every field the counterpart cannot hold is NAMED in one report line;
 * modes without one (oauth1, Akamai EdgeGrid, the X-WSSE header — Testnizer's
 * WS-Security is the SOAP header, a different thing) import as "No auth" with
 * a line naming the request.
 *
 * `inherit` / no mode → null: the caller decides (`{type:'inherit'}` under a
 * carrier, as the Postman importer does). Every result passes
 * `normalizeAuthConfig` — the one reader rule for stored auth (issue #336).
 */
import { pushImportWarning } from '../import-warnings'
import { normalizeAuthConfig } from '../../../shared/auth-config'
import type { AuthConfigLike } from '../postman/auth'
import { rec, str, type Rec } from './shape'

const OAUTH2_GRANTS = new Set(['client_credentials', 'password', 'authorization_code', 'implicit'])

const AUTH_TYPE_NAMES: Readonly<Record<string, string>> = {
  oauth1: 'OAuth 1.0',
  wsse: 'WSSE',
  akamaiEdgegrid: 'Akamai EdgeGrid',
}

function mapOAuth2(o: Rec, label: string, warnings: string[]): AuthConfigLike {
  const grantRaw = str(o.grantType)
  const grantType = (OAUTH2_GRANTS.has(grantRaw) ? grantRaw : 'client_credentials') as
    | 'client_credentials'
    | 'password'
    | 'authorization_code'
    | 'implicit'
  const notCarried: string[] = []
  if (grantRaw && !OAUTH2_GRANTS.has(grantRaw)) notCarried.push(`grant type "${grantRaw}"`)
  if (str(o.tokenPlacement) && str(o.tokenPlacement) !== 'header') {
    notCarried.push(`token placement "${str(o.tokenPlacement)}"`)
  }
  const prefix = str(o.tokenHeaderPrefix).trim()
  if (prefix && prefix !== 'Bearer') notCarried.push(`token header prefix "${prefix}"`)
  if (str(o.refreshTokenUrl).trim()) notCarried.push('refresh token URL')
  if (o.pkce === true || (o.pkce && rec(o.pkce).enabled === true)) notCarried.push('PKCE')
  if (str(o.tokenSource) && str(o.tokenSource) !== 'access_token') {
    notCarried.push(`token source "${str(o.tokenSource)}"`)
  }
  if (Array.isArray(o.additionalParameters) && o.additionalParameters.length > 0) {
    notCarried.push('additional parameters')
  }
  if (notCarried.length > 0) {
    pushImportWarning(warnings, 'brunoAuthNotCarried', {
      name: label,
      type: 'OAuth 2.0',
      fields: notCarried.join(', '),
    })
  }
  if (grantType === 'authorization_code' || grantType === 'implicit') {
    pushImportWarning(warnings, 'brunoOauth2Browser', {
      name: label,
      grant: grantType === 'implicit' ? 'implicit' : 'authorization code',
    })
  }
  const out: Record<string, unknown> = {
    grantType,
    tokenUrl: str(o.accessTokenUrl),
    authUrl: str(o.authorizationUrl),
    clientId: str(o.clientId),
    clientSecret: str(o.clientSecret),
    scope: str(o.scope),
    token: '',
  }
  if (grantType === 'password') {
    out.username = str(o.username)
    out.password = str(o.password)
  }
  // Bruno: `basic_auth_header` | `body` (where the client id + secret go).
  out.clientAuth = str(o.credentialsPlacement) === 'basic_auth_header' ? 'header' : 'body'
  return { type: 'oauth2', oauth2: out }
}

/**
 * Map one Bruno auth block. `label` names the request / folder in the report.
 * Returns null for `inherit` and for a block without a mode (a `.bru` folder
 * that has no auth section).
 */
export function mapBrunoAuth(
  auth: unknown,
  label: string,
  warnings: string[],
): AuthConfigLike | null {
  const a = rec(auth)
  const mode = str(a.mode)
  if (!mode || mode === 'inherit') return null
  const block = rec(a[mode])
  let mapped: AuthConfigLike
  switch (mode) {
    case 'none':
      mapped = { type: 'none' }
      break
    case 'basic':
      mapped = {
        type: 'basic',
        basic: { username: str(block.username), password: str(block.password) },
      }
      break
    case 'bearer':
      mapped = { type: 'bearer', bearer: { token: str(block.token), prefix: 'Bearer' } }
      break
    case 'digest':
      mapped = {
        type: 'digest',
        digest: { username: str(block.username), password: str(block.password) },
      }
      break
    case 'ntlm':
      mapped = {
        type: 'ntlm',
        ntlm: {
          username: str(block.username),
          password: str(block.password),
          domain: str(block.domain),
          workstation: '',
        },
      }
      break
    case 'apikey':
      mapped = {
        type: 'api-key',
        apiKey: {
          key: str(block.key),
          value: str(block.value),
          in: str(block.placement) === 'queryparams' ? 'query' : 'header',
        },
      }
      break
    case 'awsv4': {
      const notCarried: string[] = []
      if (str(block.sessionToken)) notCarried.push('session token')
      if (str(block.profileName)) notCarried.push('profile name')
      if (notCarried.length > 0) {
        pushImportWarning(warnings, 'brunoAuthNotCarried', {
          name: label,
          type: 'AWS Signature',
          fields: notCarried.join(', '),
        })
      }
      mapped = {
        type: 'aws-signature',
        awsSignature: {
          accessKey: str(block.accessKeyId),
          secretKey: str(block.secretAccessKey),
          region: str(block.region),
          service: str(block.service),
        },
      }
      break
    }
    case 'oauth2':
      mapped = mapOAuth2(block, label, warnings)
      break
    default:
      pushImportWarning(warnings, 'brunoAuthUnsupported', {
        name: label,
        type: AUTH_TYPE_NAMES[mode] ?? mode,
      })
      mapped = { type: 'none' }
  }
  return normalizeAuthConfig(mapped)
}

/**
 * Auth as HTTP headers / query, for a GraphQL row (the GraphQL editor has no
 * Auth tab, Send and Run send its headers only). Basic, Bearer and API key
 * become what they put on the wire; anything else returns null.
 */
export function authAsHeaders(auth: AuthConfigLike): {
  headers: Array<{ key: string; value: string }>
  query: Array<{ key: string; value: string }>
} | null {
  if (auth.type === 'bearer') {
    const b = rec(auth.bearer)
    return { headers: [{ key: 'Authorization', value: `Bearer ${str(b.token)}` }], query: [] }
  }
  if (auth.type === 'basic') {
    const b = rec(auth.basic)
    const user = str(b.username)
    const pass = str(b.password)
    // A `{{placeholder}}` cannot be base64-encoded ahead of time (codegen rule).
    if (`${user}${pass}`.includes('{{')) return null
    const token = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')
    return { headers: [{ key: 'Authorization', value: `Basic ${token}` }], query: [] }
  }
  if (auth.type === 'api-key') {
    const k = rec(auth.apiKey)
    const row = { key: str(k.key), value: str(k.value) }
    if (!row.key) return null
    return k.in === 'query' ? { headers: [], query: [row] } : { headers: [row], query: [] }
  }
  return null
}
