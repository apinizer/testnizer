/** `window.electron` (issue #294): platform + runtime versions only. */
interface ElectronInfo {
  process: {
    platform: string
    versions: Record<string, string | undefined>
  }
}
import type {
  IpcResult,
  Workspace,
  Project,
  ProjectTrustEnsure,
  ProjectTrustStatus,
  Folder,
  Endpoint,
  EndpointCase,
  SavedRequest,
  Environment,
  EnvironmentVariable,
  GlobalVariable,
  HistoryEntry,
  ApiResponse,
  AppSettings,
  ImportResult,
  WsdlParseResult,
  WsSecurityConfig,
  WsMessage,
  Branch,
  MockServer,
  MockEndpoint,
  MockResponse,
  MockServerStatus,
  MockLogEntry,
  SaveHistoryEntry,
  TestSuiteRow,
  TestSuiteItemRow,
  TestSuiteFolderRow,
  TestSuiteContents,
  MaterialSource,
  SamlAuthnRequestConfig,
  SamlAssertionConfig,
  SamlResponseConfig,
  SamlDocument,
  SamlKeyInput,
  SamlSignAlgorithm,
  SamlSignatureTarget,
  SamlVerifyOptions,
  SamlVerifyResult,
  SamlBinding,
} from '../renderer/types'

// ─── Auth ────────────────────────────────────────────────────────

interface AuthUser {
  id: string
  email: string
  username: string
  displayName: string | null
  avatarUrl: string | null
  authProvider: string
  recoveryEmail: string | null
  createdAt: number
  updatedAt: number
}

interface AuthSession {
  token: string
  userId: string
  createdAt?: number
  expiresAt?: number
}

interface AuthSessionInfo {
  user: AuthUser
  session: AuthSession
}

interface AuthApi {
  hasPassword(): Promise<IpcResult<{ hasPassword: boolean }>>
  /** Which screen this launch opens on (issue #327) — main owns the decision. */
  launchState(): Promise<IpcResult<AuthLaunchState>>
  setPassword(payload: {
    password: string
    recoveryEmail?: string
  }): Promise<IpcResult<AuthSessionInfo>>
  login(payload: { password: string }): Promise<IpcResult<AuthSessionInfo>>
  getSession(token: string): Promise<IpcResult<AuthSessionInfo | null>>
  logout(token: string): Promise<IpcResult<boolean>>
  changePassword(payload: {
    userId: string
    currentPassword: string
    newPassword: string
  }): Promise<IpcResult<boolean>>
  disablePassword(payload: { userId: string; currentPassword: string }): Promise<IpcResult<boolean>>
  recoverPassword(payload: {
    osPassword: string
    newPassword: string
  }): Promise<IpcResult<AuthSessionInfo>>
  listUsers(): Promise<IpcResult<AuthUser[]>>
}

// ─── EULA / Privacy ──────────────────────────────────────────────

interface EulaConsentRecord {
  accepted: boolean
  acceptedAt: number
  acceptedVersion: string
  acceptedDocsHash: string
}

interface EulaStateData {
  state: EulaConsentRecord
  currentDocsHash: string
  currentVersion: string
  consentValid: boolean
  warning?: string
}

interface EulaApi {
  state(): Promise<IpcResult<EulaStateData>>
  accept(): Promise<IpcResult<EulaConsentRecord>>
  decline(): Promise<IpcResult<{ quitting: boolean }>>
  reset(): Promise<IpcResult<boolean>>
}

// ─── Workspace / Project / Folder ────────────────────────────────

interface WorkspaceApi {
  list(): Promise<IpcResult<Workspace[]>>
  get(id: string): Promise<IpcResult<Workspace | undefined>>
  create(payload: {
    name: string
    description?: string
    color?: string
  }): Promise<IpcResult<Workspace>>
  update(
    id: string,
    payload: { name?: string; description?: string; color?: string },
  ): Promise<IpcResult<Workspace | undefined>>
  delete(id: string): Promise<IpcResult<boolean>>
}

interface ProjectApi {
  list(workspaceId: string): Promise<IpcResult<Project[]>>
  get(id: string): Promise<IpcResult<Project | undefined>>
  create(payload: {
    workspace_id: string
    name: string
    description?: string
    type?: string
    save_mode?: string
    local_path?: string
    icon_emoji?: string | null
    icon_color?: string | null
    display_name?: string | null
  }): Promise<IpcResult<Project>>
  update(
    id: string,
    payload: {
      name?: string
      description?: string
      type?: string
      save_mode?: string
      local_path?: string | null
      sort_order?: number
      icon_emoji?: string | null
      icon_color?: string | null
      display_name?: string | null
    },
  ): Promise<IpcResult<Project | undefined>>
  delete(id: string): Promise<IpcResult<boolean>>
  duplicate(payload: {
    projectId: string
    workspaceId: string
    name?: string
  }): Promise<IpcResult<{ projectId: string }>>
}

/**
 * Whether a project's scripts may run on this computer. Main owns the answer:
 * `ensure` shows a native prompt and only the click there can allow.
 */
interface ProjectTrustApi {
  /** `hasScript`: about to run a script that may not be saved; can only make the prompt appear. */
  ensure(
    projectId: string,
    options?: { hasScript?: boolean },
  ): Promise<IpcResult<ProjectTrustEnsure>>
  status(projectId: string): Promise<IpcResult<ProjectTrustStatus>>
  block(projectId: string): Promise<IpcResult<boolean>>
}

interface FolderApi {
  list(projectId: string, branchId?: string | null): Promise<IpcResult<Folder[]>>
  create(payload: {
    project_id: string
    parent_id?: string | null
    name: string
    branch_id?: string | null
    auth?: string | null
    pre_script?: string | null
    post_script?: string | null
  }): Promise<IpcResult<Folder>>
  update(
    id: string,
    payload: {
      name?: string
      parent_id?: string | null
      sort_order?: number
      auth?: string | null
      pre_script?: string | null
      post_script?: string | null
    },
  ): Promise<IpcResult<Folder | undefined>>
  delete(id: string): Promise<IpcResult<boolean>>
  /** `name`: the copy's name in the UI language (`lib/copy-name.ts`); main's English suffix otherwise. */
  duplicate(id: string, name?: string): Promise<IpcResult<{ newFolderId: string }>>
}

interface EndpointApi {
  listByProject(projectId: string, branchId?: string | null): Promise<IpcResult<Endpoint[]>>
  listByFolder(folderId: string): Promise<IpcResult<Endpoint[]>>
  get(id: string): Promise<IpcResult<Endpoint | undefined>>
  create(payload: {
    project_id: string
    folder_id?: string | null
    name: string
    description?: string
    protocol?: string
    method?: string
    path: string
    status?: string
  }): Promise<IpcResult<Endpoint>>
  update(
    id: string,
    payload: Partial<Omit<Endpoint, 'id' | 'project_id' | 'created_at'>>,
  ): Promise<IpcResult<Endpoint | undefined>>
  delete(id: string): Promise<IpcResult<boolean>>
}

interface EndpointCaseApi {
  list(endpointId: string): Promise<IpcResult<EndpointCase[]>>
  get(id: string): Promise<IpcResult<EndpointCase | undefined>>
  create(payload: {
    endpoint_id: string
    name: string
    params?: string
    headers?: string
    body?: string
    auth?: string
    assertions?: string
    is_default?: boolean
  }): Promise<IpcResult<EndpointCase>>
  delete(id: string): Promise<IpcResult<boolean>>
}

interface SavedRequestApi {
  list(projectId: string, branchId?: string | null): Promise<IpcResult<SavedRequest[]>>
  get(id: string): Promise<IpcResult<SavedRequest | undefined>>
  create(payload: {
    project_id?: string | null
    folder_id?: string | null
    name: string
    protocol?: string
    method?: string
    url: string
    params?: string
    headers?: string
    body?: string
    auth?: string
    pre_script?: string
    post_script?: string
    assertions?: string
    metadata?: string
    branch_id?: string | null
  }): Promise<IpcResult<SavedRequest>>
  update(
    id: string,
    payload: Partial<{
      project_id: string | null
      folder_id: string | null
      name: string
      protocol: string
      method: string
      url: string
      params: string
      headers: string
      body: string
      auth: string
      pre_script: string
      post_script: string
      assertions: string
      metadata: string
      sort_order: number
      updated_at: number
    }>,
  ): Promise<IpcResult<SavedRequest | undefined>>
  delete(id: string): Promise<IpcResult<boolean>>
}

interface EnvironmentApi {
  list(workspaceId: string): Promise<IpcResult<Environment[]>>
  listByProject(projectId: string): Promise<IpcResult<Environment[]>>
  get(id: string): Promise<IpcResult<Environment | undefined>>
  create(payload: {
    workspace_id: string
    project_id?: string | null
    name: string
    is_active?: boolean
  }): Promise<IpcResult<Environment>>
  update(
    id: string,
    payload: { name?: string; is_active?: boolean },
  ): Promise<IpcResult<Environment | undefined>>
  setActive(workspaceId: string, environmentId: string): Promise<IpcResult<boolean>>
  /** `null` = "No environment": no environment of the project stays active. */
  setActiveForProject(projectId: string, environmentId: string | null): Promise<IpcResult<boolean>>
  delete(id: string): Promise<IpcResult<boolean>>
  /** Issue #281: copy the variables into the project variables; conflicts keep the local value. */
  moveToProjectVariables(id: string): Promise<IpcResult<{ moved: string[]; conflicts: string[] }>>
}

interface EnvVariableApi {
  list(environmentId: string): Promise<IpcResult<EnvironmentVariable[]>>
  create(payload: {
    environment_id: string
    key: string
    value: string
    description?: string
    enabled?: boolean
    secret?: boolean
    initial_value?: string
  }): Promise<IpcResult<EnvironmentVariable>>
  update(
    id: string,
    payload: Partial<EnvironmentVariable> & { initial_value?: string },
  ): Promise<IpcResult<EnvironmentVariable | undefined>>
  delete(id: string): Promise<IpcResult<boolean>>
}

/**
 * Issue #239: whether values marked secret are encrypted at rest. `encrypted`
 * false → the OS keychain is unavailable (or Linux `basic_text`) and they are
 * stored unencrypted; the UI shows a note.
 */
interface SecureStorageApi {
  status(): Promise<IpcResult<{ encrypted: boolean; backend?: string }>>
}

interface GlobalVariableApi {
  list(workspaceId: string): Promise<IpcResult<GlobalVariable[]>>
  listByProject(projectId: string): Promise<IpcResult<GlobalVariable[]>>
  create(payload: {
    workspace_id: string
    project_id?: string | null
    key: string
    value: string
    description?: string
    enabled?: boolean
    secret?: boolean
    initial_value?: string
  }): Promise<IpcResult<GlobalVariable>>
  update(
    id: string,
    payload: {
      key?: string
      value?: string
      description?: string
      enabled?: boolean
      secret?: boolean
      initial_value?: string
    },
  ): Promise<IpcResult<GlobalVariable | undefined>>
  delete(id: string): Promise<IpcResult<boolean>>
}

interface HistoryApi {
  list(options: {
    workspace_id?: string
    project_id?: string
    limit?: number
    offset?: number
  }): Promise<IpcResult<HistoryEntry[]>>
  get(id: string): Promise<IpcResult<HistoryEntry | undefined>>
  add(payload: {
    workspace_id?: string
    project_id?: string
    endpoint_id?: string
    protocol: string
    method?: string
    url: string
    status_code?: number
    duration_ms?: number
    request_snapshot: string
    response_snapshot?: string
  }): Promise<IpcResult<HistoryEntry>>
  clear(scope?: string | { workspace_id?: string; project_id?: string }): Promise<IpcResult<number>>
  /** How many rows `clear(scope)` would delete (same scope rule). */
  count(scope?: string | { workspace_id?: string; project_id?: string }): Promise<IpcResult<number>>
  delete(id: string): Promise<IpcResult<boolean>>
  prune(limit: number, workspaceId?: string): Promise<IpcResult<number>>
}

// ─── Saved responses (issue #125) ────────────────────────────────

type SavedResponseOwnerType = 'endpoint' | 'saved_request' | 'test_suite_item'

interface SavedResponseRow {
  id: string
  project_id: string | null
  owner_type: SavedResponseOwnerType
  owner_id: string
  name: string
  protocol: string
  method: string | null
  url: string | null
  status_code: number | null
  response_json: string
  /** JSON {configured, sent} request snapshot — null on rows saved before it existed. */
  request_json: string | null
  created_at: number
}

type SavedResponseSummary = Omit<SavedResponseRow, 'response_json' | 'request_json'>

interface SavedResponseApi {
  list(ownerType: SavedResponseOwnerType, ownerId: string): Promise<IpcResult<SavedResponseRow[]>>
  /** Every example in a project, blobs excluded — the APIs tree binds these under their owners. */
  listByProject(projectId: string): Promise<IpcResult<SavedResponseSummary[]>>
  get(id: string): Promise<IpcResult<SavedResponseRow>>
  create(payload: {
    project_id?: string | null
    owner_type: SavedResponseOwnerType
    owner_id: string
    name: string
    protocol?: string
    method?: string | null
    url?: string | null
    status_code?: number | null
    response_json: string
    request_json?: string | null
  }): Promise<IpcResult<SavedResponseRow>>
  rename(id: string, name: string): Promise<IpcResult<boolean>>
  delete(id: string): Promise<IpcResult<boolean>>
}

// ─── Settings ────────────────────────────────────────────────────

interface SettingsApi {
  getAll(): Promise<IpcResult<AppSettings>>
  get(key: string): Promise<IpcResult<unknown>>
  set(key: string, value: unknown): Promise<IpcResult<boolean>>
  setAll(settings: Partial<AppSettings>): Promise<IpcResult<AppSettings>>
  reset(): Promise<IpcResult<AppSettings>>
}

// ─── Request ─────────────────────────────────────────────────────

interface RequestApi {
  send(options: {
    method: string
    url: string
    params?: unknown[]
    headers?: unknown[]
    body?: unknown
    auth?: unknown
    timeout?: number
    followRedirects?: boolean
    maxRedirects?: number
    sslVerification?: boolean
    proxy?: unknown
    /**
     * Per-project TLS overrides (resolved into engine-shape `tls` in the
     * request handler). The renderer sends preset names; the main process
     * maps them to the actual OpenSSL cipher string.
     */
    tls?: {
      minVersion?: string
      maxVersion?: string
      cipherPreset?: 'modern' | 'intermediate' | 'legacy' | 'custom'
      ciphersCustom?: string
    }
    _workspaceId?: string
    _projectId?: string
    _endpointId?: string
    _protocol?: string
    _requestId?: string
    _tabId?: string
    /** The request as configured (`{{var}}` kept) for History re-send (issue #195). */
    _configured?: HistoryConfigured
    /**
     * SOAP editor WS-Security, `{{var}}` resolved; applied to the envelope in
     * main (`src/main/lib/soap-wsse.ts`). Only honoured with `_protocol: 'soap'`.
     */
    _wsSecurity?: WsSecurityConfig
  }): Promise<IpcResult<ApiResponse>>
  cancel(requestId: string): Promise<IpcResult<boolean>>
}

interface OAuth2Api {
  getToken(config: {
    grantType?: string
    tokenUrl?: string
    clientId?: string
    clientSecret?: string
    scope?: string
    username?: string
    password?: string
    clientAuth?: 'header' | 'body'
  }): Promise<IpcResult<{ accessToken: string; tokenType?: string; expiresIn?: number }>>
}

// ─── Console (Postman-style streaming logs) ──────────────────────

interface ConsoleLogEntryDto {
  id: string
  timestamp: number
  protocol: 'http' | 'soap' | 'grpc' | 'websocket' | 'graphql' | 'sse'
  level: 'info' | 'success' | 'warning' | 'error'
  category: 'request' | 'response' | 'event' | 'connection' | 'system'
  tabId?: string
  method?: string
  url?: string
  status?: number
  statusText?: string
  durationMs?: number
  sizeBytes?: number
  message?: string
  details?: {
    requestHeaders?: Record<string, string>
    requestBody?: string
    responseHeaders?: Record<string, string>
    responseBody?: string
    error?: { message: string; stack?: string }
    direction?: 'in' | 'out'
    eventName?: string
    meta?: Record<string, string | number | boolean>
  }
}

interface ConsoleApi {
  /**
   * Subscribe to streaming console:log events emitted by the main
   * process. Returns a teardown function.
   */
  onLog(callback: (entry: ConsoleLogEntryDto) => void): () => void
  /**
   * Per-session "Show secrets" (issue #196). Off by default; while on, main
   * stops masking NEW entries. Held in main's memory only — never persisted.
   */
  setShowSecrets(on: boolean): Promise<IpcResult<boolean>>
  getShowSecrets(): Promise<IpcResult<boolean>>
  /**
   * Mask an entry the renderer built (Send-path script logs) with main's
   * helper — returned unmasked while "Show secrets" is on (issue #196).
   */
  maskEntry(entry: unknown): Promise<IpcResult<unknown>>
}

// ─── Import / Export ─────────────────────────────────────────────

// Collection exports return the file text in `data` and, beside it, the items
// the format could not carry (issue #197) — see src/shared/collection-export.ts.
import type { ExportSkippedItem } from '../shared/collection-export'
import type { BrunoPick } from '../shared/bruno-import'
import type { HistoryConfigured } from '../shared/history-snapshot'
import type { SioListenConfig, SioSettings, SioWireArg, WsSettings } from '../shared/realtime'
import type {
  MqttConnectProperties,
  MqttQos,
  MqttSettings,
  MqttVersion,
  MqttWirePublish,
  MqttWireSubscription,
  MqttWireWill,
} from '../shared/mqtt'
import type { MockServerKind } from '../shared/mock-kind'
import type { ConnectionErrorInfo } from '../shared/connection-error'
import type { AuthLaunchState } from '../shared/auth-launch'
import type { ListenErrorInfo } from '../shared/listen-error'

/**
 * A realtime `*:connect` reply (issue #253): a failed connect also carries the
 * classified `errorInfo` the renderer words in the active locale.
 */
type ConnectResult<T> = IpcResult<T> & { errorInfo?: ConnectionErrorInfo }
/** A mock start / port move; a refused bind carries the structured reason (tester finding 11). */
type BindResult<T> = IpcResult<T> & { errorInfo?: ListenErrorInfo }
import type {
  AiApprovalDecision,
  AiChatStreamEvent,
  AiConversation,
  AiConversationSummary,
  AiStdioEnvEntry,
  AiStdioTrustDecision,
  AiTurn,
  AiTurnMetrics,
} from '../shared/ai-chat-types'
import type {
  GitChangesSummary,
  GitCommitOpts,
  GitCommitOutcome,
  GitDiscardOutcome,
  GitPushOpts,
} from '../shared/git-changes'
import type {
  WsdlLinkNote,
  WsdlRootDetail,
  WsdlSourceCode,
  WsdlSourceFailure,
  WsdlSourceIssue,
  WsdlSourcePick,
} from '../shared/wsdl-source'
type CollectionExportIpcResult = IpcResult<string> & {
  skipped?: ExportSkippedItem[]
  notes?: string[]
}

/** A failed WSDL-source result: the English sentence + the code the renderer words (issue #339). */
type WsdlSourceResult<T> = IpcResult<T> & WsdlSourceFailure

/** The SOAP editor's view of one local root WSDL (`soap.parseWsdlFile` / `soap.parseWsdlLink`). */
type LocalWsdlParse = WsdlParseResult & {
  /** POSIX path of the WSDL inside the picked source (the link for `parseWsdlLink`'s root). */
  path: string
  /** Store as `metadata.soap.wsdlFile`: relative to the Working directory; null → see `linkNote`. */
  link: string | null
  linkNote?: WsdlLinkNote
  referencedFiles: number
  /** Scan warnings + refused / remote references (coded, `text` is the English fallback). */
  issues: WsdlSourceIssue[]
}

/** A picked Postman v3 folder, as the Import modal shows it. */
interface PostmanFolderPick {
  handle: string
  folderName: string
  /** A folder picked on disk, or a .zip file (issue #276 follow-up). */
  source: 'folder' | 'zip'
  /** Every collection lands in a folder of its own under the destination. */
  eachInFolder: boolean
  kind: 'workspace' | 'collection'
  collections: string[]
  requestCount: number
  environmentCount: number
  globalsCount: number
}

interface ImportExportApi {
  /**
   * `format` is the Import modal card. For the Postman / Apinizer cards a
   * .zip is read in main and comes back as `archive` (a one-time handle for
   * `importPostmanFolder`) with an empty `content`; other cards refuse a zip.
   */
  openFile(options?: {
    format?: string
  }): Promise<IpcResult<{ filePath: string; content: string; archive?: PostmanFolderPick } | null>>
  importOpenApi(payload: {
    projectId: string
    content: string
    format: string
    folderId?: string | null
    sourceUrl?: string
  }): Promise<IpcResult<ImportResult>>
  exportOpenApi(projectId: string): Promise<CollectionExportIpcResult>
  saveFile(content: string, defaultName: string): Promise<IpcResult<string | null>>
  importPostman(payload: {
    projectId: string
    content: string
    folderId?: string | null
  }): Promise<IpcResult<ImportResult>>
  importPostmanEnvironment(payload: {
    projectId: string
    content: string
  }): Promise<IpcResult<ImportResult>>
  exportPostman(projectId: string): Promise<CollectionExportIpcResult>
  /**
   * Postman v3 folder (issue #276 part 2): main shows the folder dialog, reads
   * and checks the folder, and returns an opaque handle + summary (null data
   * = cancelled). The handle is single-use.
   */
  /** Postman v3 (issue #277): the single v3 JSON file's text + what it left out / could not carry. */
  exportPostmanV3Json(projectId: string): Promise<CollectionExportIpcResult>
  /** Postman v3 folder: main asks where, writes it and returns the created folder (null = cancelled). */
  exportPostmanV3Folder(
    projectId: string,
  ): Promise<IpcResult<string | null> & { skipped?: ExportSkippedItem[]; notes?: string[] }>
  pickPostmanFolder(): Promise<IpcResult<PostmanFolderPick | null>>
  importPostmanFolder(payload: {
    projectId: string
    handle: string
    folderId?: string | null
  }): Promise<IpcResult<ImportResult>>
  /**
   * Bruno (issue #355): main shows the dialog — a collection folder, or a
   * .zip / Bruno JSON export / OpenCollection YAML file — reads the whole
   * collection and returns a one-time handle + summary (null data = cancelled).
   */
  pickBruno(request: { kind: 'file' | 'folder' }): Promise<IpcResult<BrunoPick | null>>
  /** Import a `pickBruno` pick into the project (the handle is consumed). */
  importBruno(payload: {
    projectId: string
    handle: string
    folderId?: string | null
  }): Promise<IpcResult<ImportResult>>
  importHar(payload: {
    projectId: string
    content: string
    folderId?: string | null
  }): Promise<IpcResult<ImportResult>>
  importInsomnia(payload: {
    projectId: string
    content: string
    folderId?: string | null
  }): Promise<IpcResult<ImportResult>>
  importInsomniaEnvironment(payload: {
    projectId: string
    content: string
  }): Promise<IpcResult<ImportResult>>
  exportInsomnia(projectId: string): Promise<CollectionExportIpcResult>
  importCurl(payload: {
    projectId: string
    curlCommand: string
    folderId?: string | null
  }): Promise<IpcResult<ImportResult>>
  exportCurl(request: CurlExportRequest): Promise<IpcResult<string>>
  /**
   * `handle` (+ `rootId` when the pick has several roots): a local WSDL picked
   * through `pickWsdlSource` (issue #339); the handle is consumed. The result
   * then carries `wsdlLink` / `wsdlLinkNote` / `wsdlIssues`, and a coded
   * failure `errorCode` / `errorParams`. Otherwise the URL flow, unchanged.
   */
  importWsdl(payload: {
    projectId: string
    targetFolderId?: string | null
    createNewFolder?: boolean
    newFolderName?: string
    wsdlUrl?: string
    parsedWsdl?: WsdlParseResult
    handle?: string
    rootId?: string
  }): Promise<
    IpcResult<
      ImportResult & {
        wsdlLink?: string | null
        wsdlLinkNote?: WsdlLinkNote
        wsdlIssues?: WsdlSourceIssue[]
        errorCode?: WsdlSourceCode
        errorParams?: Record<string, string>
      }
    >
  >
  importSoapUi(payload: {
    projectId: string
    content: string
    folderId?: string | null
  }): Promise<IpcResult<ImportResult>>
  importRaml(payload: {
    projectId: string
    content: string
    folderId?: string | null
  }): Promise<IpcResult<ImportResult>>
  parseWsdlForImport(url: string): Promise<IpcResult<WsdlParseResult>>
  /**
   * WSDL from the local file system (issue #339): main shows the dialog — a
   * file (WSDL files / All Files filters; a .zip is read by its bytes) or a
   * folder — reads and resolves it, parses every root WSDL and returns a
   * one-time handle + summary. `data: null` = cancelled.
   */
  pickWsdlSource(request: {
    kind: 'file' | 'folder'
  }): Promise<WsdlSourceResult<WsdlSourcePick | null>>
  /** One root of a pick, for the last step (the handle stays valid). `projectId` → the link preview. */
  inspectWsdlRoot(request: {
    handle: string
    rootId: string
    projectId?: string
  }): Promise<WsdlSourceResult<WsdlRootDetail>>
  importProto(payload: {
    projectId: string
    protoPath: string
    folderId?: string | null
    serverAddress?: string
  }): Promise<IpcResult<ImportResult>>
  fetchUrl(url: string): Promise<IpcResult<string | Record<string, unknown>>>
}

interface CurlExportRequest {
  method: string
  url: string
  headers?: Array<{ key: string; value: string; enabled: boolean }>
  body?: {
    type: string
    content?: string
    formData?: Array<{ key: string; value: string; enabled: boolean }>
    urlEncoded?: Array<{ key: string; value: string; enabled: boolean }>
  }
  auth?: {
    type: string
    basic?: { username: string; password: string }
    bearer?: { token: string; prefix?: string }
    apiKey?: { key: string; value: string; in?: 'header' | 'query' }
  }
  sslVerification?: boolean
  cookies?: string
  /** `:name` path variable values (issue #276). */
  pathVariables?: Array<{ key: string; value: string; description?: string }>
  /** The stored request — an `inherit` auth then resolves via folder / project. */
  endpointId?: string
  savedRequestId?: string
  testSuiteItemId?: string
  projectId?: string
}

// ─── SOAP ────────────────────────────────────────────────────────

interface SoapExecutePayload {
  wsdlUrl: string
  endpointUrl: string
  operationName: string
  serviceName?: string
  portName?: string
  soapVersion: 'soap11' | 'soap12'
  params: Record<string, unknown>
  headers?: Record<string, string>
  wsSecurity?: WsSecurityConfig
  timeout?: number
  sslVerification?: boolean
}

interface GenerateEnvelopePayload {
  operationName: string
  params: Record<string, unknown>
  soapVersion: 'soap11' | 'soap12'
  soapAction?: string
  namespace?: string
}

interface SoapApi {
  parseWsdl(url: string): Promise<IpcResult<WsdlParseResult>>
  /** A root of a `pickWsdlSource` pick, parsed for the editor (the handle is consumed). */
  parseWsdlFile(request: {
    projectId: string
    handle: string
    rootId?: string
  }): Promise<WsdlSourceResult<LocalWsdlParse>>
  /** Reload through a stored `metadata.soap.wsdlFile` link, in the current Working directory. */
  parseWsdlLink(request: {
    projectId: string
    link: string
  }): Promise<WsdlSourceResult<LocalWsdlParse>>
  execute(options: SoapExecutePayload): Promise<IpcResult<ApiResponse>>
  generateEnvelope(options: GenerateEnvelopePayload): Promise<IpcResult<string>>
}

// ─── WebSocket ───────────────────────────────────────────────────

interface WsConnectOptions {
  url: string
  headers?: Record<string, string>
  protocols?: string[]
  rejectUnauthorized?: boolean
  /** Settings tab (issue #282). */
  settings?: Partial<WsSettings>
  _workspaceId?: string
  _projectId?: string
  _endpointId?: string
  _pendingId?: string
  /** Editor state (`{{var}}` kept) for History reopen (issues #182, #195). */
  _configured?: HistoryConfigured
}

interface WsConnectionInfo {
  connectionId: string
  url: string
  readyState: number
  connectedAt: number
}

interface WsEventPayload {
  connectionId: string
  type: 'open' | 'message' | 'close' | 'error' | 'reconnecting'
  data?: string
  code?: number
  reason?: string
  timestamp: number
  messageId?: string
  contentType?: 'text' | 'json' | 'binary'
  /** `reconnecting`: the attempt number (issue #282). */
  attempt?: number
  /** `open` after a reconnection. */
  reconnected?: boolean
  /** `error` only (issue #253): the classified failure; `data` is its English text. */
  errorInfo?: ConnectionErrorInfo
}

interface WsApi {
  connect(options: WsConnectOptions): Promise<ConnectResult<WsConnectionInfo>>
  cancelConnect(pendingId: string): Promise<IpcResult<{ canceled: boolean }>>
  disconnect(connectionId: string): Promise<IpcResult<boolean>>
  /** `opts.binary`: `message` is base64 / hex text sent as a binary frame (issue #282). */
  send(
    connectionId: string,
    message: string,
    opts?: { binary?: 'base64' | 'hex' },
  ): Promise<IpcResult<boolean>>
  onEvent(callback: (event: WsEventPayload) => void): () => void
}

// ─── Collection Runner ───────────────────────────────────────────

// Runner IPC shapes are imported, not re-declared. This copy had already
// drifted from main's: `folderName` was missing from EndpointRunResult and
// `RunPhase` was defined locally instead of shared. See src/shared/runner-types.ts.
import type {
  RunnerExecuteOptions,
  RunnerExportOptions,
  RunnerPhaseEvent,
  RunnerProgress,
  RunnerReport,
  RunStopMode,
} from '../shared/runner-types'

/**
 * Row shape returned by `runner:history`. Mirrors the `runner_history` DB
 * table; assertion counters use the legacy `*_tests` field names because
 * the underlying SQLite schema predates the renaming.
 */
interface RunnerHistoryEntry {
  id: string
  project_id: string
  environment_name: string | null
  source: string
  source_label: string | null
  iterations: number
  duration_ms: number
  total_endpoints: number
  passed_endpoints: number
  failed_endpoints: number
  total_tests: number
  passed_tests: number
  failed_tests: number
  skipped_tests: number
  avg_resp_time: number
  results_json: string | null
  started_at: number
  folder_name?: string | null
}

interface RunnerHistoryPage {
  rows: RunnerHistoryEntry[]
  total: number
}

interface RunnerHistoryStats {
  runs: number
  totalEndpoints: number
  passedEndpoints: number
  failedEndpoints: number
}

interface RunnerApi {
  execute(options: RunnerExecuteOptions): Promise<IpcResult<RunnerReport>>
  /** Set the Critical flag of an endpoint, saved request or suite item (issue #315). */
  setRequestCritical(id: string, critical: boolean): Promise<IpcResult<void>>
  /**
   * End the run (issue #91).
   *
   * `mode: 'graceful'` (the default) ends the flow but still runs every
   * teardown request and the run-teardown script — including letting the
   * request already on the wire finish, since killing it produces exactly the
   * half-written state cleanup exists to undo.
   *
   * `mode: 'direct'` is a hard halt: it aborts the in-flight request and runs
   * NOTHING after the click, cleanup included. It must come from a deliberate
   * act — its own labelled button — never from a second plain Stop: inferring
   * it from click timing is what made cleanup complete only partially, at
   * random.
   *
   * `skipTeardown: true` is the pre-#91 spelling of `mode: 'direct'`, still
   * honoured so an older renderer cannot silently get a graceful stop.
   */
  stop(opts?: {
    mode?: RunStopMode
    skipTeardown?: boolean
    /** The run to stop. Without `projectId` the call is unaddressed: every run stops. */
    runTabId?: string
    projectId?: string
  }): Promise<IpcResult<boolean>>
  export(options: RunnerExportOptions): Promise<IpcResult<string>>
  onProgress(callback: (progress: RunnerProgress) => void): () => void
  /**
   * A phase has BEGUN — fired before its first step produces a result.
   *
   * A progress tick arrives only when a step finishes, so it cannot tell you
   * that cleanup has started. That distinction decides which stop controls are
   * on screen (issue #92) and what the hard stop will abandon, and it matters
   * most for a cleanup endpoint that never answers, which produces no result
   * at all.
   */
  onPhase(callback: (event: RunnerPhaseEvent) => void): () => void
  /**
   * String argument → returns a flat `RunnerHistoryEntry[]` (legacy shape).
   * Object argument → returns `{ rows, total }` for paginated views.
   */
  history(arg: string): Promise<IpcResult<RunnerHistoryEntry[]>>
  history(arg: {
    projectId: string
    limit?: number
    offset?: number
    tab?: 'Functional' | 'Scheduled'
  }): Promise<IpcResult<RunnerHistoryPage>>
  historyStats(projectId: string): Promise<IpcResult<RunnerHistoryStats>>
  deleteHistory(ids: string | string[]): Promise<IpcResult<boolean>>
}

// ─── Scheduler ───────────────────────────────────────────────────

type SchedulerScheduleType = 'interval' | 'daily' | 'weekly' | 'cron'

interface ScheduledTaskRow {
  /** A run is in flight right now. */
  running?: boolean
  id: string
  project_id: string
  name: string
  endpoint_ids: string
  folder_id: string | null
  environment_id: string | null
  interval_value: number
  interval_unit: string
  delay_ms: number
  enabled: number
  last_run_at: number | null
  next_run_at: number | null
  created_at: number
  schedule_type: SchedulerScheduleType | null
  schedule_time: string | null
  schedule_days: string | null
  schedule_cron: string | null
  suite_id: string | null
}

interface SchedulerCreatePayload {
  projectId: string
  name: string
  endpointIds: string[]
  folderId?: string
  environmentId?: string
  intervalValue: number
  intervalUnit: 'minutes' | 'hours' | 'days'
  delayMs?: number
  scheduleType?: SchedulerScheduleType
  scheduleTime?: string
  scheduleDays?: number[]
  scheduleCron?: string
  suiteId?: string
  /**
   * Run lifecycle (#72) — the same phase model an interactive run uses, so a
   * scheduled run executes Setup → Flow → Teardown identically. Omitted ⇒
   * everything runs as flow, which is how tasks saved before this behaved.
   */
  setupEndpointIds?: string[]
  teardownEndpointIds?: string[]
  runPreScript?: string
  runPostScript?: string
  /** Run fail script (issue #267) — once after teardown when the run is red. */
  runFailScript?: string
  /**
   * "Stop run if an error occurs", carried from the run the schedule was created
   * from. Omitted ⇒ ON, matching the interactive runner's default.
   */
  stopOnError?: boolean
}

interface SchedulerUpdatePayload extends SchedulerCreatePayload {
  id: string
}

interface SchedulerRunCompletedEvent {
  taskId: string
  taskName: string
  /** Absent when the run failed to complete or the task had nothing to run. */
  report?: RunnerReport
}

interface SchedulerHistoryRow {
  id: string
  project_id: string
  environment_name: string | null
  source: string
  source_label: string | null
  scheduled_task_id: string | null
  iterations: number
  duration_ms: number
  total_endpoints: number
  passed_endpoints: number
  failed_endpoints: number
  total_tests: number
  passed_tests: number
  failed_tests: number
  skipped_tests: number
  avg_resp_time: number
  results_json: string | null
  started_at: number
  folder_name: string | null
}

interface SchedulerApi {
  create(payload: SchedulerCreatePayload): Promise<IpcResult<ScheduledTaskRow>>
  update(payload: SchedulerUpdatePayload): Promise<IpcResult<ScheduledTaskRow>>
  list(projectId: string): Promise<IpcResult<ScheduledTaskRow[]>>
  delete(taskId: string): Promise<IpcResult<boolean>>
  toggle(taskId: string): Promise<IpcResult<{ enabled: number }>>
  history(taskId: string): Promise<IpcResult<SchedulerHistoryRow[]>>
  taskEndpoints(taskId: string): Promise<
    IpcResult<{
      items: Array<{
        id: string
        name: string
        method: string | null
        url: string | null
        /** Non-HTTP rows show the protocol chip (issue #173). */
        protocol?: string | null
      }>
      source: 'suite' | 'apis' | 'empty'
    }>
  >
  /** `started: false`: the task was already running, and no second run began. */
  runNow(taskId: string): Promise<IpcResult<{ started: boolean }>>
  validateCron(expr: string): Promise<IpcResult<{ valid: boolean }>>
  onRunCompleted(callback: (event: SchedulerRunCompletedEvent) => void): () => void
}

// ─── GraphQL ─────────────────────────────────────────────────────

interface GraphqlExecutePayload {
  url: string
  query: string
  variables?: string
  operationName?: string
  headers?: Array<{
    id: string
    key: string
    value: string
    description?: string
    enabled: boolean
  }>
  auth?: {
    type: string
    basic?: { username: string; password: string }
    bearer?: { token: string; prefix?: string }
    apiKey?: { key: string; value: string; in: 'header' | 'query' }
    oauth2?: { token?: string }
  }
  timeout?: number
  sslVerification?: boolean
}

interface GraphqlApiResponse {
  requestId: string
  protocol: 'graphql'
  status?: number
  statusText?: string
  headers?: Record<string, string>
  body?: string
  bodySize?: number
  timing: {
    total: number
    dns?: number
    tcp?: number
    tls?: number
    ttfb?: number
    download?: number
  }
  error?: string
  actualRequest?: {
    method: string
    url: string
    headers: Record<string, string>
    body?: string
  }
}

interface GraphqlIntrospectionResult {
  types: Array<{
    name: string
    kind: string
    fields: Array<{
      name: string
      type: {
        name: string | null
        kind: string
        ofType: { name: string | null; kind: string } | null
      }
    }> | null
  }>
  queryType: string | null
  mutationType: string | null
  subscriptionType: string | null
}

interface GraphqlApi {
  execute(options: GraphqlExecutePayload): Promise<IpcResult<GraphqlApiResponse>>
  introspect(
    url: string,
    headers?: Record<string, string>,
  ): Promise<IpcResult<GraphqlIntrospectionResult>>
}

// ─── GraphQL subscriptions (WebSocket) ───────────────────────────

interface GraphqlWsConnectPayload {
  /** Chosen by the renderer: events carry it from the first frame. */
  connectionId: string
  url: string
  headers?: Record<string, string>
  query: string
  /** The Variables field as typed, `{{var}}` resolved. */
  variables?: string
  /** The connection_init field as typed, `{{var}}` resolved. */
  connectionInit?: string
  /** Which operation of the document runs; only for a document with several. */
  operationName?: string
  sslVerification?: boolean
  tls?: {
    minVersion?: string
    maxVersion?: string
    cipherPreset?: 'modern' | 'intermediate' | 'legacy' | 'custom'
    ciphersCustom?: string
  }
  _tabId?: string
  _workspaceId?: string
  _projectId?: string
  _endpointId?: string
  _configured?: { url: string; meta?: Record<string, unknown> }
}

type GraphqlWsConnectResult = IpcResult<{
  connectionId: string
  url: string
  protocol: import('../shared/graphql-ws').GraphqlWsProtocol
  connectedAt: number
}> & {
  errorInfo?: import('../shared/connection-error').ConnectionErrorInfo
  failure?: import('../shared/graphql-ws').GqlWsFailure
}

interface GraphqlWsApi {
  connect(options: GraphqlWsConnectPayload): Promise<GraphqlWsConnectResult>
  cancelConnect(connectionId: string): Promise<IpcResult<{ canceled: boolean }>>
  disconnect(connectionId: string): Promise<IpcResult<boolean>>
  onEvent(callback: (event: import('../shared/graphql-ws').GqlWsEvent) => void): () => void
}

// ─── gRPC ────────────────────────────────────────────────────────

interface GrpcServiceDescription {
  protoPath: string
  packageName: string
  fromCache?: boolean
  services: Array<{
    name: string
    fullName: string
    methods: Array<{
      name: string
      requestType: string
      responseType: string
      requestStream: boolean
      responseStream: boolean
      requestSkeleton?: string
    }>
  }>
}

interface GrpcExecutePayload {
  serverAddress: string
  protoPath: string
  serviceName: string
  methodName: string
  requestBody: string
  metadata?: Record<string, string>
  timeout?: number
  useTls?: boolean
  sslVerification?: boolean
  _workspaceId?: string
  _projectId?: string
  _endpointId?: string
  _requestId?: string
  /** Editor state (`{{var}}` kept) for History reopen (issues #182, #195). */
  _configured?: HistoryConfigured
}

interface GrpcResponse {
  requestId: string
  protocol: 'grpc'
  body?: string
  bodySize?: number
  timing: { total: number }
  error?: string
  grpcStatus?: number
  grpcStatusMessage?: string
  responseMetadata?: Record<string, string>
  actualRequest?: {
    method: string
    url: string
    headers: Record<string, string>
    body?: string
  }
}

interface GrpcStreamEvent {
  streamId: string
  type: 'data' | 'end' | 'error' | 'status'
  data?: string
  error?: string
  grpcStatus?: number
  grpcStatusMessage?: string
  timestamp: number
}

interface GrpcClientStreamPayload {
  serverAddress: string
  protoPath: string
  serviceName: string
  methodName: string
  messages: string[]
  metadata?: Record<string, string>
  timeout?: number
  useTls?: boolean
}

interface GrpcBidiStreamPayload {
  serverAddress: string
  protoPath: string
  serviceName: string
  methodName: string
  metadata?: Record<string, string>
  timeout?: number
  useTls?: boolean
  /**
   * `false` for `client_streaming` (unary response delivered via callback);
   * `true` (or omitted) for `bidi_streaming` (server emits a stream).
   */
  responseStream?: boolean
}

interface GrpcApi {
  loadProto(): Promise<IpcResult<GrpcServiceDescription | null>>
  loadProtoFromUrl(url: string): Promise<IpcResult<GrpcServiceDescription>>
  execute(options: GrpcExecutePayload): Promise<IpcResult<GrpcResponse>>
  serverStream(options: GrpcExecutePayload): Promise<IpcResult<{ streamId: string }>>
  reflect(address: string, useTls?: boolean): Promise<IpcResult<GrpcServiceDescription>>
  clientStream(options: GrpcClientStreamPayload): Promise<IpcResult<GrpcResponse>>
  bidiStream(options: GrpcBidiStreamPayload): Promise<IpcResult<{ streamId: string }>>
  sendStreamMessage(streamId: string, message: string): Promise<IpcResult<boolean>>
  endStream(streamId: string): Promise<IpcResult<boolean>>
  cancelStream(streamId: string): Promise<IpcResult<boolean>>
  cancelUnary(requestId: string): Promise<IpcResult<{ canceled: boolean }>>
  onStreamEvent(callback: (event: GrpcStreamEvent) => void): () => void
}

// ─── SSE ─────────────────────────────────────────────────────────

interface SseConnectPayload {
  url: string
  headers?: Record<string, string>
  lastEventId?: string
  withCredentials?: boolean
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: string
  _workspaceId?: string
  _projectId?: string
  _endpointId?: string
  _pendingId?: string
  /** Editor state (`{{var}}` kept) for History reopen (issues #182, #195). */
  _configured?: HistoryConfigured
}

interface SseConnectionInfo {
  connectionId: string
  url: string
  readyState: number
  connectedAt: number
}

interface SseEventPayload {
  connectionId: string
  type: 'open' | 'event' | 'error'
  eventType?: string
  data?: string
  id?: string
  retry?: number
  httpStatus?: number
  /** `error` only: terminal — nothing reconnects. `ended` = HTTP 204 / clean end of stream. */
  closed?: 'ended' | 'failed'
  /** `error` only, never with `closed`: the server ended the response and the client reconnects — not a failure (issue #226). */
  streamEnded?: true
  /** `error` only (issue #253): the classified failure; `data` is its English text. */
  errorInfo?: ConnectionErrorInfo
  timestamp: number
}

interface SseApi {
  connect(options: SseConnectPayload): Promise<ConnectResult<SseConnectionInfo>>
  cancelConnect(pendingId: string): Promise<IpcResult<{ canceled: boolean }>>
  disconnect(connectionId: string): Promise<IpcResult<boolean>>
  onEvent(callback: (event: SseEventPayload) => void): () => void
}

// ─── AI Chat ─────────────────────────────────────────────────────

type AiProviderId =
  | 'openai'
  | 'anthropic'
  | 'openrouter'
  | 'google'
  | 'deepseek'
  | 'xai'
  | 'mistral'
  | 'groq'
  | 'perplexity'
  | 'cerebras'
  | 'cohere'
  | 'fireworks'
  | 'deepinfra'
  | 'together'
  | 'custom'

interface AiChatSendPayload {
  provider: AiProviderId
  url?: string
  apiKey?: string
  model: string
  /** Older shape: the whole transcript, flat. */
  messages?: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>
  /** Newer shape (issue #180): system prompt, earlier turns (replayed as text), this prompt. */
  system?: string
  history?: AiTurn[]
  prompt?: string
  /** MCP servers offered as tools (issue #180) — absent when none is enabled. */
  tools?: AiChatToolsPayload
  /** User-defined HTTP headers (issue #120). */
  headers?: Record<string, string>
  temperature?: number
  maxTokens?: number
}

interface AiChatChunkEvent {
  messageId: string
  delta: string
}

interface AiChatDoneEvent {
  messageId: string
  /** The provider stopped at the token limit — the answer is cut off (issue #189). */
  truncated?: boolean
  /** Per-turn metrics (issue #198) — also on error / cancelled when a call was made. */
  metrics?: AiTurnMetrics
}

/** One enabled MCP server, resolved by the renderer (issue #180). */
interface AiChatToolServerPayload {
  id: string
  name: string
  connect: {
    transport: 'http' | 'sse' | 'stdio'
    url: string
    protocol: string
    command?: string
    args?: string[]
    env?: Record<string, string>
    headers?: Record<string, string>
    auth?: unknown
  }
  disabledTools: string[]
  oauth?: boolean
  timeoutMs?: number
}

interface AiChatToolsPayload {
  projectId?: string
  servers: AiChatToolServerPayload[]
  autoApprove: boolean
  allowedTools: string[]
}

interface AiChatServerToolsResult {
  tools?: Array<{ name: string; description?: string }>
  /**
   * stdio server not trusted on this computer — nothing was spawned. The card
   * shows `commandLine` + `env`; its "Trust and connect" redeems `trustToken`
   * (`trustServerTools`), which trusts exactly this subject (issue #180).
   */
  untrusted?: {
    commandLine: string
    envNames: string[]
    env?: AiStdioEnvEntry[]
    trustToken?: string
  }
}

/** Provider API key read back from main's encrypted store (issue #188). */
interface AiChatKeyRead {
  key: string
  encryptionAvailable: boolean
}

interface AiChatKeyWrite {
  /** False when safeStorage cannot encrypt — nothing was written. */
  persisted: boolean
  encryptionAvailable: boolean
}

interface AiChatErrorEvent {
  messageId: string
  error: string
  metrics?: AiTurnMetrics
}

interface AiChatApi {
  send(payload: AiChatSendPayload): Promise<IpcResult<{ messageId: string }>>
  cancel(messageId: string): Promise<IpcResult<{ cancelled: boolean }>>
  getKey(scope: string): Promise<IpcResult<AiChatKeyRead>>
  setKey(scope: string, key: string): Promise<IpcResult<AiChatKeyWrite>>
  onChunk(callback: (event: AiChatChunkEvent) => void): () => void
  onDone(callback: (event: AiChatDoneEvent) => void): () => void
  onError(callback: (event: AiChatErrorEvent) => void): () => void
  onCancelled(callback: (event: AiChatDoneEvent) => void): () => void
  /** Tool-call / notice parts and per-call metrics (issues #180, #198). */
  onEvent(callback: (event: AiChatStreamEvent) => void): () => void
  approveTool(
    messageId: string,
    callId: string,
    decision: AiApprovalDecision,
  ): Promise<IpcResult<{ applied: boolean }>>
  resolveStdioTrust(
    messageId: string,
    serverId: string,
    decision: AiStdioTrustDecision,
  ): Promise<IpcResult<{ applied: boolean }>>
  listServerTools(
    server: AiChatToolServerPayload,
    opts: { projectId?: string },
  ): Promise<IpcResult<AiChatServerToolsResult>>
  /**
   * The Tools-tab trust card's "Trust and connect": redeems the one-time token
   * `listServerTools` issued for the server the card showed — main trusts and
   * connects THAT subject, never a config rebuilt at click time (issue #180).
   */
  trustServerTools(trustToken: string): Promise<IpcResult<AiChatServerToolsResult>>
  /** Conversations (issue #199) — local database only. */
  conversations: {
    list(ownerId: string): Promise<IpcResult<AiConversationSummary[]>>
    create(input: {
      projectId?: string | null
      ownerId: string
      name?: string
      turns?: AiTurn[]
    }): Promise<IpcResult<AiConversation>>
    load(id: string): Promise<IpcResult<AiConversation>>
    rename(id: string, name: string): Promise<IpcResult<boolean>>
    remove(id: string): Promise<IpcResult<boolean>>
    append(
      id: string,
      turns: AiTurn[],
    ): Promise<IpcResult<{ id: string; updatedAt: number; turnCount: number }>>
    rehome(fromOwnerId: string, toOwnerId: string): Promise<IpcResult<number>>
    dropTab(ownerId: string): Promise<IpcResult<number>>
    /** Startup: delete `tab:` conversations of tabs that were not restored (crash leftovers). */
    pruneTabs(liveTabIds: string[]): Promise<IpcResult<number>>
  }
}

// ─── MCP ─────────────────────────────────────────────────────────

/**
 * Authorization tab of an MCP request (MCP Auth): applied by main on the
 * http / sse handshake and every request after it. The renderer resolves
 * `{{var}}` in every field before sending. Precedence in main (HTTP parity,
 * issue #48): a custom header of the same name beats this auth, and the
 * OAuth session token beats both. Ignored for stdio. Same shape as the HTTP
 * `AuthConfig` for `basic` / `bearer` / `apiKey`.
 */
interface McpConnectAuth {
  type: 'none' | 'basic' | 'bearer' | 'api-key' | 'oauth2'
  basic?: { username: string; password: string }
  /** `prefix` defaults to `Bearer`. */
  bearer?: { token: string; prefix?: string }
  /** `in: 'query'` appends `key=value` to the server URL (http / sse). */
  apiKey?: { key: string; value: string; in: 'header' | 'query' }
  /**
   * OAuth 2.1 tab settings saved with the request (issue #170). Never sent on
   * connect — `resolveMcpAuth` drops `oauth2`; the store passes the flag to
   * `oauthStart` instead.
   */
  oauth2?: { allowHttpAuthServer?: boolean }
}

interface McpConnectOptions {
  transport: 'http' | 'sse' | 'stdio'
  url: string
  /** stdio: executable (falls back to `url` split on whitespace). */
  command?: string
  /** stdio: extra argv appended after the command's own tokens. */
  args?: string[]
  /** stdio: extra env, merged over the SDK's safe default env (PATH, HOME, …) — issue #139. */
  env?: Record<string, string>
  /** Custom HTTP headers for the http / sse handshake (issue #137); ignored for stdio. */
  headers?: Record<string, string>
  /** Authorization tab (basic / bearer / API key), `{{var}}`-resolved; ignored for stdio. */
  auth?: McpConnectAuth
  /**
   * OAuth 2.1 debugger session (issue #141): main injects its access token as
   * `Authorization: Bearer …` (overriding a header row) — the renderer never
   * sees the token. Ignored for stdio.
   */
  oauthSessionId?: string
  /**
   * Protocol era negotiation (issue #152). `'auto'` (default) probes with
   * `server/discover` and falls back to the 2025 `initialize` handshake;
   * `'legacy'` skips the probe; `'2026-07-28'` (or a later revision) pins the
   * modern era — a 2025-era server then fails with a readable "Version
   * negotiation failed …" error; a 2025-era revision (`'2025-06-18'`, …)
   * makes `initialize` offer exactly that version. Legacy SSE treats `'auto'`
   * as `'legacy'`.
   */
  protocol?: 'auto' | 'legacy' | (string & {})
  /**
   * Project of the connecting tab. A stdio server connected with it becomes
   * trusted for unattended runs of that project on this computer (local
   * settings only — never the project file).
   */
  projectId?: string
  _pendingId?: string
}

/** `subscriptions/listen` filter (2026-07-28): `toolsListChanged`, `promptsListChanged`, `resourcesListChanged`, … */
type McpSubscriptionFilter = Record<string, unknown>

interface McpConnectResult {
  connectionId: string
  transport: 'http' | 'sse' | 'stdio'
  url: string
  serverName?: string
  serverVersion?: string
  /** Negotiated protocol version (`initialize` result, or the `server/discover` revision on the modern era). */
  protocolVersion?: string
  /** Server capabilities as plain JSON (`tools`, `resources`, `prompts`, `logging`, …). */
  capabilities?: Record<string, unknown>
  instructions?: string
  /** Negotiated protocol era (issue #152): `legacy` = 2025 `initialize`, `modern` = 2026-07-28+. */
  era?: 'legacy' | 'modern'
  /** The `server/discover` result (modern era only). */
  discover?: Record<string, unknown>
  /**
   * The `subscriptions/listen` stream opened after a modern-era connect when
   * the server advertises `listChanged` capabilities. `error` when it could
   * not be opened (the connection still works).
   */
  subscription?: {
    requested: McpSubscriptionFilter
    honoredFilter?: McpSubscriptionFilter
    error?: string
  }
}

/**
 * `__mcp` marker on a `tools/call` / `respondInput` result that asks for
 * client input (2026-07-28 multi-round-trip). The rest of that result object
 * is the raw `{ resultType: 'input_required', inputRequests?, requestState? }`;
 * a complete result carries no `__mcp` and is a plain CallToolResult.
 */
interface McpInputRequired {
  kind: 'input_required'
  /** Embedded requests keyed by server ids: `{ method: 'elicitation/create', params: {...} }` etc. */
  inputRequests: Record<
    string,
    { method?: string; params?: Record<string, unknown> } & Record<string, unknown>
  >
  /** Opaque — pass back verbatim to `respondInput`. */
  requestState?: string
}

/** `mcp:subscriptionState` — the 2026-07-28 listen stream opened / ended (issue #152). */
interface McpSubscriptionStateEvent {
  connectionId: string
  state: 'open' | 'closed'
  honoredFilter?: McpSubscriptionFilter
  /** `graceful` (server ended it) / `remote` (stream dropped); only on `closed`. */
  reason?: string
}

interface McpToolDto {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: Record<string, unknown>
}

interface McpResource {
  uri: string
  name: string
  title?: string
  description?: string
  mimeType?: string
  size?: number
}

interface McpResourceTemplate {
  uriTemplate: string
  name: string
  title?: string
  description?: string
  mimeType?: string
}

interface McpResourceContents {
  uri: string
  mimeType?: string
  text?: string
  /** base64, as the SDK returns it */
  blob?: string
}

interface McpPrompt {
  name: string
  title?: string
  description?: string
  arguments?: Array<{ name: string; description?: string; required?: boolean }>
}

interface McpGetPromptResult {
  description?: string
  messages: Array<{ role: 'user' | 'assistant'; content: unknown }>
}

/** `mcp:notification` — every server notification, per connection. */
interface McpNotificationEvent {
  connectionId: string
  ts: number
  method: string
  params?: unknown
}

/** `mcp:frame` — every JSON-RPC frame in both directions (incl. the `initialize` round-trip). */
interface McpFrameEvent {
  connectionId: string
  ts: number
  direction: 'in' | 'out'
  /** JSONRPCMessage — or `{ jsonrpc, id?, method?, _truncated: { chars, preview } }` when `truncated`. */
  message: unknown
  /** Set when the frame exceeded ~1 MB serialised and `message` is a summary. */
  truncated?: boolean
}

/**
 * `timing` on every `callTool` / `respondInput` / `readResource` / `getPrompt`
 * reply, success or failure (issue #164): wall time in main and the byte size
 * of the response JSON (0 on failure).
 */
interface McpCallTiming {
  durationMs: number
  sizeBytes: number
}

/**
 * Reply of a cancellable MCP call (issues #163 / #164). A call aborted by
 * `cancelCall` resolves `{ success: false, error: 'MCP call cancelled by user',
 * cancelled: true, timing }`.
 */
type McpCallReply<T> = IpcResult<T> & { timing: McpCallTiming; cancelled?: boolean }

/**
 * Per-call context: History scope (issue #166 — rows land in the project's
 * History only with `projectId`) and the renderer-chosen `callId` that
 * `cancelCall` aborts the call by (issue #163).
 */
interface McpCallContextDto {
  workspaceId?: string
  projectId?: string
  endpointId?: string
  callId?: string
  /** The tab's timeout (ms, 0 = no limit — issue #185); absent = the shared default. */
  timeoutMs?: number
}

/** `mcp:elicitation` — a 2025-era server's `elicitation/create` (issue #168), form mode only. */
interface McpElicitationEvent {
  connectionId: string
  /** Pass back to `respondElicitation`. */
  elicitationId: string
  serverName?: string
  message: string
  /** The server's flat JSON Schema for the form. */
  requestedSchema: Record<string, unknown>
  mode: 'form'
}

/**
 * Answer to an `McpElicitationEvent`. Unanswered elicitations are answered
 * `cancel` by main after 10 minutes and on disconnect.
 */
interface McpElicitationResult {
  action: 'accept' | 'decline' | 'cancel'
  /** Only with `accept`: the form values. */
  content?: Record<string, unknown>
}

/** `mcp:connectionClosed` — `reason` absent for a user disconnect, set when the transport died. */
interface McpConnectionClosedEvent {
  connectionId: string
  reason?: string
}

// ─── MCP OAuth 2.1 debugger (issue #141) ─────────────────────────
// Mirrors src/main/protocols/mcp-oauth.engine.ts (the web tsconfig cannot import main).

interface McpOAuthStartOptions {
  url: string
  /** Probe style — POST `initialize` (http, default) or GET event-stream (legacy sse). */
  transport?: 'http' | 'sse'
  /** The tab's custom headers; the probe drops any `Authorization`. */
  headers?: Record<string, string>
  /** Pre-registered client — skips Dynamic Client Registration. */
  clientId?: string
  /** Write-only: used by main for the token request, never echoed back. */
  clientSecret?: string
  scope?: string
  /** Fixed loopback port for a pre-registered redirect URI (default: ephemeral). */
  callbackPort?: number
  /**
   * Intranet opt-in (issue #170): token exchange / refresh may use a plain-HTTP
   * token endpoint on the discovered authorization server's host. Every other
   * host still requires HTTPS. Off unless `true`.
   */
  allowHttpAuthServer?: boolean
}

type McpOAuthStepId =
  | 'probe'
  | 'resource-metadata'
  | 'auth-server-metadata'
  | 'client-registration'
  | 'authorization-request'
  | 'authorization-callback'
  | 'token-exchange'

interface McpOAuthHttpRequest {
  method: string
  url: string
  headers: Record<string, string>
  body?: string
}

interface McpOAuthHttpResponse {
  status: number
  headers: Record<string, string>
  body?: string
}

/** One step record — redacted in main (no token, secret, verifier or code). */
interface McpOAuthStep {
  id: McpOAuthStepId
  /** 1-based position in the flow. */
  index: number
  title: string
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped'
  request?: McpOAuthHttpRequest
  response?: McpOAuthHttpResponse
  /** Every HTTP exchange of the step (discovery tries several URLs), oldest first. */
  attempts?: Array<{
    request: McpOAuthHttpRequest
    response?: McpOAuthHttpResponse
    error?: string
  }>
  note?: string
  error?: string
  durationMs?: number
  /**
   * Issue #295: the running step waits for the user to confirm sending the
   * client secret to an authorization server on another host — answer with
   * `oauthConfirm`. Origins only.
   */
  confirmation?: {
    mcpServer: string
    authorizationServer: string
    tokenEndpoint: string
  }
}

interface McpOAuthSummary {
  tokenType: string
  /** Epoch ms; absent when the authorization server gave no `expires_in`. */
  expiresAt?: number
  scope?: string
  issuer: string
  clientId: string
  hasRefreshToken: boolean
  clientAuthMethod: string
  resource?: string
  /** Issue #170: issued by a plain-HTTP token endpoint (intranet opt-in) — refresh would be HTTP too. */
  plainHttpTokenEndpoint?: boolean
}

/** `mcp:oauth:step` */
interface McpOAuthStepEvent {
  oauthSessionId: string
  step: McpOAuthStep
}

/** `mcp:oauth:done` */
interface McpOAuthDoneEvent {
  oauthSessionId: string
  ok: boolean
  summary?: McpOAuthSummary
  /** The unauthenticated probe got a 2xx — nothing to authorize. */
  noAuthRequired?: boolean
  cancelled?: boolean
  error?: string
  failedStep?: McpOAuthStepId
}

// ─── MCP Security Scan (issue #142) ──────────────────────────────
// Mirrors src/main/protocols/mcp-security/types.ts (the web tsconfig cannot import main).

type McpSecuritySeverity = 'info' | 'low' | 'medium' | 'high' | 'critical'
type McpSecurityStatus = 'pass' | 'warn' | 'fail' | 'info' | 'skipped'
type McpSecurityGrade = 'A' | 'B' | 'C' | 'D' | 'F'
type McpSecurityCategoryId =
  | 'transport'
  | 'auth'
  | 'protocol'
  | 'injection'
  | 'disclosure'
  | 'cors'
  | 'headers'
  | 'ratelimit'

interface McpSecurityScanRequest {
  url: string
  transport: 'http' | 'sse'
  /** The tab's headers — credentials are stripped for the unauthenticated probes. */
  headers?: Record<string, string>
  /**
   * The tab's Authorization tab, `{{var}}`-resolved (same as `mcp.connect`):
   * applied to the authenticated requests only; values scrubbed from findings.
   */
  auth?: McpConnectAuth
  /** OAuth 2.1 token session (issue #141); the token never reaches the renderer. */
  oauthSessionId?: string
  options: {
    /** Opt-in: ~30 rapid requests over the authenticated session. */
    rateLimitProbe: boolean
    /**
     * Opt-in (issue #152): call read-only tools without arguments to find an
     * `input_required` one and test `requestState` tampering. Absent = off.
     */
    toolInvocationProbe?: boolean
    /** Per-request timeout, clamped to 1–60 s (default 15 s). */
    timeoutMs?: number
  }
}

/** Evidence of one exchange — credential headers redacted (`Bearer ••••`). */
interface McpSecurityEvidence {
  request?: { method: string; url: string; headers: Record<string, string> }
  response?: { status: number; headers: Record<string, string>; bodyPreview?: string }
  error?: string
  /** What a content heuristic matched. */
  matches?: string[]
}

interface McpSecurityFinding {
  /** Stable check id, e.g. `transport.https`. */
  id: string
  category: McpSecurityCategoryId
  title: string
  severity: McpSecuritySeverity
  status: McpSecurityStatus
  detail: string
  evidence?: McpSecurityEvidence
  recommendation?: string
  refs?: string[]
}

interface McpSecurityReport {
  id: string
  startedAt: number
  finishedAt: number
  target: { url: string; transport: 'http' | 'sse'; host: string; scheme: string }
  grade: McpSecurityGrade
  score: number
  categories: Array<{
    id: McpSecurityCategoryId
    title: string
    score: number
    findings: McpSecurityFinding[]
  }>
  summary: { pass: number; warn: number; fail: number; info: number; skipped: number }
  serverInfo?: {
    name: string
    version: string
    protocolVersion: string
    capabilities: Record<string, unknown>
    /** Protocol era of the scan's session (issue #152): `modern` = 2026-07-28, `legacy` = 2025. */
    era?: 'legacy' | 'modern'
    /** `server/discover` `supportedVersions` (modern era). */
    supportedVersions?: string[]
  }
  truncated?: boolean
  cancelled?: boolean
  /** The target never answered — grade forced to F. */
  error?: string
}

/** `mcp:security:progress` */
interface McpSecurityProgressEvent {
  scanId: string
  done: number
  total: number
  current: string
}

/** `mcp:security:finding` */
interface McpSecurityFindingEvent {
  scanId: string
  finding: McpSecurityFinding
}

/** `mcp:security:done` — `report` on completion / cancel, `error` when the scan could not run. */
interface McpSecurityDoneEvent {
  scanId: string
  report?: McpSecurityReport
  error?: string
}

interface McpApi {
  /** `unauthorized` is set when the server answered HTTP 401 (issue #141). */
  connect(
    options: McpConnectOptions,
  ): Promise<ConnectResult<McpConnectResult> & { unauthorized?: boolean }>
  cancelConnect(pendingId: string): Promise<IpcResult<{ canceled: boolean }>>
  disconnect(connectionId: string): Promise<IpcResult<boolean>>
  listTools(connectionId: string): Promise<IpcResult<McpToolDto[]>>
  callTool(
    connectionId: string,
    toolName: string,
    args: unknown,
    ctx?: McpCallContextDto,
  ): Promise<McpCallReply<unknown>>
  /**
   * Answer an `input_required` result (`result.__mcp`, 2026-07-28): the same
   * tool + args again with `inputResponses` — BARE results keyed by the
   * `inputRequests` ids, e.g. `{ count: { action: 'accept', content: { count: 3 } } }`
   * for an `elicitation/create` — and the `requestState` echoed verbatim. The
   * result may be complete or another `input_required` round.
   */
  respondInput(
    connectionId: string,
    toolName: string,
    args: unknown,
    requestState: string | undefined,
    inputResponses: Record<string, unknown>,
    ctx?: McpCallContextDto,
  ): Promise<McpCallReply<unknown>>
  /** Empty lists when the server lacks the `resources` capability. */
  listResources(
    connectionId: string,
  ): Promise<IpcResult<{ resources: McpResource[]; templates: McpResourceTemplate[] }>>
  readResource(
    connectionId: string,
    uri: string,
    opts?: McpCallContextDto,
  ): Promise<McpCallReply<{ contents: McpResourceContents[] }>>
  /** Empty list when the server lacks the `prompts` capability. */
  listPrompts(connectionId: string): Promise<IpcResult<McpPrompt[]>>
  getPrompt(
    connectionId: string,
    name: string,
    args: Record<string, string>,
    opts?: McpCallContextDto,
  ): Promise<McpCallReply<McpGetPromptResult>>
  /** Abort the running call registered under `callId` (issue #163); `cancelled: false` when none is running. */
  cancelCall(connectionId: string, callId: string): Promise<IpcResult<{ cancelled: boolean }>>
  /** A 2025-era server asks the user for input (issue #168). */
  onElicitation(callback: (event: McpElicitationEvent) => void): () => void
  /** Answer an `McpElicitationEvent`; an error when it is no longer pending. */
  respondElicitation(
    connectionId: string,
    elicitationId: string,
    result: McpElicitationResult,
  ): Promise<IpcResult<undefined>>
  onNotification(callback: (event: McpNotificationEvent) => void): () => void
  onFrame(callback: (event: McpFrameEvent) => void): () => void
  onConnectionClosed(callback: (event: McpConnectionClosedEvent) => void): () => void
  onSubscriptionState(callback: (event: McpSubscriptionStateEvent) => void): () => void
  oauthStart(options: McpOAuthStartOptions): Promise<IpcResult<{ oauthSessionId: string }>>
  oauthCancel(oauthSessionId: string): Promise<IpcResult<{ cancelled: boolean }>>
  oauthForget(oauthSessionId: string): Promise<IpcResult<{ forgotten: boolean }>>
  /** Issue #295: answer a step's `confirmation`; `answered: false` when nothing was asked. */
  oauthConfirm(oauthSessionId: string, accept: boolean): Promise<IpcResult<{ answered: boolean }>>
  onOauthStep(callback: (event: McpOAuthStepEvent) => void): () => void
  onOauthDone(callback: (event: McpOAuthDoneEvent) => void): () => void
  securityScan(request: McpSecurityScanRequest): Promise<IpcResult<{ scanId: string }>>
  securityCancel(scanId: string): Promise<IpcResult<{ cancelled: boolean }>>
  securityExportHtml(report: McpSecurityReport): Promise<IpcResult<{ html: string }>>
  onSecurityProgress(callback: (event: McpSecurityProgressEvent) => void): () => void
  onSecurityFinding(callback: (event: McpSecurityFindingEvent) => void): () => void
  onSecurityDone(callback: (event: McpSecurityDoneEvent) => void): () => void
}

// ─── Socket.IO ───────────────────────────────────────────────────

interface SocketIOConnectOptions {
  url: string
  namespace?: string
  bearerToken?: string
  /** Socket.IO `auth.*` payload sent during the namespace handshake. */
  auth?: Record<string, unknown>
  /** Handshake headers (issue #283). */
  extraHeaders?: Record<string, string>
  /** Settings tab (issue #283). */
  settings?: Partial<SioSettings>
  /** Listened events (issue #283); omitted = every event. */
  listen?: SioListenConfig
  _workspaceId?: string
  _projectId?: string
  _endpointId?: string
  _pendingId?: string
  /** Editor state (`{{var}}` kept) for History reopen (issues #182, #195). */
  _configured?: HistoryConfigured
}

interface SocketIOEventPayload {
  connectionId: string
  direction: 'in' | 'out' | 'ack' | 'system'
  event: string
  data: unknown
  args?: unknown[]
  error?: string
  timestamp: number
}

/** `socketio:closed` — the server ended the connection (issue #275). */
interface SocketIOClosedPayload {
  connectionId: string
  reason: string
}

interface SocketIOApi {
  connect(options: SocketIOConnectOptions): Promise<ConnectResult<{ connectionId: string }>>
  cancelConnect(pendingId: string): Promise<IpcResult<{ canceled: boolean }>>
  disconnect(connectionId: string): Promise<IpcResult<boolean>>
  emit(connectionId: string, eventName: string, data: unknown): Promise<IpcResult<boolean>>
  subscribe(connectionId: string, eventName: string): Promise<IpcResult<boolean>>
  unsubscribe(connectionId: string, eventName: string): Promise<IpcResult<boolean>>
  /** Emit with any number of `{content, contentType}` arguments, optionally asking for an ack. */
  emitArgs(
    connectionId: string,
    eventName: string,
    args: SioWireArg[],
    opts?: { ack?: boolean },
  ): Promise<IpcResult<boolean>>
  setListen(connectionId: string, cfg: SioListenConfig): Promise<IpcResult<boolean>>
  onEvent(callback: (event: SocketIOEventPayload) => void): () => void
  onClosed(callback: (event: SocketIOClosedPayload) => void): () => void
}

// ─── MQTT (issue #284) ───────────────────────────────────────────

interface MqttConnectRequest {
  url: string
  /** Empty = a random id is generated. */
  clientId?: string
  version?: MqttVersion
  username?: string
  password?: string
  settings?: Partial<MqttSettings>
  properties?: MqttConnectProperties
  will?: MqttWireWill | null
  subscriptions?: MqttWireSubscription[]
  _tabId?: string
  _workspaceId?: string
  _projectId?: string
  _endpointId?: string
  _pendingId?: string
  /** Editor state (`{{var}}` kept) for History reopen. */
  _configured?: HistoryConfigured
}

interface MqttConnectResponse {
  connectionId: string
  clientId: string
  url: string
  sessionPresent: boolean
  reasonCode: number
  properties?: Record<string, unknown>
}

/** `mqtt:event` — one timeline entry of a connection. */
type MqttEventPayload = { connectionId: string } & (
  | {
      type: 'message'
      direction: 'in' | 'out'
      topic: string
      payload: string
      binary: boolean
      qos: MqttQos
      retain: boolean
      dup?: boolean
      properties?: Record<string, unknown>
      timestamp: number
    }
  | {
      type: 'system'
      event: string
      detail: string
      topic?: string
      reasonCode?: number
      timestamp: number
    }
)

/** `mqtt:closed` — the broker ended the connection. */
interface MqttClosedPayload {
  connectionId: string
  reason: string
}

interface MqttApi {
  connect(options: MqttConnectRequest): Promise<ConnectResult<MqttConnectResponse>>
  cancelConnect(pendingId: string): Promise<IpcResult<{ canceled: boolean }>>
  disconnect(connectionId: string): Promise<IpcResult<boolean>>
  publish(connectionId: string, message: MqttWirePublish): Promise<IpcResult<boolean>>
  subscribe(
    connectionId: string,
    subscriptions: MqttWireSubscription[],
  ): Promise<IpcResult<Array<{ topic: string; qos: number; refused: boolean }>>>
  unsubscribe(connectionId: string, topics: string[]): Promise<IpcResult<boolean>>
  onEvent(callback: (event: MqttEventPayload) => void): () => void
  onClosed(callback: (event: MqttClosedPayload) => void): () => void
}

// ─── Updater ─────────────────────────────────────────────────────

interface UpdaterEventPayload {
  type: 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
  version?: string
  releaseNotes?: string | Array<{ version: string; note: string }>
  percent?: number
  bytesPerSecond?: number
  transferred?: number
  total?: number
  error?: string
  message?: string
}

interface UpdaterApi {
  check(): Promise<IpcResult<null>>
  download(): Promise<IpcResult<null>>
  install(): Promise<IpcResult<null>>
  /** true = install the downloaded update when the app quits; false = leave it (skip). */
  setInstallOnQuit(enabled: boolean): Promise<IpcResult<boolean>>
  onEvent(callback: (event: UpdaterEventPayload) => void): () => void
}

interface WindowApi {
  toggleMaximize(): Promise<IpcResult<boolean>>
}

interface AppApi {
  /**
   * `buildId` is the short git commit this bundle was built from. The version
   * alone cannot identify a build: pre-release rounds share it with each other
   * and with the final release.
   */
  version(): Promise<IpcResult<{ version: string; name: string; buildId?: string }>>
  openExternal(url: string): Promise<IpcResult<null>>
  reportIssue(): Promise<IpcResult<null>>
  onOpenAbout(callback: () => void): () => void
  onMenuCommand(callback: (command: string) => void): () => void
}

// ─── Branch (DB-backed, non-Git) ─────────────────────────────────

interface BranchApi {
  list(projectId: string): Promise<IpcResult<Branch[]>>
  get(id: string): Promise<IpcResult<Branch | undefined>>
  create(payload: {
    project_id: string
    name: string
    parent_branch_id?: string | null
  }): Promise<IpcResult<Branch>>
  rename(id: string, name: string): Promise<IpcResult<Branch | undefined>>
  delete(id: string): Promise<IpcResult<boolean>>
  ensureDefault(projectId: string): Promise<IpcResult<Branch>>
}

// ─── Git (real Git operations) ───────────────────────────────────

interface GitBranchInfo {
  name: string
  current: boolean
  isRemote: boolean
}

interface GitConflictInfo {
  file: string
  stats: {
    ours: GitConflictStats
    theirs: GitConflictStats
  }
}

interface GitConflictStats {
  endpoints: number
  savedRequests: number
  folders: number
  testSuites: number
  mockServers: number
  mockEndpoints: number
  environments: number
  certificates: number
  parsable: boolean
}

interface GitListBranchesResult {
  branches: GitBranchInfo[]
  current: string
}

interface GitMergeResult {
  merged: boolean
  state: 'clean' | 'conflicted'
  currentBranch: string
  sourceBranch: string
  conflicts?: GitConflictInfo[]
}

interface GitPullOutcome {
  pulled: boolean
  /** False when the checkout holds no project .json (nothing was imported). */
  imported?: boolean
  state: 'clean' | 'conflicted'
  branch: string
  conflicts?: GitConflictInfo[]
}

interface GitPushOutcome {
  branch: string
  pushed: boolean
  /** False when the DB held nothing new to commit — the push still ran. */
  committed: boolean
}

interface GitStatusResult {
  branch: string
  modified: string[]
  not_added: string[]
  created: string[]
  deleted: string[]
  staged: string[]
  conflicted: string[]
  commits: Array<{
    hash: string
    message: string
    date: string
    author: string
  }>
}

interface GitResolveConflictResult {
  file: string
  side: 'ours' | 'theirs'
  stillConflicted: boolean
  committed: boolean
  remainingConflicts: string[]
}

interface GitLogEntry {
  hash: string
  fullHash: string
  message: string
  date: string
  author: string
}

interface GitHasConfigResult {
  hasGit: boolean
}

interface GitApi {
  hasConfig(projectId: string): Promise<IpcResult<GitHasConfigResult>>
  listBranches(projectId: string): Promise<IpcResult<GitListBranchesResult>>
  currentBranch(projectId: string): Promise<IpcResult<string>>
  createBranch(payload: {
    projectId: string
    branchName: string
    baseBranch?: string
  }): Promise<IpcResult<{ branch: string }>>
  switchBranch(payload: {
    projectId: string
    branchName: string
  }): Promise<IpcResult<{ branch: string }>>
  merge(payload: { projectId: string; sourceBranch: string }): Promise<IpcResult<GitMergeResult>>
  /**
   * `commitMessage` blank / omitted → automatic "Update <name> — <date>".
   * `commitPending: false` pushes the existing commits only; `only` commits
   * just those changes first (issue #214).
   */
  push(projectId: string, opts?: GitPushOpts): Promise<IpcResult<GitPushOutcome>>
  pull(projectId: string): Promise<IpcResult<GitPullOutcome>>
  /** Row-level summary of what a commit would write + ahead/behind (local refs, no fetch). */
  changes(projectId: string): Promise<IpcResult<GitChangesSummary>>
  /**
   * Local commit, no push; blank message → "Update <name> — <date>".
   * `opts.only`: commit just those change keys plus what they require (issue #214).
   */
  commit(
    projectId: string,
    message?: string,
    opts?: GitCommitOpts,
  ): Promise<IpcResult<GitCommitOutcome>>
  /** Restore the project (DB + checkout file) to the last commit. */
  discard(projectId: string): Promise<IpcResult<GitDiscardOutcome>>
  status(projectId: string): Promise<IpcResult<GitStatusResult>>
  deleteBranch(payload: {
    projectId: string
    branchName: string
  }): Promise<IpcResult<{ deleted: string }>>
  log(payload: { projectId: string; count?: number }): Promise<IpcResult<GitLogEntry[]>>
  listCommits(payload: {
    projectId: string
    branch?: string
    limit?: number
    skip?: number
  }): Promise<
    IpcResult<{
      commits: Array<{
        hash: string
        shortHash: string
        message: string
        date: string
        author: string
        email: string
        refs?: string
      }>
      total: number
    }>
  >
  resolveConflict(payload: {
    projectId: string
    file: string
    side: 'ours' | 'theirs'
    commitMessage?: string
  }): Promise<IpcResult<GitResolveConflictResult>>
  abortMerge(projectId: string): Promise<IpcResult<{ aborted: boolean }>>
}

// ─── Save ────────────────────────────────────────────────────────

interface SaveLocalResult {
  path: string
  fileName: string
}

interface SaveGitResult {
  repoUrl: string
  branch: string
}

interface SaveGitListResult {
  tmpDir: string
  files: Array<{ name: string; path: string; size: number }>
}

interface SaveHistoryRow {
  id: string
  project_id: string
  mode: string
  path: string
  message: string
  timestamp: number
}

interface GitPushResult {
  repoUrl: string
  branch: string
  message?: string
  noChanges?: boolean
}

interface GitPullResult {
  imported: {
    folders: number
    endpoints: number
    savedRequests: number
    environments: number
    environmentVariables: number
    globalVariables: number
  }
}

interface GitConfigResult {
  repoUrl: string
  username: string
  branch: string
  hasToken: boolean
}

interface SaveApi {
  local(payload: { projectId: string; directoryPath?: string }): Promise<IpcResult<SaveLocalResult>>
  selectFile(): Promise<IpcResult<{ filePath: string; project: unknown }>>
  importLocal(payload: { filePath: string; projectId: string }): Promise<IpcResult<unknown>>
  selectDirectory(): Promise<IpcResult<string>>
  git(payload: {
    projectId: string
    repoUrl: string
    branch: string
    username: string
    token: string
    commitMessage: string
  }): Promise<IpcResult<SaveGitResult>>
  storeGitToken(payload: {
    repoUrl: string
    username: string
    token: string
  }): Promise<IpcResult<boolean>>
  gitPush(payload: { projectId: string; commitMessage?: string }): Promise<IpcResult<GitPushResult>>
  gitPull(payload: { projectId: string }): Promise<IpcResult<GitPullResult>>
  gitConfig(projectId: string): Promise<IpcResult<GitConfigResult | null>>
  gitListFiles(payload: {
    repoUrl: string
    branch: string
    username: string
    token: string
  }): Promise<IpcResult<SaveGitListResult>>
  gitReadFile(filePath: string): Promise<IpcResult<unknown>>
  gitCleanup(tmpDir: string): Promise<IpcResult<undefined>>
  getGitCredentials(): Promise<IpcResult<Record<string, unknown>>>
  gitDiff(payload: { projectId: string; direction: 'push' | 'pull' }): Promise<IpcResult<unknown>>
  history(projectId: string): Promise<IpcResult<SaveHistoryEntry[]>>
  exportProject(projectId: string): Promise<IpcResult<{ path: string }>>
  exportFolder(folderId: string): Promise<IpcResult<{ path: string }>>
  exportTestSuite(
    suiteId: string,
    format?: 'testnizer' | 'postman' | 'insomnia' | 'postman-v3' | 'postman-v3-folder',
  ): Promise<IpcResult<{ path: string; skipped?: ExportSkippedItem[]; notes?: string[] }>>
  importProject(payload: {
    workspaceId: string
    name?: string
  }): Promise<IpcResult<{ projectId: string; absoluteFiles?: boolean }>>
  importProjectFromContent(payload: {
    workspaceId: string
    content: string
    name?: string
  }): Promise<IpcResult<{ projectId: string; absoluteFiles?: boolean }>>
  importFolder(payload: {
    projectId: string
    parentFolderId?: string | null
    content?: string
  }): Promise<IpcResult<{ foldersImported: number; endpointsImported: number }>>
  importTestSuite(payload: {
    projectId: string
    content?: string
    suiteName?: string
  }): Promise<IpcResult<{ suiteId: string; itemsImported: number }>>
}

// ─── Test Suite ──────────────────────────────────────────────────

interface CreateTestSuitePayload {
  project_id: string
  name: string
  description?: string | null
}

interface UpdateTestSuitePayload {
  name?: string
  description?: string | null
  sort_order?: number
}

interface ImportEndpointsPayload {
  suite_id: string
  endpoint_ids: string[]
  /** Target folder inside the suite; the mirrored source tree hangs off it. */
  folder_id?: string | null
  /**
   * The APIs folder the import was launched from. Everything at or above it is
   * dropped when its subfolders are mirrored into the suite, so "create a suite
   * from this folder" doesn't nest the collection under a copy of itself
   * (issue #94). Omit it and the shared ancestor of the selection is used.
   */
  source_folder_id?: string | null
}

interface RemoveEndpointPayload {
  suite_id: string
  item_id: string
}

interface TestSuiteApi {
  list(projectId: string): Promise<IpcResult<TestSuiteRow[]>>
  get(id: string): Promise<IpcResult<TestSuiteRow | undefined>>
  create(payload: CreateTestSuitePayload): Promise<IpcResult<TestSuiteRow>>
  update(id: string, payload: UpdateTestSuitePayload): Promise<IpcResult<TestSuiteRow | undefined>>
  delete(id: string): Promise<IpcResult<boolean>>
  /** `name`: the copy's name in the UI language (`lib/copy-name.ts`); main's English suffix otherwise. */
  duplicate(id: string, name?: string): Promise<IpcResult<TestSuiteRow>>
  /** Returns `{ items, folders }` — both arrays of repo rows. */
  listEndpoints(suiteId: string): Promise<IpcResult<TestSuiteContents>>
  /** Snapshots endpoints from APIs tree and writes them as suite items. */
  /**
   * `rejected` counts sources that could not be snapshotted — the caller is
   * expected to say so rather than report a partial copy as a clean one.
   */
  importEndpoints(
    payload: ImportEndpointsPayload,
  ): Promise<IpcResult<{ added: number; rejected: number; rejectedIds: string[] }>>
  removeEndpoint(payload: RemoveEndpointPayload): Promise<IpcResult<boolean>>
  /**
   * Per-suite Runner configuration (issue #100). The payload is an opaque JSON
   * string (renderer-owned `SuiteRunConfig` shape); null = never saved / clear.
   */
  getRunConfig(suiteId: string): Promise<IpcResult<string | null>>
  saveRunConfig(suiteId: string, runConfig: string | null): Promise<IpcResult<boolean>>
}

interface CreateTestSuiteItemInput {
  suite_id: string
  folder_id?: string | null
  protocol: string
  name: string
  method?: string | null
  url?: string | null
  request_schema?: string
  assertions?: string | null
  source_endpoint_id?: string | null
}

interface UpdateTestSuiteItemInput {
  name?: string
  protocol?: string
  method?: string | null
  url?: string | null
  request_schema?: string
  assertions?: string | null
  folder_id?: string | null
  sort_order?: number
}

interface MoveTestSuiteItemPayload {
  id: string
  targetSuiteId: string
  targetFolderId: string | null
  insertBeforeId: string | null
}

interface TestSuiteItemApi {
  list(suiteId: string): Promise<IpcResult<TestSuiteItemRow[]>>
  get(id: string): Promise<IpcResult<TestSuiteItemRow | undefined>>
  create(input: CreateTestSuiteItemInput): Promise<IpcResult<TestSuiteItemRow>>
  update(id: string, patch: UpdateTestSuiteItemInput): Promise<IpcResult<TestSuiteItemRow>>
  delete(id: string): Promise<IpcResult<{ deleted: boolean }>>
  move(payload: MoveTestSuiteItemPayload): Promise<IpcResult<TestSuiteItemRow>>
}

interface CreateTestSuiteFolderInput {
  suite_id: string
  parent_id?: string | null
  name: string
}

interface MoveTestSuiteFolderPayload {
  id: string
  targetSuiteId: string
  targetParentId: string | null
  insertBeforeId: string | null
}

interface TestSuiteFolderSettings {
  auth: string | null
  pre_script: string | null
  post_script: string | null
}

interface TestSuiteFolderApi {
  create(input: CreateTestSuiteFolderInput): Promise<IpcResult<TestSuiteFolderRow>>
  rename(id: string, name: string): Promise<IpcResult<TestSuiteFolderRow>>
  delete(id: string): Promise<IpcResult<{ deleted: boolean }>>
  move(payload: MoveTestSuiteFolderPayload): Promise<IpcResult<TestSuiteFolderRow>>
  getSettings(id: string): Promise<IpcResult<TestSuiteFolderSettings>>
  updateSettings(
    id: string,
    settings: Partial<TestSuiteFolderSettings>,
  ): Promise<IpcResult<TestSuiteFolderRow>>
}

// ─── Tree drag-drop ──────────────────────────────────────────────

interface TreeApi {
  move(payload: {
    nodeId: string
    nodeType: 'folder' | 'endpoint' | 'request'
    targetFolderId: string | null
    insertBeforeId?: string | null
  }): Promise<IpcResult<true>>
}

// ─── Mock Server ─────────────────────────────────────────────────

interface MockServerStatusInfo {
  status: MockServerStatus
  port?: number | null
  errorMessage?: string | null
  startedAt?: number | null
}

interface MockServerStatusEvent {
  serverId: string
  status: MockServerStatus
  errorMessage: string | null
  errorInfo?: ListenErrorInfo
}

interface MockImportResult {
  ok: boolean
  endpointsCreated: number
  responsesCreated: number
  warnings: string[]
  error?: string
}

interface MockServerCreatePayload {
  projectId: string
  name: string
  port: number
  host?: string
  basePath?: string
  description?: string
  autoStart?: boolean
  /** Absent → 'http'; changeable later via `update` (issue #222). */
  kind?: MockServerKind
}

interface MockServerSubApi {
  list(projectId: string): Promise<IpcResult<MockServer[]>>
  get(id: string): Promise<IpcResult<MockServer | undefined>>
  create(input: MockServerCreatePayload): Promise<IpcResult<MockServer>>
  update(id: string, patch: Partial<MockServer>): Promise<BindResult<MockServer>>
  delete(id: string): Promise<IpcResult<boolean>>
  start(id: string): Promise<BindResult<MockServerStatusInfo>>
  stop(id: string): Promise<IpcResult<MockServerStatusInfo>>
  status(id: string): Promise<IpcResult<MockServerStatusInfo>>
}

interface MockEndpointCreatePayload {
  serverId: string
  path: string
  /** Loose string since renderer may pass any HTTP method label. */
  method?: string
  pathMode?: 'exact' | 'param' | 'wildcard' | 'regex'
  description?: string
  priority?: number
  enabled?: boolean
  sortOrder?: number
  /** Overrides the server-level auth for this endpoint (the backend's `CreateMockEndpointInput` takes it). */
  authOverride?: MockEndpoint['authOverride']
}

interface MockEndpointSubApi {
  list(serverId: string): Promise<IpcResult<MockEndpoint[]>>
  get(id: string): Promise<IpcResult<MockEndpoint | undefined>>
  create(input: MockEndpointCreatePayload): Promise<IpcResult<MockEndpoint>>
  update(id: string, patch: Partial<MockEndpoint>): Promise<IpcResult<MockEndpoint>>
  delete(id: string): Promise<IpcResult<boolean>>
}

interface MockResponseSubApi {
  list(endpointId: string): Promise<IpcResult<MockResponse[]>>
  create(input: Partial<MockResponse> & { endpointId: string }): Promise<IpcResult<MockResponse>>
  update(id: string, patch: Partial<MockResponse>): Promise<IpcResult<MockResponse>>
  delete(id: string): Promise<IpcResult<boolean>>
}

interface MockLogsSubApi {
  get(serverId: string): Promise<IpcResult<MockLogEntry[]>>
  clear(serverId: string): Promise<IpcResult<boolean>>
}

interface MockApi {
  server: MockServerSubApi
  endpoint: MockEndpointSubApi
  response: MockResponseSubApi
  logs: MockLogsSubApi
  importOpenApi(serverId: string, source: string): Promise<IpcResult<MockImportResult>>
  importPostman(serverId: string, source: string): Promise<IpcResult<MockImportResult>>
  onLog(callback: (entry: MockLogEntry) => void): () => void
  onStatus(callback: (info: MockServerStatusEvent) => void): () => void
}

// ─── Mock MCP Server (issue #140) ────────────────────────────────
// Mirrors src/main/mock-mcp/types.ts (the web tsconfig cannot import main).

type MockMcpErrorKindDto = 'none' | 'jsonrpc' | 'isError' | 'timeout' | 'http'

interface MockMcpErrorModeDto {
  kind: MockMcpErrorKindDto
  code?: number
  message?: string
  httpStatus?: number
  everyN?: number
}

/**
 * 2026-07-28 multi-round-trip elicitation (issue #152): the first call answers
 * `input_required` asking `message` with `schema` (object of string / number /
 * integer / boolean / enum fields); the retry's accepted content is
 * `{{input.<field>}}` in the response template. 2025-era calls get a note.
 */
interface MockMcpElicitDto {
  key: string
  message: string
  schema: Record<string, unknown>
  responseTemplate?: string
}

interface MockMcpToolDto {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
  response: { kind: 'text' | 'json' | 'template'; body: string; isError?: boolean }
  delayMs?: number
  error?: MockMcpErrorModeDto
  elicit?: MockMcpElicitDto
}

/** `stateless`: 2025 clients served without sessions; `reject`: modern-only (-32022). */
type MockMcpLegacyModeDto = 'stateless' | 'reject'
type MockMcpEraDto = 'legacy' | 'modern'
type MockMcpNotifyKindDto = 'tools' | 'resources' | 'prompts'

interface MockMcpResourceDto {
  uri?: string
  uriTemplate?: string
  name: string
  title?: string
  description?: string
  mimeType?: string
  text?: string
  blob?: string
}

interface MockMcpPromptDto {
  name: string
  title?: string
  description?: string
  arguments?: { name: string; description?: string; required?: boolean }[]
  messages: { role: 'user' | 'assistant'; text: string }[]
}

interface MockMcpServerDto {
  id: string
  projectId: string
  name: string
  description: string
  host: string
  port: number
  path: string
  legacySse: boolean
  authMode: 'none' | 'bearer'
  bearerToken: string
  latencyMs: number
  errorMode: MockMcpErrorModeDto
  /** A 2025 version or `2026-07-28`; `?rev=` on the URL overrides it per request. */
  protocolPin: string | null
  legacyMode: MockMcpLegacyModeDto
  /** `ttlMs` on 2026-07-28 list results (`cacheScope: 'private'`); 0 = always stale. */
  cacheTtlMs: number
  tools: MockMcpToolDto[]
  resources: MockMcpResourceDto[]
  prompts: MockMcpPromptDto[]
  enabled: boolean
  createdAt: number
  updatedAt: number
  /** Issue #239: the stored bearer token cannot be decrypted on this computer (reads ''). */
  bearerTokenDecryptFailed?: true
}

interface MockMcpServerCreateInput {
  projectId: string
  name: string
  description?: string
  host?: string
  port: number
  path?: string
  legacySse?: boolean
  authMode?: 'none' | 'bearer'
  bearerToken?: string
  latencyMs?: number
  errorMode?: MockMcpErrorModeDto
  protocolPin?: string | null
  legacyMode?: MockMcpLegacyModeDto
  cacheTtlMs?: number
  /** Omitted → one `echo` tool. */
  tools?: MockMcpToolDto[]
  resources?: MockMcpResourceDto[]
  prompts?: MockMcpPromptDto[]
  enabled?: boolean
}

type MockMcpServerPatch = Partial<Omit<MockMcpServerCreateInput, 'projectId'>>

interface MockMcpServerStateDto {
  serverId: string
  status: 'stopped' | 'starting' | 'running' | 'error'
  port: number | null
  url: string | null
  sseUrl: string | null
  errorMessage: string | null
  /** Why the last start / move failed to bind (tester finding 11). */
  errorInfo?: ListenErrorInfo
  /** Eras `url` answers right now (pin / legacyMode applied); `[]` when stopped. */
  eras?: MockMcpEraDto[]
  /**
   * Always false: 2025 clients on `url` are served statelessly (GET/DELETE → 405)
   * and never receive list_changed; 2026-07-28 clients and SSE sessions do.
   * Optional only so renderer-built placeholder states stay valid.
   */
  legacyNotifications?: false
}

interface MockMcpLogEntryDto {
  id: string
  serverId: string
  ts: number
  method: string
  toolName?: string
  durationMs: number
  ok: boolean
  errorCode?: number
  httpStatus?: number
  sessionId?: string
  /** `streamable-http` = 2026-07-28 on `url`, `stateless` = 2025 on `url`, `sse` = legacy SSE. */
  transport?: 'streamable-http' | 'stateless' | 'sse'
  era?: MockMcpEraDto
  /** The request's `Mcp-Method` header (2026-07-28 clients). */
  mcpMethod?: string
  /** The call answered `input_required` (elicitation round). */
  inputRequired?: boolean
  request: string
  response: string
}

interface MockMcpServerSubApi {
  list(projectId: string): Promise<IpcResult<MockMcpServerDto[]>>
  get(id: string): Promise<IpcResult<MockMcpServerDto | null>>
  create(input: MockMcpServerCreateInput): Promise<IpcResult<MockMcpServerDto>>
  update(id: string, patch: MockMcpServerPatch): Promise<BindResult<MockMcpServerDto>>
  delete(id: string): Promise<IpcResult<boolean>>
  start(id: string): Promise<BindResult<MockMcpServerStateDto>>
  stop(id: string): Promise<IpcResult<MockMcpServerStateDto>>
  status(id: string): Promise<IpcResult<MockMcpServerStateDto>>
  /** Announce a list change now; `data` false when the server is not running. */
  notify(id: string, kind: MockMcpNotifyKindDto): Promise<IpcResult<boolean>>
}

interface MockMcpApi {
  server: MockMcpServerSubApi
  logs: {
    get(serverId: string): Promise<IpcResult<MockMcpLogEntryDto[]>>
    clear(serverId: string): Promise<IpcResult<boolean>>
  }
  onLog(callback: (entry: MockMcpLogEntryDto) => void): () => void
  onStatus(callback: (state: MockMcpServerStateDto) => void): () => void
}

// ─── Dialog ──────────────────────────────────────────────────────

interface DialogFileResult {
  filePath: string
  fileName: string
  size: number
}

/** Native right-click menu (issue #113). */
interface ContextMenuApi {
  show(target: { editable: boolean; hasSelection: boolean }): Promise<IpcResult<{ shown: boolean }>>
}

interface DialogApi {
  openFile(options?: {
    title?: string
    filters?: Array<{ name: string; extensions: string[] }>
    multiSelections?: boolean
    requestBodyProjectId?: string
  }): Promise<IpcResult<DialogFileResult | DialogFileResult[]>>
}

// ─── Certificate ─────────────────────────────────────────────────

interface CertificateRowDto {
  id: string
  project_id: string
  kind: 'ca' | 'client'
  host: string | null
  crt_path: string | null
  key_path: string | null
  pfx_path: string | null
  enabled: number
  created_at: number
  /**
   * NO-LEAK (#60): the stored secrets never cross IPC. The renderer only learns
   * WHETHER one is set, which is all a write-only password field needs.
   */
  has_passphrase: boolean
  has_keystore_key_password: boolean
  /** #60 — 'file' (default, classic crt/key/pfx paths) | 'keystore'. */
  source?: 'file' | 'keystore'
  keystore_id?: string | null
  keystore_alias?: string | null
}

interface CertificateApi {
  list(projectId: string): Promise<IpcResult<CertificateRowDto[]>>
  add(payload: {
    projectId: string
    kind: 'ca' | 'client'
    host?: string
    crtPath?: string
    keyPath?: string
    pfxPath?: string
    passphrase?: string
    enabled?: boolean
    /** #60 — ADDED, optional. Omitted ⇒ 'file' (unchanged behaviour). */
    source?: 'file' | 'keystore'
    keystoreId?: string
    keystoreAlias?: string
    /** R11 per-alias ENTRY password — WRITE-ONLY, never returned. */
    keystoreKeyPassword?: string
  }): Promise<IpcResult<CertificateRowDto>>
  update(payload: {
    id: string
    host?: string
    crtPath?: string
    keyPath?: string
    pfxPath?: string
    passphrase?: string
    enabled?: boolean
    /** #60 — ADDED, optional. `''` unlinks; undefined leaves untouched. */
    source?: 'file' | 'keystore'
    keystoreId?: string
    keystoreAlias?: string
    /** R11 per-alias ENTRY password — WRITE-ONLY. `''` clears it. */
    keystoreKeyPassword?: string
  }): Promise<IpcResult<CertificateRowDto>>
  delete(id: string): Promise<IpcResult<boolean>>
  pickFile(kind: 'crt' | 'key' | 'pfx' | 'ca'): Promise<IpcResult<string>>
}

// ─── OTP authenticator vault ─────────────────────────────────────

type OtpAlgorithmDto = 'SHA1' | 'SHA256' | 'SHA512'
type OtpTypeDto = 'totp' | 'hotp'

interface OtpEntryDto {
  id: string
  label: string | null
  issuer: string | null
  account: string | null
  algorithm: OtpAlgorithmDto
  digits: number
  period: number
  type: OtpTypeDto
  counter: number
  enabled: boolean
  hasSecret: boolean
}

interface OtpCodeDto {
  id: string
  code: string | null
  secondsRemaining: number
  error?: string
}

interface OtpDraftDto {
  type: OtpTypeDto
  label: string
  issuer: string
  account: string
  secret: string
  algorithm: OtpAlgorithmDto
  digits: number
  period: number
  counter: number
}

interface OtpAddPayloadDto {
  label?: string | null
  issuer?: string | null
  account?: string | null
  secret: string
  algorithm?: OtpAlgorithmDto
  digits?: number
  period?: number
  type?: OtpTypeDto
  counter?: number
  enabled?: boolean
}

interface OtpApi {
  list(): Promise<IpcResult<OtpEntryDto[]>>
  add(payload: OtpAddPayloadDto): Promise<IpcResult<OtpEntryDto>>
  update(payload: OtpAddPayloadDto & { id: string }): Promise<IpcResult<OtpEntryDto | null>>
  delete(id: string): Promise<IpcResult<boolean>>
  codes(): Promise<IpcResult<OtpCodeDto[]>>
  code(id: string): Promise<IpcResult<OtpCodeDto>>
  parseUri(uri: string): Promise<IpcResult<OtpDraftDto>>
  reveal(id: string): Promise<IpcResult<string>>
  uri(id: string): Promise<IpcResult<string>>
}

// ─── Keystore Studio ─────────────────────────────────────────────

type KeystoreTypeDto = 'JKS' | 'PKCS12'
type KeystoreEntryTypeDto = 'KEY' | 'CERTIFICATE'

interface KeystoreAliasSummaryDto {
  alias: string
  entryType: KeystoreEntryTypeDto
  hasPrivateKey: boolean
  subjectDN?: string
  issuerDN?: string
  notBefore?: string
  notAfter?: string
  keyAlgorithm?: string
  chainLength: number
}

interface KeystoreMetaDto {
  type: KeystoreTypeDto
  aliasCount: number
  aliases: KeystoreAliasSummaryDto[]
  /** Unsaved-changes flag (Faz B4 dirty-guard). Absent on read-only projections. */
  dirty?: boolean
}

/** Export / Save-As result — a written path, or a cancelled dialog. Never bytes. */
type KeystoreWriteResultDto = { path: string } | { canceled: true }

interface KeystoreCertificateInfoDto {
  subjectDN: string
  issuerDN: string
  serialNumber: string
  version: number
  sigAlgName: string
  notBefore: string
  notAfter: string
  publicKeyAlgorithm: string
  keySize: number
  sha1Fingerprint: string
  sha256Fingerprint: string
  subjectAlternativeNames: string[]
  pem: string
}

interface KeystoreAliasDetailDto {
  alias: string
  entryType: KeystoreEntryTypeDto
  hasPrivateKey: boolean
  chain: KeystoreCertificateInfoDto[]
}

interface KeystoreSessionResultDto {
  sessionId: string
  meta: KeystoreMetaDto
  /**
   * Aliases a `convert` could not carry into the target format (a JKS cannot
   * hold secret keys). Optional because every other session-producing call —
   * open, createNew — has nothing to skip. Deliberately NOT part of
   * `KeystoreMetaDto`: it describes one conversion, not the resulting store,
   * and `meta`'s shape is asserted by existing engine tests.
   */
  skipped?: string[]
}

interface KeystorePickFileResultDto {
  path: string
  fileName: string
  type: KeystoreTypeDto
}

/** Library metadata row — never carries the blob or store password. */
interface KeystoreLibraryEntryDto {
  id: string
  name: string
  type: KeystoreTypeDto
  alias_count: number
  size_bytes: number
  created_at: number
  updated_at: number
  /** `store_password != null` — the password value itself never leaves main. */
  remembered: boolean
}

interface KeystoreApi {
  pickFile(): Promise<IpcResult<KeystorePickFileResultDto>>
  open(payload: {
    path?: string
    bytes?: string
    password?: string
    type?: string
    aliasEntryPasswords?: Record<string, string>
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  createNew(payload: {
    type?: string
    password?: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  list(sessionId: string): Promise<IpcResult<KeystoreMetaDto>>
  aliasDetail(payload: {
    sessionId: string
    alias: string
  }): Promise<IpcResult<KeystoreAliasDetailDto>>
  generateKeyPair(payload: {
    sessionId: string
    alias: string
    keyAlgorithm?: string
    keySize?: number
    curve?: string
    subjectDN?: string
    subjectAlternativeNames?: string[]
    validityDays?: number
    serialNumber?: string
    keyUsage?: string[]
    basicConstraintsCa?: boolean
    signatureAlgorithm?: string
    entryPassword?: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  generateSecretKey(payload: {
    sessionId: string
    alias: string
    keyAlgorithm?: string
    keySize?: number
    entryPassword?: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  importPkcs12(payload: {
    sessionId: string
    sourcePath?: string
    sourceBytes?: string
    sourcePassword?: string
    sourceAlias?: string
    alias?: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  importKeyMaterial(payload: {
    sessionId: string
    alias: string
    privateKeyPem: string
    certificatePem: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  importPem(payload: {
    sessionId: string
    alias: string
    pemContent: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  importTrustedCert(payload: {
    sessionId: string
    alias: string
    certificateContent: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  renameAlias(payload: {
    sessionId: string
    alias: string
    newAlias: string
    entryPassword?: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  changeStorePassword(payload: {
    sessionId: string
    newPassword: string
    aliasEntryPasswords?: Record<string, string>
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  setEntryPassword(payload: {
    sessionId: string
    alias: string
    entryPassword?: string
    newEntryPassword: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  deleteEntry(payload: {
    sessionId: string
    alias: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  exportCertificate(payload: {
    sessionId: string
    alias: string
    format?: string
  }): Promise<IpcResult<KeystoreWriteResultDto>>
  convert(payload: {
    sessionId: string
    targetType: string
    newPassword: string
    entryPassword?: string
    aliasEntryPasswords?: Record<string, string>
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  saveAs(payload: {
    sessionId: string
    suggestedName?: string
  }): Promise<IpcResult<KeystoreWriteResultDto>>
  closeSession(sessionId: string): Promise<IpcResult<{ closed: true }>>
  librarySave(payload: {
    sessionId: string
    name: string
    rememberPassword?: boolean
    id?: string
  }): Promise<IpcResult<KeystoreLibraryEntryDto>>
  libraryList(): Promise<IpcResult<KeystoreLibraryEntryDto[]>>
  libraryOpen(payload: {
    id: string
    password?: string
  }): Promise<IpcResult<KeystoreSessionResultDto>>
  libraryDelete(payload: { id: string }): Promise<IpcResult<{ deleted: true }>>
}

// ─── TLS Inspector (#64) ─────────────────────────────────────────

/** Renderer-safe certificate projection (mirror of main CertificateInfo). */
interface TlsCertificateInfoDto {
  subjectDN: string
  issuerDN: string
  serialNumber: string
  version: number
  sigAlgName: string
  notBefore: string
  notAfter: string
  publicKeyAlgorithm: string
  keySize: number
  sha1Fingerprint: string
  sha256Fingerprint: string
  subjectAlternativeNames: string[]
  pem: string
}

interface TlsInspectRequestDto {
  host: string
  port?: number
  servername?: string
  alpnProtocols?: string[]
  minVersion?: string
  maxVersion?: string
  ciphers?: string
  cipherPreset?: 'modern' | 'intermediate' | 'legacy'
  timeoutMs?: number
  /** Extra trust anchors — base64-encoded PEM or DER. */
  caCerts?: string[]
  /** Optional mTLS client cert. Base64 strings / paths only — never Buffers. */
  clientCert?:
    | {
        kind: 'inline'
        certPem?: string
        keyPem?: string
        pfxBase64?: string
        passphrase?: string
      }
    | {
        kind: 'file'
        certPath?: string
        keyPath?: string
        pfxPath?: string
        passphrase?: string
      }
}

interface TlsProbeTargetDto {
  host: string
  port: number
  servername: string
}

/** No handshake — carries nothing about a certificate, by construction. */
interface TlsProbeFailureDto extends TlsProbeTargetDto {
  ok: false
  error: string
}

/** Handshake completed; certificate verdicts describe `chain[0]`, if any. */
interface TlsProbeSuccessDto extends TlsProbeTargetDto {
  ok: true
  protocol: string | null
  cipher: { name: string; standardName: string; version: string } | null
  alpnProtocol: string | false
  authorized: boolean
  authorizationError?: string
  hostnameValid: boolean
  chain: TlsCertificateInfoDto[]
  selfSigned: boolean
  expired: boolean
  notYetValid: boolean
  daysToExpiry: number
  validityStatus: 'valid' | 'expiring' | 'expired'
}

type TlsInspectResultDto = TlsProbeFailureDto | TlsProbeSuccessDto

interface TlsApi {
  inspect(payload: TlsInspectRequestDto): Promise<IpcResult<TlsInspectResultDto>>
}

// ─── JOSE / JWT (#63) ────────────────────────────────────────────
//
// These channels exist so a KEYSTORE-BACKED key can sign without the renderer
// ever touching key material: main resolves the source, signs, and returns only
// the token. The `{inline}` arm is the DEFAULT and is byte-for-byte what the
// Tools → JWT Debugger already does with a pasted secret/PEM — `{source}` is one
// ADDED arm of the union, never a replacement.
//
// NO-LEAK: nothing in any result type below is (or may become) key material.

/** Pasted-by-the-user material. Stays in main; never persisted by these calls. */
interface JoseInlineKeyDto {
  /** HS* shared secret. */
  secret?: string
  /** PKCS#8 private-key PEM — signing / JWE decryption. */
  privateKeyPem?: string
  /** SPKI public-key PEM or an X.509 certificate PEM — verification / JWE encryption. */
  certPem?: string
  passphrase?: string
}

/**
 * The key a JOSE op runs with. OPAQUE in the `source` arm: a `MaterialSource`
 * carries ids/aliases/paths only (its password fields are WRITE-ONLY — they may
 * ride one payload and are never persisted or echoed back).
 */
type JoseKeyInputDto = { inline: JoseInlineKeyDto } | { source: MaterialSource }

interface JoseSignRequestDto {
  /** 'jwt' signs claims; 'jws' signs an arbitrary payload string. */
  mode: 'jwt' | 'jws'
  alg: string
  payload: Record<string, unknown> | string
  header?: Record<string, unknown>
  key: JoseKeyInputDto
}

interface JoseVerifyRequestDto {
  mode: 'jwt' | 'jws'
  token: string
  /**
   * The algorithm to verify with. Optional for `mode:'jwt'` (main falls back to
   * the token's own protected header), but REQUIRED for `mode:'jws'` whose
   * payload is not JSON claims — that fallback decodes the payload as a JWT and
   * cannot read the header otherwise. Always send it when you know it: the
   * caller's value WINS over the token's header, which is what stops the
   * classic `alg`-swap key-confusion attack.
   */
  alg?: string
  /** Restrict acceptable algorithms — refuses a token that swapped `alg`. */
  algorithms?: string[]
  key?: JoseKeyInputDto
  /** Verify against a JWKS document instead of a single key. */
  jwks?: { keys: JsonWebKey[] }
  /**
   * Verify against a JWKS served over HTTP(S). The GET runs in MAIN — the
   * renderer's CSP (`connect-src 'self'`) cannot reach an IdP at all.
   */
  jwksUri?: string
  /** OPT-IN claim checks. `exp`/`nbf` are always enforced; these are extra. */
  claims?: JoseClaimChecksDto
}

/**
 * Claim checks layered on top of the signature check. All OPT-IN: supplying no
 * `audience` means `aud` is NOT validated, which is jose's own semantics and
 * keeps the debugger from reporting failures the user never asked for.
 */
interface JoseClaimChecksDto {
  audience?: string | string[]
  issuer?: string | string[]
  subject?: string
  /** Seconds, or a duration string like '60s'. */
  clockTolerance?: string | number
  /** Rejects a token whose `iat` is older than this, e.g. '1h'. */
  maxTokenAge?: string | number
  /** Epoch MILLISECONDS to evaluate exp/nbf/iat against ("verify as of"). */
  currentDate?: number
}

interface JoseJweRequestDto {
  alg: string
  enc: string
  /** Present for `encrypt`. */
  plaintext?: string
  /** Present for `decrypt`. */
  jwe?: string
  key: JoseKeyInputDto
}

/** JWT claims for `mode:'jwt'`; the decoded payload string for `mode:'jws'`. */
interface JoseVerifyResultDto {
  payload: Record<string, unknown> | string
  header: Record<string, unknown>
}

interface JoseDecryptResultDto {
  plaintext: string
  header: Record<string, unknown>
}

/** Decoded WITHOUT verification — a debugger view, never a trust decision. */
interface JoseDecodeResultDto {
  header: Record<string, unknown>
  payload: Record<string, unknown>
}

interface JoseApi {
  /** Returns the compact JWS/JWT string — never the key it was signed with. */
  sign(payload: JoseSignRequestDto): Promise<IpcResult<string>>
  verify(payload: JoseVerifyRequestDto): Promise<IpcResult<JoseVerifyResultDto>>
  /** Returns the compact JWE string. */
  encrypt(payload: JoseJweRequestDto): Promise<IpcResult<string>>
  decrypt(payload: JoseJweRequestDto): Promise<IpcResult<JoseDecryptResultDto>>
  decode(token: string): Promise<IpcResult<JoseDecodeResultDto>>
  /**
   * GET a JWKS document from MAIN. Every private JWK member is stripped before
   * the document crosses the bridge — the URL is user-supplied and may point at
   * a misconfigured endpoint, so the guard cannot rest on the server behaving.
   */
  fetchJwks(uri: string): Promise<IpcResult<{ keys: JsonWebKey[] }>>
}

// ─── JWKS (#61) ──────────────────────────────────────────────────

interface JwksBuildRequestDto {
  /** Opaque key-material references — each contributes its PUBLIC half. */
  sources?: MaterialSource[]
  /**
   * Public JWKs the caller already holds (in practice: the keys parsed out of
   * the mock body being edited) so a second pick ADDS a rotation key instead of
   * replacing the set. Sanitized in main like everything else.
   */
  extraKeys?: JsonWebKey[]
}

interface JwksBuildResultDto {
  /** Exactly the text to store in `mock_responses.body` — public keys only. */
  body: string
  /** RFC 7638 thumbprints in document order. */
  kids: string[]
  count: number
}

interface JwksApi {
  /**
   * Build the STATIC JWKS document for a set of key sources (D1-2). Returns the
   * body text; the caller writes it into a mock response through the ordinary
   * `mock:response:create/update` channels (D1-1 — no new mock primitive).
   */
  build(payload: JwksBuildRequestDto): Promise<IpcResult<JwksBuildResultDto>>
}

// ─── WSSE ────────────────────────────────────────────────────────

interface WsseVerifyResultDto {
  valid: boolean
  reason?: string
  signedReferences: string[]
  certInfo?: {
    subject?: string
    issuer?: string
    notAfter?: string
    notBefore?: string
  }
}

interface WsseApi {
  apply(payload: { envelope: string; config: WsSecurityConfig }): Promise<IpcResult<string>>
  verify(payload: { envelope: string; certPem: string }): Promise<IpcResult<WsseVerifyResultDto>>
  decrypt(payload: {
    envelope: string
    privateKeyPem: string
    passphrase?: string
  }): Promise<IpcResult<string>>
}

// ─── SAML (#65) ──────────────────────────────────────────────────

type SamlBuildRequestDto =
  | { kind: 'authnRequest'; config: SamlAuthnRequestConfig }
  | { kind: 'assertion'; config: SamlAssertionConfig }
  | { kind: 'response'; config: SamlResponseConfig }

interface SamlSignRequestDto {
  xml: string
  algorithm: SamlSignAlgorithm
  signatureTarget?: SamlSignatureTarget
  referenceId?: string
  /**
   * `{ inline: {...} }` — pasted PEM, the DEFAULT path — or `{ source }`, an
   * OPAQUE keystore reference resolved in MAIN. The resolved PEM and private
   * key never come back across this bridge.
   */
  key: SamlKeyInput
}

interface SamlVerifyRequestDto {
  xml: string
  /** The TRUST ANCHOR — never the certificate embedded in the document. */
  key: SamlKeyInput
  options?: SamlVerifyOptions
}

interface SamlEncodeRequestDto {
  xml: string
  binding: SamlBinding
  urlEncode?: boolean
}

interface SamlDecodeRequestDto {
  value: string
  binding: SamlBinding
  maxInflatedBytes?: number
}

interface SamlApi {
  build(payload: SamlBuildRequestDto): Promise<IpcResult<SamlDocument>>
  /** Returns ONLY the signed XML — never the key it was signed with. */
  sign(payload: SamlSignRequestDto): Promise<IpcResult<{ xml: string }>>
  /**
   * A rejected document still resolves `success:true` with
   * `{ valid:false, reason, checks }` so the UI can show WHICH guarantee failed
   * (XSW, disallowed algorithm, DOCTYPE, …). Only a key-material failure gives
   * `success:false`.
   */
  verify(payload: SamlVerifyRequestDto): Promise<IpcResult<SamlVerifyResult>>
  encode(payload: SamlEncodeRequestDto): Promise<IpcResult<{ value: string }>>
  decode(payload: SamlDecodeRequestDto): Promise<IpcResult<{ xml: string }>>
}

// ─── Diagnostics ─────────────────────────────────────────────────

interface ThirdPartyLicenseEntry {
  name: string
  version: string
  license: string
  repository: string | null
  publisher: string | null
  url: string | null
}

interface ThirdPartyLicensesManifest {
  generatedAt: string
  count: number
  entries: ThirdPartyLicenseEntry[]
}

interface DiagnosticsApi {
  export(): Promise<IpcResult<{ path: string; size: number }>>
  revealLogs(): Promise<IpcResult<null>>
  thirdPartyLicenses(): Promise<IpcResult<ThirdPartyLicensesManifest>>
}

// ─── Aggregate bridge ────────────────────────────────────────────

interface ApiBridge {
  auth: AuthApi
  eula: EulaApi
  window: WindowApi
  app: AppApi
  request: RequestApi
  oauth2: OAuth2Api
  console: ConsoleApi
  workspace: WorkspaceApi
  project: ProjectApi
  projectTrust: ProjectTrustApi
  folder: FolderApi
  endpoint: EndpointApi
  endpointCase: EndpointCaseApi
  savedRequest: SavedRequestApi
  environment: EnvironmentApi
  envVariable: EnvVariableApi
  globalVariable: GlobalVariableApi
  secureStorage: SecureStorageApi
  history: HistoryApi
  savedResponse: SavedResponseApi
  settings: SettingsApi
  importExport: ImportExportApi
  soap: SoapApi
  wsse: WsseApi
  saml: SamlApi
  diagnostics: DiagnosticsApi
  ws: WsApi
  runner: RunnerApi
  scheduler: SchedulerApi
  graphql: GraphqlApi
  graphqlWs: GraphqlWsApi
  grpc: GrpcApi
  sse: SseApi
  aiChat: AiChatApi
  mcp: McpApi
  socketio: SocketIOApi
  mqtt: MqttApi
  updater: UpdaterApi
  branch: BranchApi
  git: GitApi
  save: SaveApi
  certificate: CertificateApi
  otp: OtpApi
  keystore: KeystoreApi
  tls: TlsApi
  jose: JoseApi
  jwks: JwksApi
  testSuite: TestSuiteApi
  testSuiteItem: TestSuiteItemApi
  testSuiteFolder: TestSuiteFolderApi
  tree: TreeApi
  mock: MockApi
  mockMcp: MockMcpApi
  dialog: DialogApi
  contextMenu: ContextMenuApi
}

declare global {
  interface Window {
    electron: ElectronInfo
    api: ApiBridge
  }
}
