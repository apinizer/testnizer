/**
 * One Bruno request → one Testnizer endpoint row (issue #355). HTTP requests
 * keep their editor shape (params, path variables, headers, body, auth,
 * scripts, Tests-tab rows, request settings); GraphQL requests become a
 * GraphQL row (the Postman v3 importer's shape, `postman/v3/native.ts`).
 * Every value that cannot be carried is one report line.
 */
import { pushImportWarning } from '../import-warnings'
import { extractPath, genKvId } from '../postman/normalize'
import type { AuthConfigLike } from '../postman/auth'
import { encodeFollowRedirects, type RequestSettings } from '../../../shared/request-settings'
import { authAsHeaders, mapBrunoAuth } from './auth'
import { mapBrunoBody, type BrunoUiBody } from './body'
import { mapBrunoAssertions } from './assertions'
import { composeScripts, scriptFindings, scriptText } from './scripts'
import { arr, isRec, listOf, numberOr, rec, rows, str, valueText, type Rec } from './shape'

export interface Kv {
  id: string
  key: string
  value: string
  enabled: boolean
}

/** What a request inherits from the folders and the collection above it. */
export interface RequestContext {
  path: string[]
  /** Enabled collection + folder headers, nearest last (copied onto each request). */
  headers: Array<{ key: string; value: string }>
  /** An ancestor folder row / the import folder / the project carries auth → `inherit`. */
  inheritCarrier: boolean
  /** The auth to copy onto a request when nothing carries it. */
  bakedAuth: AuthConfigLike | null
  /** The auth Bruno would use for an `inherit` request (GraphQL rows need it as headers). */
  effectiveAuth: AuthConfigLike | null
  /** Settings of the folders and collection above, nearest first. */
  settings: Rec[]
}

export interface MappedRow {
  name: string
  description: string | null
  protocol: 'http' | 'graphql'
  method: string
  path: string
  schema: Record<string, unknown>
  /** For the summary report (GraphQL auth carried as headers). */
  graphqlAuthAsHeader: boolean
}

const SKIPPED_KIND: Readonly<Record<string, string>> = {
  'grpc-request': 'gRPC',
  'ws-request': 'WebSocket',
}

export function skippedKind(type: string): string {
  return SKIPPED_KIND[type] ?? (type.replace(/-request$/, '') || 'unknown')
}

/** Request headers + the inherited ones (unless the request sets the same name) + the body's. */
function mergedHeaders(
  own: unknown,
  ctx: RequestContext,
  implied: Array<{ key: string; value: string }>,
): Kv[] {
  const ownRows: Kv[] = rows(own).map((h) => ({
    id: genKvId(),
    key: h.name,
    value: valueText(h.value),
    enabled: h.enabled,
  }))
  const set = new Set(ownRows.filter((h) => h.enabled).map((h) => h.key.toLowerCase()))
  const inherited: Kv[] = []
  // Nearest definition wins (Bruno's merge: collection, then folder, then request).
  for (let i = ctx.headers.length - 1; i >= 0; i--) {
    const h = ctx.headers[i]
    if (set.has(h.key.toLowerCase())) continue
    set.add(h.key.toLowerCase())
    inherited.unshift({ id: genKvId(), key: h.key, value: h.value, enabled: true })
  }
  const extra: Kv[] = []
  for (const h of implied) {
    if (set.has(h.key.toLowerCase())) continue
    set.add(h.key.toLowerCase())
    extra.push({ id: genKvId(), key: h.key, value: h.value, enabled: true })
  }
  return [...inherited, ...ownRows, ...extra]
}

const isInherit = (v: unknown): boolean => v === undefined || v === null || v === 'inherit'

/** One setting: the request's own, else the nearest folder's, else the collection's. */
function resolveSetting(own: Rec, ctx: RequestContext, key: string): unknown {
  if (!isInherit(own[key])) return own[key]
  for (const level of ctx.settings) if (!isInherit(level[key])) return level[key]
  return undefined
}

/**
 * `forwardAuthorizationHeader` (Bruno 3, written `true` on every request)
 * has no Testnizer setting; it only matters on a redirect to another host,
 * so it is not reported.
 */
const KNOWN_SETTINGS = new Set([
  'encodeUrl',
  'timeout',
  'followRedirects',
  'maxRedirects',
  'forwardAuthorizationHeader',
])

/** A character URL encoding would change (outside `{{…}}`). */
const NEEDS_ENCODING = /[^A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]/

/**
 * Bruno `settings` → Testnizer request settings. Only a choice that differs
 * from what Testnizer does anyway is written: a timeout above 0 (Bruno writes
 * 0 on every new request), redirects switched off, a redirect cap other than
 * 5 (both apps' default).
 */
function mapSettings(
  item: Rec,
  url: string,
  ctx: RequestContext,
  label: string,
  warnings: string[],
): RequestSettings {
  const own = rec(item.settings)
  const out: RequestSettings = {}
  const timeout = numberOr(resolveSetting(own, ctx, 'timeout'))
  if (timeout !== undefined && timeout > 0) out.timeout = Math.round(timeout)
  if (resolveSetting(own, ctx, 'followRedirects') === false) {
    Object.assign(out, encodeFollowRedirects(false))
  }
  const max = numberOr(resolveSetting(own, ctx, 'maxRedirects'))
  if (max !== undefined && max >= 0 && Math.floor(max) !== 5) out.maxRedirects = Math.floor(max)

  const notCarried: string[] = []
  if (
    resolveSetting(own, ctx, 'encodeUrl') === false &&
    NEEDS_ENCODING.test(url.replace(/\{\{[^}]*\}\}/g, ''))
  ) {
    notCarried.push('URL encoding off')
  }
  for (const [k, v] of Object.entries(own)) {
    if (
      KNOWN_SETTINGS.has(k) ||
      v === null ||
      v === undefined ||
      v === false ||
      v === '' ||
      v === 'inherit'
    ) {
      continue
    }
    notCarried.push(k)
  }
  if (notCarried.length > 0) {
    pushImportWarning(warnings, 'brunoSettingsNotCarried', {
      name: label,
      settings: listOf(notCarried),
    })
  }
  return out
}

/** Query rows and `:name` path variables (Bruno keeps both in `params`, by `type`). */
function paramRows(params: unknown): {
  query: Kv[]
  pathVariables: Array<{ id: string; key: string; value: string }>
} {
  const query: Kv[] = []
  const pathVariables: Array<{ id: string; key: string; value: string }> = []
  for (const p of rows(params)) {
    if (p.raw.type === 'path') {
      pathVariables.push({ id: genKvId(), key: p.name, value: valueText(p.value) })
    } else {
      query.push({ id: genKvId(), key: p.name, value: valueText(p.value), enabled: p.enabled })
    }
  }
  return { query, pathVariables }
}

/** Report what a script uses that Testnizer cannot give it. */
export function reportScriptFindings(code: string, label: string, warnings: string[]): void {
  const f = scriptFindings(code)
  if (f.unsupported.length > 0) {
    pushImportWarning(warnings, 'brunoScriptApi', { name: label, calls: listOf(f.unsupported) })
  }
  if (f.localModules.length > 0) {
    pushImportWarning(warnings, 'brunoLocalRequire', {
      name: label,
      modules: listOf(f.localModules),
    })
  }
}

/** Report lines for a block of pre / post variables written into a script. */
export function reportVars(label: string, pre: string[], post: string[], warnings: string[]): void {
  if (pre.length > 0)
    pushImportWarning(warnings, 'brunoPreVars', { name: label, names: listOf(pre) })
  if (post.length > 0)
    pushImportWarning(warnings, 'brunoPostVars', { name: label, names: listOf(post) })
}

/** Script / test / assertion fields shared by both row kinds. */
function scriptFields(request: Rec, label: string, warnings: string[]): Record<string, unknown> {
  const assertions = mapBrunoAssertions(request.assertions)
  if (assertions.scripted > 0) {
    pushImportWarning(warnings, 'brunoAssertionsScript', {
      name: label,
      count: String(assertions.scripted),
    })
  }
  const scripts = composeScripts(request, assertions.script)
  reportVars(label, scripts.preVarNames, scripts.postVarNames, warnings)
  reportScriptFindings(scriptText(request), label, warnings)
  return {
    ...(scripts.preScript ? { preScript: scripts.preScript } : {}),
    ...(scripts.postScript ? { postScript: scripts.postScript } : {}),
    ...(assertions.rows.length > 0 ? { assertions: assertions.rows } : {}),
  }
}

function docsOf(request: Rec): string | null {
  const docs = str(request.docs).trim()
  return docs ? str(request.docs) : null
}

export function mapHttpRequest(
  item: Rec,
  ctx: RequestContext,
  label: string,
  warnings: string[],
): MappedRow {
  const request = rec(item.request)
  const url = str(request.url)
  const method = (str(request.method) || 'GET').toUpperCase()
  const { query, pathVariables } = paramRows(request.params)
  const mappedBody = mapBrunoBody(request.body, label, warnings)
  const body: BrunoUiBody = mappedBody.body
  const own = mapBrunoAuth(request.auth, label, warnings)
  const auth = own ?? (ctx.inheritCarrier ? { type: 'inherit' } : ctx.bakedAuth)
  const schema: Record<string, unknown> = {
    url,
    method,
    params: query,
    headers: mergedHeaders(request.headers, ctx, mappedBody.impliedHeaders),
    body,
    ...(auth ? { auth } : {}),
    ...scriptFields(request, label, warnings),
    ...mapSettings(item, url, ctx, label, warnings),
    ...(pathVariables.length > 0 ? { pathVariables } : {}),
  }
  return {
    name: str(item.name) || `${method} ${extractPath(url)}`,
    description: docsOf(request),
    protocol: 'http',
    method,
    path: extractPath(url) || '/',
    schema,
    graphqlAuthAsHeader: false,
  }
}

function appendQuery(url: string, extra: Array<{ key: string; value: string }>): string {
  if (extra.length === 0) return url
  const q = extra.map((e) => `${encodeURIComponent(e.key)}=${e.value}`).join('&')
  return `${url}${url.includes('?') ? '&' : '?'}${q}`
}

export function mapGraphqlRequest(
  item: Rec,
  ctx: RequestContext,
  label: string,
  warnings: string[],
): MappedRow {
  const request = rec(item.request)
  let url = str(request.url)
  const method = (str(request.method) || 'POST').toUpperCase()
  if (method !== 'POST') pushImportWarning(warnings, 'brunoGraphqlMethod', { name: label, method })
  const graphql = rec(rec(request.body).graphql)
  const query = str(graphql.query)
  const variables = str(graphql.variables).trim() ? str(graphql.variables) : '{}'

  // The GraphQL editor has no Auth tab: Send and Run send its headers only.
  const auth = mapBrunoAuth(request.auth, label, warnings) ?? ctx.effectiveAuth
  const authHeaders: Array<{ key: string; value: string }> = []
  let graphqlAuthAsHeader = false
  if (auth && auth.type !== 'none') {
    const wire = authAsHeaders(auth)
    if (wire) {
      authHeaders.push(...wire.headers)
      url = appendQuery(url, wire.query)
      graphqlAuthAsHeader = true
    } else {
      pushImportWarning(warnings, 'brunoGraphqlAuth', { name: label, type: auth.type })
    }
  }
  const headers = mergedHeaders(request.headers, ctx, [])
  const authKeys = new Set(headers.filter((h) => h.enabled).map((h) => h.key.toLowerCase()))
  for (const h of authHeaders) {
    if (authKeys.has(h.key.toLowerCase())) continue
    headers.push({ id: genKvId(), key: h.key, value: h.value, enabled: true })
  }
  const { query: queryRows } = paramRows(request.params)
  if (queryRows.length > 0 && !url.includes('?')) {
    url = appendQuery(
      url,
      queryRows.filter((q) => q.enabled).map((q) => ({ key: q.key, value: q.value })),
    )
  }
  const schema: Record<string, unknown> = {
    url,
    method: 'POST',
    params: [],
    headers,
    body: { type: 'graphql', content: query },
    ...scriptFields(request, label, warnings),
    ...mapSettings(item, url, ctx, label, warnings),
    metadata: { graphql: { url, query, variables, headers } },
  }
  return {
    name: str(item.name) || 'GraphQL request',
    description: docsOf(request),
    protocol: 'graphql',
    method: 'POST',
    path: extractPath(url) || '/',
    schema,
    graphqlAuthAsHeader,
  }
}

/** Saved examples and tags of a request (report only). */
export function examplesAndTags(item: Rec): { examples: number; tags: string[] } {
  return {
    examples: arr(item.examples).filter(isRec).length,
    tags: arr(item.tags).filter((t): t is string => typeof t === 'string' && t.trim() !== ''),
  }
}
