import { create } from 'zustand'
import type {
  HttpMethod,
  KeyValuePair,
  RequestBody,
  AuthConfig,
  TestAssertion,
  ApiResponse,
  ConsoleLog,
  Tab,
} from '../types'
import { loadTabbedState, attachTabbedPersist, storedBoundTabs } from '../lib/persist-helpers'
import { reloadedOnSameTab } from '../lib/withheld-before-send'
import { cloneTabSlice } from '../lib/tab-clone'
import { withoutTab } from '../lib/tab-slice'
import {
  credentialRows,
  remapWithheldRows,
  type CredentialRowList,
  trackCredentialEdits,
  withholdCredentials,
  type CredentialSpec,
  type WithheldState,
} from '../lib/credential-withhold'
import {
  fillJsonCredentials,
  fillTargetCredentials,
  scrubJsonCredentials,
  scrubTargetCredentials,
} from '../lib/credential-text'
import { isCredentialArgName } from '../../shared/credential-headers'
import { normalizeAuthConfig } from '../../shared/auth-config'
import { useResponseStore } from './response.store'
import { useTabsStore } from './tabs.store'
import { useEnvironmentStore } from './environment.store'
import { useWorkspaceStore } from './workspace.store'
import { addMaskedEntry, useConsoleStore } from './console.store'
import {
  resolveVariables,
  resolveKeyValuePairs,
  resolveAuth,
  resolveRequestBody,
} from '../lib/variable-resolver'
import { runAssertions, runScript, createPmApi, resolveAssertionVars } from '../lib/test-runner'
import {
  absorbScriptWrites,
  emptyScriptWrites,
  persistScriptWrites,
  sendScriptScopes,
} from '../lib/script-scopes'
import { resolveInheritance } from '../lib/auth-inheritance'
import { sendScriptsRefusal } from '../lib/script-trust-gate'
import { makeId } from '../lib/utils'
import { applyParamsToUrl, mergeParamsFromUrl } from '../lib/url-query-sync'
import { httpMaskedSendError } from '../lib/masked-send-guard'
import { resolveHttpTimeout } from '../../shared/request-settings'
import { loadInheritedNetwork, networkPayload } from '../lib/network-settings'
import { applyPathVariables, syncPathVariables } from '../../shared/path-variables'
// Shared dirty-flag helper, also used by the protocol stores so the blue dot
// is consistent across request types (issue #8). Aliased to keep the existing
// `markActiveDirty()` call sites unchanged.
import { markActiveTabDirty as markActiveDirty } from '../lib/mark-dirty'
import { t } from '../lib/i18n'

function defaultKv(key = '', value = '', enabled = true): KeyValuePair {
  return { id: makeId(), key, value, enabled }
}

/** The Path Variables rows the URL's `:name` segments call for (issue #276). */
function pathRowsFor(url: string, rows: readonly KeyValuePair[]): KeyValuePair[] {
  return syncPathVariables(url, rows, (key) => defaultKv(key, ''))
}

// URL ⇄ Query-param sync (issue #22): `lib/url-query-sync.ts`, shared with
// the WebSocket and Socket.IO Params tabs.

/** Snapshot of request state for a single tab */
interface TabRequestState extends WithheldState {
  method: HttpMethod
  url: string
  params: KeyValuePair[]
  /**
   * Values of the URL's `:name` path segments (issue #276) — one row per
   * name, derived from the URL (`src/shared/path-variables.ts`). Stored as
   * `pathVariables` with the request; Send / Run / codegen substitute them.
   */
  pathVariables: KeyValuePair[]
  headers: KeyValuePair[]
  body: RequestBody
  auth: AuthConfig
  preScript: string
  postScript: string
  assertions: TestAssertion[]
  // ── Per-request Settings tab (issues #24-27). These override the
  // project-level network defaults on the Send path. `requestTimeout` is in
  // ms with a three-valued meaning that the Send path relies on:
  //   null  → inherit (project-level → app-wide → engine 30s default)
  //   0     → explicitly NO timeout
  //   >0    → explicit timeout
  // The default is `null` so that an untouched request inherits the
  // configured "general" timeout instead of silently disabling it — the
  // earlier `0` default made the project/app timeout dead (it was a valid
  // number, so the `?? project` fallback never fired and the engine read 0
  // as "no timeout"). Defaults mirror axios sanity: follow redirects up to
  // 5, verify SSL.
  // `followRedirects` / `sslVerification` are TRI-STATE the same way (issue
  // #287): `null` = inherit (project → app Settings → on, the shared
  // `resolveSslVerification` / `resolveFollowRedirects`), `true`/`false` =
  // the user's explicit choice. A plain `true` default made the project's
  // "SSL certificate verification: off" dead on Send, and Ctrl+S wrote that
  // `true` into every row so it was dead on Run too.
  followRedirects: boolean | null
  maxRedirects: number
  sslVerification: boolean | null
  requestTimeout: number | null
  /**
   * Issue #304: a Run stops when this request does not pass, whatever the
   * run-level "Stop on error" says. Every protocol the Runner runs keeps it
   * here (MCP / SOAP / GraphQL tabs have a request-store slice too) and
   * `requestSettingsFor` writes it as the row's top-level `critical`.
   */
  critical: boolean
  /**
   * The tab is bound to a saved row (endpoint / saved request / suite item)
   * but this slice was never filled from it: the cache cap dropped it, or the
   * snapshot read at startup did not hold it. Like a withheld credential
   * (#244) the row is read back — on activation and before Ctrl+S / Save As /
   * Send (`lib/withheld-credentials.ts`); until then an in-place save is
   * refused, never written empty over the row.
   */
  unloaded: boolean
  /** Same, for the tab's protocol store (WebSocket, MCP, …) — its slice was lost. */
  unloadedProtocol: boolean
}

function emptyTabState(): TabRequestState {
  return {
    method: 'GET',
    url: '',
    params: [],
    pathVariables: [],
    headers: [],
    body: { type: 'none' },
    // New requests default to inheriting auth from their folder / project
    // (Postman-style). Existing requests load their own stored auth, so this
    // only affects freshly-created ones.
    auth: { type: 'inherit' },
    preScript: '',
    postScript: '',
    assertions: [],
    followRedirects: null,
    maxRedirects: 5,
    sslVerification: null,
    requestTimeout: null,
    critical: false,
    withheldCredentials: [],
    unloaded: false,
    unloadedProtocol: false,
  }
}

/** Bound to a saved row — the tabs an in-place save writes to. */
function isBoundTab(t: Pick<Tab, 'endpointId' | 'savedRequestId' | 'testSuiteItemId'>): boolean {
  return !!(t.endpointId || t.savedRequestId || t.testSuiteItemId)
}

/**
 * Issue #244: what the tab snapshot never holds literally. Every auth
 * sub-object is covered, not only the active type's — the Auth tab keeps them
 * across a type switch. Usernames, the API key NAME and the AWS access key id
 * are identifiers, not secrets, and stay. The request store backs EVERY tab
 * (Ctrl+S writes its auth + headers for every protocol), so this applies to
 * all of them.
 *
 * Issue #247 adds the query params and the body: credential-NAMED params,
 * form-data (text rows only — a file row's value is a file name) and
 * urlencoded rows use the argument rule (`api_key`, `token`, never `author`).
 * A param also lives in the URL, so the URL's query value of the same name is
 * blanked too — the URL bar and the Params tab stay in step — and both come
 * back from the saved row; `user:pass@` in the URL likewise. The `url` here is
 * a stdio MCP tab's command line (`--token …`). A JSON body is scrubbed
 * member by member in the text (`"password": ""`), formatting kept; XML / text
 * / HTML / JS bodies are free text with no member names to go by and stay as
 * typed.
 */
const argRows = (list: string, skip?: CredentialRowList['skip']): CredentialRowList => ({
  list,
  isCredentialName: isCredentialArgName,
  skip,
})

export const HTTP_CREDENTIALS: CredentialSpec = {
  fields: [
    'auth.basic.password',
    'auth.bearer.token',
    'auth.apiKey.value',
    'auth.oauth2.clientSecret',
    'auth.oauth2.password',
    'auth.oauth2.token',
    'auth.oauth2.refreshToken',
    'auth.digest.password',
    'auth.ntlm.password',
    'auth.hawk.authKey',
    'auth.awsSignature.secretKey',
    'auth.wsse.password',
  ],
  rows: [
    credentialRows('headers'),
    argRows('params'),
    argRows('pathVariables'),
    argRows('body.formData', (r) => r.type === 'file'),
    argRows('body.urlEncoded'),
  ],
  texts: [
    {
      path: 'url',
      scrub: (v) => scrubTargetCredentials(v),
      fill: (live, saved) => fillTargetCredentials(live, saved),
    },
    {
      path: 'body.content',
      scrub: (v, st) =>
        (st as { body?: RequestBody }).body?.type === 'json' ? scrubJsonCredentials(v) : v,
      fill: (live, saved) => fillJsonCredentials(live, saved),
    },
  ],
}

/**
 * Issue #287: the snapshot marks an explicit `true` for SSL verification /
 * redirects. Builds before the fix wrote `true` for EVERY tab (the old store
 * default) without a mark, so on load an unmarked `true` is read as inherit —
 * otherwise a tab left open across the upgrade would keep shadowing the
 * project's "off" and its next Ctrl+S would write it as an explicit choice.
 */
type NetMarks = { sslVerificationExplicit?: true; followRedirectsExplicit?: true }

function markExplicitNetChoices(st: TabRequestState): TabRequestState {
  const out: TabRequestState & NetMarks = { ...st }
  delete out.sslVerificationExplicit
  delete out.followRedirectsExplicit
  if (st.sslVerification === true) out.sslVerificationExplicit = true
  if (st.followRedirects === true) out.followRedirectsExplicit = true
  return out
}

/** Load-only: an unmarked `true` from an older build's snapshot → inherit. */
function migrateLegacyNetChoices(st: TabRequestState): TabRequestState {
  const marks = st as TabRequestState & NetMarks
  return {
    ...st,
    sslVerification:
      st.sslVerification === true && !marks.sslVerificationExplicit
        ? null
        : (st.sslVerification ?? null),
    followRedirects:
      st.followRedirects === true && !marks.followRedirectsExplicit
        ? null
        : (st.followRedirects ?? null),
  }
}

/** On-disk view of a tab (issue #244). */
function persistableRequest(st: TabRequestState): TabRequestState {
  return markExplicitNetChoices(withholdCredentials(st, HTTP_CREDENTIALS))
}

/** What a loaded snapshot becomes (issue #244 + the issue #287 migration). */
function loadableRequest(st: TabRequestState): TabRequestState {
  return persistableRequest(migrateLegacyNetChoices(st))
}

interface RequestStore extends TabRequestState {
  /** Per-tab state cache */
  _tabStates: Map<string, TabRequestState>
  _currentTabId: string | null
  /**
   * Identifier of an in-flight `request:send` IPC call, if any. Set right
   * before `window.api.request.send(...)` is dispatched and cleared in the
   * `finally` of the same call. `cancelRequest` reads this to abort.
   */
  /**
   * In-flight request id PER TAB (issue #76). A single id meant Cancel aborted
   * whichever request had started most recently, from any tab — pressing Cancel
   * in tab B killed tab A's request.
   */
  _inflightByTab: Record<string, string>

  setMethod: (method: HttpMethod) => void
  setUrl: (url: string) => void
  setParams: (params: KeyValuePair[]) => void
  addParam: () => void
  updateParam: (id: string, updates: Partial<KeyValuePair>) => void
  removeParam: (id: string) => void
  /** Edit a Path Variables row's value / description (its key follows the URL). */
  updatePathVariable: (
    id: string,
    updates: Partial<Pick<KeyValuePair, 'value' | 'description'>>,
  ) => void
  setHeaders: (headers: KeyValuePair[]) => void
  addHeader: () => void
  updateHeader: (id: string, updates: Partial<KeyValuePair>) => void
  removeHeader: (id: string) => void
  setBody: (body: RequestBody) => void
  setAuth: (auth: AuthConfig) => void
  setPreScript: (script: string) => void
  setPostScript: (script: string) => void
  setAssertions: (assertions: TestAssertion[]) => void
  addAssertion: () => void
  removeAssertion: (id: string) => void
  /** `null` = inherit the project / app setting (issue #287). */
  setFollowRedirects: (v: boolean | null) => void
  setMaxRedirects: (v: number) => void
  /** `null` = inherit the project / app setting (issue #287). */
  setSslVerification: (v: boolean | null) => void
  setRequestTimeout: (v: number | null) => void
  setCritical: (v: boolean) => void
  /** The row's flag changed outside this tab (issue #315): follow it, not dirty. */
  syncSavedCritical: (tabId: string, critical: boolean) => void
  sendRequest: () => Promise<void>
  /** Abort the in-flight HTTP request, if any. No-op when nothing is in flight. */
  cancelRequest: () => Promise<void>
  loadFromEndpoint: (
    data: {
      method: HttpMethod
      url: string
      params?: KeyValuePair[]
      /** Stored rows (`readPathVariables`); re-derived from `url` on load. */
      pathVariables?: Array<Partial<KeyValuePair> & { key: string; value: string }>
      headers?: KeyValuePair[]
      body?: RequestBody
      auth?: AuthConfig
      preScript?: string
      postScript?: string
      assertions?: TestAssertion[]
      followRedirects?: boolean | null
      maxRedirects?: number
      sslVerification?: boolean | null
      requestTimeout?: number | null
      critical?: boolean
    },
    opts?: {
      /**
       * Apply even over a dirty tab. Only for rehydrating a tab whose slice was
       * never loaded (`unloaded`) — there are no edits to keep.
       */
      force?: boolean
    },
  ) => void

  /** Switch active tab — saves current state and loads target tab state */
  switchToTab: (tabId: string) => void
  /** Remove cached state for a closed tab */
  removeTabState: (tabId: string) => void
  /**
   * Drop the "not loaded" marks of a tab that is no longer bound to a saved
   * row (its row was deleted — issue #269). There is no row to reload from,
   * so the marks would only block Save As; the tab's state is kept as is.
   */
  forgetUnloaded: (tabId: string) => void
  /**
   * Copy a tab's cached state to a new tab id. Used by the tab bar's
   * "Duplicate Tab" action so the cloned tab inherits unsaved edits, not
   * just the metadata stored on the Tab object.
   */
  cloneTabState: (srcTabId: string, dstTabId: string) => void
}

function extractState(s: RequestStore): TabRequestState {
  return {
    method: s.method,
    url: s.url,
    params: s.params,
    pathVariables: s.pathVariables,
    headers: s.headers,
    body: s.body,
    auth: s.auth,
    preScript: s.preScript,
    postScript: s.postScript,
    assertions: s.assertions,
    followRedirects: s.followRedirects,
    maxRedirects: s.maxRedirects,
    sslVerification: s.sslVerification,
    requestTimeout: s.requestTimeout,
    critical: s.critical,
    withheldCredentials: s.withheldCredentials,
    unloaded: s.unloaded,
    unloadedProtocol: s.unloadedProtocol,
  }
}

// ─── Persistence ──────────────────────────────────────────────
const STORAGE_KEY = 'testnizer-request'
const persisted = loadTabbedState<TabRequestState>(STORAGE_KEY, emptyTabState, loadableRequest)

/**
 * The per-tab cache keeps at most this many states. Only an idle tab bound to
 * a saved row is dropped (it is reloaded from the row when it comes back);
 * dirty tabs and unsaved drafts — whose state exists nowhere else — never are.
 */
const MAX_CACHED_TAB_STATES = 20

/**
 * Bound tabs whose slice is gone: dropped by the cap this session, or absent
 * from the snapshot read at startup. `switchToTab` turns the id into the
 * slice's `unloaded` flag (persisted with it) and forgets it here.
 */
const unloadedTabIds = startupUnloadedTabIds()

function startupUnloadedTabIds(): Set<string> {
  const present = (id: string): boolean =>
    persisted._tabStates.has(id) || persisted._currentTabId === id
  return new Set(
    storedBoundTabs()
      .map((t) => t.id)
      .filter((id) => !present(id)),
  )
}

/**
 * Drop the oldest idle cached states beyond the cap. Idle: a tab in the open
 * tab set, bound to a saved row, not dirty, not the incoming one. The cap
 * counts idle states only — the rest are never dropped (a draft or a dirty
 * tab exists nowhere else; an id not in the open set is another project's tab
 * and may be one), so counting them would make every switch drop the tab
 * just left. Mutates `tabStates`.
 */
function evictIdleTabStates(tabStates: Map<string, TabRequestState>, incoming: string): void {
  if (tabStates.size <= MAX_CACHED_TAB_STATES) return
  const open = new Map(useTabsStore.getState().tabs.map((t) => [t.id, t]))
  const idle = [...tabStates.keys()].filter((id) => {
    const tab = open.get(id)
    return id !== incoming && !!tab && !tab.isDirty && isBoundTab(tab)
  })
  for (const id of idle.slice(0, Math.max(0, idle.length - MAX_CACHED_TAB_STATES))) {
    tabStates.delete(id)
    unloadedTabIds.add(id)
  }
}

export const useRequestStore = create<RequestStore>((set, get) => ({
  ...persisted.current,
  // Backfill the per-request settings for states persisted before these
  // fields existed (would otherwise spread in as `undefined`).
  followRedirects: persisted.current.followRedirects ?? null,
  maxRedirects: persisted.current.maxRedirects ?? 5,
  sslVerification: persisted.current.sslVerification ?? null,
  requestTimeout: persisted.current.requestTimeout ?? null,
  critical: persisted.current.critical ?? false,
  pathVariables: persisted.current.pathVariables ?? [],
  _tabStates: persisted._tabStates,
  _currentTabId: persisted._currentTabId,
  _inflightByTab: {},

  setMethod: (method) => {
    set({ method })
    // Mirror onto the tab so the strip's method badge follows the editor
    // immediately instead of waiting for Save (issue #122). Readers of
    // `tab.method` (badge, Duplicate Tab, Save paths) all want the LIVE
    // method, so tracking the working copy is safe.
    const { activeTabId, updateTab } = useTabsStore.getState()
    if (activeTabId) updateTab(activeTabId, { method })
    markActiveDirty()
  },
  setUrl: (url) => {
    // Keep the Params tab in sync with the query the user typed (#22).
    set((state) => ({
      url,
      params: mergeParamsFromUrl(url, state.params),
      // Rows follow the URL's `:name` segments (issue #276).
      pathVariables: pathRowsFor(url, state.pathVariables ?? []),
    }))
    markActiveDirty()
  },

  setParams: (params) => {
    set((state) => ({ params, url: applyParamsToUrl(state.url, params) }))
    markActiveDirty()
  },
  addParam: () => {
    set((state) => {
      const params = [...state.params, defaultKv()]
      return { params, url: applyParamsToUrl(state.url, params) }
    })
    markActiveDirty()
  },
  updateParam: (id, updates) => {
    set((state) => {
      const params = state.params.map((p) => (p.id === id ? { ...p, ...updates } : p))
      return { params, url: applyParamsToUrl(state.url, params) }
    })
    markActiveDirty()
  },
  removeParam: (id) => {
    set((state) => {
      const params = state.params.filter((p) => p.id !== id)
      return { params, url: applyParamsToUrl(state.url, params) }
    })
    markActiveDirty()
  },
  updatePathVariable: (id, updates) => {
    set((state) => ({
      pathVariables: (state.pathVariables ?? []).map((p) =>
        p.id === id
          ? {
              ...p,
              ...(updates.value !== undefined ? { value: updates.value } : {}),
              ...(updates.description !== undefined ? { description: updates.description } : {}),
            }
          : p,
      ),
    }))
    markActiveDirty()
  },

  setHeaders: (headers) => {
    set({ headers })
    markActiveDirty()
  },
  addHeader: () => {
    set((state) => ({ headers: [...state.headers, defaultKv()] }))
    markActiveDirty()
  },
  updateHeader: (id, updates) => {
    set((state) => ({
      headers: state.headers.map((h) => (h.id === id ? { ...h, ...updates } : h)),
    }))
    markActiveDirty()
  },
  removeHeader: (id) => {
    set((state) => ({ headers: state.headers.filter((h) => h.id !== id) }))
    markActiveDirty()
  },

  setBody: (body) => {
    set({ body })
    markActiveDirty()
  },
  setAuth: (auth) => {
    set({ auth })
    markActiveDirty()
  },
  setPreScript: (script) => {
    set({ preScript: script })
    markActiveDirty()
  },
  setPostScript: (script) => {
    set({ postScript: script })
    markActiveDirty()
  },
  setAssertions: (assertions) => {
    set({ assertions })
    markActiveDirty()
  },

  addAssertion: () => {
    set((state) => ({
      assertions: [
        ...state.assertions,
        {
          id: makeId(),
          name: t('testsTab.newAssertionName'),
          type: 'status_equals',
          enabled: true,
          expected: 200,
        },
      ],
    }))
    markActiveDirty()
  },

  removeAssertion: (id) => {
    set((state) => ({
      assertions: state.assertions.filter((a) => a.id !== id),
    }))
    markActiveDirty()
  },

  setFollowRedirects: (v) => {
    set({ followRedirects: typeof v === 'boolean' ? v : null })
    markActiveDirty()
  },
  setMaxRedirects: (v) => {
    set({ maxRedirects: Number.isFinite(v) && v >= 0 ? v : 0 })
    markActiveDirty()
  },
  setSslVerification: (v) => {
    set({ sslVerification: typeof v === 'boolean' ? v : null })
    markActiveDirty()
  },
  setRequestTimeout: (v) => {
    // null → inherit the general timeout; a finite >= 0 number is an explicit
    // override (0 = no timeout). Anything else collapses to inherit.
    set({ requestTimeout: v != null && Number.isFinite(v) && v >= 0 ? v : null })
    markActiveDirty()
  },
  setCritical: (v) => {
    set({ critical: v })
    markActiveDirty()
  },

  syncSavedCritical: (tabId, critical) => {
    const state = get()
    if (state._currentTabId === tabId) {
      set({ critical })
      return
    }
    const cached = state._tabStates.get(tabId)
    if (!cached) return // Not loaded: it reads the row when it next opens.
    const tabStates = new Map(state._tabStates)
    tabStates.set(tabId, { ...cached, critical })
    set({ _tabStates: tabStates })
  },

  switchToTab: (tabId) => {
    const state = get()
    const tabStates = new Map(state._tabStates)

    // Save current tab state — re-inserted, so the cache's insertion order is
    // least-recently-left first and the cap drops the longest-idle tab.
    if (state._currentTabId) {
      tabStates.delete(state._currentTabId)
      tabStates.set(state._currentTabId, extractState(state))
    }

    // Cap the cache to keep idle memory bounded (v1.3.1 M16: ~560 MB resident
    // with 7 endpoints + 1 mock). Only idle saved tabs are dropped — the P0
    // data loss was a dropped tab coming back empty and Ctrl+S writing that
    // over its row; a dropped tab is now marked and reloaded from the row.
    evictIdleTabStates(tabStates, tabId)

    // Load target tab state (or empty for new tabs). Merge over emptyTabState
    // so fields added later (per-request settings #24-27) default cleanly when
    // restoring a cache entry persisted before those fields existed. A bound
    // tab whose state was dropped comes back marked `unloaded`.
    const cached = tabStates.get(tabId)
    const target = cached
      ? { ...emptyTabState(), ...cached }
      : { ...emptyTabState(), unloaded: unloadedTabIds.has(tabId) }
    unloadedTabIds.delete(tabId)

    set({
      ...target,
      _tabStates: tabStates,
      _currentTabId: tabId,
    })
  },

  forgetUnloaded: (tabId) => {
    unloadedTabIds.delete(tabId)
    const state = get()
    if (state._currentTabId === tabId) {
      if (state.unloaded || state.unloadedProtocol)
        set({ unloaded: false, unloadedProtocol: false })
      return
    }
    const cached = state._tabStates.get(tabId)
    if (!cached || (!cached.unloaded && !cached.unloadedProtocol)) return
    const tabStates = new Map(state._tabStates)
    tabStates.set(tabId, { ...cached, unloaded: false, unloadedProtocol: false })
    set({ _tabStates: tabStates })
  },

  removeTabState: (tabId) => {
    unloadedTabIds.delete(tabId)
    set(withoutTab<TabRequestState>(get(), tabId))
  },

  cloneTabState: (srcTabId, dstTabId) =>
    // Live source / live destination handled by the one helper (a bound
    // duplicate is already the current tab when this runs).
    cloneTabSlice(useRequestStore, extractState, srcTabId, dstTabId, (srcState) => {
      // KV/asssertion arrays carry stable ids — re-stamp them so future edits
      // on the duplicate don't accidentally mutate the source via a shared id.
      const rowIds = new Map<string, string>()
      const restamp = (r: KeyValuePair): KeyValuePair => {
        const id = makeId()
        rowIds.set(r.id, id)
        return { ...r, id }
      }
      const headers = srcState.headers.map(restamp)
      return {
        ...srcState,
        params: srcState.params.map(restamp),
        pathVariables: (srcState.pathVariables ?? []).map(restamp),
        headers,
        assertions: srcState.assertions.map((a) => ({ ...a, id: makeId() })),
        // Issue #244: a value still withheld on the source stays withheld on
        // the copy (its row is a copy of the source's), so Ctrl+S on the copy
        // reloads it instead of writing the empty field.
        withheldCredentials: remapWithheldRows(srcState.withheldCredentials ?? [], rowIds),
        // The copy is a new draft: there is no row to reload it from.
        unloaded: false,
        unloadedProtocol: false,
      }
    }),

  sendRequest: async () => {
    // Issue #244: a credential still withheld after a restart is reloaded first.
    // A saved tab whose state was dropped from the cache is reloaded from its row.
    if (
      (get().withheldCredentials.length > 0 || get().unloaded) &&
      !(await reloadedOnSameTab(get))
    ) {
      return
    }
    // Everything this send reads from the request slice is read here, with the
    // tab id: the user can switch tabs during any await below, and the slice
    // then belongs to another tab.
    const reqCfg = get()
    const { method, url, params, headers, body, auth, preScript, assertions: asserts } = reqCfg
    const pathVariables = reqCfg.pathVariables ?? []
    const responseStore = useResponseStore.getState()
    const tabsStore = useTabsStore.getState()
    const envStore = useEnvironmentStore.getState()
    const wsStore = useWorkspaceStore.getState()
    const activeTabId = tabsStore.activeTabId

    // Issue #195: never put a History mask (`••••••`) on the wire as if it
    // were the credential — refuse, naming the field.
    const masked = httpMaskedSendError({ url, params, headers, body, auth })
    if (masked) {
      responseStore.setResponse(
        { requestId: makeId(), protocol: 'http', timing: { total: 0 }, error: masked },
        activeTabId,
      )
      return
    }

    // Resolve inherited auth (request → folder(s) → project) and the cascade
    // pre/test scripts that run around this request. Mirrors the Collection
    // Runner so Send and Run behave identically. `effectiveAuth` replaces the
    // request's own auth when that is 'inherit'; `preScripts` / `postScripts`
    // already include the request's own scripts (last in the cascade).
    const activeTab = tabsStore.tabs.find((t) => t.id === activeTabId)
    const inheritance = await resolveInheritance({
      projectId: wsStore.activeProjectId,
      endpointId: activeTab?.endpointId,
      savedRequestId: activeTab?.savedRequestId,
      testSuiteItemId: activeTab?.testSuiteItemId,
      requestAuth: auth,
      requestPre: preScript,
      requestPost: reqCfg.postScript,
    })
    const effectiveAuth = inheritance.auth
    const preScripts = inheritance.preScripts
    const postScripts = inheritance.postScripts
    // A project from outside runs no script until the user allows it here: "Not
    // now" sends nothing, and the tab that asked says why (it may no longer be
    // the tab on screen once the prompt closes).
    const refused = await sendScriptsRefusal(wsStore.activeProjectId, [
      ...preScripts,
      ...postScripts,
    ])
    if (refused) {
      responseStore.setResponse(
        { requestId: makeId(), protocol: 'http', timing: { total: 0 }, error: refused },
        activeTabId,
      )
      return
    }
    // `pm.info.requestId` / `pm.execution.location` — what Run reports too.
    const scriptRequestId = activeTab?.endpointId ?? activeTab?.savedRequestId
    const scriptRequestName = activeTab?.name ?? ''
    const scriptLocation = [...(inheritance.folderNames ?? []), scriptRequestName]
    // Per-scope writes of the earlier scripts in this send's cascade: each pm
    // scope stays separate (issue #281); `scriptOverrides` below is the merged
    // view `{{var}}` resolution reads.
    const scriptWrites = emptyScriptWrites()

    const preScriptLogs: ConsoleLog[] = []

    // Per-send variable overlay. Pre-request script can call
    // pm.environment.set / pm.variables.set — we fold those into this object
    // so that variable resolution below sees them on this request. Note that
    // these overrides are in-memory only; persisting to the environment store
    // would require the same plumbing the post-response script lacks today,
    // and introducing that is outside the scope of this change.
    const scriptOverrides: Record<string, string> = {}

    // Header overrides produced by pm.request.headers.{add,upsert,remove}.
    // Folded into the resolved headers below so script-driven auth/correlation
    // headers actually ship on the wire (Mehmet BUG-02).
    let preScriptHeaders: { key: string; value: string }[] | null = null
    let preScriptSkippedRequest = false
    let preScriptError: string | undefined

    // Run pre-request scripts (cascade: project → folder(s) → request) before
    // variables are resolved so they can mutate them. They share `scriptOverrides`
    // so a project/folder script's env writes are visible to inner scripts.
    for (const script of preScripts) {
      if (!script || !script.trim()) continue
      // Rebuild the scope maps each iteration so later scripts see earlier writes.
      const { envMap, globalMap, localVars, vaultKeys, environmentActive } =
        sendScriptScopes(scriptWrites)
      // Pre-request scripts don't read response — supply an empty shell so the
      // pm API contract is satisfied.
      const emptyResp: ApiResponse = { requestId: makeId(), protocol: 'http', timing: { total: 0 } }
      // Populate pm.request with the user-typed values so the script can read
      // method/url/headers BEFORE variable resolution (Mehmet BUG-01).
      const pmApi = createPmApi(emptyResp, envMap, globalMap, {
        eventName: 'prerequest',
        requestName: scriptRequestName,
        requestId: scriptRequestId,
        location: scriptLocation,
        localVars,
        vaultKeys,
        environmentActive,
        body,
        request: {
          method,
          url,
          headers: headers.filter((h) => h.enabled).map((h) => ({ key: h.key, value: h.value })),
        },
        // pm.sendRequest shares the main request's per-project cookie jar
        // (issue #104) — a script login's session cookie must carry over.
        projectId: wsStore.activeProjectId || undefined,
      })
      const scriptResult = await runScript(script, pmApi)
      absorbScriptWrites(scriptWrites, scriptResult)
      // test-runner emits 'info'/'debug' via console.info/debug — flatten those
      // into 'log' so they satisfy ConsoleLog's narrower level union.
      for (const log of scriptResult.consoleLogs) {
        const level = log.level === 'error' ? 'error' : log.level === 'warn' ? 'warn' : 'log'
        preScriptLogs.push({ level, message: log.message, timestamp: log.timestamp })
      }
      // Precedence mirrors pm.variables.get: local > env > global. Local
      // (`pm.variables.set`) writes resolve in THIS send only — they are not
      // handed to applyScriptUpdates below, so nothing is persisted.
      Object.assign(
        scriptOverrides,
        scriptResult.globalUpdates,
        scriptResult.envUpdates,
        scriptResult.varUpdates,
      )
      // Persist pre-request env/global writes back to the store (and DB) so they
      // survive to the NEXT send — Postman/Insomnia keep pre-request
      // pm.environment.set values, but here they previously lived only in the
      // transient scriptOverrides map for this one send. That made a derived
      // variable set in one request's pre-script invisible to a later request
      // sent separately (issue #29). Symmetric with the post-response branch.
      // A pm.vault write is stored as a secret BEFORE the request goes out
      // (History masks from the DB's secrets — issue #281).
      await persistScriptWrites(scriptResult)
      // Later scripts' header mutations take precedence; keep the last non-null.
      if (scriptResult.requestHeaders) preScriptHeaders = scriptResult.requestHeaders
      if (scriptResult.skipRequest) preScriptSkippedRequest = true
      // Stop at the FIRST script that threw: the scripts cascade
      // project → folder(s) → request, and running a later one on top of a
      // half-finished earlier one just compounds the broken state.
      if (scriptResult.scriptError) {
        preScriptError = scriptResult.scriptError
        break
      }
    }

    /*
     * A pre-request script that THREW aborts the send.
     *
     * The error used to be written to the console and dropped, so a script
     * that died while minting a token or signing a payload let the request go
     * out anyway and the response was scored as if the precondition had held.
     * Postman and Insomnia both abort here. The Runner has the same guard
     * (`runner.handler.ts`, "Pre-request script error") — these two must move
     * together or the Send≡Run parity class reopens.
     */
    if (preScriptError) {
      const errMsg = `Pre-request script error: ${preScriptError}`
      const reqName = tabsStore.tabs.find((tt) => tt.id === activeTabId)?.name ?? ''
      // Carries script output → masked through main (issue #196).
      addMaskedEntry({
        protocol: 'http',
        level: 'error',
        category: 'system',
        method,
        url,
        message: `${reqName}${reqName ? ' — ' : ''}${errMsg}`,
        scriptLogs: preScriptLogs.map((l) => ({
          level: l.level === 'error' ? 'error' : l.level === 'warn' ? 'warn' : 'log',
          message: l.message,
          timestamp: l.timestamp,
        })),
      })
      // Report it where the user is looking, not only in the Console: the
      // response pane is what they watch after pressing Send.
      responseStore.setResponse(
        {
          requestId: makeId(),
          protocol: 'http',
          timing: { total: 0 },
          error: errMsg,
          consoleLogs: preScriptLogs,
        },
        activeTabId,
      )
      if (activeTabId) tabsStore.markLoading(activeTabId, false)
      responseStore.setLoading(false, activeTabId)
      return
    }

    // pm.execution.skipRequest() — abort the actual HTTP send. Surface the
    // skip in console + tab spinner cleanup so the user knows it ran.
    if (preScriptSkippedRequest) {
      const skipMsg = t('request.skippedByScript')
      preScriptLogs.push({ level: 'warn', message: skipMsg, timestamp: Date.now() })
      const reqName = tabsStore.tabs.find((tt) => tt.id === activeTabId)?.name ?? ''
      addMaskedEntry({
        protocol: 'http',
        level: 'warning',
        category: 'system',
        method,
        url,
        message: `${reqName}${reqName ? ' — ' : ''}${skipMsg}`,
        scriptLogs: preScriptLogs.map((l) => ({
          level: l.level === 'error' ? 'error' : l.level === 'warn' ? 'warn' : 'log',
          message: l.message,
          timestamp: l.timestamp,
        })),
      })
      if (activeTabId) tabsStore.markLoading(activeTabId, false)
      responseStore.setLoading(false, activeTabId)
      return
    }

    // Resolve {{variable}} placeholders (after pre-request script has had
    // a chance to mutate env/globals).
    const activeVars = { ...envStore.getActiveVariables(), ...scriptOverrides }
    // `:name` path segments first (issue #276) — the same helper Run uses;
    // a value's own `{{var}}` is resolved with the rest of the URL.
    const resolvedUrl = resolveVariables(applyPathVariables(url, pathVariables), activeVars)
    const resolvedParams = resolveKeyValuePairs(
      params.filter((p) => p.enabled),
      activeVars,
    )
    let resolvedHeaders = resolveKeyValuePairs(
      headers.filter((h) => h.enabled),
      activeVars,
    )

    // Fold pm.request.headers mutations from the pre-request script into the
    // outgoing header list. HeaderCollection is case-insensitive, so an upsert
    // of `Authorization` overrides any user-typed entry with the same name
    // regardless of casing (Mehmet BUG-02 + BUG-03).
    if (preScriptHeaders) {
      const seen = new Set<string>()
      const merged: typeof resolvedHeaders = []
      for (const h of preScriptHeaders) {
        const lk = h.key.toLowerCase()
        if (seen.has(lk)) continue
        seen.add(lk)
        merged.push({ key: h.key, value: h.value, enabled: true })
      }
      /*
       * Resolve AGAIN, because this collection is deliberately raw.
       *
       * `pm.request.headers` is populated with the user's typed values BEFORE
       * variable resolution, so a script can read what was written rather than
       * what it expands to. Assigning it straight back therefore threw away the
       * resolution done a few lines above — and it happened whenever ANY
       * pre-request script ran, at project, folder or request level, even one
       * that never touched a header. `Authorization: Bearer {{token}}` shipped
       * literally, and `{{$randomInt}}` arrived as the text `{{$randomInt}}`.
       *
       * Values a script inserted are resolved too, which is what the URL, query
       * params and body already do.
       */
      resolvedHeaders = resolveKeyValuePairs(merged, activeVars)
    }
    const resolvedBody = resolveRequestBody(body, activeVars) ?? body
    // Use the inherited/effective auth (request → folder → project), not just
    // the request's own — so an 'inherit' request actually sends the folder /
    // project credential on Send, matching the Runner.
    const resolvedAuth = resolveAuth(effectiveAuth ?? undefined, activeVars)

    responseStore.setLoading(true, activeTabId)
    responseStore.clearResponse(activeTabId)
    if (activeTabId) {
      tabsStore.markLoading(activeTabId, true)
    }

    // Project-level request settings (timeout / ssl / redirects / proxy / tls,
    // persisted by ProjectDetailModal under project.<id>.settings) and the app
    // Settings' ssl / redirects — one loader for HTTP, SOAP and GraphQL Send
    // (issue #287).
    const inheritedNet = await loadInheritedNetwork(wsStore.activeProjectId)
    const netSettings = inheritedNet.project

    // App-wide "general" timeout (Settings modal → `defaultTimeout`). This is
    // the last fallback before the engine's own 30s default. Without reading
    // it here the global Settings timeout had no effect on Send at all.
    let appDefaultTimeout: number | undefined
    try {
      const r = (await window.api?.settings?.get('defaultTimeout')) as
        | { success: boolean; data?: number }
        | undefined
      if (r?.success && typeof r.data === 'number') appDefaultTimeout = r.data
    } catch {
      /* ignore */
    }

    // Generate a per-call requestId so the user can hit Cancel during a slow
    // network round-trip. The main process tracks this id in its
    // `pendingRequests` map and aborts the underlying axios request when
    // `request:cancel` arrives.
    const requestId = makeId()
    if (activeTabId)
      set((s) => ({ _inflightByTab: { ...s._inflightByTab, [activeTabId]: requestId } }))

    // Per-request Settings tab (#24-27) override the project-level network
    // defaults. These now actually reach the engine: timeout (0 = no timeout),
    // maxRedirects, followRedirects, and SSL verification. Falling back to the
    // project value only when a per-request field is somehow absent.

    // Timeout resolution hierarchy (Postman-style, least surprise):
    //   per-request explicit (incl. 0 = no timeout) → project general →
    //   app-wide general → engine 30s default (when all are null/undefined).
    // `requestTimeout === null` means "inherit", so a 0 only wins when the
    // user explicitly typed it on the Settings tab.
    // One chain for Send and Run (issue #185): `resolveHttpTimeout` is also
    // what the Runner's `buildRequestFromEndpoint` resolves with.
    const resolvedTimeout = resolveHttpTimeout(
      reqCfg.requestTimeout,
      netSettings.requestTimeout,
      appDefaultTimeout,
    )

    try {
      const result = await window.api?.request?.send({
        method,
        url: resolvedUrl,
        params: resolvedParams as unknown[],
        headers: resolvedHeaders as unknown[],
        body: resolvedBody,
        auth: resolvedAuth,
        timeout: resolvedTimeout,
        maxRedirects: reqCfg.maxRedirects,
        // SSL verification + redirects: request → project → app → on, the
        // shared resolvers Run uses (issue #287); TLS preset name + proxy as
        // the project stores them (main resolves the preset).
        ...networkPayload(reqCfg, inheritedNet),
        // History metadata
        _workspaceId: wsStore.activeWorkspaceId || undefined,
        _projectId: wsStore.activeProjectId || undefined,
        _tabId: activeTabId || undefined,
        _requestId: requestId,
        // The request as configured — `{{var}}` kept, inherited auth folded in
        // (a History tab has no endpoint to inherit from) — so reopening /
        // re-sending a History row resolves the variables again instead of
        // replaying masked values (issue #195). Main masks literal credentials.
        _configured: {
          method,
          url,
          params,
          ...(pathVariables.length > 0 ? { pathVariables } : {}),
          headers,
          body,
          auth: effectiveAuth ?? auth,
        },
      })

      // Convert resolved headers to Record<string,string> for console/history
      const headerRecord: Record<string, string> = {}
      for (const h of resolvedHeaders) headerRecord[h.key] = h.value
      const consoleReq = {
        method,
        url: resolvedUrl,
        headers: headerRecord,
        body: resolvedBody?.content,
        tabId: activeTabId || undefined,
        protocol: 'http' as const,
      }

      if (result?.success && result.data) {
        const apiResp = result.data as ApiResponse

        // Run post-response script and assertions
        const allTestResults = [...(apiResp.testResults || [])]
        const allConsoleLogs = [...(apiResp.consoleLogs || []), ...preScriptLogs]

        // Run built-in assertions
        if (asserts.length > 0) {
          // `{{var}}` in a row resolves like on Run (`runAssertionsMainProcess`).
          const rows = resolveAssertionVars(asserts, (t) => resolveVariables(t, activeVars))
          const assertionResults = runAssertions(rows, apiResp)
          allTestResults.push(...assertionResults)
        }

        // Run post-response (test) scripts in cascade order (project →
        // folder(s) → request). pm.test results from every level are merged.
        for (const script of postScripts) {
          if (!script || !script.trim()) continue
          const { envMap, globalMap, localVars, vaultKeys, environmentActive } =
            sendScriptScopes(scriptWrites)
          const pmApi = createPmApi(apiResp, envMap, globalMap, {
            eventName: 'test',
            requestName: scriptRequestName,
            requestId: scriptRequestId,
            location: scriptLocation,
            localVars,
            vaultKeys,
            environmentActive,
            // `pm.request.body` is the body as defined — the same source Run uses.
            body,
            projectId: wsStore.activeProjectId || undefined,
          })
          const scriptResult = await runScript(script, pmApi)
          absorbScriptWrites(scriptWrites, scriptResult)
          allTestResults.push(...scriptResult.results)
          allConsoleLogs.push(...scriptResult.consoleLogs)
          // Fold writes into the overlay so a later cascade script sees them.
          Object.assign(
            scriptOverrides,
            scriptResult.globalUpdates,
            scriptResult.envUpdates,
            scriptResult.varUpdates,
          )

          // Persist `pm.environment.set(...)` / `pm.globals.set(...)` writes
          // back to the env store. Without this, scripts that capture a token
          // from the response would silently lose it on the next request.
          await persistScriptWrites(scriptResult)
        }

        // Merge test results and console logs into response
        const enrichedResp: ApiResponse = {
          ...apiResp,
          testResults: allTestResults.length > 0 ? allTestResults : undefined,
          consoleLogs: allConsoleLogs.length > 0 ? allConsoleLogs : undefined,
        }

        responseStore.setResponse(enrichedResp, activeTabId)
        useConsoleStore.getState().addFromResponse(consoleReq, enrichedResp)
      } else {
        const errResp: ApiResponse = {
          requestId: makeId(),
          protocol: 'http',
          error: result?.error || t('request.error.failed'),
          timing: { total: 0 },
        }
        responseStore.setResponse(errResp, activeTabId)
        useConsoleStore.getState().addFromResponse(consoleReq, errResp)
      }
    } catch {
      const errResp: ApiResponse = {
        requestId: makeId(),
        protocol: 'http',
        error: t('request.error.ipcUnavailable'),
        timing: { total: 0 },
      }
      responseStore.setResponse(errResp, activeTabId)
      // IPC layer broken — main never logged anything. Push a synthetic
      // entry so the user can see the failure in the console panel.
      useConsoleStore.getState().addEntry({
        protocol: 'http',
        level: 'error',
        category: 'response',
        method,
        url,
        message: t('request.error.ipcUnavailable'),
        tabId: activeTabId || undefined,
        details: { error: { message: t('request.error.ipcUnavailable') } },
      })
    } finally {
      responseStore.setLoading(false, activeTabId)
      if (activeTabId) {
        tabsStore.markLoading(activeTabId, false)
      }
      set((s) => {
        if (!activeTabId || s._inflightByTab[activeTabId] !== requestId) return s
        const next = { ...s._inflightByTab }
        delete next[activeTabId]
        return { _inflightByTab: next }
      })
    }
  },

  cancelRequest: async () => {
    // Cancel THIS tab's request. Reading a global id here is what let a Cancel
    // pressed in one tab abort another tab's in-flight request.
    const tabId = useTabsStore.getState().activeTabId
    const inflightId = tabId ? get()._inflightByTab[tabId] : undefined
    if (!inflightId) return
    try {
      await window.api?.request?.cancel(inflightId)
    } catch {
      // Main may have already finished — local state will reset via the
      // sendRequest finally block; ignore the error here.
    }
    // The aborted axios call surfaces in the same sendRequest as a thrown
    // error, which falls into the catch above and renders an error response.
    // Clear the inflight marker eagerly so the UI flips back to "Send" even
    // if the abort beats the IPC reply.
    set((s) => {
      if (!tabId) return s
      const next = { ...s._inflightByTab }
      delete next[tabId]
      return { _inflightByTab: next }
    })
  },

  loadFromEndpoint: (data, opts) => {
    const state = get()
    // Don't clobber a tab's unsaved working copy. The tree click / open-tab
    // paths run `openPreviewTab → switchToTab → loadFromEndpoint`; when the
    // user re-focuses an already-open endpoint, `switchToTab` has just
    // restored their in-memory edits, but this `loadFromEndpoint` would then
    // overwrite them with the pristine DB row — Query Params / Auth / Body
    // typed without saving vanished on navigate-away-and-back (issue #23).
    // A dirty tab means there are unsaved edits the working copy owns, so the
    // DB reload is skipped; a clean tab (fresh open, or post-Save) loads
    // normally. Gated on the tab being backed by a saved request / endpoint —
    // matching `markActiveTabDirty`, the only thing that sets the flag.
    if (state._currentTabId && !opts?.force) {
      const activeTab = useTabsStore.getState().tabs.find((t) => t.id === state._currentTabId)
      if (activeTab?.isDirty && (activeTab.endpointId || activeTab.savedRequestId)) {
        return
      }
    }
    const newFields = {
      method: data.method,
      url: data.url,
      params: data.params || [],
      pathVariables: pathRowsFor(
        data.url ?? '',
        (data.pathVariables ?? []).map((p) => ({
          id: p.id || makeId(),
          key: p.key,
          value: p.value,
          enabled: true,
          ...(p.description ? { description: p.description } : {}),
        })),
      ),
      headers: data.headers || [],
      body: data.body || { type: 'none' },
      // A 1.6.0 OpenAPI import stored API Key as 'apiKey' (issue #336): the
      // store holds 'api-key', so Ctrl+S writes the row back corrected.
      auth: normalizeAuthConfig<AuthConfig>(data.auth || { type: 'none' }),
      preScript: data.preScript ?? '',
      postScript: data.postScript ?? '',
      assertions: data.assertions ?? [],
      // Absent = inherit (issue #287) — never a `true` that shadows the project.
      followRedirects: data.followRedirects ?? null,
      maxRedirects: data.maxRedirects ?? 5,
      sslVerification: data.sslVerification ?? null,
      requestTimeout: data.requestTimeout ?? null,
      // Absent = not critical: a reopened row must not inherit the previous
      // tab's flag (issue #304).
      critical: data.critical ?? false,
      // Fresh from the row — nothing is waiting for a withheld value (#244).
      withheldCredentials: [] as string[],
      unloaded: false,
    }
    // ALSO refresh the per-tab cache for the current tab. Without this,
    // closing and reopening a test-suite item (or any tab) would restore
    // the stale `_tabStates` snapshot instead of the freshly-loaded DB
    // data — saved changes appeared lost (v1.4.2 T-5.2).
    if (state._currentTabId) {
      const tabStates = new Map(state._tabStates)
      const prev = tabStates.get(state._currentTabId) ?? emptyTabState()
      tabStates.set(state._currentTabId, { ...prev, ...newFields })
      set({ ...newFields, _tabStates: tabStates })
    } else {
      set(newFields)
    }
  },
}))

attachTabbedPersist(
  useRequestStore,
  STORAGE_KEY,
  extractState,
  (s) => ({
    _tabStates: s._tabStates,
    _currentTabId: s._currentTabId,
  }),
  persistableRequest,
)
// Issue #244: a user edit to a withheld value drops its marker.
trackCredentialEdits(useRequestStore, HTTP_CREDENTIALS)
