import { create } from 'zustand'
import type { KeyValuePair, ApiResponse } from '../types'
import { useResponseStore } from './response.store'
import { useTabsStore } from './tabs.store'
import { useWorkspaceStore } from './workspace.store'
import { useEnvironmentStore } from './environment.store'
import { resolveVariables, resolveKeyValuePairs } from '../lib/variable-resolver'
import { loadTabbedState, attachTabbedPersist } from '../lib/persist-helpers'
import { t } from '../lib/i18n'
import { notifySendDroppedTabChanged, reloadedOnSameTab } from '../lib/withheld-before-send'
import { cloneTabSlice } from '../lib/tab-clone'
import { patchTabSlice, readTabSlice, withoutTab } from '../lib/tab-slice'
import { pinnedEvents } from '../lib/pinned-events'
import {
  credentialRows,
  trackCredentialEdits,
  withholdCredentials,
  type CredentialSpec,
  type WithheldState,
} from '../lib/credential-withhold'
// Shared dirty-flag helper — flags the active tab's blue dot on a user edit so
// the unsaved-change indicator works for gRPC, not just HTTP (issue #8).
import { markActiveTabDirty } from '../lib/mark-dirty'

function makeId(): string {
  return Math.random().toString(36).substring(2, 10)
}

function defaultKv(key = '', value = '', enabled = true): KeyValuePair {
  return { id: makeId(), key, value, enabled }
}

/**
 * Strips a leading URL scheme (`grpc://`, `grpcs://`, `http://`, `https://`)
 * from the user-entered address. Does NOT add a default port — that happens in
 * `normalizeGrpcAddress` at send time, since the user may still be typing.
 */
export function stripGrpcScheme(input: string): string {
  return (input ?? '').replace(/^(grpcs?|https?):\/\//i, '')
}

export function normalizeGrpcAddress(input: string, useTls: boolean): string {
  let s = (input ?? '').trim()
  if (!s) return ''
  s = s.replace(/^(grpcs?|https?):\/\//i, '')
  const slashIdx = s.indexOf('/')
  if (slashIdx >= 0) s = s.slice(0, slashIdx)
  if (!s) return ''
  const hasPort = s.includes(']') ? /]:\d+$/.test(s) : /:\d+$/.test(s)
  if (!hasPort) {
    s = `${s}:${useTls ? 443 : 80}`
  }
  return s
}

/**
 * Maps the user-facing GrpcMethodType to the IPC dispatch channel.
 */
export function dispatchChannelFor(
  type: GrpcMethodType,
): 'execute' | 'serverStream' | 'clientStream' | 'bidiStream' {
  switch (type) {
    case 'server_streaming':
      return 'serverStream'
    case 'client_streaming':
      return 'clientStream'
    case 'bidi_streaming':
      return 'bidiStream'
    default:
      return 'execute'
  }
}

/** Mirrors the engine's `GrpcResponse` (kept loose to avoid a main-process import). */
interface GrpcEngineResponse {
  requestId: string
  protocol: 'grpc'
  body?: string
  bodySize?: number
  timing: { total: number }
  error?: string
  grpcStatus?: number
  grpcStatusMessage?: string
  responseMetadata?: Record<string, string>
  actualRequest?: { method: string; url: string; headers: Record<string, string>; body?: string }
}

/** Mirrors the engine's `GrpcStreamEvent` payload. */
interface GrpcStreamPayload {
  streamId: string
  type: 'data' | 'end' | 'error' | 'status'
  data?: string
  error?: string
  grpcStatus?: number
  grpcStatusMessage?: string
  timestamp: number
}

interface EngineMethodInfo {
  name: string
  requestType: string
  responseType: string
  requestStream: boolean
  responseStream: boolean
  requestSkeleton?: string
}

interface EngineServiceInfo {
  name: string
  fullName: string
  methods: EngineMethodInfo[]
}

interface EngineLoadProtoResult {
  protoPath: string
  packageName: string
  services: EngineServiceInfo[]
}

export function mapEngineServices(result: EngineLoadProtoResult): GrpcService[] {
  return (result.services ?? []).map((svc) => ({
    name: svc.fullName || svc.name,
    methods: (svc.methods ?? []).map((m) => ({
      name: m.name,
      requestType: m.requestType,
      responseType: m.responseType,
      type: streamingFlagsToType(m.requestStream, m.responseStream),
    })),
  }))
}

function streamingFlagsToType(reqStream: boolean, resStream: boolean): GrpcMethodType {
  if (reqStream && resStream) return 'bidi_streaming'
  if (reqStream) return 'client_streaming'
  if (resStream) return 'server_streaming'
  return 'unary'
}

export function grpcResponseToApi(resp: GrpcEngineResponse): ApiResponse {
  return {
    requestId: resp.requestId,
    protocol: 'grpc',
    status: resp.grpcStatus,
    statusText: resp.grpcStatusMessage,
    headers: resp.responseMetadata,
    body: resp.body,
    bodySize: resp.bodySize,
    timing: resp.timing,
    error: resp.error,
    actualRequest: resp.actualRequest,
  }
}

// ─── gRPC types ──────────────────────────────────────────────

export type GrpcMethodType = 'unary' | 'server_streaming' | 'client_streaming' | 'bidi_streaming'

export interface GrpcMethod {
  name: string
  type: GrpcMethodType
  requestType: string
  responseType: string
}

export interface GrpcService {
  name: string
  methods: GrpcMethod[]
}

export interface GrpcStreamEvent {
  id: string
  data: string
  timestamp: number
  index: number
}

// ─── Per-tab state shape ─────────────────────────────────────

/**
 * Snapshot of gRPC state for per-tab caching. `services` is per-tab too —
 * each tab can load its own .proto file without overwriting siblings.
 */
export type ProtoSource = 'reflection' | 'url' | 'file'

interface TabGrpcState extends WithheldState {
  address: string
  useTls: boolean
  protoSource: ProtoSource
  protoUrl: string
  protoLoaded: boolean
  protoPath: string | null
  services: GrpcService[]
  selectedService: string | null
  selectedMethod: string | null
  requestBody: string
  metadata: KeyValuePair[]
  response: ApiResponse | null
  streamEvents: GrpcStreamEvent[]
  /** Stream messages dropped while waiting for the start reply (`lib/pinned-events.ts`). */
  droppedEarly: number
  activeStreamId: string | null
  /** Per-tab disposer for the `grpc:streamEvent` listener. */
  streamUnsubscribe: (() => void) | null
  isLoading: boolean
  isStreaming: boolean
  /**
   * True after the user clicks End Streaming on a client/bidi RPC. The
   * client side is half-closed (no more writes allowed) but the server may
   * still push events (bidi) or deliver the unary response (client_streaming).
   * Send / End buttons gate on this so we don't write-after-end or call
   * `.end()` twice.
   */
  halfClosed: boolean
  errorMessage: string | null
  /**
   * Renderer-side id for an in-flight unary call. Set when `execute()` fires
   * a unary method; the `cancelUnary` action uses it to call
   * `grpc:cancelUnary` on the main process so the user can abort a stalled
   * deadline (e.g. unreachable server).
   */
  _unaryRequestId: string | null
}

// ─── Store ───────────────────────────────────────────────────

interface GrpcStore extends TabGrpcState {
  /** Per-tab state cache */
  _tabStates: Map<string, TabGrpcState>
  _currentTabId: string | null

  setAddress: (address: string) => void
  setUseTls: (useTls: boolean) => void
  setProtoSource: (source: ProtoSource) => void
  setProtoUrl: (url: string) => void
  loadProto: () => Promise<void>
  loadProtoFromUrl: () => Promise<void>
  loadFromReflection: () => Promise<void>
  selectService: (name: string) => void
  selectMethod: (name: string) => void
  setRequestBody: (body: string) => void
  addMetadata: () => void
  updateMetadata: (id: string, updates: Partial<KeyValuePair>) => void
  removeMetadata: (id: string) => void

  execute: () => Promise<void>
  /**
   * Push another message into the active client/bidi stream. No-op if no
   * stream is active (i.e. unary or server-streaming methods, or the stream
   * already ended).
   */
  sendStreamMessage: () => Promise<void>
  /** Half-close the client-side of an active client/bidi stream. */
  endClientStream: () => Promise<void>
  cancelStream: () => Promise<void>
  /** Abort an in-flight unary call. No-op when no unary call is in flight. */
  cancelUnary: () => Promise<void>

  getSelectedService: () => GrpcService | undefined
  getSelectedMethod: () => GrpcMethod | undefined

  /** Switch active tab — saves current state and loads target tab state. */
  /** Duplicate Tab: copy a tab's slice onto a new tab id, disconnected. */
  cloneTabState: (srcTabId: string, dstTabId: string) => void
  switchToTab: (tabId: string) => void
  /** Remove cached state for a closed tab. Tears down any stream subscription. */
  removeTabState: (tabId: string) => void

  reset: () => void
}

const DEFAULT_REQUEST = '{\n  \n}'

function emptyTabState(): TabGrpcState {
  return {
    withheldCredentials: [],
    address: 'localhost:50051',
    useTls: false,
    protoSource: 'reflection',
    protoUrl: '',
    protoLoaded: false,
    protoPath: null,
    services: [],
    selectedService: null,
    selectedMethod: null,
    requestBody: DEFAULT_REQUEST,
    metadata: [defaultKv()],
    response: null,
    streamEvents: [],
    droppedEarly: 0,
    activeStreamId: null,
    streamUnsubscribe: null,
    isLoading: false,
    isStreaming: false,
    halfClosed: false,
    errorMessage: null,
    _unaryRequestId: null,
  }
}

function extractState(s: GrpcStore): TabGrpcState {
  return {
    withheldCredentials: s.withheldCredentials,
    address: s.address,
    useTls: s.useTls,
    protoSource: s.protoSource,
    protoUrl: s.protoUrl,
    protoLoaded: s.protoLoaded,
    protoPath: s.protoPath,
    services: s.services,
    selectedService: s.selectedService,
    selectedMethod: s.selectedMethod,
    requestBody: s.requestBody,
    metadata: s.metadata,
    response: s.response,
    streamEvents: s.streamEvents,
    droppedEarly: s.droppedEarly,
    activeStreamId: s.activeStreamId,
    streamUnsubscribe: s.streamUnsubscribe,
    isLoading: s.isLoading,
    isStreaming: s.isStreaming,
    halfClosed: s.halfClosed,
    errorMessage: s.errorMessage,
    _unaryRequestId: s._unaryRequestId,
  }
}

/**
 * On-disk view of a tab: address, proto source, the selected method, request
 * body and metadata (the loaded service list is schema and stays) — never the
 * response or stream events (server output; they stay in memory for the
 * session) or the error text. Calls and streams do not survive a reload.
 */
/**
 * Issue #244: credential-named gRPC metadata rows never hold a literal value in
 * the snapshot (the row and its name stay; `{{var}}`-only values are kept).
 * The saved row keeps the value — `lib/withheld-credentials.ts` reloads it.
 */
// Issue #247: the server address is `host:port` only (scheme stripped on
// input, path and query dropped at send) — no place for a credential, so it
// has no `texts` entry.
export const GRPC_CREDENTIALS: CredentialSpec = { fields: [], rows: [credentialRows('metadata')] }

function persistableGrpc(st: TabGrpcState): TabGrpcState {
  return idleGrpc(withholdCredentials(st, GRPC_CREDENTIALS))
}

/** A tab with no call in flight, stream or response — stored and copied by Duplicate Tab. */
function idleGrpc(st: TabGrpcState): TabGrpcState {
  const idle = emptyTabState()
  return {
    ...st,
    response: idle.response,
    streamEvents: idle.streamEvents,
    droppedEarly: idle.droppedEarly,
    activeStreamId: idle.activeStreamId,
    streamUnsubscribe: idle.streamUnsubscribe,
    isLoading: idle.isLoading,
    isStreaming: idle.isStreaming,
    halfClosed: idle.halfClosed,
    errorMessage: idle.errorMessage,
    _unaryRequestId: idle._unaryRequestId,
  }
}

const STORAGE_KEY = 'testnizer-grpc'
const persisted = loadTabbedState<TabGrpcState>(STORAGE_KEY, emptyTabState, persistableGrpc)

/** Loaded services as a slice patch: the first service and method get selected. */
function loadedProtoPatch(data: EngineLoadProtoResult): Partial<TabGrpcState> {
  const services = mapEngineServices(data)
  const svc = services[0]
  return {
    services,
    protoPath: data.protoPath,
    protoLoaded: true,
    isLoading: false,
    errorMessage: null,
    ...(svc ? { selectedService: svc.name } : {}),
    ...(svc?.methods.length ? { selectedMethod: svc.methods[0].name } : {}),
  }
}

/** Writes into the tab that started the load, wherever the user is when it ends. */
function ownerPatcher(ownerTabId: string | null): (patch: Partial<TabGrpcState>) => void {
  return (patch) => patchTabSlice<TabGrpcState, GrpcStore>(useGrpcStore, ownerTabId, patch)
}

/**
 * A saved row with a `protoUrl` and no downloaded file gets the file here, on Send:
 * the user's own action, where opening the tab must not fetch what a pulled project
 * points at. The saved method stays selected. False when the Send must not go on: the
 * download failed, the method is gone from it, or the user moved to another tab.
 */
/** The reply came from the copy saved by an earlier download: it may be out of date. */
async function warnIfSavedCopy(reply: { fromCache?: boolean }): Promise<void> {
  if (!reply.fromCache) return
  try {
    const { toast } = await import('../lib/toast')
    toast.warning(t('grpc.protoFromSavedCopy'))
  } catch {
    // No UI to tell in (tests without a DOM).
  }
}

async function loadSavedUrlProto(): Promise<boolean> {
  const { protoSource, protoUrl, protoPath, selectedService, selectedMethod, _currentTabId } =
    useGrpcStore.getState()
  if (protoSource !== 'url' || protoPath || !protoUrl.trim()) return true

  const patchOwner = ownerPatcher(_currentTabId)
  const fail = (errorMessage: string): false => {
    patchOwner({ errorMessage, isLoading: false })
    return false
  }
  const grpcApi = window.api?.grpc
  if (!grpcApi?.loadProtoFromUrl) return fail(t('common.bridgeNotAvailable', { name: 'gRPC' }))

  useGrpcStore.setState({ isLoading: true, errorMessage: null })
  let loaded: Partial<TabGrpcState>
  try {
    const result = await grpcApi.loadProtoFromUrl(protoUrl.trim())
    if (!result.success || !result.data) {
      return fail(result.error || t('grpc.error.protoDownloadFailed'))
    }
    loaded = loadedProtoPatch(result.data)
    await warnIfSavedCopy(result.data)
  } catch (e) {
    return fail((e as Error).message || t('grpc.error.protoDownloadFailed'))
  }

  const known = loaded.services
    ?.find((svc) => svc.name === selectedService)
    ?.methods.some((m) => m.name === selectedMethod)
  if (!known) {
    patchOwner({
      ...loaded,
      errorMessage: t('grpc.savedMethodMissing', {
        method: `${selectedService}/${selectedMethod}`,
      }),
    })
    return false
  }
  patchOwner({ ...loaded, selectedService, selectedMethod })

  if (useGrpcStore.getState()._currentTabId !== _currentTabId) {
    await notifySendDroppedTabChanged()
    return false
  }
  return true
}

/** Writes a message into an open stream. The IPC resolves on failure: read its reply. */
async function writeToStream(
  streamId: string,
  body: string,
  patchOwner: (patch: Partial<TabGrpcState>) => void,
): Promise<void> {
  try {
    const result = await window.api?.grpc?.sendStreamMessage(streamId, body)
    if (result && !result.success) {
      patchOwner({ errorMessage: result.error || t('grpc.streamWriteRefused') })
    } else if (result?.data === false) {
      patchOwner({ errorMessage: t('grpc.streamWriteRefused') })
    }
  } catch (err) {
    patchOwner({ errorMessage: (err as Error).message })
  }
}

export const useGrpcStore = create<GrpcStore>((set, get) => ({
  ...persisted.current,
  _tabStates: persisted._tabStates,
  _currentTabId: persisted._currentTabId,

  setAddress: (address) => {
    set({ address: stripGrpcScheme(address) })
    markActiveTabDirty()
  },
  setUseTls: (useTls) => {
    set({ useTls })
    markActiveTabDirty()
  },
  setProtoSource: (protoSource) => {
    set({ protoSource })
    markActiveTabDirty()
  },
  setProtoUrl: (protoUrl) => {
    set({ protoUrl })
    markActiveTabDirty()
  },

  loadProto: async () => {
    const patchOwner = ownerPatcher(get()._currentTabId)
    set({ isLoading: true, errorMessage: null })

    const grpcApi = window.api?.grpc
    if (!grpcApi?.loadProto) {
      patchOwner({
        isLoading: false,
        errorMessage: t('common.bridgeNotAvailable', { name: 'gRPC' }),
      })
      return
    }
    try {
      const result = await grpcApi.loadProto()
      if (result?.success && result.data) {
        patchOwner(loadedProtoPatch(result.data))
      } else if (result && !result.success) {
        patchOwner({
          errorMessage: result.error || t('grpc.error.protoLoadFailed'),
          isLoading: false,
        })
      } else {
        // result.data was null (user cancelled the file dialog).
        patchOwner({ isLoading: false })
      }
    } catch (e) {
      patchOwner({
        errorMessage: (e as Error).message || t('grpc.error.protoLoadFailed'),
        isLoading: false,
      })
    }
  },

  loadProtoFromUrl: async () => {
    const { protoUrl } = get()
    if (!protoUrl.trim()) {
      set({ errorMessage: t('grpc.error.urlRequired') })
      return
    }
    const patchOwner = ownerPatcher(get()._currentTabId)
    set({ isLoading: true, errorMessage: null })

    const grpcApi = window.api?.grpc
    if (!grpcApi?.loadProtoFromUrl) {
      set({ isLoading: false, errorMessage: t('common.bridgeNotAvailable', { name: 'gRPC' }) })
      return
    }
    try {
      const result = await grpcApi.loadProtoFromUrl(protoUrl.trim())
      if (result.success && result.data) {
        patchOwner(loadedProtoPatch(result.data))
        await warnIfSavedCopy(result.data)
      } else {
        patchOwner({
          errorMessage: result.error || t('grpc.error.protoDownloadFailed'),
          isLoading: false,
        })
      }
    } catch (e) {
      patchOwner({
        errorMessage: (e as Error).message || t('grpc.error.protoDownloadFailed'),
        isLoading: false,
      })
    }
  },

  loadFromReflection: async () => {
    const { address, useTls } = get()
    if (!address.trim()) {
      set({ errorMessage: t('grpc.error.serverRequired') })
      return
    }
    const patchOwner = ownerPatcher(get()._currentTabId)
    set({ isLoading: true, errorMessage: null })

    const grpcApi = window.api?.grpc
    if (!grpcApi?.reflect) {
      set({ isLoading: false, errorMessage: t('common.bridgeNotAvailable', { name: 'gRPC' }) })
      return
    }
    try {
      const projectId = useWorkspaceStore.getState().activeProjectId ?? undefined
      const result = await grpcApi.reflect(address.trim(), useTls, projectId)
      if (result.success && result.data) {
        patchOwner(loadedProtoPatch(result.data))
      } else {
        patchOwner({
          errorMessage: result.error || t('grpc.error.reflectionFailed'),
          isLoading: false,
        })
      }
    } catch (e) {
      patchOwner({
        errorMessage: (e as Error).message || t('grpc.error.reflectionFailed'),
        isLoading: false,
      })
    }
  },

  selectService: (name) => {
    const svc = get().services.find((s) => s.name === name)
    set({ selectedService: name, selectedMethod: null })
    if (svc && svc.methods.length > 0) {
      set({ selectedMethod: svc.methods[0].name })
    }
    markActiveTabDirty()
  },

  selectMethod: (name) => {
    set({ selectedMethod: name })
    markActiveTabDirty()
  },

  setRequestBody: (body) => {
    set({ requestBody: body })
    markActiveTabDirty()
  },

  addMetadata: () => {
    set((state) => ({ metadata: [...state.metadata, defaultKv()] }))
    markActiveTabDirty()
  },

  updateMetadata: (id, updates) => {
    set((state) => ({
      metadata: state.metadata.map((m) => (m.id === id ? { ...m, ...updates } : m)),
    }))
    markActiveTabDirty()
  },

  removeMetadata: (id) => {
    set((state) => ({ metadata: state.metadata.filter((m) => m.id !== id) }))
    markActiveTabDirty()
  },

  execute: async () => {
    // Issue #244: a credential still withheld after a restart is reloaded first.
    if (get().withheldCredentials.length > 0 && !(await reloadedOnSameTab(get))) return
    if (!get().address.trim() || !get().selectedService || !get().selectedMethod) return
    if (!(await loadSavedUrlProto())) return
    const { address, useTls, selectedService, selectedMethod, requestBody, metadata, protoPath } =
      get()
    if (!selectedService || !selectedMethod) return

    const method = get().getSelectedMethod()
    const isStream = method?.type !== 'unary'

    // ── Streaming send-multiple branch ──
    // If a client/bidi stream is already open and the user clicked Send again,
    // forward the new payload over the same stream instead of starting over.
    // This matches Postman's behaviour and is the only way to feed multiple
    // messages into a single client/bidi RPC. Skipped once the user has
    // half-closed the stream — at that point Send must be a no-op (or open a
    // fresh call) since writing after `.end()` raises ERR_STREAM_WRITE_AFTER_END.
    const existingStreamId = get().activeStreamId
    if (
      existingStreamId &&
      !get().halfClosed &&
      (method?.type === 'client_streaming' || method?.type === 'bidi_streaming')
    ) {
      await get().sendStreamMessage()
      return
    }

    const responseStore = useResponseStore.getState()
    const tabsStore = useTabsStore.getState()
    const activeTabId = tabsStore.activeTabId

    // Tear down any prior stream subscription before starting a new call.
    const prevUnsub = get().streamUnsubscribe
    if (prevUnsub) prevUnsub()

    // Owner tab — stream events for this call always route into this tab's
    // state (live or cached).
    const ownerTabId = get()._currentTabId

    set({
      isLoading: true,
      errorMessage: null,
      response: null,
      streamEvents: [],
      droppedEarly: 0,
      activeStreamId: null,
      streamUnsubscribe: null,
      halfClosed: false,
    })
    if (isStream) set({ isStreaming: true })
    responseStore.setLoading(true, activeTabId)
    responseStore.clearResponse(activeTabId)
    if (activeTabId) tabsStore.markLoading(activeTabId, true)

    const activeVars = useEnvironmentStore.getState().getActiveVariables()
    const resolvedAddress = resolveVariables(address, activeVars)
    const resolvedBody = resolveVariables(requestBody, activeVars)
    const resolvedMetadata = resolveKeyValuePairs(
      metadata.filter((m) => m.enabled && m.key.trim()),
      activeVars,
    )

    const serverAddress = normalizeGrpcAddress(resolvedAddress, useTls)
    const metadataMap: Record<string, string> = {}
    for (const m of resolvedMetadata) metadataMap[m.key] = m.value

    const grpcApi = window.api?.grpc
    if (!grpcApi) {
      const errResp: ApiResponse = {
        requestId: makeId(),
        protocol: 'grpc',
        error: t('common.bridgeUnavailable', { name: 'gRPC' }),
        timing: { total: 0 },
      }
      set({
        response: errResp,
        isLoading: false,
        isStreaming: false,
        errorMessage: errResp.error ?? null,
      })
      responseStore.setResponse(errResp, activeTabId)
      responseStore.setLoading(false, activeTabId)
      if (activeTabId) tabsStore.markLoading(activeTabId, false)
      return
    }

    const ws = useWorkspaceStore.getState()
    const baseOptions = {
      serverAddress,
      protoPath: protoPath ?? '',
      serviceName: selectedService,
      methodName: selectedMethod,
      metadata: metadataMap,
      useTls,
      _workspaceId: ws.activeWorkspaceId || undefined,
      _projectId: ws.activeProjectId || undefined,
      // Editor state with `{{var}}` kept — the History row reopens from it
      // (issues #182, #195). Same shape `snapshotProtocol` saves.
      _configured: {
        url: address,
        meta: {
          grpc: {
            address,
            useTls,
            protoSource: get().protoSource,
            protoUrl: get().protoUrl,
            protoPath,
            selectedService,
            selectedMethod,
            requestBody,
            metadata,
          },
        },
      },
    }

    // Helper that writes a partial state into the owning tab — either live
    // or cached, depending on which tab is currently active.
    const applyToOwner = ownerPatcher(ownerTabId)

    const appendStreamEventToOwner = (evt: GrpcStreamEvent): void => {
      const slice = readTabSlice<TabGrpcState, GrpcStore>(useGrpcStore, ownerTabId)
      if (!slice) return
      applyToOwner({
        streamEvents: [...slice.streamEvents, { ...evt, index: slice.streamEvents.length }],
      })
    }

    // Streaming paths subscribe before invoking so events that arrive before
    // the start reply are not lost. The listener is pinned to the stream id
    // the start answers (tester finding 13): until then events wait, after it
    // only that stream's land, and `end` / `error` remove it. Reading the id
    // back from the slice let every later stream in once `end` cleared it.
    const pinned = pinnedEvents<GrpcStreamPayload>(
      (evt) => evt.streamId,
      (evt) => onOwnStreamEvent(evt),
      {
        isControl: (evt) => evt.type !== 'data',
        onDropped: (count) => applyToOwner({ droppedEarly: count }),
      },
    )
    let offStream: (() => void) | null = null
    const unsubscribe = (): void => {
      pinned.drop()
      offStream?.()
      offStream = null
    }
    const settleStream = (patch: Partial<TabGrpcState>): void => {
      unsubscribe()
      applyToOwner({
        ...patch,
        isStreaming: false,
        isLoading: false,
        activeStreamId: null,
        halfClosed: false,
        streamUnsubscribe: null,
      })
      responseStore.setLoading(false, activeTabId)
      if (activeTabId) tabsStore.markLoading(activeTabId, false)
    }
    const onOwnStreamEvent = (evt: GrpcStreamPayload): void => {
      if (evt.type === 'data' && evt.data) {
        appendStreamEventToOwner({
          id: makeId(),
          data: evt.data,
          timestamp: evt.timestamp,
          index: 0, // overwritten by appendStreamEventToOwner
        })
      } else if (evt.type === 'end') {
        settleStream({})
      } else if (evt.type === 'error') {
        settleStream({ errorMessage: evt.error ?? 'gRPC stream error' })
      }
    }
    /** A start that failed: its listener goes with it. */
    const failStart = (error: string | undefined): void => {
      unsubscribe()
      applyToOwner({
        isStreaming: false,
        isLoading: false,
        errorMessage: error,
        streamUnsubscribe: null,
      })
    }

    /** False when the tab closed before main answered: the stream has no owner. */
    const adoptStream = (streamId: string): boolean => {
      if (!readTabSlice<TabGrpcState, GrpcStore>(useGrpcStore, ownerTabId)) {
        unsubscribe()
        void grpcApi.cancelStream(streamId).catch(() => {})
        return false
      }
      // The id goes into the slice first, then the held events apply on top.
      applyToOwner({ activeStreamId: streamId })
      pinned.pin(streamId)
      return true
    }

    const finishUnary = (apiResp: ApiResponse): void => {
      applyToOwner({ response: apiResp, isLoading: false })
      // The response store is keyed by tab: this lands on the tab that called,
      // and its spinner ends even if the user has moved to another tab.
      responseStore.setResponse(apiResp, activeTabId)
      responseStore.setLoading(false, activeTabId)
      if (activeTabId) tabsStore.markLoading(activeTabId, false)
    }

    try {
      if (method?.type === 'unary') {
        const unaryRequestId = makeId()
        applyToOwner({ _unaryRequestId: unaryRequestId })
        try {
          const result = await grpcApi.execute({
            ...baseOptions,
            requestBody: resolvedBody,
            _requestId: unaryRequestId,
          })

          if (result.success && result.data) {
            finishUnary(grpcResponseToApi(result.data))
          } else {
            finishUnary({
              requestId: makeId(),
              protocol: 'grpc',
              error: result.error || t('grpc.error.callFailed'),
              timing: { total: 0 },
            })
          }
        } finally {
          // Clear the id whether the call resolved, errored, or was cancelled,
          // so a follow-up cancelUnary() doesn't fire against a stale id.
          applyToOwner({ _unaryRequestId: null })
        }
        return
      }

      offStream = grpcApi.onStreamEvent((evt: GrpcStreamPayload) => pinned.receive(evt))
      applyToOwner({ streamUnsubscribe: unsubscribe })

      if (method?.type === 'server_streaming') {
        const result = await grpcApi.serverStream({
          ...baseOptions,
          requestBody: resolvedBody,
        })
        if (result.success && result.data) {
          adoptStream(result.data.streamId)
        } else {
          failStart(result.error)
        }
      } else if (method?.type === 'client_streaming') {
        // Reuse the bidi IPC channel — the engine branches on `responseStream`
        // and uses grpc-js's writable-stream + unary-callback shape, which is
        // what client_streaming actually requires. The single response is
        // surfaced as a synthetic 'data' + 'end' event so this listener and
        // the renderer pipeline don't need to know which method type ran.
        const result = await grpcApi.bidiStream({
          ...baseOptions,
          responseStream: false,
        })
        if (result.success && result.data) {
          if (!adoptStream(result.data.streamId)) return
          if (resolvedBody.trim() && resolvedBody.trim() !== '{}') {
            await writeToStream(result.data.streamId, resolvedBody, applyToOwner)
          }
        } else {
          failStart(result.error)
        }
      } else if (method?.type === 'bidi_streaming') {
        const result = await grpcApi.bidiStream({
          ...baseOptions,
          responseStream: true,
        })
        if (result.success && result.data) {
          if (!adoptStream(result.data.streamId)) return
          // Push the initial message immediately if the user typed one.
          if (resolvedBody.trim() && resolvedBody.trim() !== '{}') {
            await writeToStream(result.data.streamId, resolvedBody, applyToOwner)
          }
        } else {
          failStart(result.error)
        }
      }
    } catch (err) {
      unsubscribe()
      const errResp: ApiResponse = {
        requestId: makeId(),
        protocol: 'grpc',
        error: (err as Error).message,
        timing: { total: 0 },
      }
      applyToOwner({
        response: errResp,
        isLoading: false,
        isStreaming: false,
        errorMessage: errResp.error ?? null,
        streamUnsubscribe: null,
      })
      responseStore.setResponse(errResp, activeTabId)
      responseStore.setLoading(false, activeTabId)
      if (activeTabId) tabsStore.markLoading(activeTabId, false)
    }
  },

  /**
   * Push the current `requestBody` as another message into the active stream.
   * Used by client_streaming + bidi_streaming methods after the stream is
   * already open. For unary / server-streaming this is a no-op.
   */
  sendStreamMessage: async () => {
    const { activeStreamId, requestBody, halfClosed } = get()
    if (!activeStreamId) return
    // Refuse to write after the user has half-closed the stream — Node's
    // Writable would emit ERR_STREAM_WRITE_AFTER_END here and the user would
    // see only an opaque error.
    if (halfClosed) return
    const grpcApi = window.api?.grpc
    if (!grpcApi) return
    const patchOwner = ownerPatcher(get()._currentTabId)
    const activeVars = useEnvironmentStore.getState().getActiveVariables()
    const resolvedBody = resolveVariables(requestBody, activeVars)
    await writeToStream(activeStreamId, resolvedBody, patchOwner)
  },

  /**
   * Half-close the client side of an active client/bidi stream so the server
   * can finish responding. Server stream events will continue to arrive (for
   * bidi) until the server closes its side.
   */
  endClientStream: async () => {
    const { activeStreamId, halfClosed } = get()
    if (!activeStreamId) return
    // Idempotent — ignore double clicks. Without this the second `.end()`
    // call on grpc-js's writable can emit a transport-level error.
    if (halfClosed) return
    const grpcApi = window.api?.grpc
    if (!grpcApi) return
    const patchOwner = ownerPatcher(get()._currentTabId)
    try {
      const result = await grpcApi.endStream(activeStreamId)
      if (result && !result.success) {
        patchOwner({ errorMessage: result.error || 'gRPC stream error' })
        return
      }
      // Stay subscribed to the receive side: bidi server can still push,
      // and client_streaming's unary response is still pending. We just
      // block further writes until the stream actually closes.
      patchOwner({ halfClosed: true })
    } catch (err) {
      patchOwner({ errorMessage: (err as Error).message })
    }
  },

  cancelStream: async () => {
    const { activeStreamId, streamUnsubscribe } = get()
    const patchOwner = ownerPatcher(get()._currentTabId)
    set({ isStreaming: false, isLoading: false, halfClosed: false })
    const responseStore = useResponseStore.getState()
    const tabsStore = useTabsStore.getState()
    const activeTabId = tabsStore.activeTabId
    responseStore.setLoading(false, activeTabId)
    if (activeTabId) tabsStore.markLoading(activeTabId, false)

    const grpcApi = window.api?.grpc
    try {
      if (activeStreamId && grpcApi) {
        await grpcApi.cancelStream(activeStreamId)
      }
    } catch {
      // Ignore — cancellation is best-effort.
    } finally {
      if (streamUnsubscribe) streamUnsubscribe()
      patchOwner({ activeStreamId: null, streamUnsubscribe: null })
    }
  },

  cancelUnary: async () => {
    const id = get()._unaryRequestId
    if (!id) return
    const patchOwner = ownerPatcher(get()._currentTabId)
    const grpcApi = window.api?.grpc
    try {
      if (grpcApi) await grpcApi.cancelUnary(id)
    } catch {
      // Best-effort — the engine may have already finished.
    }
    // The execute() try/finally clears _unaryRequestId, but if the request
    // already finished without us catching the resolution (race), clear here
    // defensively so the UI flips back to "Send".
    patchOwner({ _unaryRequestId: null })
  },

  getSelectedService: () => {
    const { services, selectedService } = get()
    return services.find((s) => s.name === selectedService)
  },

  getSelectedMethod: () => {
    const svc = get().getSelectedService()
    return svc?.methods.find((m) => m.name === get().selectedMethod)
  },

  cloneTabState: (srcTabId, dstTabId) =>
    cloneTabSlice(useGrpcStore, extractState, srcTabId, dstTabId, idleGrpc),

  switchToTab: (tabId) => {
    const state = get()
    const tabStates = new Map(state._tabStates)

    if (state._currentTabId) tabStates.set(state._currentTabId, extractState(state))

    const target = tabStates.get(tabId) || emptyTabState()

    set({
      ...target,
      _tabStates: tabStates,
      _currentTabId: tabId,
    })
  },

  removeTabState: (tabId) => {
    const state = get()
    const removed = state._tabStates.get(tabId)
    if (removed?.streamUnsubscribe) {
      removed.streamUnsubscribe()
    }
    // Closing the tab ends its stream: nothing else can cancel it.
    const streamId = state._currentTabId === tabId ? state.activeStreamId : removed?.activeStreamId
    if (streamId) void window.api?.grpc?.cancelStream?.(streamId)?.catch?.(() => {})
    if (state._currentTabId === tabId) {
      const liveUnsub = state.streamUnsubscribe
      if (liveUnsub && liveUnsub !== removed?.streamUnsubscribe) liveUnsub()
      set({ ...withoutTab<TabGrpcState>(state, tabId), streamUnsubscribe: null })
      return
    }
    set(withoutTab<TabGrpcState>(state, tabId))
  },

  reset: () => {
    const prev = get().streamUnsubscribe
    if (prev) prev()
    set({ ...emptyTabState() })
  },
}))

attachTabbedPersist(
  useGrpcStore,
  STORAGE_KEY,
  extractState,
  (s) => ({ _tabStates: s._tabStates, _currentTabId: s._currentTabId }),
  persistableGrpc,
)
// Issue #244: a user edit to a withheld value drops its marker.
trackCredentialEdits(useGrpcStore, GRPC_CREDENTIALS)
