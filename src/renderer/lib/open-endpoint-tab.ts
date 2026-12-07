import type {
  HttpMethod,
  Protocol,
  KeyValuePair,
  RequestBody,
  AuthConfig,
  Tab,
  TestAssertion,
} from '../types'
import {
  readPathVariables,
  readPathVariablesJson,
  type PathVariableLike,
} from '../../shared/path-variables'
import { useTabsStore } from '../stores/tabs.store'
import { useRequestStore } from '../stores/request.store'
import { useResponseStore } from '../stores/response.store'
import { useSoapStore } from '../stores/soap.store'
import {
  requestStoreSettings,
  restoreProtocolFromMetadata,
  restoreRequestSettings,
} from './save-active-request'
import {
  readRequestSettings,
  readRequestSettingsJson,
  type RequestSettings,
} from '../../shared/request-settings'
import { switchActiveTab } from './activate-tab'
import { protocolMetadataOf } from '../../shared/protocol-metadata'

/** The open tab showing the row `id`, if any. */
export function findOpenTabFor(id: string): Tab | undefined {
  return useTabsStore
    .getState()
    .tabs.find(
      (tab) =>
        tab.id === `tab-${id}` ||
        tab.endpointId === id ||
        tab.savedRequestId === id ||
        tab.testSuiteItemId === id,
    )
}

/**
 * If `id` already has a tab open, focus it and report that nothing else is
 * needed.
 *
 * Every open path below finishes with `clearResponse` + a re-hydrate from the
 * DB, which is right for a tab being filled for the first time and wrong for
 * one the user is already using: `openPreviewTab` activates an existing tab
 * rather than minting a second, so those two calls landed on live state and
 * wiped the response that tab had just received — clicking a request you had
 * already sent made it look as though you never had (issue #112, the paths
 * left over after the tab strip was fixed). An open tab is the newer state,
 * unsaved edits included; the DB copy is not.
 *
 * Exported so the APIs tree can ask the same question before its own inline
 * open path, which predates this helper.
 */
export function focusOpenTabFor(id: string): boolean {
  const existing = findOpenTabFor(id)
  if (!existing) return false
  switchActiveTab(existing.id)
  return true
}

/**
 * Open an endpoint or saved request in a new (or reused) preview tab and
 * hydrate the request store with its full DB-side configuration. Shared
 * between the APIs tree (TreeView), the Tests panel (suite endpoint rows),
 * and the Runner result detail pane so all three entry points land in the
 * same editor with the same loaded state.
 *
 * The two id sources (endpoints + saved_requests) are looked up in order,
 * mirroring `getRunnableEntity` in the main process.
 */
export async function openEndpointTab(id: string): Promise<void> {
  const tabId = `tab-${id}`
  if (focusOpenTabFor(id)) return

  // Try saved_requests first — the only place users land here from manually
  // created requests is the suite tree, and we want the cheaper lookup to
  // succeed early when the id is a saved request.
  try {
    const result = (await window.api?.savedRequest?.get(id)) as {
      success: boolean
      data?: {
        id: string
        name: string
        method: string
        url: string
        protocol: string
        params?: string
        headers?: string
        body?: string
        auth?: string
        pre_script?: string
        post_script?: string
        assertions?: string
        metadata?: string
      } | null
    }
    if (result?.success && result.data) {
      const sr = result.data
      const params = (sr.params ? JSON.parse(sr.params) : []) as KeyValuePair[]
      const headers = (sr.headers ? JSON.parse(sr.headers) : []) as KeyValuePair[]
      const body = (sr.body ? JSON.parse(sr.body) : { type: 'none' }) as RequestBody
      const auth = (sr.auth ? JSON.parse(sr.auth) : { type: 'none' }) as AuthConfig
      const assertions = (sr.assertions ? JSON.parse(sr.assertions) : []) as TestAssertion[]
      // Timeout / redirects / SSL ride in `metadata` on this table (issue #185).
      const settings = readRequestSettingsJson(sr.metadata)

      useTabsStore.getState().openPreviewTab({
        id: tabId,
        name: sr.name,
        protocol: (sr.protocol || 'http') as Protocol,
        method: sr.method || 'GET',
        url: sr.url,
        savedRequestId: sr.id,
      })
      const realTabId = useTabsStore.getState().activeTabId || tabId
      useRequestStore.getState().switchToTab(realTabId)
      // Named explicitly: this runs inside an async function, and the rule is
      // that an async writer passes the tab it means (issue #76). It happens to
      // be correct without it today only because no `await` sits between the
      // `switchToTab` above and this line — which is not something the next
      // edit should have to notice.
      useResponseStore.getState().clearResponse(realTabId)
      useRequestStore.getState().loadFromEndpoint({
        method: (sr.method || 'GET') as HttpMethod,
        url: sr.url,
        params,
        headers,
        body,
        auth,
        preScript: sr.pre_script ?? '',
        postScript: sr.post_script ?? '',
        assertions,
        ...requestStoreSettings(settings),
        // `:name` values ride in `metadata` like the settings (issue #276).
        pathVariables: readPathVariablesJson(sr.metadata),
      })
      restoreRequestSettings((sr.protocol || 'http') as string, settings)
      // Re-hydrate protocol-specific state (SOAP/WS/SSE/Socket.IO/gRPC/GraphQL)
      // that snapshotProtocol wrote into the `metadata` column. Without this a
      // saved protocol request reopened with an empty editor even though the
      // data was persisted (issue #18) — openSuiteItemTab already did this; the
      // APIs-tree saved-request path did not.
      if (sr.metadata) {
        try {
          restoreProtocolFromMetadata((sr.protocol || 'http') as string, JSON.parse(sr.metadata))
        } catch {
          /* malformed metadata — skip protocol restore */
        }
      }
      return
    }
  } catch {
    /* fall through to endpoint lookup */
  }

  // Imported endpoints — request_schema holds the full configuration.
  try {
    const result = (await window.api?.endpoint?.get(id)) as {
      success: boolean
      data?: EndpointRowForTab | null
    }
    if (result?.success && result.data) openEndpointRowTab(result.data)
  } catch {
    /* ignore — caller will see nothing change */
  }
}

/** The `endpoints` columns a tab opens from. */
export interface EndpointRowForTab {
  id: string
  name: string
  method: string
  path: string
  protocol: string
  request_schema?: string
}

/**
 * Open an `endpoints` row in the preview tab and hydrate the request store
 * and its protocol's editor from `request_schema`. The ONE endpoint opener:
 * the APIs tree (single and double click) and `openEndpointTab` both call it.
 * The tree used to carry its own copy, which opened a WSDL-imported SOAP row
 * in the HTTP editor while this one opened the SOAP editor (issue #330).
 */
export function openEndpointRowTab(ep: EndpointRowForTab): void {
  const tabId = `tab-${ep.id}`
  const protocol = (ep.protocol || 'http') as Protocol
  let params: KeyValuePair[] = []
  let headers: KeyValuePair[] = []
  let body: RequestBody = { type: 'none' }
  let auth: AuthConfig = { type: 'none' }
  let preScript = ''
  let postScript = ''
  let assertions: TestAssertion[] = []
  let url = ep.path
  let method = ep.method || 'GET'
  let metadata: unknown = undefined
  let settings: RequestSettings = {}
  let pathVariables: PathVariableLike[] = []

  if (ep.request_schema) {
    try {
      const schema = JSON.parse(ep.request_schema)
      settings = readRequestSettings(schema)
      pathVariables = readPathVariables(schema)
      params = schema.params || []
      headers = schema.headers || []
      body = schema.body || { type: 'none' }
      auth = schema.auth || { type: 'none' }
      preScript = schema.preScript ?? ''
      postScript = schema.postScript ?? ''
      assertions = schema.assertions ?? []
      if (schema.url) url = schema.url
      if (schema.method) method = schema.method
      // An old importer's top-level block (gRPC, WSDL / SoapUI) is read in the
      // editor's `metadata` shape here.
      metadata = protocolMetadataOf(schema)
    } catch {
      /* ignore */
    }
  }

  useTabsStore.getState().openPreviewTab({
    id: tabId,
    name: ep.name,
    protocol,
    method,
    url,
    endpointId: ep.id,
  })
  const realTabId = useTabsStore.getState().activeTabId || tabId
  useRequestStore.getState().switchToTab(realTabId)
  // Named explicitly: the callers are async, and the rule is that an async
  // writer passes the tab it means (issue #76).
  useResponseStore.getState().clearResponse(realTabId)
  useRequestStore.getState().loadFromEndpoint({
    method: method as HttpMethod,
    url,
    params,
    headers,
    body,
    auth,
    preScript,
    postScript,
    assertions,
    ...requestStoreSettings(settings),
    pathVariables,
  })
  restoreRequestSettings(protocol, settings)
  if (protocol === 'soap' && !metadata) {
    // A SOAP row with no metadata at all (saved before metadata existed):
    // the SOAP store reads it as a Manual request over the raw XML, its
    // action / version recovered from the stored headers.
    const soap = useSoapStore.getState()
    soap.switchToTab(realTabId)
    soap.loadFromEndpoint({ url, body, headers, soap: undefined })
  }
  // Restore protocol-specific state from request_schema.metadata (#18).
  if (metadata) {
    try {
      restoreProtocolFromMetadata(protocol, metadata)
    } catch {
      /* malformed metadata — skip protocol restore */
    }
  }
}

/**
 * Open a test-suite item in a tab. Items are inline request snapshots that
 * live independently of the APIs-tree endpoints (the "copy on add" model),
 * so the editor reads from / writes to `testSuiteItem.*` rather than
 * `endpoint.*` / `savedRequest.*`. The tab carries `testSuiteItemId` so
 * the Save path can route to the right IPC.
 *
 * For now this only wires the HTTP-family stores (params / headers / body /
 * scripts / assertions). Protocol-specific stores (SOAP / GraphQL / gRPC /
 * WS / SSE / Socket.IO / MCP / AI) are loaded with the same `loadFromEndpoint`
 * shape — every protocol store accepts that input. If a protocol needs a
 * specialised `loadFromSuiteItem` later, it can be added without breaking
 * callers.
 */
export async function openSuiteItemTab(id: string, opts?: { pinned?: boolean }): Promise<void> {
  const tabId = `tab-${id}`
  if (focusOpenTabFor(id)) return
  try {
    const result = (await window.api?.testSuiteItem?.get(id)) as {
      success: boolean
      data?: {
        id: string
        suite_id: string
        folder_id: string | null
        protocol: string
        name: string
        method: string | null
        url: string | null
        request_schema: string
        assertions: string | null
      } | null
    }
    if (!result?.success || !result.data) return
    const item = result.data
    const protocol = (item.protocol || 'http') as Protocol

    // Parse the inline snapshot. Anything missing falls back to the empty
    // request shape so a freshly-created item (request_schema = '{}') opens
    // cleanly in the editor.
    let params: KeyValuePair[] = []
    let headers: KeyValuePair[] = []
    let body: RequestBody = { type: 'none' }
    let auth: AuthConfig = { type: 'none' }
    let preScript = ''
    let postScript = ''
    let settings: RequestSettings = {}
    let pathVariables: PathVariableLike[] = []
    try {
      const schema = JSON.parse(item.request_schema || '{}')
      settings = readRequestSettings(schema)
      pathVariables = readPathVariables(schema)
      params = schema.params || []
      headers = schema.headers || []
      body = schema.body || { type: 'none' }
      auth = schema.auth || { type: 'none' }
      preScript = schema.preScript ?? ''
      postScript = schema.postScript ?? ''
    } catch {
      /* malformed schema — keep defaults */
    }
    const assertions = (item.assertions ? JSON.parse(item.assertions) : []) as TestAssertion[]

    // Newly-created items (handleAddItem) want their own pinned tab so two
    // fresh requests don't share the single preview slot. Plain click-from-
    // tree falls through to the preview slot (one transient tab, replaced
    // on next click). Either way the dedup check inside the tabs store
    // matches on testSuiteItemId, so activating an already-open item just
    // focuses its existing tab.
    const tabsApi = useTabsStore.getState()
    const tabPayload = {
      id: tabId,
      name: item.name,
      protocol,
      method: item.method ?? 'GET',
      url: item.url ?? '',
      testSuiteItemId: item.id,
    }
    if (opts?.pinned) {
      tabsApi.openTab(tabPayload)
    } else {
      tabsApi.openPreviewTab(tabPayload)
    }
    const realTabId = useTabsStore.getState().activeTabId || tabId
    useRequestStore.getState().switchToTab(realTabId)
    // Explicit for the same reason as the branches above (issue #76).
    useResponseStore.getState().clearResponse(realTabId)
    useRequestStore.getState().loadFromEndpoint({
      method: (item.method ?? 'GET') as HttpMethod,
      url: item.url ?? '',
      params,
      headers,
      body,
      auth,
      preScript,
      postScript,
      assertions,
      ...requestStoreSettings(settings),
      pathVariables,
    })
    restoreRequestSettings(protocol, settings)

    // Re-hydrate protocol-specific state (SOAP / Socket.IO / gRPC) from
    // the snapshot metadata that `snapshotProtocol` writes into
    // `schema.metadata` at save time. Without this, Ctrl+S on a SOAP
    // tab inside a Test Suite item persisted the WSDL/operation but
    // reopening the item showed an empty SOAP slice — the save path
    // wrote data that no read path consumed. Tolerant of older items
    // that have no metadata field. (Imported the helper at the top of
    // this file.)
    try {
      const suiteMeta = protocolMetadataOf(JSON.parse(item.request_schema || '{}'))
      if (suiteMeta) restoreProtocolFromMetadata(protocol, suiteMeta)
    } catch {
      /* malformed schema — protocol-specific restore skipped */
    }
  } catch {
    /* ignore */
  }
}
