// src/main/ipc/runner.handler.ts
// Testnizer — Collection Runner IPC Handler

import { ipcMain, BrowserWindow } from 'electron'
import { statSync } from 'fs'
import { isAbsolute } from 'path'
import {
  binaryBodySummary,
  executeHttpRequest,
  HttpRequestOptions,
  stripUrlCredentials,
} from '../protocols/http.engine'
// THE single cert-attach function — shared with the Send path (`request:send`).
// Importing it (rather than copying the logic) is what keeps Send≡Run parity
// structural: one host-match, one keystore branch, one fail-loud message.
import { loadCertificatesFor } from './request.handler'
// The Console panel is fed from the HANDLER layer, not the engine — Send logs
// in `request.handler`, every protocol logs in its own handler. The runner
// called the engine directly and logged nowhere, so a folder/suite run was
// invisible in the Console even though the requests demonstrably went out
// (issue #79).
import { logRequestResponse, logEvent } from '../lib/console-logger'
import * as endpointRepo from '../db/endpoint.repo'
import * as tsiRepo from '../db/test-suite-item.repo'
import * as historyRepo from '../db/history.repo'
import * as envRepo from '../db/environment.repo'
import { getDb } from '../db/database'
import { buildFolderChain, buildSuiteFolderChain } from '../lib/folder-chain'
import {
  applyPathVariables,
  readPathVariables,
  readPathVariablesJson,
} from '../../shared/path-variables'
import { isRunnableInProject } from '../lib/ownership'
import { resolveVariables } from '../lib/variable-resolver'
import { loadEnvVarScopes } from '../lib/env-vars'
import { mergeVariableLayers } from '../../shared/variable-layers'
import { evaluateJsonPath } from '../lib/json-path'
import {
  loadAppDefaultTimeout,
  loadAppNetworkDefaults,
  loadProjectSettings,
} from '../lib/project-settings'
import {
  HTTP_ENGINE_DEFAULT_TIMEOUT_MS,
  readRequestSettings,
  readRequestSettingsJson,
  requestFollowRedirects,
  requestSslVerification,
  resolveFollowRedirects,
  resolveHttpTimeout,
  resolveMcpTimeout,
  resolveProxy,
  resolveSslVerification,
  withCriticalFlag,
  withProxyCredentials,
  type ProxySetting,
} from '../../shared/request-settings'
import { NotFoundError, ipcResult } from '../lib/ipc-helpers'
import { resolveTlsPayload } from '../lib/tls-presets'
import { decryptSecret } from '../lib/secure-storage'
import { soapTransportForRow, withSoapTransportHeaders } from '../../shared/soap-transport'
import { protocolMetadataOf } from '../../shared/protocol-metadata'
import { graphqlJson } from '../../shared/codegen/normalize'
import { isSavedSubscription, readSavedGraphql } from '../../shared/graphql-row'
import {
  projectAuthToAuthConfig,
  resolveEffectiveAuth,
  collectCascadeScripts,
  type AuthConfigLike,
} from '../lib/auth-inheritance'
import { buildScriptBindings } from '../../shared/script'
import { HeaderCollection, type HeaderEntry } from '../../shared/script/headers'
import {
  createPm,
  isSkipRequestSignal,
  recordStore,
  type PmEventName,
  type PmRunBacking,
} from '../../shared/script/pm'
import type { PmRequestBodyInput } from '../../shared/script/pm-request'
import type { NormalizedResponse, ScriptTestResult } from '../../shared/script'
import { endpointDidPass, countsTowardRunVerdict, isSkippedStep } from '../../shared/runner-verdict'
import { isRunnerHttpLike } from '../../shared/request-protocols'
import { summarizeRun } from '../../shared/runner-summary'
import type { RunPhase } from '../../shared/runner-verdict'
// Runner IPC shapes live in one place now — see src/shared/runner-types.ts for
// why (they had already drifted across main / preload / store).
import type {
  AssertionResult,
  EndpointRunResult,
  ResponseTiming,
  RunnerExecuteOptions,
  RunnerExportOptions,
  RunnerPhaseEvent,
  RunnerProgress,
  RunnerReport,
  RunStopMode,
  RunStopReason,
  ScriptConsoleLog,
} from '../../shared/runner-types'
import type { StoredProjectSettings } from '../lib/project-settings'
import { mcpCallOnce, type McpOneShotCall, type McpTransport } from '../protocols/mcp.engine'
import { createProjectFetch, type ProjectFetch } from './project-fetch'
import { isStdioServerTrusted, MCP_STDIO_UNTRUSTED_MESSAGE } from '../lib/mcp-stdio-trust'
import {
  isProjectScriptsBlocked,
  PROJECT_SCRIPTS_BLOCKED_MESSAGE,
} from '../lib/project-script-trust'
import { scriptHasCode } from '../../shared/script/has-code'
import { isCredentialHeaderName } from '../lib/credential-headers'
import { MASKED_VALUE } from '../db/saved-response.repo'
import {
  authSecretValues,
  cookieSecretValues,
  proxySecretValues,
  collectCredentialValues,
  maskBodyText,
  maskRunResult,
  scrubberFor,
  type SecretDb,
} from '../lib/sensitive-scrub'
import { applySoapWsSecurityToBody, wsSecuritySecretValues } from '../lib/soap-wsse'
import { isWsSecurityEnabled, resolveWsSecurityVariables } from '../../shared/soap-wsse'
import { cachedSecretInventory } from '../lib/secret-inventory-cache'
import { buildRunReport } from '../lib/run-report'
import { snapshotRunEnvironmentName, withRunEnvironmentNames } from '../lib/run-environment'
import { checkRunPlan, existingEnvironmentId, suiteOfRunIds } from '../lib/run-plan'
import { buildRunPlan } from '../../shared/run-plan'
import { mcpOutcomeToResponse, mcpScriptInfo, type McpScriptInfo } from '../../shared/mcp-response'
import {
  INLINE_MASK,
  MCP_HISTORY_METHOD,
  buildMcpConnect,
  mcpDisplayTarget,
  mcpHistoryRequest,
  mcpJsonRpc,
  readSavedMcpCall,
  resolveSavedMcpCall,
  type McpCallProblem,
  type McpConnectParams,
  type McpSavedCall,
  type ResolvedMcpCall,
  type McpSavedConnection,
} from '../../shared/mcp-call'

// ─── Types ───────────────────────────────────────────────────────

interface KeyValuePair {
  id: string
  key: string
  value: string
  description?: string
  enabled: boolean
}

interface RequestBody {
  type: string
  content?: string
  /** A saved GraphQL row until `resolveRequestOptions` turns it into its JSON body. */
  graphql?: { query: string; variables: string; operationName?: string }
  formData?: KeyValuePair[]
  urlEncoded?: KeyValuePair[]
  binaryPath?: string
}

interface AuthConfig {
  type: string
  basic?: { username: string; password: string }
  bearer?: { token: string; prefix?: string }
  apiKey?: { key: string; value: string; in: 'header' | 'query' }
  oauth2?: {
    token?: string
    grantType?: 'authorization_code' | 'client_credentials' | 'password' | 'implicit'
    tokenUrl?: string
    clientId?: string
    clientSecret?: string
    scope?: string
    username?: string
    password?: string
    clientAuth?: 'header' | 'body'
  }
  digest?: { username: string; password: string }
  ntlm?: { username: string; password: string; domain?: string; workstation?: string }
  hawk?: { authId: string; authKey: string; algorithm: 'sha1' | 'sha256' }
  awsSignature?: { accessKey: string; secretKey: string; region: string; service: string }
}

interface TestAssertion {
  id: string
  name: string
  type: string
  enabled: boolean
  expected?: string | number
  jsonPath?: string
  xPath?: string
  headerName?: string
  script?: string
  rangeMin?: number
  rangeMax?: number
}

// ─── State ───────────────────────────────────────────────────────

// Each in-flight run is tracked independently so that stopping one Runner
// tab doesn't abort runs started from a different tab, and an exception in
// `executeCollection` doesn't leave a permanent "already running" flag
// stuck (review findings BLOCKER + HIGH on runner concurrency).
interface RunState {
  shouldStop: boolean
  /**
   * Abandon cleanup as well — the escape hatch for a teardown that is itself
   * hanging (a cleanup endpoint that never answers), so the UI can never be
   * held hostage by teardown (issue #72).
   *
   * Set ONLY by an explicit `runner:stop({ skipTeardown: true })`, which the
   * renderer sends from the hard-stop button ("Stop now") — a separate control
   * from the safe Stop, in its own fixed position for the whole run.
   *
   * It used to be inferred instead: any second Stop set this whenever
   * `teardownStarted` happened to be true. That reads the user's INTENT off
   * the CLOCK. The first Stop cannot cancel the request already on the wire,
   * so nothing appears to happen and people click again — and whichever click
   * landed after teardown began silently killed the rest of the cleanup. The
   * result looked random: sometimes one teardown request ran, sometimes two,
   * sometimes the run-teardown script was the only casualty (reported 5 Aug as
   * "teardown tutarsız / kısmi çalışıyor", and rightly called flaky).
   */
  abortTeardown: boolean
  /**
   * The user asked for a HARD halt ("Stop now", issue #91) rather than the
   * graceful Stop that lets cleanup finish. Recorded separately from
   * `abortTeardown` — which it also sets — purely so the report can say which
   * of the two the user pressed: "you stopped the run immediately" and "you
   * abandoned cleanup that was already running" are different stories, and the
   * old single reason told the wrong one about half the time.
   */
  directStop: boolean
  /**
   * Aborts the request currently on the wire, if any. THIS is what made manual
   * Stop feel broken: `shouldStop` is only read between steps, so pressing Stop
   * during a 30-second request did nothing observable for 30 seconds and users
   * concluded the button was dead (issue #91). A graceful Stop still lets the
   * in-flight request finish — cancelling it would leave exactly the
   * half-written state teardown exists to clean up — but "Stop now" calls this.
   */
  cancelInFlight: (() => void) | null
  /** Flips when the teardown phase begins — drives the renderer's button label. */
  teardownStarted: boolean
  /**
   * Set only when an abort actually left cleanup work undone. The report's
   * "teardown was skipped" line is keyed on THIS, not on `abortTeardown`:
   * aborting after the last cleanup step had already finished skipped nothing,
   * and saying otherwise contradicted the very same screen, which listed the
   * teardown DELETE with a green 200 (also reported 5 Aug).
   */
  teardownSkipped: boolean
  /** Whose run: `runner:stop` addresses one by these, like the progress events. */
  runTabId?: string
  projectId: string
  /** Has no tab, so no tab's Stop can ever be meant for it. */
  scheduled: boolean
}
const activeRuns = new Map<string, RunState>()
let nextRunId = 1

// ─── Helpers ─────────────────────────────────────────────────────

function parseJsonSafe<T>(json: string | null, fallback: T): T {
  if (!json) return fallback
  try {
    return JSON.parse(json) as T
  } catch {
    return fallback
  }
}

/**
 * The general timeouts below a request's own (issue #185): the project's
 * `requestTimeout` and the app-wide `defaultTimeout`, loaded once per run.
 */
export interface InheritedTimeouts {
  project?: number
  app?: number
}

/**
 * The network settings below a request's own (issue #287), loaded once per
 * run — what Send reads from `project.<id>.settings` (Certificates / General /
 * Proxy panes) and the app Settings: SSL verification and redirects (project
 * → app tiers of the shared resolvers), the project's TLS protocol / cipher
 * choice and its (machine-local) proxy.
 */
export interface InheritedNetwork {
  sslVerification?: { project?: boolean; app?: boolean }
  followRedirects?: { project?: boolean; app?: boolean }
  tls?: HttpRequestOptions['tls']
  proxy?: HttpRequestOptions['proxy']
}

/**
 * The run's `InheritedNetwork` from the project settings (`loadProjectSettings`)
 * and the app Settings. The proxy is resolved by the shared rule Send uses
 * (`resolveProxy`, issue #254): the project's own proxy, else the app
 * Settings proxy. Both store the password encrypted (settings handler
 * `SENSITIVE_FIELDS`); Send gets it decrypted from `settings:get`, so it is
 * decrypted here too — never sent as ciphertext. The resolved proxy (with its
 * plaintext password) lives only in the returned object.
 */
export function inheritedNetworkFor(
  project: StoredProjectSettings | undefined,
  app: {
    sslVerification?: boolean
    followRedirects?: boolean
    proxy?: StoredProjectSettings['proxy']
  },
): InheritedNetwork {
  const proxy = resolveProxy(project?.proxy, app.proxy)
  return {
    sslVerification: { project: project?.sslVerification, app: app.sslVerification },
    followRedirects: { project: project?.followRedirects, app: app.followRedirects },
    tls: resolveTlsPayload(project?.tls),
    proxy: proxy ? decryptedProxy(proxy) : undefined,
  }
}

/**
 * The resolved proxy as Send receives it from `settings:get`: every key kept
 * (`bypass`, `proxyType` — tester report 2026-11-11: a field-by-field rebuild
 * dropped both, so Run proxied a bypassed host and used a SOCKS proxy as HTTP),
 * only the password decrypted, and the login normalised again after decryption
 * (a password this keychain cannot open decrypts to `''`).
 */
function decryptedProxy(proxy: ProxySetting): ProxySetting {
  if (!proxy.auth) return proxy
  return withProxyCredentials({
    ...proxy,
    auth: { ...proxy.auth, password: decryptSecret(proxy.auth.password) ?? '' },
  })
}

function isSavedGraphqlSubscription(requestSchema: string | null): boolean {
  const schema = parseJsonSafe<{ body?: unknown; metadata?: unknown }>(requestSchema, {})
  return isSavedSubscription(schema.body, schema.metadata)
}

export function buildRequestFromEndpoint(
  endpoint: endpointRepo.EndpointRow,
  inherited: InheritedTimeouts = {},
  net: InheritedNetwork = {},
): HttpRequestOptions | null {
  const schema = parseJsonSafe<{
    method?: string
    url?: string
    params?: KeyValuePair[]
    headers?: KeyValuePair[]
    body?: RequestBody
    auth?: AuthConfig
    metadata?: { soap?: unknown; graphql?: unknown }
    soap?: unknown
  }>(endpoint.request_schema, {})
  // Timeout / redirects / SSL as Ctrl+S wrote them (issue #185) — the same
  // reader the tab-open paths use.
  const settings = readRequestSettings(parseJsonSafe<unknown>(endpoint.request_schema, {}))

  const url = schema.url || endpoint.path
  if (!url) return null

  // SOAP requests (issue #124 follow-up): Send derives Content-Type /
  // SOAPAction from the SOAP version + action; the Runner used to post the
  // envelope as plain application/xml with no action. Same rule, one helper.
  // Issue #298 follow-up: ALWAYS, like Send — a row whose `metadata.soap`
  // carries no action / version (or that has no `metadata.soap` at all) gets
  // the version / action Send derives for it (`soapTransportForRow`: SOAP 1.1
  // + `SOAPAction: ""` by default); it used to go out with neither header.
  let headers = schema.headers
  if (endpoint.protocol === 'soap') {
    // The openers' reader (issue #330): a row a 1.6.0 WSDL / SoapUI import
    // wrote keeps its block at `request_schema.soap`, read as `metadata.soap`.
    const meta = protocolMetadataOf(schema) as { soap?: unknown } | undefined
    const transport = soapTransportForRow(meta?.soap, schema.headers)
    headers = withSoapTransportHeaders(
      schema.headers,
      transport.version,
      transport.action,
    ) as KeyValuePair[]
  }

  // A row saved from the GraphQL tab holds the query in a body the engine has no
  // case for and its headers in the metadata, so Run sent nothing and no
  // Authorization. Same inputs as `graphql.store.executeQuery`: no Params table and
  // no auth, so nothing inherited either (that tab has no Auth section; credentials
  // are its headers). The JSON is built after `{{var}}` resolution, like Send's: a
  // value holding a quote, or `{"n": {{n}}}` in the variables, is not JSON until then.
  const graphql =
    endpoint.protocol === 'graphql' ? readSavedGraphql(schema.body, schema.metadata) : null
  if (graphql?.headers) headers = graphql.headers as KeyValuePair[]
  const body: RequestBody | undefined = graphql
    ? {
        type: 'graphql',
        content: graphql.query,
        graphql: {
          query: graphql.query,
          variables: graphql.variables,
          ...(graphql.operationName ? { operationName: graphql.operationName } : {}),
        },
      }
    : schema.body

  return {
    method: schema.method || endpoint.method || 'GET',
    url,
    params: graphql ? [] : schema.params,
    headers,
    body: body as HttpRequestOptions['body'],
    auth: (graphql ? { type: 'none' } : schema.auth) as HttpRequestOptions['auth'],
    // Send's chain (issue #185): per-request (explicit 0 = no timeout, issue
    // #24) → project → app-wide → the engine's 30 s.
    timeout:
      resolveHttpTimeout(settings.timeout, inherited.project, inherited.app) ??
      HTTP_ENGINE_DEFAULT_TIMEOUT_MS,
    // Issue #287: request → project → app → on — Send's chain, one resolver.
    // A legacy bare `true` on the row (every pre-fix save) is NOT an override.
    followRedirects: resolveFollowRedirects(
      requestFollowRedirects(settings),
      net.followRedirects?.project,
      net.followRedirects?.app,
    ),
    maxRedirects: settings.maxRedirects,
    sslVerification: resolveSslVerification(
      requestSslVerification(settings),
      net.sslVerification?.project,
      net.sslVerification?.app,
    ),
    ...(net.tls ? { tls: net.tls } : {}),
    ...(net.proxy ? { proxy: net.proxy } : {}),
  }
}

/**
 * Adapt a manually saved request (saved_requests table) into the same shape
 * the runner uses for imported endpoints. Without this, manual requests come
 * back as "Endpoint not found" when the runner tries `getEndpointById` —
 * because they live in a separate table (Bug 7).
 *
 * The synthesized `request_schema` mirrors what an imported endpoint stores,
 * so the assertion / pre-script / post-script logic downstream just works.
 */
function savedRequestToEndpoint(saved: endpointRepo.SavedRequestRow): endpointRepo.EndpointRow {
  const synthesizedSchema = JSON.stringify({
    method: saved.method ?? 'GET',
    url: saved.url,
    params: parseJsonSafe<unknown[]>(saved.params, []),
    headers: parseJsonSafe<unknown[]>(saved.headers, []),
    body: saved.body ? parseJsonSafe<unknown>(saved.body, null) : undefined,
    auth: saved.auth ? parseJsonSafe<unknown>(saved.auth, null) : undefined,
    preScript: saved.pre_script ?? undefined,
    postScript: saved.post_script ?? undefined,
    assertions: parseJsonSafe<unknown[]>(saved.assertions, []),
    // Protocol metadata (SOAP version/action, …) — the Runner needs it too.
    metadata: saved.metadata ? parseJsonSafe<unknown>(saved.metadata, undefined) : undefined,
    // Timeout / redirects / SSL ride in `metadata` on this table (issue #185);
    // lifted to the top level where endpoint rows keep them.
    ...readRequestSettingsJson(saved.metadata),
    // `:name` path variable values sit there too (issue #276).
    pathVariables: readPathVariablesJson(saved.metadata),
  })
  return {
    id: saved.id,
    project_id: saved.project_id ?? '',
    folder_id: saved.folder_id,
    name: saved.name,
    description: null,
    protocol: saved.protocol,
    method: saved.method,
    path: saved.url,
    status: 'developing',
    request_schema: synthesizedSchema,
    response_schemas: null,
    sort_order: saved.sort_order,
    created_at: saved.created_at,
    updated_at: saved.updated_at,
  }
}

/**
 * Adapt a test_suite_items row into the EndpointRow shape the runner uses.
 * Suite items carry their own snapshot of the request (URL, method, params,
 * headers, body, scripts, assertions) — that snapshot is parsed and merged
 * back into `request_schema` so downstream `buildRequestFromEndpoint` and
 * `runAssertionsMainProcess` work unchanged.
 *
 * Assertions are stored on a separate column (test_suite_items.assertions)
 * to keep them edit-able without touching the request_schema JSON; we inject
 * them back into the schema here so the runner finds them in the usual spot.
 */
function suiteItemToEndpoint(item: tsiRepo.TestSuiteItemRow): endpointRepo.EndpointRow {
  const baseSchema = parseJsonSafe<Record<string, unknown>>(item.request_schema, {})
  const assertions = parseJsonSafe<unknown[]>(item.assertions ?? '[]', [])
  const merged = { ...baseSchema, assertions }
  return {
    id: item.id,
    // suite items don't carry project_id directly; runner doesn't read it
    // for the request body itself, but we surface an empty string rather
    // than null to keep the type compat.
    project_id: '',
    folder_id: item.folder_id,
    name: item.name,
    description: null,
    protocol: item.protocol,
    method: item.method,
    path: item.url ?? '',
    status: 'developing',
    request_schema: JSON.stringify(merged),
    response_schemas: null,
    sort_order: item.sort_order,
    created_at: item.created_at,
    updated_at: item.updated_at,
  }
}

/** Which table a runnable id resolved from — drives folder-chain table choice. */
type RunnableKind = 'endpoint' | 'saved' | 'suite'

interface RunnableEntity {
  row: endpointRepo.EndpointRow
  kind: RunnableKind
}

/**
 * Look up a runnable entity by ID — supports imported endpoints, manually
 * saved requests, and test-suite items (each item is a fully-snapshotted
 * request and is the source of truth for suite runs). The `kind` tells the
 * caller which folder table the row's `folder_id` belongs to: suite items
 * reference `test_suite_folders`, everything else references `folders`.
 */
function getRunnableEntity(id: string): RunnableEntity | undefined {
  const endpoint = endpointRepo.getEndpointById(id)
  if (endpoint) return { row: endpoint, kind: 'endpoint' }
  const saved = endpointRepo.getSavedRequestById(id)
  if (saved) return { row: savedRequestToEndpoint(saved), kind: 'saved' }
  const suiteItem = tsiRepo.getItemById(id)
  if (suiteItem) return { row: suiteItemToEndpoint(suiteItem), kind: 'suite' }
  return undefined
}

function headersArrayToRecord(
  headers?: Array<{ key: string; value: string; enabled?: boolean }>,
): Record<string, string> | undefined {
  if (!headers || headers.length === 0) return undefined
  const out: Record<string, string> = {}
  for (const h of headers) {
    if (h.enabled !== false && h.key) out[h.key] = h.value
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * Size of a binary body's file for the record, when it is an absolute path to
 * a regular file. A relative path is resolved by the engine (Working
 * directory, issue #276), not here — the summary then carries the name only.
 */
function binaryFileSize(filePath: string): number | undefined {
  if (!isAbsolute(filePath)) return undefined
  try {
    const st = statSync(filePath)
    return st.isFile() ? st.size : undefined
  } catch {
    return undefined
  }
}

function requestBodyToString(body?: {
  type: string
  content?: string
  urlEncoded?: Array<{ key: string; value: string; enabled?: boolean }>
  formData?: Array<{
    key: string
    value: string
    enabled?: boolean
    type?: string
    filePath?: string
  }>
  binaryPath?: string
}): string | undefined {
  if (!body) return undefined
  // A request that got no response has no engine `actualRequest`: summarise
  // the file the engine's way (issue #335), never its bytes or base64.
  if (body.type === 'binary') {
    return body.binaryPath
      ? binaryBodySummary(body.binaryPath, binaryFileSize(body.binaryPath))
      : undefined
  }
  // Multipart can't be reproduced as text — show a key=value preview with
  // file refs so the runner-result panel still surfaces *what* was sent.
  if (body.type === 'form-data' && body.formData) {
    return body.formData
      .filter((k) => k.enabled !== false)
      .map((k) => `${k.key}=${k.type === 'file' ? `<file:${k.filePath ?? k.value}>` : k.value}`)
      .join('\n')
  }
  if (body.type === 'urlencoded' && body.urlEncoded) {
    return body.urlEncoded
      .filter((k) => k.enabled !== false)
      .map((k) => `${encodeURIComponent(k.key)}=${encodeURIComponent(k.value)}`)
      .join('&')
  }
  // text / javascript / html / xml / json / raw → already a string in body.content
  return body.content
}

/**
 * Flatten `response.headers` into a Record<string,string> regardless of
 * whether the engine handed back an object or an alternating-pair array.
 * Identical to the renderer's `normaliseHeaders` — see test-runner.ts.
 */
function normaliseRunnerHeaders(input: unknown): Record<string, string> {
  if (!input) return {}
  if (Array.isArray(input)) {
    const out: Record<string, string> = {}
    for (const pair of input) {
      if (Array.isArray(pair) && pair.length >= 2 && typeof pair[0] === 'string') {
        out[pair[0]] = String(pair[1] ?? '')
      }
    }
    return out
  }
  const obj = input as Record<string, unknown>
  const out: Record<string, string> = {}
  for (const k of Object.keys(obj)) {
    out[k] = String(obj[k] ?? '')
  }
  return out
}

function runAssertionsMainProcess(
  assertions: TestAssertion[],
  response: {
    status?: number
    statusText?: string
    headers?: Record<string, string>
    body?: string
    bodySize?: number
    timing: ResponseTiming
  },
  envVars: Record<string, string>,
): AssertionResult[] {
  // Inline helpers — the assertion's `expected` field is sometimes a string
  // (body_contains, header_equals) and sometimes a number (status_equals,
  // response_time_under). Both forms can contain `{{var}}` so we resolve
  // through the string form and let the caller coerce as needed.
  const resolveStr = (v: unknown): string =>
    typeof v === 'string' ? resolveVariables(v, envVars) : v == null ? '' : String(v)
  const resolveNum = (v: unknown, fallback: number): number => {
    const resolved =
      typeof v === 'string' ? resolveVariables(v, envVars) : v == null ? '' : String(v)
    const n = Number(resolved)
    return Number.isFinite(n) ? n : fallback
  }
  return assertions
    .filter((a) => a.enabled)
    .map((assertion) => {
      try {
        switch (assertion.type) {
          case 'status_equals': {
            const expected = resolveNum(assertion.expected, NaN)
            const actual = response.status ?? 0
            return { name: assertion.name, passed: actual === expected, actual }
          }
          case 'status_in_range': {
            const actual = response.status ?? 0
            // rangeMin / rangeMax are typed as number but the form fields
            // accept text input, so the user may smuggle a `{{var}}` in
            // there too — coerce defensively.
            const min = resolveNum(assertion.rangeMin, 0)
            const max = resolveNum(assertion.rangeMax, 999)
            return { name: assertion.name, passed: actual >= min && actual <= max, actual }
          }
          case 'body_contains': {
            const body = response.body ?? ''
            const expected = resolveStr(assertion.expected)
            return {
              name: assertion.name,
              passed: body.includes(expected),
              actual: body.length > 100 ? `${body.slice(0, 100)}...` : body,
            }
          }
          // body_equals_json / body_jsonpath mirror src/renderer/lib/test-runner.ts
          // (assertBodyEqualsJson / assertBodyJsonPath). The runner used to reject
          // these as "Unknown type", so a JSONPath assertion that passed on Send
          // silently failed in the Runner — see CLAUDE.md "Header assertion
          // paralelliği". Keep both evaluators in lockstep.
          case 'body_equals_json': {
            try {
              const actualObj = JSON.parse(response.body ?? '{}')
              const expectedObj = JSON.parse(resolveStr(assertion.expected) || '{}')
              const passed = JSON.stringify(actualObj) === JSON.stringify(expectedObj)
              return { name: assertion.name, passed, actual: response.body ?? '' }
            } catch (e) {
              return {
                name: assertion.name,
                passed: false,
                error: `JSON parse error: ${(e as Error).message}`,
              }
            }
          }
          case 'body_jsonpath': {
            try {
              const obj = JSON.parse(response.body ?? '{}')
              const jpPath = assertion.jsonPath ?? '$'
              const actualVal = evaluateJsonPath(obj, jpPath)
              const actualStr =
                typeof actualVal === 'object' ? JSON.stringify(actualVal) : String(actualVal ?? '')
              const expected = resolveStr(assertion.expected)
              if (expected === '') {
                return { name: assertion.name, passed: actualVal !== undefined, actual: actualStr }
              }
              return { name: assertion.name, passed: actualStr === expected, actual: actualStr }
            } catch (e) {
              return {
                name: assertion.name,
                passed: false,
                error: `JSONPath error: ${(e as Error).message}`,
              }
            }
          }
          case 'header_exists': {
            const headerName = resolveStr(assertion.headerName).trim().toLowerCase()
            const headers = normaliseRunnerHeaders(response.headers)
            const found = Object.keys(headers).some((k) => k.toLowerCase() === headerName)
            return { name: assertion.name, passed: found, actual: found ? 'exists' : 'not found' }
          }
          case 'header_equals': {
            const headerName = resolveStr(assertion.headerName).trim().toLowerCase()
            const headers = normaliseRunnerHeaders(response.headers)
            const entry = Object.entries(headers).find(([k]) => k.toLowerCase() === headerName)
            const actual = entry ? entry[1].trim() : ''
            const expected = resolveStr(assertion.expected).trim()
            return { name: assertion.name, passed: actual === expected, actual }
          }
          case 'header_contains': {
            const headerName = resolveStr(assertion.headerName).trim().toLowerCase()
            const headers = normaliseRunnerHeaders(response.headers)
            const entry = Object.entries(headers).find(([k]) => k.toLowerCase() === headerName)
            // Mirror test-runner.ts: trim both sides so contains/equals stay
            // consistent. Stray whitespace on either side shouldn't decide.
            const actual = entry ? entry[1].trim() : ''
            const expected = resolveStr(assertion.expected).trim()
            return { name: assertion.name, passed: actual.includes(expected), actual }
          }
          case 'response_time_under': {
            const actual = response.timing.total
            const expected = resolveNum(assertion.expected, 0)
            return { name: assertion.name, passed: actual < expected, actual }
          }
          case 'response_size_under': {
            const actual = response.bodySize ?? 0
            const expected = resolveNum(assertion.expected, 0)
            return { name: assertion.name, passed: actual < expected, actual }
          }
          default:
            return { name: assertion.name, passed: false, error: `Unknown type: ${assertion.type}` }
        }
      } catch (e) {
        return { name: assertion.name, passed: false, error: (e as Error).message }
      }
    })
}

function sendProgress(progress: RunnerProgress): void {
  const windows = BrowserWindow.getAllWindows()
  for (const win of windows) {
    if (!win.isDestroyed()) {
      win.webContents.send('runner:progress', progress)
    }
  }
}

/**
 * Announce that a phase has BEGUN, before its first step produces a result.
 *
 * The renderer cannot infer this from the progress stream: a result arrives
 * only once a step FINISHES. The one moment the escape hatch matters most is a
 * cleanup endpoint that never answers — exactly when no teardown result will
 * ever arrive — so the hard stop has to be able to abandon cleanup from the
 * instant cleanup starts, not from its first completed step. The phase is also
 * what removes the safe Stop from the screen (issue #92), which is the other
 * reason it cannot wait for a result.
 */
function sendPhaseStarted(phase: RunPhase, options: RunnerExecuteOptions): void {
  const event: RunnerPhaseEvent = {
    phase,
    runTabId: options.runTabId,
    projectId: options.projectId,
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('runner:phase', event)
    }
  }
}

// ─── pm/insomnia script execution (main-process sandbox) ─────────

/**
 * The run's variables split by scope (issue #281). `RunContext.envVars` stays
 * the MERGED view every `{{var}}` resolution reads (global < environment <
 * local); these layers back the separate `pm.globals` / `pm.environment` /
 * `pm.variables` objects so a script sees each scope on its own, as on Send.
 */
interface RunVarScopes {
  /** Project variables: `pm.globals` AND `pm.collectionVariables` (issue #281). */
  globals: Record<string, string>
  environment: Record<string, string>
  /** Keys of the project variables marked secret — `pm.vault` (issue #281). */
  vaultKeys: Set<string>
  /**
   * Whether the run has an environment (the requested or the project's
   * active one). Without one, Insomnia's `insomnia.environment` is the base
   * environment — the project variables (aliases.ts, issue #289).
   */
  environmentActive: boolean
  /**
   * `pm.variables.set` values. They live for the rest of the RUN (Postman
   * scopes local variables to a collection run too) but are never persisted.
   */
  locals: Record<string, string>
}

interface ScriptContext {
  /** Refused by `runUserScript` before anything is compiled (see `RunContext`). */
  scriptsBlocked: boolean
  /** This step's copies of the run's variable layers — the live pm scopes. */
  globals: Record<string, string>
  environment: Record<string, string>
  locals: Record<string, string>
  vaultKeys: Set<string>
  /** See `RunVarScopes.environmentActive`. */
  environmentActive: boolean
  /** Active-environment writes (pm.environment.set). */
  envUpdates: Record<string, string>
  /** Project-variable writes (pm.globals.set / pm.collectionVariables.set). */
  globalUpdates: Record<string, string>
  /** pm.vault writes: a value = secret project variable, null = delete. Also in globalUpdates. */
  vaultUpdates: Record<string, string | null>
  /** pm.variables.set writes. Visible to later requests IN THIS RUN but
   *  deliberately NOT persisted to the DB. Empty-string value = unset. */
  varUpdates: Record<string, string>
  iterationData: Record<string, unknown>
  iterationIndex: number
  iterationCount: number
  /** `pm.info.eventName` for the next script: 'prerequest' or 'test'. It was
   *  hard-coded to 'test' on this path, even for pre-request scripts. */
  eventName: PmEventName
  /** `pm.info.requestName` / `requestId` (both were '' on this path). */
  requestName?: string
  requestId?: string
  /** `pm.execution.location`: folder names, outermost first, + request name. */
  location?: string[]
  /**
   * The request this step is about to send, as the SCRIPT sees it (issue: the
   * Run path's `pm.request` was a stub, so a pre-request script could neither
   * read the URL nor add a header — both work on Send). Raw, pre-resolution,
   * matching the Send contract; the runner resolves `{{vars}}` afterwards.
   */
  request?: {
    method: string
    url: string
    headers: HeaderCollection
    body?: PmRequestBodyInput | null
  }
  /** Set by `pm.execution.skipRequest()` — runner reads after preScript. */
  skipRequest: boolean
  /** Set by `pm.execution.setNextRequest(name)` — runner uses it after the
   *  request to redirect flow. `null` means "stop here". */
  nextRequestName?: string | null
  /** Test results captured from `pm.test(name, fn)`. */
  testResults: ScriptTestResult[]
  /** Console output produced by the script, level-preserving and capped. */
  consoleLogs: ScriptConsoleLog[]
  /**
   * Identifies this step in the app-wide Console panel. Set per step so a
   * script's `console.log` reaches the same place a hand-sent request's does
   * (issue #79) — `pm.environment.get(...)` debugging was unusable for runs
   * because script output only ever landed in the run report.
   */
  consoleTag?: { tabId?: string; meta: Record<string, string | number | boolean> }
  /**
   * This step's request secrets (resolved auth, WS-Security password, proxy
   * credential incl. its base64 `Proxy-Authorization` form) — the same list
   * the step's other sinks (Console request entry, History, `recordStep`)
   * mask. The script `console.*` mirror masks them too: a post-response
   * script printing a 407 proxy's echo must not put the password in the app
   * Console (review W2 of issue #254).
   */
  requestSecrets?: string[]
  /** Scopes `pm.sendRequest` to the run's per-project cookie jar so a script
   *  login shares its session cookie with the main request (issue #104).
   *  Cookie-jar scope ONLY — cert scope stays none for scripted sends (R5). */
  projectId?: string
  /** In-flight `pm.sendRequest(...)` promises; the runner awaits these before
   *  finishing a script so callback-style sends complete. */
  pendingSends: Array<Promise<unknown>>
  /**
   * Async `pm.test(name, async () => …)` callbacks. Awaited before a script is
   * considered finished, so a rejected assertion rewrites its optimistic PASS
   * — the Send path has always done this (test-runner.ts).
   */
  pendingTests: Array<Promise<void>>
  /**
   * A top-level throw from the script body (not a failing `pm.test`, which is
   * captured as an assertion). Recorded rather than rethrown so per-request
   * scripts keep their long-standing "log it and carry on" behaviour; the
   * RUN-LEVEL hooks read it and surface the failure, because a setup hook that
   * never fetched its token must not report green (issue #72).
   */
  scriptError?: string
  /**
   * Aborts this script's in-flight `pm.sendRequest` calls (the run fail
   * script, issue #267): a direct Stop must not wait out a hanging webhook.
   */
  signal?: AbortSignal
  /** `pm.run` backing — set ONLY for the run fail script (issue #267). */
  run?: PmRunBacking
}

/**
 * A script's `pm.test` result as a run assertion. `pm.test.skip` results carry
 * `skipped: true` (recorded as not-failed; there is no third verdict state in
 * the run tallies yet — issue #281).
 */
function scriptTestToAssertion(t: ScriptTestResult): AssertionResult {
  return { name: t.name, passed: t.passed, error: t.error, ...(t.skipped ? { skipped: true } : {}) }
}

/**
 * Call after the row's scripts are read. An import blocks the project before it
 * writes rows, so a row that already holds imported scripts always reads blocked here.
 */
async function readScriptPermission(ctx: RunContext, scriptCtx?: ScriptContext): Promise<boolean> {
  ctx.scriptsBlocked = await isProjectScriptsBlocked(ctx.options.projectId)
  if (scriptCtx) scriptCtx.scriptsBlocked = ctx.scriptsBlocked
  return ctx.scriptsBlocked
}

function newScriptContext(
  { scopes, scriptsBlocked }: Pick<RunContext, 'scopes' | 'scriptsBlocked'>,
  iterationData: Record<string, unknown>,
  iterationIndex: number,
  iterationCount: number,
): ScriptContext {
  return {
    scriptsBlocked,
    globals: { ...scopes.globals },
    environment: { ...scopes.environment },
    locals: { ...scopes.locals },
    vaultKeys: new Set(scopes.vaultKeys),
    environmentActive: scopes.environmentActive,
    envUpdates: {},
    globalUpdates: {},
    vaultUpdates: {},
    varUpdates: {},
    iterationData,
    iterationIndex,
    iterationCount,
    eventName: 'test',
    skipRequest: false,
    testResults: [],
    consoleLogs: [],
    pendingSends: [],
    pendingTests: [],
  }
}

/**
 * How a run's Console entries identify themselves.
 *
 * A run puts many rows in a Console that also carries hand-sent requests, so
 * every row says which run, step, phase and iteration it came from. `tabId`
 * mirrors what Send does, which is what makes the per-tab Console view work
 * for a runner tab; a scheduled run has no tab and is identified by `task`.
 */
function runConsoleTag(
  ctx: RunContext,
  opts: { step?: string; phase?: RunPhase; iteration?: number } = {},
): { tabId?: string; meta: Record<string, string | number | boolean> } {
  const o = ctx.options
  const meta: Record<string, string | number | boolean> = {
    run: o.sourceLabel || o.folderName || 'Runner',
  }
  if (o.scheduledTaskId) meta.task = o.scheduledTaskId
  if (opts.step) meta.step = opts.step
  if (opts.phase) meta.phase = opts.phase
  if (opts.iteration !== undefined) meta.iteration = opts.iteration
  return { tabId: o.runTabId, meta }
}

interface ScriptResponseShape {
  status?: number
  statusText?: string
  headers?: Record<string, string>
  body?: string
  bodySize?: number
  /** Cookies the engine parsed from the response Set-Cookie headers. */
  cookies?: Array<{ name: string; value: string }>
  /** Round-trip ms → `pm.response.responseTime` (was always 0 on Run). */
  responseTime?: number
}

/**
 * Run a Postman / Insomnia compatible script in a `new Function` sandbox.
 * Mutates `ctx` (envUpdates, skipRequest, testResults, consoleLogs).
 *
 * The exposed `pm` shim is intentionally minimal — covering the surface used
 * in Postman/Insomnia exports: environment, response, test/expect,
 * iterationData, execution.skipRequest, execution.setNextRequest. More can
 * be added as fixtures demand.
 */
/** Max console lines kept per step, and max characters kept per line. */
const CONSOLE_LOG_MAX_ENTRIES = 200
const CONSOLE_LOG_MAX_CHARS = 4096

/**
 * Append one console line, enforcing the caps. Past the entry limit a single
 * summary line replaces the rest, so the report says it truncated instead of
 * quietly dropping output.
 */
function pushConsoleLog(
  ctx: ScriptContext,
  level: ScriptConsoleLog['level'],
  message: string,
): void {
  const logs = ctx.consoleLogs
  if (logs.length > CONSOLE_LOG_MAX_ENTRIES) return
  if (logs.length === CONSOLE_LOG_MAX_ENTRIES) {
    logs.push({
      level: 'warn',
      message: `…further console output suppressed after ${CONSOLE_LOG_MAX_ENTRIES} lines`,
      timestamp: Date.now(),
    })
    return
  }
  const text =
    message.length > CONSOLE_LOG_MAX_CHARS
      ? `${message.slice(0, CONSOLE_LOG_MAX_CHARS)}… (truncated)`
      : message
  logs.push({ level, message: text, timestamp: Date.now() })

  // …and mirror it into the app-wide Console panel, where the Send path's
  // script output already goes. The run report keeps its own copy: that one is
  // persisted with the run, this one is live and sits next to the traffic.
  if (ctx.consoleTag) {
    logEvent({
      protocol: 'http',
      category: 'system',
      level: level === 'warn' ? 'warning' : level === 'error' ? 'error' : 'info',
      message: text,
      tabId: ctx.consoleTag.tabId,
      meta: ctx.consoleTag.meta,
      // The Console masks the DB's secrets itself; a value this run's scripts
      // wrote to a secret variable (or a `pm.vault.set`) is not in the DB yet.
      secrets: [...(ctx.requestSecrets ?? []), ...liveSecretValues(ctx)],
    })
  }
}

/**
 * A response that did not come from the HTTP engine — today the MCP call
 * adapter (`src/shared/mcp-response.ts`, issues #160/#161). `normalized` is
 * handed to `pm.response` as-is (real `responseTime`, content-type header) and
 * `mcp` becomes `pm.mcp`.
 */
interface ScriptResponseOverride {
  normalized: NormalizedResponse
  mcp?: McpScriptInfo
}

async function runUserScript(
  script: string,
  ctx: ScriptContext,
  response: ScriptResponseShape | null,
  override?: ScriptResponseOverride,
): Promise<void> {
  if (!script) return

  // The last line of the trust gate: whatever the call site, a blocked project's
  // script body is never compiled. A hook's row reads the error below; a request
  // row has already failed before anything was sent (`runEndpointStep`).
  if (ctx.scriptsBlocked) {
    if (scriptHasCode(script)) {
      pushConsoleLog(ctx, 'error', PROJECT_SCRIPTS_BLOCKED_MESSAGE)
      ctx.scriptError = PROJECT_SCRIPTS_BLOCKED_MESSAGE
    }
    return
  }

  // Level-preserving, and capped. The renderer's Send path already keeps
  // warn/error apart; main used to flatten all three into "log", which is the
  // per-path divergence `src/shared/script/` exists to prevent. The cap matters
  // because every result crosses IPC on each progress tick and is persisted into
  // `runner_history.results_json` — an unbounded `console.log` in a loop would
  // bloat both.
  const mkLog =
    (level: ScriptConsoleLog['level']) =>
    (...args: unknown[]): void => {
      pushConsoleLog(ctx, level, args.map(String).join(' '))
    }

  const normalized: NormalizedResponse | null = override
    ? override.normalized
    : response
      ? {
          code: response.status ?? 0,
          statusText: response.statusText ?? '',
          headers: response.headers ?? {},
          body: response.body ?? '',
          cookies: response.cookies ?? [],
          responseTime: response.responseTime ?? 0,
          responseSize: response.bodySize ?? (response.body ? response.body.length : 0),
        }
      : null

  /*
   * The `pm` object is built by the SHARED factory (src/shared/script/pm.ts) —
   * the same one the Send path uses. This host supplies only its backing
   * stores and the sendRequest transport:
   *   - globals / environment / local variables are SEPARATE scopes here too
   *     (they used to share one map, so `pm.environment.get` saw globals and
   *     `pm.variables.set` values); `get` of a missing key is `undefined`.
   *   - `pm.variables.set` values still live for the rest of the RUN (Postman
   *     scopes local variables to the collection run as well) via `varUpdates`,
   *     never persisted.
   *   - `pm.collectionVariables` IS `pm.globals` (the project variables) and
   *     `pm.vault` their secret subset (issue #281).
   */
  const runtime = createPm({
    eventName: ctx.eventName,
    iteration: ctx.iterationIndex,
    iterationCount: ctx.iterationCount,
    requestName: ctx.requestName,
    requestId: ctx.requestId,
    location: ctx.location,
    scopes: {
      globals: { values: recordStore(ctx.globals), updates: recordStore(ctx.globalUpdates) },
      environment: {
        values: recordStore(ctx.environment),
        updates: recordStore(ctx.envUpdates),
        active: ctx.environmentActive,
      },
      vault: {
        secretKeys: ctx.vaultKeys,
        updates: {
          set: (k: string, v: string | null) => {
            ctx.vaultUpdates[k] = v
          },
          delete: (k: string) => {
            delete ctx.vaultUpdates[k]
          },
        },
      },
      locals: { values: recordStore(ctx.locals), updates: recordStore(ctx.varUpdates) },
      data: ctx.iterationData,
    },
    request: ctx.request ?? { method: '', url: '', headers: new HeaderCollection() },
    response: normalized,
    results: ctx.testResults,
    pendingTests: ctx.pendingTests,
    pendingSends: ctx.pendingSends,
    ...(ctx.run ? { run: ctx.run } : {}),
    log: (level, message) => pushConsoleLog(ctx, level, message),
    // pm.sendRequest transport — the same engine the runner uses.
    //
    // CERT SCOPE (R5, design §4 "Send≡Run parity: pm.sendRequest"): the shared
    // normalizer emits no project id, so a script-issued request attaches NO
    // project client certificate — on EITHER path. JAR SCOPE (issue #104):
    // the engine-level `projectId` IS passed so a script login lands in the
    // same per-project cookie jar as the main request; it never loads certs.
    send: async (opts) => {
      const sendOptions = {
        ...opts,
        projectId: ctx.projectId,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      } as HttpRequestOptions
      const apiResp = await executeHttpRequest(sendOptions)
      // Send's `pm.sendRequest` goes out through `request:send`, which logs
      // it. Skipping it here would leave a scripted call visible on one path
      // and invisible on the other.
      if (ctx.consoleTag) {
        logRequestResponse({
          protocol: 'http',
          method: apiResp.actualRequest?.method ?? sendOptions.method,
          url: apiResp.actualRequest?.url ?? sendOptions.url,
          status: apiResp.status,
          statusText: apiResp.statusText,
          durationMs: apiResp.timing?.total,
          sizeBytes: apiResp.bodySize,
          requestHeaders: apiResp.actualRequest?.headers,
          requestBody: apiResp.actualRequest?.body,
          responseHeaders: apiResp.headers,
          responseBody: apiResp.body,
          error: apiResp.error ? { message: apiResp.error } : undefined,
          tabId: ctx.consoleTag.tabId,
          meta: { ...ctx.consoleTag.meta, via: 'pm.sendRequest' },
          secrets: [
            ...authSecretValues(sendOptions.auth),
            ...cookieSecretValues(apiResp.sentCookies),
            ...liveSecretValues(ctx),
          ],
        })
      }
      return apiResp
    },
  })

  // Assemble the COMPLETE script global set from the shared runtime — IDENTICAL
  // to the Send path (test-runner.ts), one source ⇒ no parity drift. Provides
  // pm/t/insomnia/bru/req/res, require() + the full library set, the legacy
  // postman.*/responseBody/tests/xml2Json interface, bare expect/test, and the
  // CryptoJS/_/atob/btoa globals.
  const { bindings, legacyTests } = buildScriptBindings({
    pm: runtime.pm,
    normalizedResponse: normalized,
    timers: runtime.recorder.timers,
    ...(override?.mcp ? { mcp: override.mcp } : {}),
  })
  const allBindings: Record<string, unknown> = {
    ...bindings,
    console: { log: mkLog('log'), warn: mkLog('warn'), error: mkLog('error') },
  }
  const names = Object.keys(allBindings)
  const values = names.map((n) => allBindings[n])

  try {
    // Async function body so scripts can `await pm.sendRequest(...)` / use
    // top-level await; a plain sync body still works unchanged.
    //
    // Wrap the body in a `{ }` block so user `const`/`let` redeclarations of an
    // injected global (e.g. `const _ = require('lodash')`) SHADOW the param
    // instead of colliding with it ("Identifier '_' has already been declared").
    // Mirrors the Send path (test-runner.ts) — keep both wrapped.
    const AsyncFunction = Object.getPrototypeOf(async function () {})
      .constructor as FunctionConstructor
    const fn = new AsyncFunction(...names, `{\n${script}\n}`)
    await fn(...values)
  } catch (e) {
    // `pm.execution.skipRequest()` stops the script on purpose — Postman stops
    // there too, and so did Send. It used to set a flag and let the rest of
    // the script run on this path. Not a script error.
    if (!isSkipRequestSignal(e)) {
      pushConsoleLog(ctx, 'error', `Script error: ${(e as Error).message}`)
      ctx.scriptError = (e as Error).message
    }
  }
  // Drain the legacy `tests` object (tests['name'] = bool) into test results.
  for (const [name, passed] of Object.entries(legacyTests)) {
    ctx.testResults.push({ name, passed })
  }

  // Sends first (a send callback can register its own `pm.test`), then tests
  // (an async or done-style test can itself fire a send) — looping while either
  // queue refills. Shared with Send so "the script has finished" means the same.
  await runtime.drain()

  // Read flow control AFTER the drain: a pm.sendRequest callback may call
  // setNextRequest (it used to write the context directly, at any time).
  if (runtime.state.skipRequested) ctx.skipRequest = true
  if (runtime.state.nextRequest) ctx.nextRequestName = runtime.state.nextRequest.name
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * A configured pause that a Stop can cut short.
 *
 * Every call site already refuses to START a delay once `shouldStop` is set,
 * but the flag can flip DURING one — and with "Delay between iterations" a run
 * can now legitimately sit in a 60-second pause. A plain `setTimeout` would
 * make Stop look ignored for a full minute, which is the complaint that opened
 * issue #91 in the first place. Polling in 100 ms slices keeps this dependency-
 * free and adds at most 100 ms to a stop.
 */
async function interruptibleDelay(ms: number, runState: RunState): Promise<void> {
  const deadline = Date.now() + ms
  while (!runState.shouldStop) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    await delay(Math.min(100, remaining))
  }
}

// ─── Variable Resolution ─────────────────────────────────────────

// Variable loading lives in `lib/env-vars.ts` so the mock server can share
// the exact same scope-merge logic as the runner.

/**
 * The merged `{{var}}` view: global < environment < run-local (issue #281) —
 * the rule Send resolves with too (`src/shared/variable-layers.ts`, issue #334).
 */
function mergedRunVars(scopes: RunVarScopes): Record<string, string> {
  return mergeVariableLayers(scopes)
}

/**
 * What `{{x}}` means in one step: the run's variables with the iteration's data
 * row between environment and local, the order `pm.variables.get` follows.
 * Called at each use because a script may have changed the run's view since.
 */
function stepVars(
  run: RunContext,
  row: Record<string, unknown> | undefined,
): Record<string, string> {
  const data: Record<string, string> = {}
  for (const [key, value] of Object.entries(row ?? {})) {
    if (value == null) data[key] = ''
    else
      data[key] =
        typeof value === 'string'
          ? value
          : typeof value === 'object'
            ? JSON.stringify(value)
            : String(value)
  }
  return { ...run.envVars, ...data, ...run.scopes.locals }
}

// Renamed for clarity — `resolveVariables` from the shared resolver handles
// `{{$dynamicValue}}` + chained refs that the old runner-local function
// silently skipped.
function resolveRunnerVariables(template: string, vars: Record<string, string>): string {
  return resolveVariables(template, vars)
}

/** A saved GraphQL body → what goes on the wire, once its parts are resolved. */
function graphqlWireOptions(
  options: HttpRequestOptions,
  vars: Record<string, string>,
): HttpRequestOptions {
  const parts = (options.body as RequestBody | undefined)?.graphql
  if (!parts) return options
  const content = graphqlJson(
    resolveRunnerVariables(parts.query, vars),
    resolveRunnerVariables(parts.variables, vars),
    parts.operationName,
  )
  return { ...options, body: { type: 'json', content } as HttpRequestOptions['body'] }
}

function resolveRequestOptions(
  options: HttpRequestOptions,
  vars: Record<string, string>,
): HttpRequestOptions {
  if (Object.keys(vars).length === 0) return graphqlWireOptions(options, vars)

  const resolved = { ...options }
  resolved.url = resolveRunnerVariables(resolved.url, vars)

  if (resolved.params) {
    resolved.params = (resolved.params as KeyValuePair[]).map((p) => ({
      ...p,
      key: resolveRunnerVariables(p.key, vars),
      value: resolveRunnerVariables(p.value, vars),
    }))
  }
  if (resolved.headers) {
    resolved.headers = (resolved.headers as KeyValuePair[]).map((h) => ({
      ...h,
      key: resolveRunnerVariables(h.key, vars),
      value: resolveRunnerVariables(h.value, vars),
    }))
  }
  if (resolved.body) {
    // Resolve EVERY substitutable body field, mirroring the renderer's
    // `resolveRequestBody` (variable-resolver.ts). Previously only `body.content`
    // was resolved, so form-data / urlencoded values — which live in arrays, not
    // `content` — reached the wire with literal `{{var}}` placeholders: Send
    // resolved the body, Run didn't (issue #10, the body-shaped sibling of #4).
    const b = resolved.body as RequestBody
    const next: RequestBody = { ...b }
    if (b.content != null) {
      next.content = resolveRunnerVariables(b.content, vars)
    }
    if (b.formData) {
      next.formData = b.formData.map((row) => {
        const r = row as KeyValuePair & { filePath?: string }
        return {
          ...row,
          key: resolveRunnerVariables(r.key, vars),
          value: resolveRunnerVariables(r.value, vars),
          ...(r.filePath != null ? { filePath: resolveRunnerVariables(r.filePath, vars) } : {}),
        }
      })
    }
    if (b.urlEncoded) {
      next.urlEncoded = b.urlEncoded.map((row) => ({
        ...row,
        key: resolveRunnerVariables(row.key, vars),
        value: resolveRunnerVariables(row.value, vars),
      }))
    }
    if (b.binaryPath != null) {
      next.binaryPath = resolveRunnerVariables(b.binaryPath, vars)
    }
    resolved.body = next as HttpRequestOptions['body']
  }

  if (resolved.auth) {
    const a = resolved.auth as AuthConfig
    const r = (s: string | undefined) => (s === undefined ? s : resolveRunnerVariables(s, vars))
    const next: AuthConfig = { type: a.type }
    if (a.basic)
      next.basic = { username: r(a.basic.username) ?? '', password: r(a.basic.password) ?? '' }
    if (a.bearer) next.bearer = { token: r(a.bearer.token) ?? '', prefix: r(a.bearer.prefix) }
    if (a.apiKey)
      next.apiKey = { key: r(a.apiKey.key) ?? '', value: r(a.apiKey.value) ?? '', in: a.apiKey.in }
    if (a.digest)
      next.digest = { username: r(a.digest.username) ?? '', password: r(a.digest.password) ?? '' }
    if (a.ntlm)
      next.ntlm = {
        username: r(a.ntlm.username) ?? '',
        password: r(a.ntlm.password) ?? '',
        domain: r(a.ntlm.domain),
        workstation: r(a.ntlm.workstation),
      }
    if (a.hawk)
      next.hawk = {
        authId: r(a.hawk.authId) ?? '',
        authKey: r(a.hawk.authKey) ?? '',
        algorithm: a.hawk.algorithm,
      }
    if (a.awsSignature)
      next.awsSignature = {
        accessKey: r(a.awsSignature.accessKey) ?? '',
        secretKey: r(a.awsSignature.secretKey) ?? '',
        region: r(a.awsSignature.region) ?? '',
        service: r(a.awsSignature.service) ?? '',
      }
    if (a.oauth2)
      // Carry the FULL OAuth2 grant config (resolved), not just the token, so
      // the engine can auto-fetch a client_credentials/password token. Dropping
      // the other fields here meant the Runner never had tokenUrl/clientId to
      // grant from.
      next.oauth2 = {
        ...a.oauth2,
        token: r(a.oauth2.token),
        tokenUrl: r(a.oauth2.tokenUrl),
        clientId: r(a.oauth2.clientId),
        clientSecret: r(a.oauth2.clientSecret),
        scope: r(a.oauth2.scope),
        username: r(a.oauth2.username),
        password: r(a.oauth2.password),
      }
    resolved.auth = next as HttpRequestOptions['auth']
  }

  return graphqlWireOptions(resolved, vars)
}

// ─── Runner Execution ────────────────────────────────────────────

/** Per-run mutable state shared by every phase (setup / main / teardown). */
interface RunTotals {
  totalAssertions: number
  passedAssertions: number
  failedAssertions: number
  passedEndpoints: number
  failedEndpoints: number
  teardownPassedEndpoints: number
  teardownFailedEndpoints: number
  /**
   * Teardown assertions, kept out of the primary tallies for the same reason
   * the endpoint counters are: `runner_history.failed_tests` feeds every
   * history list, so a failing cleanup assertion would show a green run as
   * having failed tests.
   */
  teardownPassedAssertions: number
  teardownFailedAssertions: number
}

interface RunContext {
  options: RunnerExecuteOptions
  runState: RunState
  /** Live variable map — mutated by scripts, shared across ALL phases so a
   *  token fetched in setup resolves in the main flow AND in teardown. The
   *  MERGED view `{{var}}` resolution reads; rebuilt from `scopes`. */
  envVars: Record<string, string>
  /** The same variables split by scope — what the pm scope objects read. */
  scopes: RunVarScopes
  projectSettings: StoredProjectSettings | undefined
  /** Project + app-wide timeouts below a request's own — Send's chain (issue #185). */
  inheritedTimeouts: InheritedTimeouts
  /** SSL / redirects / TLS / proxy below a request's own — Send's chain (issue #287). */
  inheritedNetwork: InheritedNetwork
  /** MCP steps' `fetch`: the project's certificates and TLS settings, as Send uses (issue #374). */
  mcpFetch: ProjectFetch
  projectAuth: AuthConfigLike | null
  iterationData: Record<string, unknown>[]
  iterations: number
  persistResponses: boolean
  runEnvUpdates: Record<string, string>
  runGlobalUpdates: Record<string, string>
  /** pm.vault ops of the run, applied after runGlobalUpdates (issue #281). */
  runVaultUpdates: Record<string, string | null>
  results: EndpointRunResult[]
  totals: RunTotals
  /** Expected progress ticks (setup + main×iterations + teardown + hooks). */
  total: number
  /** Ticks emitted so far — drives `current` in the progress event. */
  emitted: number
  /**
   * Main-flow ids whose request is marked Critical (issue #304), read once at
   * run start from the row's own settings (`readRequestSettings`) — a suite
   * item carries its own flag. `recordStep` stamps the rows and decides the
   * stop; the main loop only obeys `StepOutcome.criticalStop`.
   */
  criticalIds: ReadonlySet<string>
  /** The environment's name, snapshotted at run start (issue #307; '' = none). */
  environmentName: string
  /**
   * Scripts of this project are not allowed here. Only `readScriptPermission` writes
   * it, once per row and hook: an import can block the project while a run waits on
   * a slow request, and the next row may already hold what it imported.
   */
  scriptsBlocked: boolean
}

const FOREIGN_ROW_MESSAGE = 'This request belongs to another project.'

interface StepOutcome {
  didPass: boolean
  skipped: boolean
  /** pm.execution.setNextRequest(): null = end this iteration, string = jump. */
  nextRequestName?: string | null
  /**
   * A row that failed because its DEFINITION is broken (deleted endpoint, no
   * URL) rather than because the request came back bad. These counted as
   * failures before run-level phases existed but did NOT trip `stopOnError` —
   * the loop `continue`d past them — so a collection carrying one stale
   * reference still ran to the end. Keeping that: halting an entire nightly run
   * on a leftover row would be a silent, unrequested behaviour change.
   */
  configError?: boolean
  /**
   * A main-flow request marked Critical did not pass — or could not run at all
   * (config error, unsupported protocol) — so the run stops whatever the
   * run-level "Stop on error" says (issue #304). A user skip
   * (`pm.execution.skipRequest()`) and a "Stop now" cancel are not failures.
   */
  criticalStop?: boolean
}

/**
 * Push a finished result, score it, and emit the progress tick — the ONE place
 * a run's counters move. Teardown results are tallied separately
 * (`countsTowardRunVerdict`) so cleanup can neither rescue a failed run nor
 * fail a green one; skipped rows stay neutral exactly as they did before.
 */
/** The DB handle for the secret inventory — null before init (never throws). */
function secretDb(): SecretDb | null {
  try {
    return getDb()
  } catch {
    return null
  }
}

/** The variable layers a run (`RunVarScopes`) or one step (`ScriptContext`) holds. */
interface SecretScopes {
  globals: Record<string, string>
  environment: Record<string, string>
  locals: Record<string, string>
  vaultKeys: Iterable<string>
}

/**
 * The keys whose values a run masks: every variable marked secret in the DB
 * (any scope, by name — the Console's and History's inventory) plus the run's
 * `pm.vault` keys, which may not be in the DB yet (issue #281). One rule for
 * every sink: the live Console, step results, History, the report.
 */
function runSecretKeys(vaultKeys: Iterable<string>): Set<string> {
  const keys = new Set(cachedSecretInventory(secretDb()).keys)
  for (const k of vaultKeys) keys.add(k)
  return keys
}

/**
 * Current values of the variables marked secret, as the run holds them now.
 * A script's `pm.environment.set('token', …)` / `pm.globals.set` /
 * `pm.collectionVariables.set` on a secret variable is only written back to
 * the DB when the run ends, so the DB alone would miss the new value (issue
 * #195; security follow-up of issue #281). The same holds for a `pm.vault.set`
 * of a NEW key. Each scope is read on its own: the merged view would drop a
 * secret global shadowed by an environment variable of the same name.
 */
function liveSecretValues(s: SecretScopes): string[] {
  const out: string[] = []
  for (const k of runSecretKeys(s.vaultKeys)) {
    for (const layer of [s.globals, s.environment, s.locals]) {
      const v = layer[k]
      if (typeof v === 'string' && v) out.push(v)
    }
  }
  return out
}

/**
 * A run's variable deltas for the report the renderer keeps in sessionStorage:
 * it only needs the KEYS (to refetch), so the value of every secret key is
 * left empty — the `pm.vault` rule, generalised to any secret variable.
 */
function reportUpdates(
  updates: Record<string, string>,
  secretKeys: Set<string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(updates).map(([k, v]) => [k, secretKeys.has(k) ? '' : v]),
  )
}

/**
 * `secrets`: values this step's request carried beyond the variables marked
 * secret (its resolved auth). The result is masked HERE — the one funnel for
 * the live `runner:progress` view, the run's return value (the renderer keeps
 * it in sessionStorage for the report) and `runner_history.results_json`
 * (issue #195).
 */
function recordStep(
  ctx: RunContext,
  rawResult: EndpointRunResult,
  secrets: unknown[] = [],
): StepOutcome {
  // Critical requests (issue #304): stamped here — the one funnel for the live
  // progress row, the report, runner_history and the exports — so every view
  // can badge the row and name the request that stopped the run. Main flow
  // only: setup already stops the flow on any failure, teardown never stops.
  const critical = rawResult.phase === 'main' && ctx.criticalIds.has(rawResult.endpointId)
  // "Could not run" counts as not passing for a critical request: a config
  // error row is already a failure; an UNSUPPORTED row is a neutral skip for
  // everyone else, but its dependents would fail just the same.
  const criticalStop =
    critical &&
    (rawResult.statusText === 'UNSUPPORTED' ||
      ((rawResult.skipped ?? 0) === 0 && !endpointDidPass(rawResult)))
  const stamped: EndpointRunResult = critical
    ? { ...rawResult, critical: true, ...(criticalStop ? { stoppedRun: true } : {}) }
    : rawResult
  // Secret values THIS run wrote (a script's set, pm.vault — issue #281) are
  // masked before they reach the DB.
  const result = maskRunResult(
    stamped,
    scrubberFor(secretDb(), [...secrets, ...liveSecretValues(ctx.scopes)]),
  )
  ctx.results.push(result)
  const didPass = endpointDidPass(result)
  // The shared rule: a critical row that stopped the run is a failure even
  // when it never executed (UNSUPPORTED) — peer review of issue #304.
  const skipped = isSkippedStep(result)
  const primary = countsTowardRunVerdict(result)

  // Assertions are tallied HERE, next to the endpoint counters, so both obey
  // the same phase rule. Counting them at the call site (once per phase) let
  // teardown assertion failures leak into `failedAssertions` →
  // `runner_history.failed_tests` → every history UI.
  const assertionPassed = result.assertions.filter((a) => a.passed).length
  const assertionFailed = result.assertions.length - assertionPassed
  if (primary) {
    ctx.totals.totalAssertions += result.assertions.length
    ctx.totals.passedAssertions += assertionPassed
    ctx.totals.failedAssertions += assertionFailed
  } else {
    ctx.totals.teardownPassedAssertions += assertionPassed
    ctx.totals.teardownFailedAssertions += assertionFailed
  }

  if (!skipped) {
    if (primary) {
      if (didPass) ctx.totals.passedEndpoints++
      else ctx.totals.failedEndpoints++
    } else if (didPass) {
      ctx.totals.teardownPassedEndpoints++
    } else {
      ctx.totals.teardownFailedEndpoints++
    }
  }
  ctx.emitted++
  sendProgress({
    current: ctx.emitted,
    total: Math.max(ctx.total, ctx.emitted),
    endpointId: result.endpointId,
    result,
    runTabId: ctx.options.runTabId,
    projectId: ctx.options.projectId,
  })
  return { didPass, skipped, ...(criticalStop ? { criticalStop: true } : {}) }
}

/**
 * Record a step the run never reached, so an aborted run shows what it skipped.
 *
 * Deliberately NOT `recordStep`: that one advances `ctx.emitted` and emits a
 * progress tick, which would make the progress bar count requests that were
 * never sent. This only appends the row.
 *
 * `statusText` is `NOT_RUN` rather than `SKIPPED` (a user's `skipRequest()`) or
 * `UNSUPPORTED` (a protocol the runner can't drive) — three different stories
 * that share one neutral badge.
 */
function recordNotRun(ctx: RunContext, endpointId: string, phase: RunPhase, iteration = 0): void {
  const entity = getRunnableEntity(endpointId)
  ctx.results.push({
    endpointId,
    endpointName: entity?.row.name ?? endpointId,
    method: '',
    url: '',
    status: null,
    statusText: 'NOT_RUN',
    duration: 0,
    passed: 0,
    failed: 0,
    skipped: 1,
    assertions: [],
    iteration: iteration + 1,
    phase,
    // Keeps its Critical badge in the report (issue #304).
    ...(phase === 'main' && ctx.criticalIds.has(endpointId) ? { critical: true } : {}),
  })
}

/**
 * Record the step whose request was aborted mid-flight by "Stop now".
 *
 * Counted as SKIPPED, not failed: the request never got an answer because the
 * user cancelled it, and a hard stop that ends with a red row makes the run
 * look like the API misbehaved. Same treatment as the steps that never started
 * — the only difference is that this one had already left the building, which
 * `statusText` says out loud.
 */
function recordCancelled(
  ctx: RunContext,
  endpointId: string,
  endpoint: { name: string },
  requestOptions: { method: string; url: string },
  phase: RunPhase,
  iteration: number | undefined,
  statusText: 'CANCELLED' | 'NOT_RUN' = 'CANCELLED',
): StepOutcome {
  return recordStep(ctx, {
    endpointId,
    endpointName: endpoint.name,
    method: requestOptions.method,
    url: stripUrlCredentials(requestOptions.url),
    status: null,
    statusText,
    duration: 0,
    passed: 0,
    failed: 0,
    skipped: 1,
    assertions: [],
    iteration,
    phase,
  })
}

/**
 * Execute ONE request of a run. Extracted from the old inline double loop so
 * setup, main and teardown all drive the SAME code path: a teardown request
 * resolves `{{vars}}`, inherits folder/project auth, runs the pre/post script
 * cascade, attaches client certs and scores assertions exactly like a main-flow
 * request. A phase-local copy of this logic would have re-opened precisely the
 * parity bug class this file keeps closing.
 */
async function runEndpointStep(
  ctx: RunContext,
  endpointId: string,
  phase: RunPhase,
  iter: number,
): Promise<StepOutcome> {
  const options = ctx.options
  const iterationData = ctx.iterationData
  const iterations = ctx.iterations
  const persistResponses = ctx.persistResponses
  const projectSettings = ctx.projectSettings
  const projectAuth = ctx.projectAuth
  // Only the main flow is iterated; setup/teardown run once per RUN, so their
  // rows carry no iteration index and the results UI shows them as own phases.
  const iteration = phase === 'main' ? iter + 1 : undefined
  const entity = getRunnableEntity(endpointId)

  // Every caller, not only `runner:execute`: a scheduled task stores its ids as
  // given. Its project decides the permission, the variables and the settings, so
  // another project's row must not run under them.
  if (!entity || !isRunnableInProject(endpointId, options.projectId)) {
    const result: EndpointRunResult = {
      endpointId,
      endpointName: 'Unknown',
      method: 'GET',
      url: '',
      status: null,
      statusText: '',
      duration: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      assertions: [],
      error: !entity ? 'Endpoint not found' : FOREIGN_ROW_MESSAGE,
      iteration,
      phase,
    }
    return { ...recordStep(ctx, result), configError: true }
  }
  const endpoint = entity.row

  // The collection runner drives requests through the HTTP engine. SOAP /
  // GraphQL already ride that path (snapshot carries url + baked body), but
  // gRPC / WebSocket / SSE / Socket.IO are genuinely non-HTTP. Surface a
  // clear "unsupported" result (counted as skipped, so it neither fails the
  // suite nor trips stopOnError) instead of a misleading "No URL".
  const proto = (endpoint.protocol || 'http').toLowerCase()
  // MCP has its own step (issue #161): connect → call → disconnect, then the
  // same scripts / assertions / verdict as an HTTP row.
  if (proto === 'mcp') return runMcpStep(ctx, endpointId, entity, phase, iter)
  // One rule with the APIs tree's "Create test suite from request" (issue #284).
  if (!isRunnerHttpLike(proto)) {
    const result: EndpointRunResult = {
      endpointId,
      endpointName: endpoint.name,
      method: endpoint.method ?? '',
      url: endpoint.path,
      status: null,
      statusText: 'UNSUPPORTED',
      duration: 0,
      passed: 0,
      failed: 0,
      skipped: 1,
      assertions: [],
      error: `Protocol "${proto}" is not supported in the collection runner yet`,
      iteration,
      phase,
    }
    return recordStep(ctx, result)
  }

  // A subscription stays open until someone ends it, and POSTing its query would
  // only earn a server error. Same neutral skip as a protocol the Run cannot drive.
  if (proto === 'graphql' && isSavedGraphqlSubscription(endpoint.request_schema)) {
    const result: EndpointRunResult = {
      endpointId,
      endpointName: endpoint.name,
      method: 'SUBSCRIBE',
      url: endpoint.path,
      status: null,
      statusText: 'UNSUPPORTED',
      duration: 0,
      passed: 0,
      failed: 0,
      skipped: 1,
      assertions: [],
      error:
        'GraphQL subscriptions cannot run in the collection runner: open the request and use Subscribe',
      iteration,
      phase,
    }
    return recordStep(ctx, result)
  }

  const requestOptions = buildRequestFromEndpoint(
    endpoint,
    ctx.inheritedTimeouts,
    ctx.inheritedNetwork,
  )

  if (!requestOptions) {
    const result: EndpointRunResult = {
      endpointId,
      endpointName: endpoint.name,
      method: endpoint.method ?? 'GET',
      url: endpoint.path,
      status: null,
      statusText: '',
      duration: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      assertions: [],
      error: 'No URL configured for endpoint',
      iteration,
      phase,
    }
    return { ...recordStep(ctx, result), configError: true }
  }

  // Created OUTSIDE the try so the catch below can still report whatever the
  // pre-request script logged before the step blew up.
  //
  // `cancelledOnWire` lives out here for the same reason: aborting an axios
  // request rejects it, so the hard-stop path lands in the catch, and a catch
  // that cannot tell "the user pulled the plug" from "DNS failed" would score
  // every hard stop as a transport failure.
  let cancelledOnWire = false
  const scriptCtx = newScriptContext(ctx, iterationData[iter] ?? {}, iter, iterations)
  const consoleTag = runConsoleTag(ctx, { step: endpoint.name, phase, iteration })
  scriptCtx.consoleTag = consoleTag
  scriptCtx.projectId = ctx.options.projectId
  // Known before any script runs; the resolved auth joins below.
  scriptCtx.requestSecrets = proxySecretValues(requestOptions.proxy)

  try {
    // Resolve inherited auth + cascade scripts up the folder/project chain.
    // Suite items live under test_suite_folders; everything else under the
    // APIs `folders` table — pick the matching walker so folder-level
    // setup/teardown scripts + auth cascade for imported suites too.
    const folderChain =
      entity.kind === 'suite'
        ? buildSuiteFolderChain(endpoint.folder_id)
        : buildFolderChain(endpoint.folder_id)
    const schemaForScripts = parseJsonSafe<{
      preScript?: string
      postScript?: string
      auth?: AuthConfig
    }>(endpoint.request_schema, {})

    // Auth: request → nearest folder → project (override; 'inherit'/unset
    // is transparent, explicit 'none' stops). Replaces the request's own
    // auth on the outgoing options before variable resolution.
    const effectiveAuth = resolveEffectiveAuth(
      requestOptions.auth as unknown as AuthConfigLike | null | undefined,
      folderChain,
      projectAuth,
    )
    requestOptions.auth = (effectiveAuth ?? undefined) as unknown as HttpRequestOptions['auth']

    // Scripts: cascade top-down (project → folder(s) → request).
    const { pre: preScripts, post: postScripts } = collectCascadeScripts(
      folderChain,
      projectSettings,
      schemaForScripts.preScript,
      schemaForScripts.postScript,
    )

    /*
     * Expose the request the script is about to send, and take back whatever it
     * changed. Until now `pm.request` was an empty stub on this path: a script
     * could not read `pm.request.url`, and `pm.request.headers.upsert(...)` —
     * which Send has honoured since BUG-02 — silently did nothing in a run. A
     * collection whose pre-request script attaches a correlation or auth header
     * therefore passed on Send and failed in the Runner.
     *
     * Raw values on purpose, matching Send: the script reads what the user
     * typed. `resolveRequestOptions` below expands `{{vars}}` afterwards, so a
     * header the script adds is resolved exactly like a typed one.
     */
    scriptCtx.request = {
      method: requestOptions.method,
      url: requestOptions.url,
      // ENABLED rows only — same as Send. Seeding from the raw list would put
      // unchecked headers into the collection, and the fold below marks
      // everything in it as enabled, so a disabled header would come back to
      // life the moment any pre-request script existed.
      headers: new HeaderCollection(
        ((requestOptions.headers ?? []) as Array<HeaderEntry & { enabled?: boolean }>).filter(
          (h) => h.enabled !== false,
        ),
      ),
      // `pm.request.body` — the body as defined (raw template), like Send.
      body: requestOptions.body ?? null,
    }
    scriptCtx.requestName = endpoint.name
    scriptCtx.requestId = endpointId
    scriptCtx.location = [...folderChain.map((f) => f.name), endpoint.name]

    // A row whose cascade holds a script fails here when the project's scripts
    // are not allowed, even if only a post-response script exists: its request
    // is not sent either.
    if (
      [...preScripts, ...postScripts].some(scriptHasCode) &&
      (await readScriptPermission(ctx, scriptCtx))
    ) {
      const result: EndpointRunResult = {
        endpointId,
        endpointName: endpoint.name,
        method: requestOptions.method,
        url: stripUrlCredentials(requestOptions.url),
        status: null,
        statusText: 'SCRIPT',
        duration: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        assertions: [],
        error: PROJECT_SCRIPTS_BLOCKED_MESSAGE,
        iteration,
        phase,
      }
      return { ...recordStep(ctx, result), configError: true }
    }

    // Run pre-request scripts in order. They share one context so a
    // project/folder script's env writes are visible to inner scripts.
    scriptCtx.eventName = 'prerequest'
    for (const s of preScripts) {
      scriptCtx.envUpdates = {}
      scriptCtx.globalUpdates = {}
      scriptCtx.vaultUpdates = {}
      scriptCtx.varUpdates = {}
      await runUserScript(s, scriptCtx, null)
      mergeScriptUpdates(scriptCtx, ctx)
    }

    /*
     * A pre-request script that THREW must stop the request.
     *
     * `runUserScript` catches the throw, writes "Script error: …" to the
     * console and records it on the context — but nothing read it back here,
     * so the request went out regardless. A script that fails while minting a
     * token, signing a payload or computing a correlation id therefore issued
     * a REAL call against the server and the step was scored on the response,
     * even though its precondition never held (reported 5 Aug: a bare
     * `throw new Error('boom')` still produced GET → 200).
     *
     * Postman and Insomnia both abort the request here. Aborting also makes
     * "Stop run if an error occurs" behave as the checkbox promises: the step
     * now fails, so the run stops when the user asked it to.
     *
     * Assertions the script managed to register before throwing are kept —
     * they are evidence about how far it got. The verdict does not depend on
     * them: `endpointDidPass` fails any result carrying `error`.
     */
    if (scriptCtx.scriptError) {
      const scriptAssertions = scriptCtx.testResults.map(scriptTestToAssertion)
      return recordStep(ctx, {
        endpointId,
        endpointName: endpoint.name,
        method: requestOptions.method,
        url: stripUrlCredentials(requestOptions.url),
        status: null,
        statusText: 'SCRIPT',
        duration: 0,
        passed: scriptAssertions.filter((a) => a.passed).length,
        failed: scriptAssertions.filter((a) => !a.passed).length,
        skipped: 0,
        assertions: scriptAssertions,
        error: `Pre-request script error: ${scriptCtx.scriptError}`,
        iteration,
        phase,
        consoleLogs: scriptCtx.consoleLogs.length > 0 ? scriptCtx.consoleLogs : undefined,
      })
    }

    // Fold the script's header mutations back in. `enabled: true` because a
    // header a script added is one it means to send.
    if (preScripts.some((s) => s && s.trim())) {
      requestOptions.headers = scriptCtx.request.headers.toArray().map((h) => ({
        key: h.key,
        value: h.value,
        enabled: true,
      })) as HttpRequestOptions['headers']
    }
    if (scriptCtx.skipRequest) {
      const skipResult: EndpointRunResult = {
        endpointId,
        endpointName: endpoint.name,
        method: requestOptions.method,
        url: requestOptions.url,
        status: null,
        statusText: 'SKIPPED',
        duration: 0,
        passed: 0,
        failed: 0,
        skipped: 1,
        assertions: [],
        iteration,
        phase,
      }
      return recordStep(ctx, skipResult)
    }

    // `:name` path segments first (issue #276) — the same helper and the same
    // stage as Send: after the pre-request scripts (which read the URL as
    // typed), right before `{{var}}` resolution.
    requestOptions.url = applyPathVariables(
      requestOptions.url,
      readPathVariables(parseJsonSafe<unknown>(endpoint.request_schema, {})),
    )
    // Resolve environment variables in request. A copy: with no variables the
    // resolver hands back `requestOptions` itself, and the History row's
    // `configured` snapshot must keep the unsecured template.
    const resolvedOptions = {
      ...resolveRequestOptions(requestOptions, stepVars(ctx, iterationData[iter])),
    }
    // SOAP WS-Security from the saved row (`metadata.soap.wsSecurity`) — the
    // same applier and the same `{{var}}` rule Send uses, applied last so a
    // signature covers the final bytes (tester report 2026-10-30).
    let wsseSecrets: string[] = []
    if (endpoint.protocol === 'soap') {
      const saved = parseJsonSafe<{ metadata?: { soap?: { wsSecurity?: unknown } } }>(
        endpoint.request_schema,
        {},
      ).metadata?.soap?.wsSecurity
      if (isWsSecurityEnabled(saved)) {
        const wsSecurity = resolveWsSecurityVariables(saved, (v) =>
          resolveRunnerVariables(v, stepVars(ctx, iterationData[iter])),
        )
        wsseSecrets = wsSecuritySecretValues(wsSecurity)
        resolvedOptions.body = (await applySoapWsSecurityToBody(
          resolvedOptions.body as RequestBody | undefined,
          wsSecurity,
        )) as HttpRequestOptions['body']
      }
    }
    // The resolved auth's secrets — masked from the Console entry, the History
    // row and the step result wherever they appear (issue #195). The
    // WS-Security password sits in the envelope, so it joins them; so does
    // the proxy credential (plain + the base64 `Proxy-Authorization` form) a
    // 407 proxy may echo back (review of issue #287).
    const authSecrets = [
      ...authSecretValues(resolvedOptions.auth),
      ...wsseSecrets,
      ...proxySecretValues(resolvedOptions.proxy),
    ]
    scriptCtx.requestSecrets = authSecrets
    // Scope the cookie jar to this project so session cookies (login →
    // protected call) behave the same in Run as they do in Send. Without
    // it the engine falls back to the shared "_default" jar (issue: Send
    // OK / Run 401 on cookie-auth flows).
    resolvedOptions.projectId = options.projectId

    // ── R5 (design §2.5 EDIT 2): attach the project's client/CA certs ──
    //
    // Until now the Runner NEVER called the cert-attach step, so a
    // collection that Sends fine with mTLS failed (or went out
    // unauthenticated) on Run — the Send≡Run parity class. We call the
    // SAME exported `loadCertificatesFor` the Send path uses; there is
    // deliberately no Runner-local copy, so the keystore branch (#60)
    // lights up on both paths at once and can never drift.
    //
    // BEHAVIOUR CHANGE: existing runs that previously presented no client
    // certificate may now present one (host-matched — a cert scoped to
    // host A is still never sent to host B). Documented in the release
    // notes.
    //
    // FAIL LOUD: a matched-but-unloadable cert throws instead of silently
    // going out unauthenticated. The throw is caught by THIS iteration's
    // try/catch below, which turns it into a transport-failure verdict for
    // this one request — the run continues (unless `stopOnError`).
    if (options.projectId && !resolvedOptions.certificates) {
      const { certificates, error } = loadCertificatesFor(options.projectId, resolvedOptions.url)
      if (error) throw new Error(error)
      if (certificates) resolvedOptions.certificates = certificates
    }

    // Make THIS request abortable, so "Stop now" halts at the click instead of
    // at the end of whatever is on the wire (issue #91). The handle lives on the
    // run, not on a module-level registry: a second runner tab must not be able
    // to cancel this one's request. Cleared in `finally` below so a stop that
    // arrives between steps can never abort the NEXT request by accident.
    // A hard stop that landed while this step's pre-request script was still
    // running (a token fetch, a signature) has nothing on the wire to abort —
    // but "nothing after the click runs" has to include the request this step
    // was about to make. Without this the promise held only when the click
    // happened to arrive during the HTTP call.
    if (ctx.runState.directStop) {
      return recordCancelled(ctx, endpointId, endpoint, requestOptions, phase, iteration, 'NOT_RUN')
    }

    const controller = new AbortController()
    resolvedOptions.signal = controller.signal
    ctx.runState.cancelInFlight = () => {
      cancelledOnWire = true
      controller.abort()
    }
    const response = await executeHttpRequest(resolvedOptions).finally(() => {
      ctx.runState.cancelInFlight = null
    })

    // A cancelled request is neither a pass nor a failure: the server never got
    // to answer because the user pulled the plug. Scoring it as a transport
    // error would end a hard-stopped run with a red row the API had nothing to
    // do with, so it is recorded the same way the steps that never started are.
    // (Reached when the engine resolves an error response instead of rejecting.)
    if (cancelledOnWire) {
      return recordCancelled(ctx, endpointId, endpoint, requestOptions, phase, iteration)
    }
    // The Cookie values that went out on any hop of the redirect chain join
    // this step's secrets — Console, History and the step result (issue #333,
    // review 345-2): a hop's jar cookie is in no configured header.
    authSecrets.push(...cookieSecretValues(response.sentCookies))

    // Mirror Send: report exactly what hit the wire, from the engine's own
    // `actualRequest`. Uncapped on purpose — the Console keeps a rolling
    // buffer, and silently dropping a run's rows would recreate the "the
    // Console says nothing happened" complaint this fixes.
    logRequestResponse({
      protocol:
        endpoint.protocol === 'soap' || endpoint.protocol === 'graphql'
          ? endpoint.protocol
          : 'http',
      method: response.actualRequest?.method ?? resolvedOptions.method,
      url: response.actualRequest?.url ?? resolvedOptions.url,
      status: response.status,
      statusText: response.statusText,
      durationMs: response.timing?.total,
      sizeBytes: response.bodySize,
      requestHeaders: response.actualRequest?.headers,
      requestBody: response.actualRequest?.body,
      responseHeaders: response.headers,
      responseBody: response.body,
      error: response.error ? { message: response.error } : undefined,
      tabId: consoleTag.tabId,
      meta: consoleTag.meta,
      secrets: [...authSecrets, ...liveSecretValues(ctx.scopes)],
    })

    // Run post-response (test) scripts in cascade order (project →
    // folder(s) → request). They share the run's script context, so a
    // folder/project test sees the same response + env the request used.
    const scriptTestResults: AssertionResult[] = []
    scriptCtx.eventName = 'test'
    for (const s of postScripts) {
      scriptCtx.envUpdates = {}
      scriptCtx.globalUpdates = {}
      scriptCtx.vaultUpdates = {}
      scriptCtx.varUpdates = {}
      await runUserScript(s, scriptCtx, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        body: response.body,
        bodySize: response.bodySize,
        cookies: response.cookies,
        responseTime: response.timing?.total,
      })
      mergeScriptUpdates(scriptCtx, ctx)
    }
    // Collect every pm.test() the scripts registered (pre + post).
    for (const t of scriptCtx.testResults) {
      scriptTestResults.push(scriptTestToAssertion(t))
    }

    // Auto-save to history
    try {
      // Mirror request.handler.ts: scrub `user:pass@host` userinfo
      // from the persisted URL so a credential-bearing URL bar entry
      // (or one synthesised by a misconfigured importer) doesn't
      // land on disk in the history table.
      const sanitizedRunnerUrl = stripUrlCredentials(resolvedOptions.url)
      // The body below is masked (and clipped) BEFORE `addHistory`, so its
      // collector never sees the credentials in it. Collect them here, from
      // the complete secured body (a `<wsse:Password>` typed into the
      // envelope, a JSON `"password"`), so an echoed response loses them too
      // — Send hands `addHistory` the unmasked body and gets this for free.
      const bodySecrets = resolvedOptions.body
        ? collectCredentialValues({
            body: { content: (resolvedOptions.body as RequestBody).content ?? '' },
          })
        : []
      const historySecrets = [...authSecrets, ...liveSecretValues(ctx.scopes), ...bodySecrets]
      historyRepo.addHistory({
        workspace_id: options.workspaceId,
        project_id: options.projectId,
        endpoint_id: endpointId,
        protocol: endpoint.protocol || 'http',
        method: resolvedOptions.method,
        url: sanitizedRunnerUrl,
        status_code: response.status,
        duration_ms: response.timing?.total ? Math.round(response.timing.total) : undefined,
        // Capture the headers/params/body that actually went out on the
        // wire so the Run Details "Request" tab can show the full picture
        // (auto-applied headers from the auth tab, resolved query params,
        // etc.). Without these the UI looked like the runner had stripped
        // them — v1.3.1 §5.7 / §5.8.
        request_snapshot: JSON.stringify({
          method: resolvedOptions.method,
          url: sanitizedRunnerUrl,
          headers: resolvedOptions.headers ?? [],
          params: resolvedOptions.params ?? [],
          // Mask BEFORE clipping: a clip that lands inside a credential
          // (`<wsse:Password>…`, a JSON `"password"`) leaves a fragment the
          // name rule cannot see and the value scan cannot match.
          body: resolvedOptions.body
            ? {
                type: (resolvedOptions.body as RequestBody).type,
                content: maskBodyText(
                  (resolvedOptions.body as RequestBody).content ?? '',
                  scrubberFor(secretDb(), historySecrets),
                ).slice(0, 4096),
              }
            : undefined,
          auth: resolvedOptions.auth
            ? { type: (resolvedOptions.auth as AuthConfig).type }
            : undefined,
          // The endpoint as configured (`{{var}}` kept, inherited auth folded
          // in) — what reopening / re-sending this row uses (issue #195).
          configured: {
            method: requestOptions.method,
            url: requestOptions.url,
            params: requestOptions.params ?? [],
            headers: requestOptions.headers ?? [],
            body: requestOptions.body,
            auth: requestOptions.auth,
          },
        }),
        extra_secrets: historySecrets,
        response_snapshot: JSON.stringify({
          status: response.status,
          statusText: response.statusText,
          timing: response.timing,
          // Persist the response body + headers + size so opening a
          // historical run entry shows the same response detail
          // users would have seen at run time. Without these, the
          // History "Today" entry for a suite-run request opened
          // with empty Response / Headers / Test Results panels
          // (v1.4.2 T-12.5).
          body: persistResponses ? response.body : undefined,
          headers: persistResponses ? response.headers : undefined,
          // Carry the binary flag so a base64 image/PDF restored from a
          // run's history previews as the file, not its base64 text
          // (issue #25 follow-up).
          bodyEncoding: response.bodyEncoding,
          bodySize: response.bodySize,
        }),
      })
    } catch {
      // History save failure should not affect runner
    }

    // Parse assertions from request schema
    const schema = parseJsonSafe<{ assertions?: TestAssertion[] }>(endpoint.request_schema, {})
    const assertions = schema.assertions ?? []

    const declarativeAssertions = runAssertionsMainProcess(
      assertions,
      {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        body: response.body,
        bodySize: response.bodySize,
        timing: response.timing,
      },
      // Read now, so it reflects any pre-script `pm.environment.set` calls:
      // assertions see the same variable space the request did.
      stepVars(ctx, iterationData[iter]),
    )
    const assertionResults = [...declarativeAssertions, ...scriptTestResults]

    const passed = assertionResults.filter((a) => a.passed).length
    const failed = assertionResults.filter((a) => !a.passed).length
    // Tallying happens in recordStep (phase-aware) — only the per-result
    // numbers are computed here.

    const result: EndpointRunResult = {
      endpointId,
      endpointName: endpoint.name,
      method: requestOptions.method,
      // Use the final URL the engine actually hit (after query
      // params + variable substitution + redirects) so the
      // Request tab in run-results shows the same URL the wire
      // saw — not the unresolved configured URL. `actualRequest.url`
      // is already credential-stripped by the engine; the fallback
      // `requestOptions.url` is not, so scrub it here.
      url: response.actualRequest?.url ?? stripUrlCredentials(requestOptions.url),
      status: response.status ?? null,
      statusText: response.statusText ?? '',
      duration: response.timing.total,
      passed,
      failed,
      skipped: 0,
      assertions: assertionResults,
      /*
       * A post-response script that threw is a step whose checks never ran.
       * The pre-request branch above returns early, so any `scriptError` still
       * on the context at this point came from a POST script — and without
       * surfacing it a crashed test script scored as a pass (no assertions +
       * status < 400 ⇒ green), which is the false-green this file exists to
       * prevent. A transport error still wins: it explains the script's
       * failure rather than the other way round.
       */
      error:
        response.error ??
        (scriptCtx.scriptError
          ? `Post-response script error: ${scriptCtx.scriptError}`
          : undefined),
      // The classified form of a transport error, so the results pane words it
      // in the UI language like the Send response pane (review 342-1).
      ...(response.error && response.errorInfo
        ? { errorInfo: response.errorInfo, errorProtocol: response.protocol }
        : {}),
      responseSize: response.bodySize ?? 0,
      responseBody: persistResponses ? (response.body ?? undefined) : undefined,
      responseHeaders: persistResponses ? (response.headers ?? undefined) : undefined,
      // Prefer the engine's `actualRequest.headers` over the
      // configured headers array — the engine snapshots what was
      // actually put on the wire after auth-tab injection, default
      // Content-Type/Host/User-Agent fill-ins, and content-length
      // calculation. Without this, the Test Suite run-results
      // request tab only showed the user-typed headers and dropped
      // Authorization / Content-Type / Host (v1.4.2 T-5.1, T-5.3).
      requestHeaders: persistResponses
        ? (response.actualRequest?.headers ?? headersArrayToRecord(resolvedOptions.headers))
        : undefined,
      requestBody: persistResponses
        ? (response.actualRequest?.body ?? requestBodyToString(resolvedOptions.body))
        : undefined,
      iteration,
      phase,
      // `scriptCtx` spans BOTH the pre-request and post-response scripts, so by
      // the time the result is assembled its console output is complete. Not
      // gated on `persistResponses`: logs are the point of the feature and are
      // orders of magnitude smaller than bodies.
      consoleLogs: scriptCtx.consoleLogs.length > 0 ? scriptCtx.consoleLogs : undefined,
    }

    // Endpoint verdict via the SHARED rule (shared/runner-verdict.ts) so
    // the live run summary, the HTML report, and the renderer results
    // views all agree: assertion-driven when the request has any checks
    // (an idempotent DELETE asserting `oneOf([200,204,404,400])` passes on
    // 400 — issue #16), HTTP-status fallback only for check-less requests.
    // `recordStep` applies it and routes the tally to the right phase.
    const outcome = recordStep(ctx, result, authSecrets)
    // Hand the caller whatever pm.execution.setNextRequest() asked for —
    // only the main phase has a sequence to jump around in.
    return { ...outcome, nextRequestName: scriptCtx.nextRequestName }
  } catch (e) {
    // "Stop now" aborts the socket, which rejects the request. That is the user
    // getting what they asked for, not a failure of the endpoint — so it is
    // recorded as cancelled and never reaches the error reporting below.
    if (cancelledOnWire) {
      return recordCancelled(ctx, endpointId, endpoint, requestOptions, phase, iteration)
    }
    // A step that never reached a response is the one you most want to see in
    // the Console — DNS failure, TLS refusal, an unloadable client cert.
    try {
      logRequestResponse({
        protocol: 'http',
        method: requestOptions.method,
        url: requestOptions.url,
        error: { message: (e as Error).message },
        tabId: consoleTag.tabId,
        meta: consoleTag.meta,
        secrets: [...proxySecretValues(requestOptions.proxy), ...liveSecretValues(ctx.scopes)],
      })
    } catch {
      /* logger must never break the run */
    }
    const result: EndpointRunResult = {
      endpointId,
      endpointName: endpoint.name,
      method: requestOptions.method,
      url: requestOptions.url,
      status: null,
      statusText: '',
      duration: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      assertions: [],
      error: (e as Error).message,
      iteration,
      phase,
      // The pre-request script may have logged before the throw — keep it, it is
      // usually the fastest clue to why this step blew up.
      consoleLogs: scriptCtx.consoleLogs.length > 0 ? scriptCtx.consoleLogs : undefined,
    }
    return recordStep(ctx, result, proxySecretValues(requestOptions.proxy))
  }
}

// ─── MCP step (issues #160, #161) ────────────────────────────────

/** Error text of a run row whose MCP server asked for user input. */
const MCP_RUN_INPUT_REQUIRED =
  'The server asked for input; runs cannot answer interactive requests.'
/** Error text of a run row saved with OAuth 2.1 (an interactive sign-in). */
const MCP_RUN_OAUTH =
  'OAuth 2.1 requires an interactive sign-in; use Bearer with a token variable in runs'

/**
 * The MCP request as Ctrl+S saved it (`save-active-request.ts` →
 * `metadata.mcp`, `call` per `mcp-call.slice.ts#savedCallOf`). Read
 * tolerantly — rows saved before a field existed open with its default. The
 * call half is read by the SAME reader the tab uses (`readSavedMcpCall`), and
 * everything after (connect options, call params, masking, the History
 * snapshot) comes from `src/shared/mcp-call.ts` — one implementation with Send.
 */
interface SavedMcpRequest extends McpSavedConnection {
  transport: McpTransport
  customHeaders: KeyValuePair[]
  envVars: KeyValuePair[]
  call: McpSavedCall
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function kvRows(v: unknown): KeyValuePair[] {
  if (!Array.isArray(v)) return []
  return v.filter(
    (r): r is KeyValuePair =>
      !!r && typeof r === 'object' && typeof (r as KeyValuePair).key === 'string',
  )
}

export function readSavedMcpRequest(endpoint: endpointRepo.EndpointRow): SavedMcpRequest {
  const schema = parseJsonSafe<{ metadata?: unknown }>(endpoint.request_schema, {})
  const m = asRecord(asRecord(schema.metadata)?.mcp) ?? {}
  return {
    transport: m.transport === 'sse' || m.transport === 'stdio' ? m.transport : 'http',
    // The MCP store is the URL's source of truth; the row's path is the fallback.
    url: typeof m.url === 'string' ? m.url : (endpoint.path ?? ''),
    customHeaders: kvRows(m.customHeaders),
    envVars: kvRows(m.envVars),
    auth: asRecord(m.auth),
    protocol: m.protocol,
    call: readSavedMcpCall(m.call),
  }
}

/**
 * Run's entry into the shared MCP call module: the saved request + the run's
 * live variables → connect options and the call params — the same shared
 * builders Send's `mcp-send-request.ts` uses (parity test:
 * `tests/main/shared/mcp-call-parity.test.ts`). A tool call keeps `rawArgs`;
 * `mcpCallOnce` applies the tool's schema once it has listed the tools.
 */
export function mcpRunRequest(
  saved: SavedMcpRequest,
  vars: Record<string, string>,
): { connect: McpConnectParams; call: ResolvedMcpCall } {
  const resolve = (text: string): string => resolveRunnerVariables(text, vars)
  return {
    connect: buildMcpConnect(saved, resolve),
    call: resolveSavedMcpCall(saved.call, resolve),
  }
}

/**
 * The MCP call's bound on Run (issue #185): the row's own `timeout` (the
 * top-level key every save branch writes; 0 = no limit), else the shared
 * `MCP_DEFAULT_TIMEOUT_MS` — exactly what Send passes (`mcpSendTimeout`).
 */
export function mcpRunTimeout(endpoint: Pick<endpointRepo.EndpointRow, 'request_schema'>): number {
  return resolveMcpTimeout(
    readRequestSettings(parseJsonSafe<unknown>(endpoint.request_schema, {})).timeout,
  )
}

/** Run-row text of a call that cannot be made (`resolveSavedMcpCall`'s problem). */
function mcpCallProblemText(problem: McpCallProblem, uri?: string): string {
  switch (problem) {
    case 'noTool':
      return 'No tool selected in the saved MCP request'
    case 'noPrompt':
      return 'No prompt selected in the saved MCP request'
    case 'noResource':
      return 'No resource URI in the saved MCP request'
    case 'argsJson':
      return 'Tool arguments are not valid JSON (after resolving variables)'
    case 'argsNotObject':
      return 'Tool arguments must be a JSON object'
    case 'uriEmpty':
      return 'The resource URI resolved to an empty string'
    case 'uriTemplate':
      return `Resource URI template is not filled in: ${uri ?? ''}`
  }
}

/** JSON-RPC view of the call — the run row's "request body" (credential args masked). */
function mcpRequestBody(call: McpOneShotCall): string {
  return JSON.stringify(mcpJsonRpc(call, INLINE_MASK), null, 2)
}

/**
 * Execute ONE MCP request of a run (issue #161) — the MCP twin of the HTTP
 * branch of `runEndpointStep`, sharing everything that is not transport:
 * pre-request script cascade (it can set variables), `{{var}}` resolution
 * against the run's live variable map, post-response scripts with
 * `pm.response` + `pm.mcp` built by the shared adapter
 * (`src/shared/mcp-response.ts`, the same one Send uses), assertion rows, and
 * the verdict via `recordStep` → `endpointDidPass`. Setup / main / teardown,
 * Test Suite items and scheduled runs all come through here.
 *
 * MCP auth is the request's own `metadata.mcp.auth` — Send applies no folder /
 * project auth inheritance to MCP, so neither does Run.
 */
async function runMcpStep(
  ctx: RunContext,
  endpointId: string,
  entity: RunnableEntity,
  phase: RunPhase,
  iter: number,
): Promise<StepOutcome> {
  const endpoint = entity.row
  const iteration = phase === 'main' ? iter + 1 : undefined
  const saved = readSavedMcpRequest(endpoint)
  const rowBase = {
    endpointId,
    endpointName: endpoint.name,
    method: 'MCP',
    iteration,
    phase,
  }
  const scriptCtx = newScriptContext(ctx, ctx.iterationData[iter] ?? {}, iter, ctx.iterations)
  const consoleTag = runConsoleTag(ctx, { step: endpoint.name, phase, iteration })
  scriptCtx.consoleTag = consoleTag
  scriptCtx.projectId = ctx.options.projectId
  const logsOf = (): ScriptConsoleLog[] | undefined =>
    scriptCtx.consoleLogs.length > 0 ? scriptCtx.consoleLogs : undefined
  const failRow = (url: string, error: string, extra: Partial<EndpointRunResult> = {}) =>
    recordStep(ctx, {
      ...rowBase,
      url,
      status: null,
      statusText: '',
      duration: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      assertions: [],
      error,
      consoleLogs: logsOf(),
      ...extra,
    })

  if (!saved.url.trim()) {
    return { ...failRow('', 'No server URL configured for MCP request'), configError: true }
  }

  try {
    const folderChain =
      entity.kind === 'suite'
        ? buildSuiteFolderChain(endpoint.folder_id)
        : buildFolderChain(endpoint.folder_id)
    const schema = parseJsonSafe<{
      preScript?: string
      postScript?: string
      assertions?: TestAssertion[]
    }>(endpoint.request_schema, {})
    const mcpTimeoutMs = mcpRunTimeout(endpoint)
    const { pre: preScripts, post: postScripts } = collectCascadeScripts(
      folderChain,
      ctx.projectSettings,
      schema.preScript,
      schema.postScript,
    )

    // Same rule as HTTP: nothing runs and nothing is called for a blocked project.
    if (
      [...preScripts, ...postScripts].some(scriptHasCode) &&
      (await readScriptPermission(ctx, scriptCtx))
    ) {
      return {
        ...failRow(mcpDisplayTarget(saved.transport, saved.url), PROJECT_SCRIPTS_BLOCKED_MESSAGE, {
          statusText: 'SCRIPT',
        }),
        configError: true,
      }
    }

    // pm.request on an MCP row: the server URL (raw, like Send) and the
    // enabled custom headers — a pre-request script may add one.
    scriptCtx.request = {
      method: 'MCP',
      url: saved.url,
      headers: new HeaderCollection(
        saved.customHeaders.filter((h) => h.enabled !== false) as HeaderEntry[],
      ),
    }
    scriptCtx.requestName = endpoint.name
    scriptCtx.requestId = endpointId
    scriptCtx.location = [...folderChain.map((f) => f.name), endpoint.name]
    scriptCtx.eventName = 'prerequest'
    for (const s of preScripts) {
      scriptCtx.envUpdates = {}
      scriptCtx.globalUpdates = {}
      scriptCtx.vaultUpdates = {}
      scriptCtx.varUpdates = {}
      await runUserScript(s, scriptCtx, null)
      mergeScriptUpdates(scriptCtx, ctx)
    }
    // Same rule as HTTP: a throwing pre-request script stops the call.
    if (scriptCtx.scriptError) {
      const scriptAssertions = scriptCtx.testResults.map(scriptTestToAssertion)
      return failRow(
        mcpDisplayTarget(saved.transport, saved.url),
        `Pre-request script error: ${scriptCtx.scriptError}`,
        {
          statusText: 'SCRIPT',
          passed: scriptAssertions.filter((a) => a.passed).length,
          failed: scriptAssertions.filter((a) => !a.passed).length,
          assertions: scriptAssertions,
        },
      )
    }
    let customHeaders = saved.customHeaders
    if (preScripts.some((s) => s && s.trim())) {
      customHeaders = scriptCtx.request.headers.toArray().map((h, i) => ({
        id: `script-${i}`,
        key: h.key,
        value: h.value,
        enabled: true,
      }))
    }
    if (scriptCtx.skipRequest) {
      return recordStep(ctx, {
        ...rowBase,
        url: mcpDisplayTarget(saved.transport, saved.url),
        status: null,
        statusText: 'SKIPPED',
        duration: 0,
        passed: 0,
        failed: 0,
        skipped: 1,
        assertions: [],
      })
    }

    // ── Resolve against the run's live variables (pre-script writes included) ──
    const { connect, call: resolvedCall } = mcpRunRequest(
      { ...saved, customHeaders },
      stepVars(ctx, ctx.iterationData[iter]),
    )
    const target = mcpDisplayTarget(saved.transport, connect.url)
    if (asRecord(saved.auth)?.type === 'oauth2') return failRow(target, MCP_RUN_OAUTH)
    if (resolvedCall.problem !== undefined) {
      const step = failRow(target, mcpCallProblemText(resolvedCall.problem, resolvedCall.uri))
      return resolvedCall.configError ? { ...step, configError: true } : step
    }
    // A stdio row IS a command line, and a pulled project can carry any:
    // only a server the user connected from its MCP tab on this computer runs
    // unattended (`lib/mcp-stdio-trust.ts`). Checked before anything spawns.
    if (
      connect.transport === 'stdio' &&
      !(await isStdioServerTrusted({
        projectId: ctx.options.projectId,
        command: connect.command,
        args: connect.args,
        url: connect.url,
        env: connect.env,
      }))
    ) {
      return { ...failRow(target, MCP_STDIO_UNTRUSTED_MESSAGE), configError: true }
    }
    const call: McpOneShotCall = resolvedCall.call
    // Persisted with the run: credential-named header values masked.
    const shownHeaders = connect.headers
      ? Object.fromEntries(
          Object.entries(connect.headers).map(([k, v]) => [
            k,
            isCredentialHeaderName(k) ? INLINE_MASK : v,
          ]),
        )
      : undefined

    if (ctx.runState.directStop) {
      return recordCancelled(
        ctx,
        endpointId,
        endpoint,
        { method: 'MCP', url: target },
        phase,
        iteration,
        'NOT_RUN',
      )
    }
    const controller = new AbortController()
    ctx.runState.cancelInFlight = () => controller.abort()
    const outcome = await mcpCallOnce({
      connect: connect.transport === 'stdio' ? connect : { ...connect, fetch: ctx.mcpFetch },
      call,
      signal: controller.signal,
      timeoutMs: mcpTimeoutMs,
    }).finally(() => {
      ctx.runState.cancelInFlight = null
    })
    if (outcome.cancelled) {
      return recordCancelled(
        ctx,
        endpointId,
        endpoint,
        { method: 'MCP', url: target },
        phase,
        iteration,
      )
    }

    const consoleMethod = MCP_HISTORY_METHOD[call.capability]
    // What went on the wire: tool args after the engine applied the schema.
    const sent: McpOneShotCall =
      call.capability === 'tool' && outcome.args ? { ...call, args: outcome.args } : call
    const requestBody = mcpRequestBody(sent)
    const failure = outcome.inputRequired ? MCP_RUN_INPUT_REQUIRED : outcome.error
    const response = failure ? null : mcpOutcomeToResponse(outcome)
    writeMcpRunHistory(
      ctx,
      endpointId,
      { saved, target, protocol: connect.protocol ?? 'auto', sent },
      {
        result: failure ? undefined : outcome.result,
        failure,
        durationMs: outcome.timing?.durationMs,
      },
    )
    try {
      logRequestResponse({
        protocol: 'mcp',
        method: consoleMethod,
        url: target,
        status: response ? 0 : -1,
        statusText: response ? response.statusText : (failure ?? 'No result'),
        durationMs: outcome.timing?.durationMs,
        sizeBytes: outcome.timing?.sizeBytes,
        requestHeaders: shownHeaders,
        requestBody,
        responseBody: response?.body,
        error: failure ? { message: failure } : undefined,
        tabId: consoleTag.tabId,
        meta: { ...consoleTag.meta, capability: call.capability, name: outcome.name },
        secrets: liveSecretValues(ctx.scopes),
      })
    } catch {
      /* logger must never break the run */
    }
    if (!response) {
      return failRow(target, failure ?? 'The MCP call returned no result', {
        duration: outcome.timing?.durationMs ?? 0,
        requestHeaders: ctx.persistResponses ? shownHeaders : undefined,
        requestBody: ctx.persistResponses ? requestBody : undefined,
      })
    }

    // Post-response scripts see `pm.response` (HTTP-shaped) + `pm.mcp`.
    const info = mcpScriptInfo(outcome) ?? undefined
    scriptCtx.eventName = 'test'
    for (const s of postScripts) {
      scriptCtx.envUpdates = {}
      scriptCtx.globalUpdates = {}
      scriptCtx.vaultUpdates = {}
      scriptCtx.varUpdates = {}
      await runUserScript(s, scriptCtx, null, { normalized: response, mcp: info })
      mergeScriptUpdates(scriptCtx, ctx)
    }
    const declarative = runAssertionsMainProcess(
      schema.assertions ?? [],
      {
        status: response.code,
        statusText: response.statusText,
        headers: response.headers,
        body: response.body,
        bodySize: response.responseSize,
        timing: { total: response.responseTime },
      },
      stepVars(ctx, ctx.iterationData[iter]),
    )
    const assertionResults: AssertionResult[] = [
      ...declarative,
      ...scriptCtx.testResults.map(scriptTestToAssertion),
    ]
    const result: EndpointRunResult = {
      ...rowBase,
      url: target,
      status: response.code,
      statusText: response.statusText,
      duration: response.responseTime,
      passed: assertionResults.filter((a) => a.passed).length,
      failed: assertionResults.filter((a) => !a.passed).length,
      skipped: 0,
      assertions: assertionResults,
      error: scriptCtx.scriptError
        ? `Post-response script error: ${scriptCtx.scriptError}`
        : undefined,
      responseSize: response.responseSize,
      responseBody: ctx.persistResponses ? response.body : undefined,
      responseHeaders: ctx.persistResponses ? response.headers : undefined,
      requestHeaders: ctx.persistResponses ? shownHeaders : undefined,
      requestBody: ctx.persistResponses ? requestBody : undefined,
      consoleLogs: logsOf(),
    }
    const outcomeStep = recordStep(ctx, result)
    return { ...outcomeStep, nextRequestName: scriptCtx.nextRequestName }
  } catch (e) {
    // Never crash the run: anything unexpected is this row's failure.
    return failRow(mcpDisplayTarget(saved.transport, saved.url), (e as Error).message)
  }
}

/**
 * The History row of an MCP run step — what HTTP run steps write
 * (`runEndpointStep`, same scope ids), in the restorable `{ mcp: … }` shape
 * Send's History stores (`mcp.handler.ts`, issue #166), built by the shared
 * `mcpHistoryRequest` with the same mask. Status 0 = a result, -1 = failed.
 */
function writeMcpRunHistory(
  ctx: RunContext,
  endpointId: string,
  req: { saved: SavedMcpRequest; target: string; protocol: string; sent: McpOneShotCall },
  res: { result: unknown; failure?: string; durationMs?: number },
): void {
  try {
    const { sent } = req
    const snapshot = mcpHistoryRequest(
      { transport: req.saved.transport, url: req.target, protocol: req.protocol },
      sent.capability === 'resource'
        ? { capability: 'resource', uri: sent.uri }
        : { capability: sent.capability, name: sent.name, args: sent.args },
      MASKED_VALUE,
    )
    let responseSnapshot: string | undefined
    if (res.failure) responseSnapshot = JSON.stringify({ error: res.failure })
    else if (ctx.persistResponses) {
      const body = JSON.stringify(res.result) ?? ''
      responseSnapshot = body.length <= 500_000 ? body : undefined
    }
    historyRepo.addHistory({
      workspace_id: ctx.options.workspaceId,
      project_id: ctx.options.projectId,
      endpoint_id: endpointId,
      protocol: 'mcp',
      method: MCP_HISTORY_METHOD[sent.capability],
      url: req.target,
      status_code: res.failure ? -1 : 0,
      duration_ms: res.durationMs,
      request_snapshot: JSON.stringify({ mcp: snapshot }),
      response_snapshot: responseSnapshot,
      // A value a script of this run wrote to a secret variable is not in the
      // DB yet — the inventory `addHistory` masks from would miss it.
      extra_secrets: liveSecretValues(ctx.scopes),
    })
  } catch {
    // History save failure should not affect runner
  }
}

/**
 * Run a run-level hook script (`runPreScript` / `runPostScript`) once. Any
 * `pm.test()` the hook registers is surfaced as a synthetic result row so its
 * failures are visible in the report — under the hook's own phase, which means
 * a teardown hook can't flip the run verdict either.
 */
async function runHookScript(
  ctx: RunContext,
  script: string,
  phase: RunPhase,
  endpointId: string,
  label: string,
  hook: { run?: (live: SecretScopes) => PmRunBacking; signal?: AbortSignal } = {},
): Promise<StepOutcome | null> {
  if (!script || !script.trim()) return null
  const startedAt = Date.now()
  await readScriptPermission(ctx)
  const scriptCtx = newScriptContext(ctx, ctx.iterationData[0] ?? {}, 0, ctx.iterations)
  scriptCtx.consoleTag = runConsoleTag(ctx, { step: label, phase })
  scriptCtx.projectId = ctx.options.projectId
  // `pm.run` gets THIS script's live scopes: a secret it writes (pm.vault.set,
  // a secret-marked env key) is only merged into the run after it returns.
  if (hook.run) scriptCtx.run = hook.run(scriptCtx)
  if (hook.signal) scriptCtx.signal = hook.signal
  // A hook that THROWS at top level (a bad await, a failed token fetch) must be
  // visible: without this the exception escaped the run, no row was recorded,
  // and a "Run setup script" that never fetched its token looked like nothing
  // happened. `pm.test` failures are already captured inside runUserScript.
  await runUserScript(script, scriptCtx, null)
  // `runUserScript` records a top-level throw instead of propagating it (per-
  // request scripts log and carry on). A run-level hook must not: a setup hook
  // that failed to fetch its token used to leave no row at all, and the
  // synthetic row it does leave scored as a PASS.
  const scriptError = scriptCtx.scriptError
  mergeScriptUpdates(scriptCtx, ctx)

  const assertions: AssertionResult[] = scriptCtx.testResults.map(scriptTestToAssertion)
  const passed = assertions.filter((a) => a.passed).length
  const failed = assertions.length - passed
  // Tallying happens in recordStep (phase-aware).

  return recordStep(ctx, {
    endpointId,
    endpointName: label,
    method: '',
    url: '',
    // A hook is a script, not a request: `status: null` would make the
    // no-assertion fallback in `endpointDidPass` read `0 < 400` and score a
    // hook that blew up as a PASS. 200 says "the script itself ran"; a real
    // failure is carried by `error`, which outranks everything.
    status: scriptError ? null : 200,
    statusText: 'SCRIPT',
    duration: Date.now() - startedAt,
    passed,
    failed,
    skipped: 0,
    assertions,
    error: scriptError,
    iteration: undefined,
    phase,
    // Run-level hooks log too, and theirs is the output users reach for first
    // when a setup script misbehaves.
    consoleLogs: scriptCtx.consoleLogs.length > 0 ? scriptCtx.consoleLogs : undefined,
  })
}

/**
 * TEARDOWN — the guarantee at the heart of issue #72.
 *
 * Reached from a `finally`, so it executes after a normal finish, after a
 * stopOnError abort, after a transport error, and after the user pressed Stop.
 * It never throws (a broken cleanup must not swallow the report) and it never
 * runs twice (single call site + `teardownRan` latch). A SECOND Stop sets
 * `abortTeardown` and the loop bails immediately, so a hanging cleanup endpoint
 * can't hold the UI hostage.
 */
async function runTeardownPhase(
  ctx: RunContext,
  ids: string[],
  postScript?: string,
): Promise<void> {
  const runState = ctx.runState
  runState.teardownStarted = true
  sendPhaseStarted('teardown', ctx.options)
  for (const [i, id] of ids.entries()) {
    if (runState.abortTeardown) {
      // An explicit hard stop cut cleanup short. Say which steps were left
      // undone rather than ending the report mid-list.
      runState.teardownSkipped = true
      for (const remaining of ids.slice(i)) recordNotRun(ctx, remaining, 'teardown')
      return
    }
    try {
      await runEndpointStep(ctx, id, 'teardown', 0)
    } catch (e) {
      // Defensive: runEndpointStep already converts request failures into
      // results. Anything escaping here is a bug in the runner itself — record
      // it rather than losing the whole report.
      recordStep(ctx, {
        endpointId: id,
        endpointName: 'Teardown',
        method: '',
        url: '',
        status: null,
        statusText: '',
        duration: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        assertions: [],
        error: (e as Error).message,
        phase: 'teardown',
      })
    }
    // Teardown deliberately ignores stopOnError: cleanup is best-effort, so a
    // failing step must not prevent the remaining cleanup from running.
    if (
      ctx.options.delay &&
      ctx.options.delay > 0 &&
      !runState.shouldStop &&
      ctx.emitted < ctx.total
    ) {
      await interruptibleDelay(ctx.options.delay, runState)
    }
  }
  if (postScript) {
    if (runState.abortTeardown) {
      // Skipping the run-teardown script is itself a skipped piece of cleanup —
      // the case where two teardown REQUESTS ran but the script silently did
      // not, which is what made the behaviour look random.
      runState.teardownSkipped = true
    } else {
      try {
        await runHookScript(ctx, postScript, 'teardown', RUN_POST_SCRIPT_ID, 'Run teardown script')
      } catch (e) {
        console.error('[runner] run teardown script failed:', (e as Error).message)
      }
    }
  }
}

/** Synthetic ids for the run-level hook rows (never collide with a real id). */
const RUN_PRE_SCRIPT_ID = '__run_pre_script__'
const RUN_POST_SCRIPT_ID = '__run_post_script__'
const RUN_FAIL_SCRIPT_ID = '__run_fail_script__'

/**
 * The run FAIL script (issue #267) — once per run, after the teardown requests
 * and the run teardown script, only when the run reads as FAILED.
 *
 * "Failed" is the in-app verdict (`summarizeRun` → `endpointDidPass`, setup +
 * main rows): a teardown-only failure leaves a run green and never fires it.
 * A hard stop ("Stop now" / Skip teardown) skips it like the rest of cleanup —
 * the user asked for nothing after the click, and the report is not a finished
 * artifact. Its row is a TEARDOWN row, so it can never move the verdict
 * counters; only a direct Stop during the hook moves `stopReason` (to
 * `stoppedImmediately`, set by the caller from the return value).
 *
 * `pm.run` gets a snapshot of the results as they stood BEFORE the hook (no
 * own row) and exports through `buildRunReport` — the Export buttons' one
 * generator — with the run's AND the hook's own live secret values in the mask
 * context (a value a script wrote to a secret variable is not in the DB yet).
 *
 * A direct Stop during the hook aborts its in-flight `pm.sendRequest` calls
 * (awaited or fire-and-forget) via `cancelInFlight`; a graceful Stop does not
 * (same promise as cleanup). Never throws — it runs from a `finally`.
 * Returns true when a direct Stop arrived while the hook ran.
 */
async function runFailHook(
  ctx: RunContext,
  script: string | undefined,
  startedAt: number,
  stopReason: RunStopReason | undefined,
): Promise<boolean> {
  const runState = ctx.runState
  // A corrupt payload (non-string) must not throw out of the `finally`.
  if (typeof script !== 'string' || !script.trim()) return false
  if (runState.abortTeardown || runState.directStop) return false
  const snapshot = ctx.results.slice()
  const summary = summarizeRun(snapshot)
  if (summary.failed === 0) return false

  const controller = new AbortController()
  runState.cancelInFlight = () => controller.abort()
  try {
    // The run's live secrets AND the hook script's own (a value the hook
    // itself just wrote to a secret is merged into the run only after it
    // returns) — read at export time, so a write right before the export counts.
    const run = (live: SecretScopes): PmRunBacking => {
      const secrets = (): string[] => [...liveSecretValues(ctx.scopes), ...liveSecretValues(live)]
      return {
        summary: {
          passed: summary.passed,
          failed: summary.failed,
          skipped: summary.skipped,
          errors: summary.errors,
          duration: Date.now() - startedAt,
          stopReason: stopReason ?? null,
        },
        exportJson: () =>
          buildRunReport(snapshot, 'json', {
            secrets: secrets(),
            environmentName: ctx.environmentName,
          }),
        exportHtml: () =>
          buildRunReport(snapshot, 'html', {
            secrets: secrets(),
            environmentName: ctx.environmentName,
          }),
      }
    }
    await runHookScript(ctx, script, 'teardown', RUN_FAIL_SCRIPT_ID, 'Run fail script', {
      run,
      signal: controller.signal,
    })
  } catch (e) {
    console.error('[runner] run fail script failed:', (e as Error).message)
  } finally {
    runState.cancelInFlight = null
  }
  // `runner:stop` direct, once cleanup has started, sets `abortTeardown` (not
  // `directStop`) — it was false when the hook began (checked above).
  return runState.abortTeardown
}

/**
 * Suite item ids in the suite's execution order (`listItemsBySuite`). The
 * renderer already sends that order; this protects runs whose id list was
 * frozen earlier — a scheduled task saved while suites were read with a
 * suite-wide `ORDER BY sort_order` still holds the interleaved order ("request
 * 0 of every module, then request 1…"). Applies only when every id is an item
 * of ONE suite; any other list (APIs endpoints, mixed) is returned unchanged.
 */
export function inSuiteExecutionOrder(ids: readonly string[]): string[] {
  if (ids.length < 2) return [...ids]
  let suiteId: string | null = null
  for (const id of ids) {
    const item = tsiRepo.getItemById(id)
    if (!item || (suiteId !== null && item.suite_id !== suiteId)) return [...ids]
    suiteId = item.suite_id
  }
  const rank = new Map(tsiRepo.listItemsBySuite(suiteId as string).map((it, i) => [it.id, i]))
  return [...ids].sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0))
}

/**
 * The main-flow ids whose request is marked Critical in its Settings tab
 * (issue #304) — the row's own top-level `critical` (endpoint / suite item
 * `request_schema`, saved request `metadata` lifted by `savedRequestToEndpoint`).
 */
export function criticalRequestIds(ids: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const id of ids) {
    const entity = getRunnableEntity(id)
    if (!entity) continue
    if (readRequestSettings(parseJsonSafe<unknown>(entity.row.request_schema, {})).critical) {
      out.add(id)
    }
  }
  return out
}

/**
 * Set a row's Critical flag from the run sequence (issue #315), which holds
 * only ids. Same lookup order as `getRunnableEntity`, same column as the
 * Settings tab's Ctrl+S.
 */
export function setRequestCritical(id: string, critical: boolean): void {
  const endpoint = endpointRepo.getEndpointById(id)
  if (endpoint) {
    endpointRepo.updateEndpoint(id, {
      request_schema: withCriticalFlag(endpoint.request_schema, critical),
    })
    return
  }
  const saved = endpointRepo.getSavedRequestById(id)
  if (saved) {
    endpointRepo.updateSavedRequest(id, { metadata: withCriticalFlag(saved.metadata, critical) })
    return
  }
  const item = tsiRepo.getItemById(id)
  if (!item) throw new NotFoundError('Request not found')
  tsiRepo.updateItem(id, { request_schema: withCriticalFlag(item.request_schema, critical) })
}

async function executeCollection(rawOptions: RunnerExecuteOptions): Promise<RunnerReport> {
  const options: RunnerExecuteOptions = {
    ...rawOptions,
    endpointIds: inSuiteExecutionOrder(rawOptions.endpointIds),
    ...(Array.isArray(rawOptions.setupEndpointIds)
      ? { setupEndpointIds: inSuiteExecutionOrder(rawOptions.setupEndpointIds) }
      : {}),
    ...(Array.isArray(rawOptions.teardownEndpointIds)
      ? { teardownEndpointIds: inSuiteExecutionOrder(rawOptions.teardownEndpointIds) }
      : {}),
  }
  const runId = String(nextRunId++)
  const runState: RunState = {
    shouldStop: false,
    abortTeardown: false,
    directStop: false,
    cancelInFlight: null,
    teardownStarted: false,
    teardownSkipped: false,
    runTabId: options.runTabId,
    projectId: options.projectId,
    scheduled: options.source === 'Scheduler',
  }
  activeRuns.set(runId, runState)

  const startedAt = Date.now()
  const results: EndpointRunResult[] = []
  const iterationData = options.iterationData ?? []
  const iterations =
    iterationData.length > 0 ? iterationData.length : Math.max(1, options.iterations ?? 1)
  const stopOnError = options.stopOnError ?? false
  const persistResponses = options.persistResponses ?? true
  const endpointsPerIteration = options.endpointIds.length
  // Setup + teardown are per-RUN, not per-iteration (issue #72): "prepare this
  // run / clean up after this run" is what teams model with Setup / Teardown
  // folders today, and multiplying them by the iteration count would create
  // duplicate fixtures.
  const setupIds = Array.isArray(options.setupEndpointIds) ? options.setupEndpointIds : []
  const teardownIds = Array.isArray(options.teardownEndpointIds) ? options.teardownEndpointIds : []
  const hookRows = (options.runPreScript?.trim() ? 1 : 0) + (options.runPostScript?.trim() ? 1 : 0)
  const total = setupIds.length + endpointsPerIteration * iterations + teardownIds.length + hookRows

  // Load environment variables for interpolation.
  //
  // Auto-run paths (right-click → Run from APIs tree, Suite Run from Tests
  // panel) don't carry an explicit `environmentId`. Without a fallback the
  // runner ran with empty env vars and produced unresolved `{{var}}`
  // payloads — the headline bug for this commit. Fall back to whatever the
  // project has registered as the active environment so the runner output
  // matches what "Send" would produce for the same request.
  // `null` is "no environment", said on purpose (Run Again of a run that used
  // none, issue #361): no fallback then.
  let effectiveEnvId = options.environmentId || undefined
  if (!effectiveEnvId && options.environmentId !== null && options.projectId) {
    try {
      const row = getDb()
        .prepare('SELECT id FROM environments WHERE project_id = ? AND is_active = 1 LIMIT 1')
        .get(options.projectId) as { id: string } | undefined
      effectiveEnvId = row?.id || undefined
    } catch {
      /* no active env — fall through with globals-only resolution */
    }
  }
  // The NAME of the environment this run uses, snapshotted now (issue #307):
  // history, the report and every export show it, and a later rename / delete
  // must not rewrite them. '' = no environment (also for an explicit id that
  // no longer exists — the run resolves no environment variables then).
  let environmentName = ''
  try {
    environmentName = snapshotRunEnvironmentName(getDb(), effectiveEnvId, options.projectId ?? null)
  } catch {
    /* no DB (headless) — the run itself resolves no environment either */
  }
  const loadedScopes = loadEnvVarScopes({
    environmentId: effectiveEnvId,
    projectId: options.projectId,
  })
  const scopes: RunVarScopes = {
    globals: loadedScopes.globals,
    environment: loadedScopes.environment,
    vaultKeys: new Set(loadedScopes.vaultKeys),
    environmentActive: !!effectiveEnvId,
    locals: {},
  }
  const envVars = mergedRunVars(scopes)

  // Project-level auth + cascade scripts (inheritance). Loaded once per run.
  // `projectSettings` feeds the script cascade (project → folder → request);
  // `projectAuth` is the bottom fallback when a request's auth is 'inherit' and
  // no ancestor folder sets one. Best-effort — undefined in headless contexts.
  const projectSettings = await loadProjectSettings(options.projectId)
  const projectAuth = projectAuthToAuthConfig(projectSettings?.auth)
  // The HTTP timeout chain below a request's own (issue #185) — what Send
  // reads from `project.<id>.settings` and `defaultTimeout`.
  const inheritedTimeouts: InheritedTimeouts = {
    project: projectSettings?.requestTimeout,
    app: await loadAppDefaultTimeout(),
  }
  // SSL verification / redirects / TLS / proxy below a request's own (issue
  // #287) — Run used to hard-code `?? true` and never read the project or app.
  const inheritedNetwork = inheritedNetworkFor(projectSettings, await loadAppNetworkDefaults())

  // Run-level accumulators for every variable a script writes. `envVars` is
  // mutated in place so updates flow to *later requests within this run*; these
  // two records additionally capture the net deltas so they can be persisted to
  // the DB after the run (Postman "Keep variable values") and returned to the
  // renderer to refresh its in-memory env store (issue #12).
  const runEnvUpdates: Record<string, string> = {}
  const runGlobalUpdates: Record<string, string> = {}
  const runVaultUpdates: Record<string, string | null> = {}

  const totals: RunTotals = {
    totalAssertions: 0,
    passedAssertions: 0,
    failedAssertions: 0,
    passedEndpoints: 0,
    failedEndpoints: 0,
    teardownPassedEndpoints: 0,
    teardownFailedEndpoints: 0,
    teardownPassedAssertions: 0,
    teardownFailedAssertions: 0,
  }

  const ctx: RunContext = {
    options,
    runState,
    envVars,
    scopes,
    projectSettings,
    inheritedTimeouts,
    inheritedNetwork,
    mcpFetch: createProjectFetch({
      projectId: options.projectId,
      sslVerification: resolveSslVerification(
        null,
        inheritedNetwork.sslVerification?.project,
        inheritedNetwork.sslVerification?.app,
      ),
      tls: inheritedNetwork.tls,
    }),
    projectAuth,
    iterationData,
    iterations,
    persistResponses,
    runEnvUpdates,
    runGlobalUpdates,
    runVaultUpdates,
    results,
    totals,
    total,
    emitted: 0,
    criticalIds: criticalRequestIds(options.endpointIds),
    environmentName,
    // A Scheduler tick never prompts: the state is only read.
    scriptsBlocked: await isProjectScriptsBlocked(options.projectId),
  }

  let stopReason: RunStopReason | undefined
  let orchestrationError: unknown

  try {
    // ── Run-level pre script + setup phase ──────────────────────
    const preOutcome = await runHookScript(
      ctx,
      options.runPreScript ?? '',
      'setup',
      RUN_PRE_SCRIPT_ID,
      'Run setup script',
    )
    // A failed SETUP step skips the flow whether or not "Stop run if an error
    // occurs" is checked. Setup is the run's precondition, not one of its steps:
    // if the fixture that creates the record failed, every later assertion is
    // measuring the wrong world, and the failures it reports are noise. Teardown
    // still runs — it is in the `finally` below, and cleanup is exactly what a
    // half-finished setup needs.
    let abortPrimary = preOutcome !== null && !preOutcome.didPass
    if (abortPrimary) stopReason = 'setupFailed'

    // How far each phase got, so the steps that never ran can be reported
    // instead of simply missing from the report (see recordNotRun).
    let setupAttempted = 0
    let mainAbortedAt: { iter: number; index: number } | null = null

    for (const id of setupIds) {
      if (abortPrimary) break
      if (runState.shouldStop) {
        stopReason = 'cancelled'
        abortPrimary = true
        break
      }
      setupAttempted += 1
      const outcome = await runEndpointStep(ctx, id, 'setup', 0)
      if (!outcome.didPass && !outcome.skipped) {
        abortPrimary = true
        stopReason = 'setupFailed'
      }
      if (options.delay && options.delay > 0 && !runState.shouldStop && ctx.emitted < total) {
        await interruptibleDelay(options.delay, runState)
      }
    }

    // ── Main flow ───────────────────────────────────────────────
    // Flow-control map (built once): request NAME → first index in the run list.
    // pm.execution.setNextRequest(name) jumps to the first case-insensitive match.
    const nameToIndex = new Map<string, number>()
    options.endpointIds.forEach((id, idx) => {
      const nm = (getRunnableEntity(id)?.row.name ?? '').trim().toLowerCase()
      if (nm && !nameToIndex.has(nm)) nameToIndex.set(nm, idx)
    })

    outer: for (let iter = 0; iter < iterations && !abortPrimary; iter++) {
      // Bound jumps so a setNextRequest cycle can't hang the run.
      let flowVisits = 0
      const maxVisits = endpointsPerIteration * 10 + 50
      for (let j = 0; j < endpointsPerIteration; j++) {
        if (runState.shouldStop) {
          stopReason = 'cancelled'
          mainAbortedAt = { iter, index: j - 1 }
          break outer
        }
        if (++flowVisits > maxVisits) {
          console.warn(
            `[runner] flow-control visit budget (${maxVisits}) exhausted; stopping iteration ${iter + 1}`,
          )
          break
        }

        // Endpoint id is keyed by the inner loop only — endpointIds has
        // `endpointsPerIteration` elements and is reused across iterations.
        const outcome = await runEndpointStep(ctx, options.endpointIds[j], 'main', iter)

        // A critical request that did not pass (issue #304) ends the WHOLE run
        // — every remaining iteration included, exactly like stopOnError —
        // whatever the run-level switch says. Checked before flow control: a
        // setNextRequest() from the failing request neither rescues the run nor
        // moves `j` (the not-run rows below are counted from it). Teardown
        // still runs (finally).
        if (outcome.criticalStop) {
          stopReason = 'criticalFailed'
          mainAbortedAt = { iter, index: j }
          break outer
        }

        if (!outcome.skipped) {
          // Flow control: honour pm.execution.setNextRequest(name|null) from this
          // request's scripts. null = stop this iteration; a name = jump to that
          // request (first case-insensitive match); unknown name = warn + continue
          // linearly. The visit budget above guards against cycles. (skipRequest +
          // setNextRequest combos aren't honoured — skip short-circuits earlier.)
          const nextName = outcome.nextRequestName
          if (nextName === null) break
          if (typeof nextName === 'string' && nextName.trim()) {
            const target = nameToIndex.get(nextName.trim().toLowerCase())
            if (target == null) {
              console.warn(
                `[runner] setNextRequest("${nextName}") — no request with that name; continuing linearly`,
              )
            } else {
              j = target - 1 // the for-loop's j++ lands execution on `target`
            }
          }

          if (stopOnError && !outcome.didPass && !outcome.configError) {
            stopReason = 'stopOnError'
            mainAbortedAt = { iter, index: j }
            break outer
          }
        }

        // Delay between requests if configured
        if (options.delay && options.delay > 0 && ctx.emitted < total && !runState.shouldStop) {
          await interruptibleDelay(options.delay, runState)
        }
      }

      // Delay BETWEEN ITERATIONS (issue #89) — on top of the per-request delay
      // that has just been applied after this iteration's last request. Skipped
      // after the final iteration: nothing follows it, so the wait would only
      // add dead time before the report appears.
      const iterationDelay = options.iterationDelay ?? 0
      if (iterationDelay > 0 && iter < iterations - 1 && !runState.shouldStop) {
        await interruptibleDelay(iterationDelay, runState)
      }
    }

    // ── Report the steps that never ran ─────────────────────────
    // A stopped run used to simply omit them: pick 12 requests, cancel after 3,
    // and the report showed 3 rows with Skipped stuck at 0 — indistinguishable
    // from a 3-request suite. Only ABORTS produce these rows; a deliberate
    // `pm.execution.setNextRequest(null)` ends its iteration by design and would
    // otherwise fill the report with noise on every use.
    for (const id of setupIds.slice(setupAttempted)) {
      recordNotRun(ctx, id, 'setup')
    }
    if (abortPrimary) {
      // Setup failed or was cancelled: the whole flow never started.
      for (let iter = 0; iter < iterations; iter++) {
        for (const id of options.endpointIds) recordNotRun(ctx, id, 'main', iter)
      }
    } else if (mainAbortedAt) {
      const { iter, index } = mainAbortedAt
      for (let j = index + 1; j < endpointsPerIteration; j++) {
        recordNotRun(ctx, options.endpointIds[j], 'main', iter)
      }
      for (let next = iter + 1; next < iterations; next++) {
        for (const id of options.endpointIds) recordNotRun(ctx, id, 'main', next)
      }
    }
  } catch (e) {
    // An escape from the phase orchestration itself. Remember it, finish
    // teardown, then rethrow — cleanup must not be lost to a runner bug.
    orchestrationError = e
  } finally {
    // GUARANTEED teardown — single call site, so it can never run twice.
    await runTeardownPhase(ctx, teardownIds, options.runPostScript)
    // Only when cleanup was actually left unfinished — see RunState.teardownSkipped.
    if (runState.teardownSkipped) stopReason = 'teardownAborted'
    // A hard stop outranks it: the user asked for "nothing after this click",
    // and reporting that as "cleanup was abandoned" describes a consequence as
    // though it were the cause.
    if (runState.directStop) stopReason = 'stoppedImmediately'
    // The run FAIL script (issue #267): after teardown + the teardown script,
    // with the FINAL stop reason, while the run is still registered so a
    // direct Stop can reach its pending sends. Not after an orchestration
    // error — the report is not a finished artifact then.
    if (!orchestrationError) {
      // A direct Stop DURING the hook aborts its in-flight sends. The hook runs
      // after cleanup, so this is `teardownAborted` ("cleanup was already
      // running and the rest was abandoned"), not `stoppedImmediately` (which
      // says cleanup never ran) and not the reason the run had before the hook.
      if (await runFailHook(ctx, options.runFailScript, startedAt, stopReason)) {
        stopReason = 'teardownAborted'
      }
    }
    // Always release the run slot, even on exception — without this an
    // unhandled error would leave the run permanently registered and
    // any "is this run still going?" check would forever say yes.
    activeRuns.delete(runId)
  }

  if (orchestrationError) throw orchestrationError

  // Persist script-written variables back to the DB (Postman "Keep variable
  // values", default on). Mirrors the renderer's Send-path
  // `environment.store.applyScriptUpdates` so a token fetched once survives
  // across separate folder runs and shows up in the env editor (issue #12).
  if (options.keepVariableValues !== false) {
    persistRunVariableUpdates(
      effectiveEnvId,
      options.projectId,
      runEnvUpdates,
      runGlobalUpdates,
      runVaultUpdates,
    )
  }

  const { totalAssertions, passedAssertions, failedAssertions, passedEndpoints, failedEndpoints } =
    totals
  // Rows that feed the verdict — the denominator for passed/failed. Teardown
  // and hook rows are reported separately (they can neither rescue nor sink a
  // run), so counting them here would make every summary fail to add up.
  const primaryRowCount = results.filter(countsTowardRunVerdict).length

  // Keys whose values the report must not carry (secret variables, the run's
  // vault keys — deleted ones included).
  const reportSecretKeys = runSecretKeys([...scopes.vaultKeys, ...Object.keys(runVaultUpdates)])

  const completedAt = Date.now()
  const durationMs = completedAt - startedAt
  const avgRespTime =
    results.length > 0
      ? Math.round(results.reduce((sum, r) => sum + r.duration, 0) / results.length)
      : 0

  // What this run was started with, for Run Again (issue #361): the environment
  // it RESOLVED (explicit or the active one; an id that no longer exists ran
  // with none) and the suite its ids are items of.
  let planEnvironmentId: string | null = null
  try {
    planEnvironmentId = existingEnvironmentId(getDb(), effectiveEnvId, options.projectId)
  } catch {
    /* no DB (headless) — the run resolved no environment either */
  }
  const runPlan = buildRunPlan(options, {
    environmentId: planEnvironmentId,
    suiteId: suiteOfRunIds([...setupIds, ...options.endpointIds, ...teardownIds]),
  })

  // Save to runner_history
  try {
    const db = getDb()
    const { randomUUID } = require('crypto')
    db.prepare(
      `
      INSERT INTO runner_history (id, project_id, environment_name, source, iterations, duration_ms,
        total_endpoints, passed_endpoints, failed_endpoints, total_tests, passed_tests, failed_tests,
        skipped_tests, avg_resp_time, results_json, started_at, folder_name, source_label,
        scheduled_task_id, run_plan)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      randomUUID(),
      options.projectId,
      environmentName,
      options.source || 'Runner',
      iterations,
      durationMs,
      // Count only the rows the verdict counters cover, so a history row's
      // total / passed / failed still add up. Teardown + hook rows live in
      // results_json and are surfaced from there.
      primaryRowCount,
      passedEndpoints,
      failedEndpoints,
      totalAssertions,
      passedAssertions,
      failedAssertions,
      results.reduce((acc, r) => acc + (isSkippedStep(r) ? r.skipped || 0 : 0), 0),
      avgRespTime,
      JSON.stringify(results),
      startedAt,
      options.folderName || null,
      options.sourceLabel || null,
      options.scheduledTaskId || null,
      JSON.stringify(runPlan),
    )
  } catch {
    // History save failure should not affect runner
  }

  return {
    projectId: options.projectId,
    startedAt,
    completedAt,
    totalEndpoints: primaryRowCount,
    passedEndpoints,
    failedEndpoints,
    totalAssertions,
    passedAssertions,
    failedAssertions,
    results,
    // The renderer only needs the KEYS (to refetch) and keeps this report in
    // sessionStorage: the value of a secret variable never rides along — a
    // pm.vault one (issue #281) or a plain set of a secret variable (security).
    envUpdates: reportUpdates(runEnvUpdates, reportSecretKeys),
    globalUpdates: reportUpdates(runGlobalUpdates, reportSecretKeys),
    teardownPassedEndpoints: totals.teardownPassedEndpoints,
    teardownFailedEndpoints: totals.teardownFailedEndpoints,
    teardownPassedAssertions: totals.teardownPassedAssertions,
    teardownFailedAssertions: totals.teardownFailedAssertions,
    stopReason,
    environmentName,
    runPlan,
  }
}

/**
 * Merge a single script execution's writes into the run-level state: the live
 * `envVars` map (so later requests in this run resolve the new values) and the
 * persisted-delta accumulators. Called after both pre- and post-scripts.
 */
function mergeScriptUpdates(ctx: ScriptContext, run: RunContext): void {
  const { scopes } = run
  for (const [k, v] of Object.entries(ctx.envUpdates)) {
    // '' is both "set to empty" and the unset marker; kept as '' like before.
    scopes.environment[k] = v
    run.runEnvUpdates[k] = v
  }
  for (const [k, v] of Object.entries(ctx.globalUpdates)) {
    scopes.globals[k] = v
    run.runGlobalUpdates[k] = v
    // A plain project-variable write after a vault one is the last word.
    if (!(k in ctx.vaultUpdates)) delete run.runVaultUpdates[k]
  }
  for (const [k, v] of Object.entries(ctx.vaultUpdates)) {
    run.runVaultUpdates[k] = v
    if (v === null) scopes.vaultKeys.delete(k)
    else scopes.vaultKeys.add(k)
  }
  // varUpdates (pm.variables.set) propagate within the run only — into the
  // local layer so later requests resolve them, but NOT into runEnvUpdates,
  // so they never reach persistRunVariableUpdates / the DB.
  for (const [k, v] of Object.entries(ctx.varUpdates)) {
    if (v === '') delete scopes.locals[k]
    else scopes.locals[k] = v
  }
  // Rebuild the merged view IN PLACE: every step holds this same object.
  // Precedence global < environment < local — a `pm.globals.set` no longer
  // shadows an environment variable of the same name (it used to: the last
  // write won, whatever its scope).
  const merged = mergedRunVars(scopes)
  for (const k of Object.keys(run.envVars)) {
    if (!Object.hasOwn(merged, k)) delete run.envVars[k]
  }
  Object.assign(run.envVars, merged)
}

/**
 * Write the net variable deltas of a run back to the database: environment
 * writes go to the project's active environment, global writes to the project's
 * globals (creating rows that don't exist yet, updating the current `value`
 * column of those that do). `vaultUpdates` (issue #281) are applied last and
 * win for their keys: a value makes the project variable secret (sealed at
 * rest by the repo), null deletes it — the Send path's `applyScriptUpdates`
 * rule. Best-effort — a persistence failure must never fail the run or lose
 * the report, so everything is wrapped in try/catch.
 */
function persistRunVariableUpdates(
  environmentId: string | undefined,
  projectId: string,
  envUpdates: Record<string, string>,
  globalUpdates: Record<string, string>,
  vaultUpdates: Record<string, string | null> = {},
): void {
  // ── Active-environment variables ───────────────────────────────
  const envKeys = Object.keys(envUpdates)
  if (environmentId && envKeys.length > 0) {
    try {
      const byKey = new Map(envRepo.getVariablesByEnvironment(environmentId).map((r) => [r.key, r]))
      for (const key of envKeys) {
        const row = byKey.get(key)
        if (row) {
          envRepo.updateVariable(row.id, { value: envUpdates[key] })
        } else {
          envRepo.createVariable({ environment_id: environmentId, key, value: envUpdates[key] })
        }
      }
    } catch (e) {
      console.error('[runner] persist env variable updates failed:', (e as Error).message)
    }
  }

  // ── Project globals ────────────────────────────────────────────
  const globalKeys = Object.keys(globalUpdates).filter((k) => !(k in vaultUpdates))
  const vaultKeys = Object.keys(vaultUpdates)
  if (projectId && globalKeys.length + vaultKeys.length > 0) {
    try {
      const byKey = new Map(envRepo.getGlobalVariablesByProject(projectId).map((r) => [r.key, r]))
      let workspaceId: string | undefined
      for (const key of [...globalKeys, ...vaultKeys]) {
        const row = byKey.get(key)
        const vaultValue = key in vaultUpdates ? vaultUpdates[key] : undefined
        if (vaultValue === null) {
          // pm.vault.unset — only a secret variable is the vault's to delete.
          if (row && row.secret === 1) envRepo.deleteGlobalVariable(row.id)
          continue
        }
        const value = vaultValue ?? globalUpdates[key]
        const secret = vaultValue !== undefined ? { secret: true } : {}
        if (row) {
          envRepo.updateGlobalVariable(row.id, { value, ...secret })
        } else {
          // Creating a row needs the FK workspace_id — derive it once from the
          // project (the renderer scopes globals per-project, so we match that).
          if (workspaceId === undefined) {
            const proj = getDb()
              .prepare('SELECT workspace_id FROM projects WHERE id = ?')
              .get(projectId) as { workspace_id: string } | undefined
            workspaceId = proj?.workspace_id ?? ''
          }
          if (workspaceId) {
            envRepo.createGlobalVariable({
              workspace_id: workspaceId,
              project_id: projectId,
              key,
              value,
              ...secret,
            })
          }
        }
      }
    } catch (e) {
      console.error('[runner] persist global variable updates failed:', (e as Error).message)
    }
  }
}

// ─── Public API for scheduler ─────────────────────────────────────

export async function executeCollectionForScheduler(
  options: RunnerExecuteOptions,
): Promise<RunnerReport> {
  return executeCollection({ ...options, source: 'Scheduler' })
}

// ─── Register Handlers ───────────────────────────────────────────

export function registerRunnerHandlers(): void {
  ipcMain.handle('runner:execute', async (_event, options: RunnerExecuteOptions) => {
    try {
      // Basic payload validation — the renderer is trusted but a bad
      // sessionStorage payload (corrupted by another tab, downgrade from a
      // previous version) shouldn't crash the main process.
      if (!options || !Array.isArray(options.endpointIds) || options.endpointIds.length === 0) {
        return { success: false, error: 'No endpoints to run' }
      }
      if (typeof options.projectId !== 'string' || !options.projectId) {
        return { success: false, error: 'Missing projectId' }
      }
      // Setup / teardown ids go through the SAME validation + ownership guard
      // as the main flow — a cleanup request is still a request, and a run-level
      // hook must not become a way to reach another project's endpoints.
      const allIds = [
        ...options.endpointIds,
        ...(Array.isArray(options.setupEndpointIds) ? options.setupEndpointIds : []),
        ...(Array.isArray(options.teardownEndpointIds) ? options.teardownEndpointIds : []),
      ]
      for (const id of allIds) {
        if (typeof id !== 'string' || !id) {
          return { success: false, error: 'Invalid endpoint id in payload' }
        }
        // Cross-project guard via the shared ownership helper.
        if (!isRunnableInProject(id, options.projectId)) {
          return {
            success: false,
            error: `Endpoint ${id} does not belong to project ${options.projectId} — refusing to run`,
          }
        }
      }
      const report = await executeCollection(options)
      return { success: true, data: report }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle(
    'runner:stop',
    async (
      _event,
      opts?: { mode?: RunStopMode; skipTeardown?: boolean; runTabId?: string; projectId?: string },
    ) => {
      try {
        // A tab stops ITS run. A run outlives its tab (issue #317), so another
        // tab can be running, and so can a scheduled run; a Stop that reached
        // those aborted them with nothing on their tab to say why. `projectId`
        // is what makes a call addressed: `runner-main` exists in every project,
        // and a tabless runner has no `runTabId` at all. An unaddressed call has
        // no tab to speak for, so it stops everything.
        //
        // `skipTeardown` is the pre-#91 spelling of `mode: 'direct'`, still
        // accepted so an older renderer talking to a newer main doesn't
        // silently get a graceful stop when it asked to abandon cleanup.
        const direct = opts?.mode === 'direct' || opts?.skipTeardown === true
        let stopped = 0
        const addressed = opts?.projectId !== undefined
        for (const run of activeRuns.values()) {
          if (
            addressed &&
            (run.scheduled || run.projectId !== opts.projectId || run.runTabId !== opts.runTabId)
          ) {
            continue
          }
          run.shouldStop = true
          // Graceful Stop ends the flow and leaves cleanup alone — deliberately
          // including the request already on the wire, because killing it is how
          // you get the half-written state teardown is there to undo.
          //
          // Direct Stop is the opposite promise: nothing after this click runs.
          // It abandons cleanup AND aborts the socket, so the halt happens now
          // rather than whenever the current request happens to answer. Never
          // infer this from a second graceful click — see RunState.abortTeardown
          // for how reading intent off the clock made cleanup partial at random.
          if (direct) {
            run.abortTeardown = true
            // WHERE the run was when the click arrived decides which story the
            // report tells. Before cleanup this is a hard halt ("nothing after
            // the click ran"). Once cleanup is running the flow has already
            // finished on its own, and the only thing abandoned is the rest of
            // the teardown — saying "halted immediately" there would describe a
            // run that mostly completed as one that barely started.
            if (!run.teardownStarted) run.directStop = true
            run.cancelInFlight?.()
          }
          stopped++
        }
        return { success: true, data: stopped > 0 }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  ipcMain.handle('runner:setRequestCritical', (_event, id: string, critical: boolean) =>
    ipcResult(() => setRequestCritical(id, critical === true)),
  )

  ipcMain.handle('runner:export', async (_event, options: RunnerExportOptions) => {
    try {
      // ONE generator (issue #266): masked again on the way out (issue #195) —
      // live results are already masked in `recordStep`, but results handed
      // back from an older session's report, or a History row recorded before
      // masking existed, are not. `pm.run.export*` (issue #267) uses the same.
      const format = options?.format === 'html' ? 'html' : 'json'
      return {
        success: true,
        data: buildRunReport(options?.results ?? [], format, {
          environmentName: options?.environmentName,
        }),
      }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle(
    'runner:history',
    async (
      _event,
      arg:
        | string
        | { projectId: string; limit?: number; offset?: number; tab?: 'Functional' | 'Scheduled' },
    ) => {
      try {
        const db = getDb()

        // Backward-compatible: accept plain projectId string
        if (typeof arg === 'string') {
          const rows = db
            .prepare(
              'SELECT * FROM runner_history WHERE project_id = ? ORDER BY started_at DESC LIMIT 100',
            )
            .all(arg) as Array<{ environment_name?: unknown; project_id?: unknown }>
          // Legacy id rows → current name, in main (issue #307).
          return { success: true, data: withRunEnvironmentNames(db, rows) }
        }

        const { projectId, tab } = arg
        // Clamp renderer-supplied paging so a corrupted payload can't ask
        // for a million rows + blow main-process memory.
        const limit = Math.max(1, Math.min(500, arg.limit ?? 20))
        const offset = Math.max(0, arg.offset ?? 0)
        const sourceFilter =
          tab === 'Scheduled'
            ? "source = 'Scheduler'"
            : tab === 'Functional'
              ? "source != 'Scheduler'"
              : '1=1'

        const rows = db
          .prepare(
            `SELECT * FROM runner_history WHERE project_id = ? AND ${sourceFilter} ORDER BY started_at DESC LIMIT ? OFFSET ?`,
          )
          .all(projectId, limit, offset) as Array<{
          environment_name?: unknown
          project_id?: unknown
        }>

        const totalRow = db
          .prepare(
            `SELECT COUNT(*) as n FROM runner_history WHERE project_id = ? AND ${sourceFilter}`,
          )
          .get(projectId) as { n: number }

        return {
          success: true,
          data: { rows: withRunEnvironmentNames(db, rows), total: totalRow.n },
        }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  // Can a run report's plan still run in this project? Run Again's tooltip and
  // its last check before starting (issue #361).
  ipcMain.handle(
    'runner:checkRunPlan',
    async (_event, arg: { projectId?: unknown; plan?: unknown } | undefined) => {
      try {
        const projectId = arg?.projectId
        if (typeof projectId !== 'string' || !projectId) {
          return { success: false, error: 'Missing projectId' }
        }
        return { success: true, data: checkRunPlan(getDb(), arg?.plan, projectId) }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  ipcMain.handle('runner:historyStats', async (_event, projectId: string) => {
    try {
      const db = getDb()
      const row = db
        .prepare(
          `SELECT
           COUNT(*) as runs,
           COALESCE(SUM(total_endpoints), 0) as totalEndpoints,
           COALESCE(SUM(passed_endpoints), 0) as passedEndpoints,
           COALESCE(SUM(failed_endpoints), 0) as failedEndpoints
         FROM runner_history WHERE project_id = ?`,
        )
        .get(projectId) as {
        runs: number
        totalEndpoints: number
        passedEndpoints: number
        failedEndpoints: number
      }
      return { success: true, data: row }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('runner:deleteHistory', async (_event, ids: string | string[]) => {
    try {
      const db = getDb()
      const idList = Array.isArray(ids) ? ids : [ids]
      const placeholders = idList.map(() => '?').join(',')
      db.prepare(`DELETE FROM runner_history WHERE id IN (${placeholders})`).run(...idList)
      return { success: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })
}
