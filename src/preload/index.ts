// v1.1.0 — mcp + socketio bridge
import { contextBridge, ipcRenderer } from 'electron'

/**
 * `window.electron` — exactly what the renderer reads (issue #294): the
 * platform and runtime versions shown in Settings → About. It used to be
 * `@electron-toolkit/preload`'s `electronAPI`, which handed the page a generic
 * `ipcRenderer` (any channel, `sendSync` included — around the narrow
 * `window.api` surface) and a getter returning the whole `process.env`. Plain
 * values copied once at load; nothing callable.
 */
const electronInfo = {
  process: {
    platform: process.platform as string,
    versions: { ...process.versions } as Record<string, string | undefined>,
  },
}

const api = {
  // ─── Auth ───────────────────────────────────────────────
  auth: {
    hasPassword: (): Promise<unknown> => ipcRenderer.invoke('auth:hasPassword'),
    launchState: (): Promise<unknown> => ipcRenderer.invoke('auth:launchState'),
    setPassword: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('auth:setPassword', payload),
    login: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('auth:login', payload),
    getSession: (token: string): Promise<unknown> => ipcRenderer.invoke('auth:getSession', token),
    logout: (token: string): Promise<unknown> => ipcRenderer.invoke('auth:logout', token),
    changePassword: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('auth:changePassword', payload),
    disablePassword: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('auth:disablePassword', payload),
    recoverPassword: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('auth:recoverPassword', payload),
    listUsers: (): Promise<unknown> => ipcRenderer.invoke('auth:listUsers'),
  },

  // ─── Window ─────────────────────────────────────────────
  window: {
    toggleMaximize: (): Promise<unknown> => ipcRenderer.invoke('window:toggleMaximize'),
  },

  // ─── App ────────────────────────────────────────────────
  app: {
    version: (): Promise<unknown> => ipcRenderer.invoke('app:version'),
    openExternal: (url: string): Promise<unknown> => ipcRenderer.invoke('app:openExternal', url),
    reportIssue: (): Promise<unknown> => ipcRenderer.invoke('app:reportIssue'),
    // Fires when the native application menu's "About Testnizer" item is
    // selected. Renderer hooks this into the in-app AboutModal so the
    // user sees our branded About instead of Electron's default panel.
    onOpenAbout: (callback: () => void): (() => void) => {
      const handler = (): void => callback()
      ipcRenderer.on('menu:openAbout', handler)
      return () => {
        ipcRenderer.removeListener('menu:openAbout', handler)
      }
    },
    /** Native File-menu commands fired on the focused window. */
    onMenuCommand: (callback: (command: string) => void): (() => void) => {
      const channels = [
        'menu:newTab',
        'menu:openImport',
        'menu:openExport',
        'menu:save',
        'menu:openSettings',
        'menu:closeTab',
      ]
      const handler = (_: unknown, channel: string): void => callback(channel)
      const handlers: Array<[string, (e: unknown) => void]> = []
      for (const ch of channels) {
        const h = (): void => callback(ch)
        ipcRenderer.on(ch, h)
        handlers.push([ch, h])
      }
      void handler
      return () => {
        for (const [ch, h] of handlers) ipcRenderer.removeListener(ch, h)
      }
    },
  },

  // ─── EULA / Privacy consent gate ────────────────────────
  eula: {
    state: (): Promise<unknown> => ipcRenderer.invoke('eula:state'),
    accept: (): Promise<unknown> => ipcRenderer.invoke('eula:accept'),
    decline: (): Promise<unknown> => ipcRenderer.invoke('eula:decline'),
    reset: (): Promise<unknown> => ipcRenderer.invoke('eula:reset'),
  },

  // ─── Native right-click menu (issue #113) ───────────────
  contextMenu: {
    show: (target: { editable: boolean; hasSelection: boolean }): Promise<unknown> =>
      ipcRenderer.invoke('contextMenu:show', target),
  },

  // ─── Dialog ─────────────────────────────────────────────
  dialog: {
    openFile: (options?: {
      title?: string
      filters?: Array<{ name: string; extensions: string[] }>
      multiSelections?: boolean
      requestBodyProjectId?: string
    }): Promise<unknown> => ipcRenderer.invoke('dialog:openFile', options ?? {}),
  },

  // ─── Request ─────────────────────────────────────────────
  request: {
    send: (options: unknown): Promise<unknown> => ipcRenderer.invoke('request:send', options),
    cancel: (requestId: string): Promise<unknown> =>
      ipcRenderer.invoke('request:cancel', requestId),
  },

  // ─── OAuth 2.0 ───────────────────────────────────────────
  oauth2: {
    getToken: (config: unknown): Promise<unknown> => ipcRenderer.invoke('oauth2:getToken', config),
  },

  // ─── Workspace ───────────────────────────────────────────
  workspace: {
    list: (): Promise<unknown> => ipcRenderer.invoke('workspace:list'),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('workspace:get', id),
    create: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('workspace:create', payload),
    update: (id: string, payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('workspace:update', id, payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('workspace:delete', id),
  },

  // ─── Project ─────────────────────────────────────────────
  projectTrust: {
    ensure: (projectId: string, options?: { hasScript?: boolean }): Promise<unknown> =>
      ipcRenderer.invoke('projectTrust:ensure', projectId, options),
    status: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('projectTrust:status', projectId),
    block: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('projectTrust:block', projectId),
  },
  project: {
    list: (workspaceId: string): Promise<unknown> =>
      ipcRenderer.invoke('project:list', workspaceId),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('project:get', id),
    create: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('project:create', payload),
    update: (id: string, payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('project:update', id, payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('project:delete', id),
    duplicate: (payload: {
      projectId: string
      workspaceId: string
      name?: string
    }): Promise<unknown> => ipcRenderer.invoke('project:duplicate', payload),
  },

  // ─── Folder ──────────────────────────────────────────────
  folder: {
    list: (projectId: string, branchId?: string | null): Promise<unknown> =>
      ipcRenderer.invoke('folder:list', projectId, branchId),
    create: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('folder:create', payload),
    update: (id: string, payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('folder:update', id, payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('folder:delete', id),
    duplicate: (id: string, name?: string): Promise<unknown> =>
      ipcRenderer.invoke('folder:duplicate', id, name),
  },

  // ─── Endpoint ────────────────────────────────────────────
  endpoint: {
    listByProject: (projectId: string, branchId?: string | null): Promise<unknown> =>
      ipcRenderer.invoke('endpoint:listByProject', projectId, branchId),
    listByFolder: (folderId: string): Promise<unknown> =>
      ipcRenderer.invoke('endpoint:listByFolder', folderId),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('endpoint:get', id),
    create: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('endpoint:create', payload),
    update: (id: string, payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('endpoint:update', id, payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('endpoint:delete', id),
  },

  // ─── Endpoint Cases ──────────────────────────────────────
  endpointCase: {
    list: (endpointId: string): Promise<unknown> =>
      ipcRenderer.invoke('endpointCase:list', endpointId),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('endpointCase:get', id),
    create: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('endpointCase:create', payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('endpointCase:delete', id),
  },

  // ─── Saved Requests ──────────────────────────────────────
  savedRequest: {
    list: (projectId: string, branchId?: string | null): Promise<unknown> =>
      ipcRenderer.invoke('savedRequest:list', projectId, branchId),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('savedRequest:get', id),
    create: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('savedRequest:create', payload),
    update: (id: string, payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('savedRequest:update', id, payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('savedRequest:delete', id),
  },

  // ─── Tree drag-drop ──────────────────────────────────────
  tree: {
    move: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('tree:move', payload),
  },

  // ─── Environment ─────────────────────────────────────────
  environment: {
    list: (workspaceId: string): Promise<unknown> =>
      ipcRenderer.invoke('environment:list', workspaceId),
    listByProject: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('environment:listByProject', projectId),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('environment:get', id),
    create: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('environment:create', payload),
    update: (id: string, payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('environment:update', id, payload),
    setActive: (workspaceId: string, environmentId: string): Promise<unknown> =>
      ipcRenderer.invoke('environment:setActive', workspaceId, environmentId),
    setActiveForProject: (projectId: string, environmentId: string | null): Promise<unknown> =>
      ipcRenderer.invoke('environment:setActiveForProject', projectId, environmentId),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('environment:delete', id),
    moveToProjectVariables: (id: string): Promise<unknown> =>
      ipcRenderer.invoke('environment:moveToProjectVariables', id),
  },

  // ─── Environment Variables ───────────────────────────────
  envVariable: {
    list: (environmentId: string): Promise<unknown> =>
      ipcRenderer.invoke('envVariable:list', environmentId),
    create: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('envVariable:create', payload),
    update: (id: string, payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('envVariable:update', id, payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('envVariable:delete', id),
  },

  // ─── Global Variables ────────────────────────────────────
  globalVariable: {
    list: (workspaceId: string): Promise<unknown> =>
      ipcRenderer.invoke('globalVariable:list', workspaceId),
    listByProject: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('globalVariable:listByProject', projectId),
    create: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('globalVariable:create', payload),
    update: (id: string, payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('globalVariable:update', id, payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('globalVariable:delete', id),
  },

  // ─── Secret storage status (issue #239) ──────────────────
  secureStorage: {
    status: (): Promise<unknown> => ipcRenderer.invoke('secureStorage:status'),
  },

  // ─── History ─────────────────────────────────────────────
  history: {
    list: (options: unknown): Promise<unknown> => ipcRenderer.invoke('history:list', options),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('history:get', id),
    add: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('history:add', payload),
    clear: (scope?: string | { workspace_id?: string; project_id?: string }): Promise<unknown> =>
      ipcRenderer.invoke('history:clear', scope),
    /** How many rows `clear(scope)` would delete — the Clear confirmation's count. */
    count: (scope?: string | { workspace_id?: string; project_id?: string }): Promise<unknown> =>
      ipcRenderer.invoke('history:count', scope),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('history:delete', id),
    prune: (limit: number, workspaceId?: string): Promise<unknown> =>
      ipcRenderer.invoke('history:prune', limit, workspaceId),
  },

  // ─── Saved responses (issue #125) ──────────────────────────
  savedResponse: {
    list: (ownerType: string, ownerId: string): Promise<unknown> =>
      ipcRenderer.invoke('savedResponse:list', ownerType, ownerId),
    listByProject: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('savedResponse:listByProject', projectId),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('savedResponse:get', id),
    create: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('savedResponse:create', payload),
    rename: (id: string, name: string): Promise<unknown> =>
      ipcRenderer.invoke('savedResponse:rename', id, name),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('savedResponse:delete', id),
  },

  // ─── Settings ────────────────────────────────────────────
  settings: {
    getAll: (): Promise<unknown> => ipcRenderer.invoke('settings:getAll'),
    get: (key: string): Promise<unknown> => ipcRenderer.invoke('settings:get', key),
    set: (key: string, value: unknown): Promise<unknown> =>
      ipcRenderer.invoke('settings:set', key, value),
    setAll: (settings: unknown): Promise<unknown> =>
      ipcRenderer.invoke('settings:setAll', settings),
    reset: (): Promise<unknown> => ipcRenderer.invoke('settings:reset'),
  },

  // ─── Import/Export ───────────────────────────────────────
  importExport: {
    fetchUrl: (url: string): Promise<unknown> => ipcRenderer.invoke('import:fetchUrl', url),
    openFile: (options?: { format?: string }): Promise<unknown> =>
      ipcRenderer.invoke('import:openFile', options ?? {}),
    importOpenApi: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:openApi', payload),
    exportOpenApi: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('export:openApi', projectId),
    saveFile: (content: string, defaultName: string): Promise<unknown> =>
      ipcRenderer.invoke('export:saveFile', content, defaultName),
    importPostman: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:postman', payload),
    importPostmanEnvironment: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:postmanEnvironment', payload),
    exportPostman: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('export:postman', projectId),
    exportPostmanV3Json: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('export:postmanV3Json', projectId),
    exportPostmanV3Folder: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('export:postmanV3Folder', projectId),
    pickPostmanFolder: (): Promise<unknown> => ipcRenderer.invoke('import:pickPostmanFolder'),
    importPostmanFolder: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:postmanFolder', payload),
    pickBruno: (request: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:bruno:pick', request),
    importBruno: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:bruno', payload),
    importHar: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('import:har', payload),
    importInsomnia: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:insomnia', payload),
    importInsomniaEnvironment: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:insomniaEnvironment', payload),
    exportInsomnia: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('export:insomnia', projectId),
    importCurl: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('import:curl', payload),
    exportCurl: (request: unknown): Promise<unknown> => ipcRenderer.invoke('export:curl', request),
    importWsdl: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('import:wsdl', payload),
    importSoapUi: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:soapui', payload),
    importRaml: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('import:raml', payload),
    importProto: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:proto', payload),
    parseWsdlForImport: (url: string): Promise<unknown> =>
      ipcRenderer.invoke('import:wsdl:parse', url),
    pickWsdlSource: (request: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:wsdl:pick', request),
    inspectWsdlRoot: (request: unknown): Promise<unknown> =>
      ipcRenderer.invoke('import:wsdl:inspect', request),
  },

  // ─── SOAP ─────────────────────────────────────────────────
  soap: {
    parseWsdl: (url: string): Promise<unknown> => ipcRenderer.invoke('wsdl:parse', url),
    parseWsdlFile: (request: unknown): Promise<unknown> =>
      ipcRenderer.invoke('wsdl:parseFile', request),
    parseWsdlLink: (request: unknown): Promise<unknown> =>
      ipcRenderer.invoke('wsdl:parseLink', request),
    execute: (options: unknown): Promise<unknown> => ipcRenderer.invoke('soap:execute', options),
    generateEnvelope: (options: unknown): Promise<unknown> =>
      ipcRenderer.invoke('soap:generateEnvelope', options),
  },

  // ─── WS-Security ──────────────────────────────────────────
  wsse: {
    apply: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('wsse:apply', payload),
    verify: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('wsse:verify', payload),
    decrypt: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('wsse:decrypt', payload),
  },

  // ─── SAML (#65) ───────────────────────────────────────────
  // Payloads carry an OPAQUE key reference at most — the resolved PEM and the
  // private key never cross back over this bridge.
  saml: {
    build: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('saml:build', payload),
    sign: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('saml:sign', payload),
    verify: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('saml:verify', payload),
    encode: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('saml:encode', payload),
    decode: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('saml:decode', payload),
  },

  // ─── Diagnostics ──────────────────────────────────────────
  diagnostics: {
    export: (): Promise<unknown> => ipcRenderer.invoke('diagnostics:export'),
    revealLogs: (): Promise<unknown> => ipcRenderer.invoke('diagnostics:reveal'),
    thirdPartyLicenses: (): Promise<unknown> =>
      ipcRenderer.invoke('diagnostics:thirdPartyLicenses'),
  },

  // ─── WebSocket ────────────────────────────────────────────
  ws: {
    connect: (options: unknown): Promise<unknown> => ipcRenderer.invoke('ws:connect', options),
    cancelConnect: (pendingId: string): Promise<unknown> =>
      ipcRenderer.invoke('ws:cancelConnect', pendingId),
    disconnect: (connectionId: string): Promise<unknown> =>
      ipcRenderer.invoke('ws:disconnect', connectionId),
    send: (
      connectionId: string,
      message: string,
      opts?: { binary?: 'base64' | 'hex' },
    ): Promise<unknown> => ipcRenderer.invoke('ws:send', connectionId, message, opts),
    onEvent: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('ws:event', handler)
      return () => {
        ipcRenderer.removeListener('ws:event', handler)
      }
    },
  },

  // ─── Collection Runner ──────────────────────────────────────
  runner: {
    execute: (options: unknown): Promise<unknown> => ipcRenderer.invoke('runner:execute', options),
    stop: (opts?: {
      mode?: 'graceful' | 'direct'
      skipTeardown?: boolean
      runTabId?: string
      projectId?: string
    }): Promise<unknown> => ipcRenderer.invoke('runner:stop', opts),
    export: (options: unknown): Promise<unknown> => ipcRenderer.invoke('runner:export', options),
    setRequestCritical: (id: string, critical: boolean): Promise<unknown> =>
      ipcRenderer.invoke('runner:setRequestCritical', id, critical),
    onProgress: (callback: (progress: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('runner:progress', handler)
      return () => {
        ipcRenderer.removeListener('runner:progress', handler)
      }
    },
    onPhase: (callback: (phase: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('runner:phase', handler)
      return () => {
        ipcRenderer.removeListener('runner:phase', handler)
      }
    },
    history: (
      arg:
        | string
        | { projectId: string; limit?: number; offset?: number; tab?: 'Functional' | 'Scheduled' },
    ): Promise<unknown> => ipcRenderer.invoke('runner:history', arg),
    historyStats: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('runner:historyStats', projectId),
    deleteHistory: (ids: string | string[]): Promise<unknown> =>
      ipcRenderer.invoke('runner:deleteHistory', ids),
    checkRunPlan: (arg: { projectId: string; plan: unknown }): Promise<unknown> =>
      ipcRenderer.invoke('runner:checkRunPlan', arg),
  },

  // ─── Scheduler ──────────────────────────────────────────────────
  scheduler: {
    create: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('scheduler:create', payload),
    update: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('scheduler:update', payload),
    list: (projectId: string): Promise<unknown> => ipcRenderer.invoke('scheduler:list', projectId),
    delete: (taskId: string): Promise<unknown> => ipcRenderer.invoke('scheduler:delete', taskId),
    toggle: (taskId: string): Promise<unknown> => ipcRenderer.invoke('scheduler:toggle', taskId),
    history: (taskId: string): Promise<unknown> => ipcRenderer.invoke('scheduler:history', taskId),
    taskEndpoints: (taskId: string): Promise<unknown> =>
      ipcRenderer.invoke('scheduler:taskEndpoints', taskId),
    runNow: (taskId: string): Promise<unknown> => ipcRenderer.invoke('scheduler:runNow', taskId),
    validateCron: (expr: string): Promise<unknown> =>
      ipcRenderer.invoke('scheduler:validateCron', expr),
    onRunCompleted: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('scheduler:runCompleted', handler)
      return () => {
        ipcRenderer.removeListener('scheduler:runCompleted', handler)
      }
    },
  },

  // ─── Test Suites ──────────────────────────────────────────────
  testSuite: {
    list: (projectId: string): Promise<unknown> => ipcRenderer.invoke('testSuite:list', projectId),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('testSuite:get', id),
    create: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('testSuite:create', payload),
    update: (id: string, payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('testSuite:update', id, payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('testSuite:delete', id),
    duplicate: (id: string, name?: string): Promise<unknown> =>
      ipcRenderer.invoke('testSuite:duplicate', id, name),
    listEndpoints: (suiteId: string): Promise<unknown> =>
      ipcRenderer.invoke('testSuite:listEndpoints', suiteId),
    importEndpoints: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('testSuite:importEndpoints', payload),
    removeEndpoint: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('testSuite:removeEndpoint', payload),
    getRunConfig: (suiteId: string): Promise<unknown> =>
      ipcRenderer.invoke('testSuite:getRunConfig', suiteId),
    saveRunConfig: (suiteId: string, runConfig: string | null): Promise<unknown> =>
      ipcRenderer.invoke('testSuite:saveRunConfig', suiteId, runConfig),
  },

  // ─── Test Suite Items (inline request snapshots) ─────────────
  testSuiteItem: {
    list: (suiteId: string): Promise<unknown> => ipcRenderer.invoke('testSuiteItem:list', suiteId),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('testSuiteItem:get', id),
    create: (input: unknown): Promise<unknown> => ipcRenderer.invoke('testSuiteItem:create', input),
    update: (id: string, patch: unknown): Promise<unknown> =>
      ipcRenderer.invoke('testSuiteItem:update', id, patch),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('testSuiteItem:delete', id),
    move: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('testSuiteItem:move', payload),
  },

  // ─── Test Suite Folders ──────────────────────────────────────
  testSuiteFolder: {
    create: (input: unknown): Promise<unknown> =>
      ipcRenderer.invoke('testSuiteFolder:create', input),
    rename: (id: string, name: string): Promise<unknown> =>
      ipcRenderer.invoke('testSuiteFolder:rename', id, name),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('testSuiteFolder:delete', id),
    move: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('testSuiteFolder:move', payload),
    getSettings: (id: string): Promise<unknown> =>
      ipcRenderer.invoke('testSuiteFolder:getSettings', id),
    updateSettings: (id: string, settings: unknown): Promise<unknown> =>
      ipcRenderer.invoke('testSuiteFolder:updateSettings', id, settings),
  },

  // ─── Certificates ───────────────────────────────────────────
  certificate: {
    list: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('certificate:list', projectId),
    add: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('certificate:add', payload),
    update: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('certificate:update', payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('certificate:delete', id),
    pickFile: (kind: 'crt' | 'key' | 'pfx' | 'ca'): Promise<unknown> =>
      ipcRenderer.invoke('certificate:pickFile', kind),
  },

  // ─── OTP authenticator vault ────────────────────────────────
  otp: {
    list: (): Promise<unknown> => ipcRenderer.invoke('otp:list'),
    add: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('otp:add', payload),
    update: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('otp:update', payload),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('otp:delete', id),
    codes: (): Promise<unknown> => ipcRenderer.invoke('otp:codes'),
    code: (id: string): Promise<unknown> => ipcRenderer.invoke('otp:code', id),
    parseUri: (uri: string): Promise<unknown> => ipcRenderer.invoke('otp:parseUri', uri),
    reveal: (id: string): Promise<unknown> => ipcRenderer.invoke('otp:reveal', id),
    uri: (id: string): Promise<unknown> => ipcRenderer.invoke('otp:uri', id),
  },

  // ─── Keystore Studio (read-only viewer + Model-B library) ───
  keystore: {
    pickFile: (): Promise<unknown> => ipcRenderer.invoke('keystore:pickFile'),
    open: (payload: {
      path?: string
      bytes?: string
      password?: string
      type?: string
      aliasEntryPasswords?: Record<string, string>
    }): Promise<unknown> => ipcRenderer.invoke('keystore:open', payload),
    createNew: (payload: { type?: string; password?: string }): Promise<unknown> =>
      ipcRenderer.invoke('keystore:createNew', payload),
    list: (sessionId: string): Promise<unknown> => ipcRenderer.invoke('keystore:list', sessionId),
    aliasDetail: (payload: { sessionId: string; alias: string }): Promise<unknown> =>
      ipcRenderer.invoke('keystore:aliasDetail', payload),
    generateKeyPair: (payload: {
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
    }): Promise<unknown> => ipcRenderer.invoke('keystore:generateKeyPair', payload),
    generateSecretKey: (payload: {
      sessionId: string
      alias: string
      keyAlgorithm?: string
      keySize?: number
      entryPassword?: string
    }): Promise<unknown> => ipcRenderer.invoke('keystore:generateSecretKey', payload),
    importPkcs12: (payload: {
      sessionId: string
      sourcePath?: string
      sourceBytes?: string
      sourcePassword?: string
      sourceAlias?: string
      alias?: string
    }): Promise<unknown> => ipcRenderer.invoke('keystore:importPkcs12', payload),
    importKeyMaterial: (payload: {
      sessionId: string
      alias: string
      privateKeyPem: string
      certificatePem: string
    }): Promise<unknown> => ipcRenderer.invoke('keystore:importKeyMaterial', payload),
    importPem: (payload: {
      sessionId: string
      alias: string
      pemContent: string
    }): Promise<unknown> => ipcRenderer.invoke('keystore:importPem', payload),
    importTrustedCert: (payload: {
      sessionId: string
      alias: string
      certificateContent: string
    }): Promise<unknown> => ipcRenderer.invoke('keystore:importTrustedCert', payload),
    renameAlias: (payload: {
      sessionId: string
      alias: string
      newAlias: string
      entryPassword?: string
    }): Promise<unknown> => ipcRenderer.invoke('keystore:renameAlias', payload),
    changeStorePassword: (payload: {
      sessionId: string
      newPassword: string
      aliasEntryPasswords?: Record<string, string>
    }): Promise<unknown> => ipcRenderer.invoke('keystore:changeStorePassword', payload),
    setEntryPassword: (payload: {
      sessionId: string
      alias: string
      entryPassword?: string
      newEntryPassword: string
    }): Promise<unknown> => ipcRenderer.invoke('keystore:setEntryPassword', payload),
    deleteEntry: (payload: { sessionId: string; alias: string }): Promise<unknown> =>
      ipcRenderer.invoke('keystore:deleteEntry', payload),
    exportCertificate: (payload: {
      sessionId: string
      alias: string
      format?: string
    }): Promise<unknown> => ipcRenderer.invoke('keystore:exportCertificate', payload),
    convert: (payload: {
      sessionId: string
      targetType: string
      newPassword: string
      entryPassword?: string
      aliasEntryPasswords?: Record<string, string>
    }): Promise<unknown> => ipcRenderer.invoke('keystore:convert', payload),
    saveAs: (payload: { sessionId: string; suggestedName?: string }): Promise<unknown> =>
      ipcRenderer.invoke('keystore:saveAs', payload),
    closeSession: (sessionId: string): Promise<unknown> =>
      ipcRenderer.invoke('keystore:closeSession', sessionId),
    librarySave: (payload: {
      sessionId: string
      name: string
      rememberPassword?: boolean
      id?: string
    }): Promise<unknown> => ipcRenderer.invoke('keystore:librarySave', payload),
    libraryList: (): Promise<unknown> => ipcRenderer.invoke('keystore:libraryList'),
    libraryOpen: (payload: { id: string; password?: string }): Promise<unknown> =>
      ipcRenderer.invoke('keystore:libraryOpen', payload),
    libraryDelete: (payload: { id: string }): Promise<unknown> =>
      ipcRenderer.invoke('keystore:libraryDelete', payload),
  },

  // ─── TLS Inspector (#64) — public-only endpoint inspection ───
  tls: {
    inspect: (payload: {
      host: string
      port?: number
      servername?: string
      alpnProtocols?: string[]
      minVersion?: string
      maxVersion?: string
      ciphers?: string
      cipherPreset?: 'modern' | 'intermediate' | 'legacy'
      timeoutMs?: number
      caCerts?: string[]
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
    }): Promise<unknown> => ipcRenderer.invoke('tls:inspect', payload),
  },

  // ─── JOSE / JWT (#63) — private-key operations run in MAIN ───
  //
  // The `{inline}` arm is the DEFAULT, unchanged path: whatever the user pasted
  // (a shared secret or a PEM) rides the payload. The `{source}` arm is ONE
  // added option carrying an OPAQUE MaterialSource (ids/aliases/paths only) —
  // main resolves it, signs with it, and returns the token. Key material never
  // travels back across this bridge in either direction.
  jose: {
    sign: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('jose:sign', payload),
    verify: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('jose:verify', payload),
    encrypt: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('jose:encrypt', payload),
    decrypt: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('jose:decrypt', payload),
    decode: (token: string): Promise<unknown> => ipcRenderer.invoke('jose:decode', token),
    // The JWKS GET runs in MAIN: index.html pins `connect-src 'self'`, so the
    // renderer cannot reach an IdP's /.well-known/jwks.json at all. What comes
    // back is stripped of every private JWK member before it crosses.
    fetchJwks: (uri: string): Promise<unknown> => ipcRenderer.invoke('jose:fetchJwks', uri),
  },

  // ─── JWKS (#61) — build the STATIC document a mock endpoint serves ───
  //
  // Main resolves the opaque MaterialSource, takes its PUBLIC half only, and
  // returns the finished body text. What comes back is publishable by
  // construction (no `d,p,q,dp,dq,qi,k`), so this bridge carries no key
  // material in either direction — only ids in, only public keys out.
  jwks: {
    build: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('jwks:build', payload),
  },

  // ─── GraphQL ────────────────────────────────────────────────
  graphql: {
    execute: (options: unknown): Promise<unknown> => ipcRenderer.invoke('graphql:execute', options),
    introspect: (url: string, headers?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('graphql:introspect', { url, headers }),
  },

  // ─── GraphQL subscriptions (WebSocket) ──────────────────────
  graphqlWs: {
    connect: (options: unknown): Promise<unknown> =>
      ipcRenderer.invoke('graphqlWs:connect', options),
    cancelConnect: (connectionId: string): Promise<unknown> =>
      ipcRenderer.invoke('graphqlWs:cancelConnect', connectionId),
    disconnect: (connectionId: string): Promise<unknown> =>
      ipcRenderer.invoke('graphqlWs:disconnect', connectionId),
    onEvent: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('graphqlWs:event', handler)
      return () => {
        ipcRenderer.removeListener('graphqlWs:event', handler)
      }
    },
  },

  // ─── gRPC ───────────────────────────────────────────────────
  grpc: {
    loadProto: (): Promise<unknown> => ipcRenderer.invoke('grpc:loadProto'),
    loadProtoFromUrl: (url: string): Promise<unknown> =>
      ipcRenderer.invoke('grpc:loadProtoFromUrl', url),
    execute: (options: unknown): Promise<unknown> => ipcRenderer.invoke('grpc:execute', options),
    serverStream: (options: unknown): Promise<unknown> =>
      ipcRenderer.invoke('grpc:serverStream', options),
    reflect: (address: string, useTls?: boolean, projectId?: string): Promise<unknown> =>
      ipcRenderer.invoke('grpc:reflect', { address, useTls, _projectId: projectId }),
    clientStream: (options: unknown): Promise<unknown> =>
      ipcRenderer.invoke('grpc:clientStream', options),
    bidiStream: (options: unknown): Promise<unknown> =>
      ipcRenderer.invoke('grpc:bidiStream', options),
    sendStreamMessage: (streamId: string, message: unknown): Promise<unknown> =>
      ipcRenderer.invoke('grpc:sendStreamMessage', streamId, message),
    endStream: (streamId: string): Promise<unknown> =>
      ipcRenderer.invoke('grpc:endStream', streamId),
    cancelStream: (streamId: string): Promise<unknown> =>
      ipcRenderer.invoke('grpc:cancelStream', streamId),
    cancelUnary: (requestId: string): Promise<unknown> =>
      ipcRenderer.invoke('grpc:cancelUnary', requestId),
    onStreamEvent: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('grpc:streamEvent', handler)
      return () => {
        ipcRenderer.removeListener('grpc:streamEvent', handler)
      }
    },
  },

  // ─── Updater ─────────────────────────────────────────────────
  updater: {
    check: (): Promise<unknown> => ipcRenderer.invoke('updater:check'),
    download: (): Promise<unknown> => ipcRenderer.invoke('updater:download'),
    install: (): Promise<unknown> => ipcRenderer.invoke('updater:install'),
    setInstallOnQuit: (enabled: boolean): Promise<unknown> =>
      ipcRenderer.invoke('updater:setInstallOnQuit', enabled),
    onEvent: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('updater:event', handler)
      return () => {
        ipcRenderer.removeListener('updater:event', handler)
      }
    },
  },

  // ─── Branch (legacy DB branches) ────────────────────────────
  branch: {
    list: (projectId: string): Promise<unknown> => ipcRenderer.invoke('branch:list', projectId),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('branch:get', id),
    create: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('branch:create', payload),
    rename: (id: string, name: string): Promise<unknown> =>
      ipcRenderer.invoke('branch:rename', id, name),
    delete: (id: string): Promise<unknown> => ipcRenderer.invoke('branch:delete', id),
    ensureDefault: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('branch:ensureDefault', projectId),
  },

  // ─── Git (real Git operations) ────────────────────────────
  git: {
    hasConfig: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('git:hasConfig', projectId),
    listBranches: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('git:listBranches', projectId),
    currentBranch: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('git:currentBranch', projectId),
    createBranch: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('git:createBranch', payload),
    switchBranch: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('git:switchBranch', payload),
    merge: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('git:merge', payload),
    push: (projectId: string, opts?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('git:push', projectId, opts),
    pull: (projectId: string): Promise<unknown> => ipcRenderer.invoke('git:pull', projectId),
    // Issue #207: local-only commit, discard and the pre-commit summary.
    changes: (projectId: string): Promise<unknown> => ipcRenderer.invoke('git:changes', projectId),
    // Issue #214: `opts.only` commits just those changes (+ what they require).
    commit: (projectId: string, message?: string, opts?: unknown): Promise<unknown> =>
      ipcRenderer.invoke('git:commit', projectId, message, opts),
    discard: (projectId: string): Promise<unknown> => ipcRenderer.invoke('git:discard', projectId),
    status: (projectId: string): Promise<unknown> => ipcRenderer.invoke('git:status', projectId),
    deleteBranch: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('git:deleteBranch', payload),
    log: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('git:log', payload),
    listCommits: (payload: {
      projectId: string
      branch?: string
      limit?: number
      skip?: number
    }): Promise<unknown> => ipcRenderer.invoke('git:listCommits', payload),
    resolveConflict: (payload: {
      projectId: string
      file: string
      side: 'ours' | 'theirs'
    }): Promise<unknown> => ipcRenderer.invoke('git:resolveConflict', payload),
    abortMerge: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('git:abortMerge', projectId),
  },

  // ─── Save ───────────────────────────────────────────────────
  save: {
    local: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('save:local', payload),
    selectFile: (): Promise<unknown> => ipcRenderer.invoke('save:selectFile'),
    importLocal: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('save:importLocal', payload),
    selectDirectory: (): Promise<unknown> => ipcRenderer.invoke('save:selectDirectory'),
    git: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('save:git', payload),
    storeGitToken: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('save:storeGitToken', payload),
    gitPush: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('save:gitPush', payload),
    gitPull: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('save:gitPull', payload),
    gitConfig: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('save:gitConfig', projectId),
    gitListFiles: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('save:gitListFiles', payload),
    gitReadFile: (filePath: string): Promise<unknown> =>
      ipcRenderer.invoke('save:gitReadFile', filePath),
    gitCleanup: (tmpDir: string): Promise<unknown> => ipcRenderer.invoke('save:gitCleanup', tmpDir),
    getGitCredentials: (): Promise<unknown> => ipcRenderer.invoke('save:getGitCredentials'),
    gitDiff: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('save:gitDiff', payload),
    history: (projectId: string): Promise<unknown> => ipcRenderer.invoke('save:history', projectId),
    exportProject: (projectId: string): Promise<unknown> =>
      ipcRenderer.invoke('save:exportProject', projectId),
    exportFolder: (folderId: string): Promise<unknown> =>
      ipcRenderer.invoke('save:exportFolder', folderId),
    exportTestSuite: (
      suiteId: string,
      format?: 'testnizer' | 'postman' | 'insomnia' | 'postman-v3' | 'postman-v3-folder',
    ): Promise<unknown> => ipcRenderer.invoke('save:exportTestSuite', suiteId, format),
    importProject: (payload: { workspaceId: string; name?: string }): Promise<unknown> =>
      ipcRenderer.invoke('save:importProject', payload),
    importProjectFromContent: (payload: {
      workspaceId: string
      content: string
      name?: string
    }): Promise<unknown> => ipcRenderer.invoke('save:importProjectFromContent', payload),
    importFolder: (payload: {
      projectId: string
      parentFolderId?: string | null
      content?: string
    }): Promise<unknown> => ipcRenderer.invoke('save:importFolder', payload),
    importTestSuite: (payload: {
      projectId: string
      content?: string
      suiteName?: string
    }): Promise<unknown> => ipcRenderer.invoke('save:importTestSuite', payload),
  },

  // ─── Console logs (Postman-style) ───────────────────────────
  console: {
    /**
     * Subscribe to streaming console log entries from main process.
     * Returns a teardown function that removes the listener.
     */
    onLog: (callback: (entry: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('console:log', handler)
      return () => {
        ipcRenderer.removeListener('console:log', handler)
      }
    },
    /**
     * Per-session "Show secrets" (issue #196): main stops masking NEW entries.
     * Held in main's memory only — never persisted.
     */
    setShowSecrets: (on: boolean): Promise<unknown> =>
      ipcRenderer.invoke('console:setShowSecrets', on),
    getShowSecrets: (): Promise<unknown> => ipcRenderer.invoke('console:getShowSecrets'),
    /** Mask a renderer-built entry (Send script logs) with main's helper. */
    maskEntry: (entry: unknown): Promise<unknown> => ipcRenderer.invoke('console:maskEntry', entry),
  },

  // ─── SSE ────────────────────────────────────────────────────
  sse: {
    connect: (options: unknown): Promise<unknown> => ipcRenderer.invoke('sse:connect', options),
    cancelConnect: (pendingId: string): Promise<unknown> =>
      ipcRenderer.invoke('sse:cancelConnect', pendingId),
    disconnect: (connectionId: string): Promise<unknown> =>
      ipcRenderer.invoke('sse:disconnect', connectionId),
    onEvent: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('sse:event', handler)
      return () => {
        ipcRenderer.removeListener('sse:event', handler)
      }
    },
  },

  // ─── AI Chat ────────────────────────────────────────────────
  aiChat: {
    send: (payload: unknown): Promise<unknown> => ipcRenderer.invoke('aichat:send', payload),
    cancel: (messageId: string): Promise<unknown> => ipcRenderer.invoke('aichat:cancel', messageId),
    /** Provider API key at rest, encrypted in main (issue #188). */
    getKey: (scope: string): Promise<unknown> => ipcRenderer.invoke('aichat:getKey', scope),
    setKey: (scope: string, key: string): Promise<unknown> =>
      ipcRenderer.invoke('aichat:setKey', scope, key),
    onChunk: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('aichat:chunk', handler)
      return () => {
        ipcRenderer.removeListener('aichat:chunk', handler)
      }
    },
    onDone: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('aichat:done', handler)
      return () => {
        ipcRenderer.removeListener('aichat:done', handler)
      }
    },
    onError: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('aichat:error', handler)
      return () => {
        ipcRenderer.removeListener('aichat:error', handler)
      }
    },
    onCancelled: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('aichat:cancelled', handler)
      return () => {
        ipcRenderer.removeListener('aichat:cancelled', handler)
      }
    },
    // Tool-call / notice parts + per-call metrics (issues #180, #198).
    onEvent: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('aichat:event', handler)
      return () => {
        ipcRenderer.removeListener('aichat:event', handler)
      }
    },
    approveTool: (messageId: string, callId: string, decision: string): Promise<unknown> =>
      ipcRenderer.invoke('aichat:approveTool', messageId, callId, decision),
    resolveStdioTrust: (messageId: string, serverId: string, decision: string): Promise<unknown> =>
      ipcRenderer.invoke('aichat:resolveStdioTrust', messageId, serverId, decision),
    listServerTools: (server: unknown, opts: unknown): Promise<unknown> =>
      ipcRenderer.invoke('aichat:listServerTools', server, opts),
    trustServerTools: (trustToken: string): Promise<unknown> =>
      ipcRenderer.invoke('aichat:trustServerTools', trustToken),
    // Conversations (issue #199) — local database only.
    conversations: {
      list: (ownerId: string): Promise<unknown> => ipcRenderer.invoke('aichat:conv:list', ownerId),
      create: (input: unknown): Promise<unknown> => ipcRenderer.invoke('aichat:conv:create', input),
      load: (id: string): Promise<unknown> => ipcRenderer.invoke('aichat:conv:load', id),
      rename: (id: string, name: string): Promise<unknown> =>
        ipcRenderer.invoke('aichat:conv:rename', id, name),
      remove: (id: string): Promise<unknown> => ipcRenderer.invoke('aichat:conv:delete', id),
      append: (id: string, turns: unknown): Promise<unknown> =>
        ipcRenderer.invoke('aichat:conv:append', id, turns),
      rehome: (fromOwnerId: string, toOwnerId: string): Promise<unknown> =>
        ipcRenderer.invoke('aichat:conv:rehome', fromOwnerId, toOwnerId),
      dropTab: (ownerId: string): Promise<unknown> =>
        ipcRenderer.invoke('aichat:conv:dropTab', ownerId),
      pruneTabs: (liveTabIds: string[]): Promise<unknown> =>
        ipcRenderer.invoke('aichat:conv:pruneTabs', liveTabIds),
    },
  },

  // ─── MCP ────────────────────────────────────────────────────
  mcp: {
    connect: (options: unknown): Promise<unknown> => ipcRenderer.invoke('mcp:connect', options),
    cancelConnect: (pendingId: string): Promise<unknown> =>
      ipcRenderer.invoke('mcp:cancelConnect', pendingId),
    disconnect: (connectionId: string): Promise<unknown> =>
      ipcRenderer.invoke('mcp:disconnect', connectionId),
    listTools: (connectionId: string): Promise<unknown> =>
      ipcRenderer.invoke('mcp:listTools', connectionId),
    // issue #163: `ctx.callId` makes the call cancellable through `cancelCall`
    callTool: (
      connectionId: string,
      toolName: string,
      args: unknown,
      ctx?: {
        workspaceId?: string
        projectId?: string
        endpointId?: string
        callId?: string
        timeoutMs?: number
      },
    ): Promise<unknown> => ipcRenderer.invoke('mcp:callTool', connectionId, toolName, args, ctx),
    // issue #152 — answer an `input_required` tools/call result (2026-07-28 MRTR)
    respondInput: (
      connectionId: string,
      toolName: string,
      args: unknown,
      requestState: string | undefined,
      inputResponses: Record<string, unknown>,
      ctx?: {
        workspaceId?: string
        projectId?: string
        endpointId?: string
        callId?: string
        timeoutMs?: number
      },
    ): Promise<unknown> =>
      ipcRenderer.invoke(
        'mcp:respondInput',
        connectionId,
        toolName,
        args,
        requestState,
        inputResponses,
        ctx,
      ),
    // issue #139 — resources / prompts + live notification / frame / close events
    listResources: (connectionId: string): Promise<unknown> =>
      ipcRenderer.invoke('mcp:listResources', connectionId),
    readResource: (
      connectionId: string,
      uri: string,
      opts?: {
        callId?: string
        workspaceId?: string
        projectId?: string
        endpointId?: string
        timeoutMs?: number
      },
    ): Promise<unknown> => ipcRenderer.invoke('mcp:readResource', connectionId, uri, opts),
    listPrompts: (connectionId: string): Promise<unknown> =>
      ipcRenderer.invoke('mcp:listPrompts', connectionId),
    getPrompt: (
      connectionId: string,
      name: string,
      args: Record<string, string>,
      opts?: {
        callId?: string
        workspaceId?: string
        projectId?: string
        endpointId?: string
        timeoutMs?: number
      },
    ): Promise<unknown> => ipcRenderer.invoke('mcp:getPrompt', connectionId, name, args, opts),
    // issue #163 — abort the running call registered under `callId`
    cancelCall: (connectionId: string, callId: string): Promise<unknown> =>
      ipcRenderer.invoke('mcp:cancelCall', connectionId, callId),
    // issue #168 — 2025-era `elicitation/create`: event + answer
    onElicitation: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mcp:elicitation', handler)
      return () => {
        ipcRenderer.removeListener('mcp:elicitation', handler)
      }
    },
    respondElicitation: (
      connectionId: string,
      elicitationId: string,
      result: unknown,
    ): Promise<unknown> =>
      ipcRenderer.invoke('mcp:respondElicitation', connectionId, elicitationId, result),
    onNotification: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mcp:notification', handler)
      return () => {
        ipcRenderer.removeListener('mcp:notification', handler)
      }
    },
    onFrame: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mcp:frame', handler)
      return () => {
        ipcRenderer.removeListener('mcp:frame', handler)
      }
    },
    onConnectionClosed: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mcp:connectionClosed', handler)
      return () => {
        ipcRenderer.removeListener('mcp:connectionClosed', handler)
      }
    },
    // issue #152 — 2026-07-28 `subscriptions/listen` stream opened / ended
    onSubscriptionState: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mcp:subscriptionState', handler)
      return () => {
        ipcRenderer.removeListener('mcp:subscriptionState', handler)
      }
    },
    // issue #141 — OAuth 2.1 debugger (tokens stay in main; only redacted step records cross)
    oauthStart: (options: unknown): Promise<unknown> =>
      ipcRenderer.invoke('mcp:oauth:start', options),
    oauthCancel: (oauthSessionId: string): Promise<unknown> =>
      ipcRenderer.invoke('mcp:oauth:cancel', oauthSessionId),
    oauthForget: (oauthSessionId: string): Promise<unknown> =>
      ipcRenderer.invoke('mcp:oauth:forget', oauthSessionId),
    // issue #295 — confirm (or refuse) sending the client secret to the advertised AS
    oauthConfirm: (oauthSessionId: string, accept: boolean): Promise<unknown> =>
      ipcRenderer.invoke('mcp:oauth:confirm', oauthSessionId, accept),
    onOauthStep: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mcp:oauth:step', handler)
      return () => {
        ipcRenderer.removeListener('mcp:oauth:step', handler)
      }
    },
    onOauthDone: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mcp:oauth:done', handler)
      return () => {
        ipcRenderer.removeListener('mcp:oauth:done', handler)
      }
    },
    // issue #142 — Security Scan (findings / report redacted in main)
    securityScan: (request: unknown): Promise<unknown> =>
      ipcRenderer.invoke('mcp:security:scan', request),
    securityCancel: (scanId: string): Promise<unknown> =>
      ipcRenderer.invoke('mcp:security:cancel', scanId),
    securityExportHtml: (report: unknown): Promise<unknown> =>
      ipcRenderer.invoke('mcp:security:exportHtml', report),
    onSecurityProgress: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mcp:security:progress', handler)
      return () => {
        ipcRenderer.removeListener('mcp:security:progress', handler)
      }
    },
    onSecurityFinding: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mcp:security:finding', handler)
      return () => {
        ipcRenderer.removeListener('mcp:security:finding', handler)
      }
    },
    onSecurityDone: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mcp:security:done', handler)
      return () => {
        ipcRenderer.removeListener('mcp:security:done', handler)
      }
    },
  },

  // ─── Socket.IO ──────────────────────────────────────────────
  socketio: {
    connect: (options: unknown): Promise<unknown> =>
      ipcRenderer.invoke('socketio:connect', options),
    cancelConnect: (pendingId: string): Promise<unknown> =>
      ipcRenderer.invoke('socketio:cancelConnect', pendingId),
    disconnect: (connectionId: string): Promise<unknown> =>
      ipcRenderer.invoke('socketio:disconnect', connectionId),
    emit: (connectionId: string, eventName: string, data: unknown): Promise<unknown> =>
      ipcRenderer.invoke('socketio:emit', connectionId, eventName, data),
    subscribe: (connectionId: string, eventName: string): Promise<unknown> =>
      ipcRenderer.invoke('socketio:subscribe', connectionId, eventName),
    unsubscribe: (connectionId: string, eventName: string): Promise<unknown> =>
      ipcRenderer.invoke('socketio:unsubscribe', connectionId, eventName),
    emitArgs: (
      connectionId: string,
      eventName: string,
      args: unknown,
      opts?: { ack?: boolean },
    ): Promise<unknown> =>
      ipcRenderer.invoke('socketio:emitArgs', connectionId, eventName, args, opts),
    setListen: (connectionId: string, cfg: unknown): Promise<unknown> =>
      ipcRenderer.invoke('socketio:setListen', connectionId, cfg),
    onEvent: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('socketio:event', handler)
      return () => {
        ipcRenderer.removeListener('socketio:event', handler)
      }
    },
    /** The server closed the connection (issue #275): `{ connectionId, reason }`. */
    onClosed: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('socketio:closed', handler)
      return () => {
        ipcRenderer.removeListener('socketio:closed', handler)
      }
    },
  },

  // ─── MQTT (issue #284) ──────────────────────────────────────
  mqtt: {
    connect: (options: unknown): Promise<unknown> => ipcRenderer.invoke('mqtt:connect', options),
    cancelConnect: (pendingId: string): Promise<unknown> =>
      ipcRenderer.invoke('mqtt:cancelConnect', pendingId),
    disconnect: (connectionId: string): Promise<unknown> =>
      ipcRenderer.invoke('mqtt:disconnect', connectionId),
    publish: (connectionId: string, message: unknown): Promise<unknown> =>
      ipcRenderer.invoke('mqtt:publish', connectionId, message),
    subscribe: (connectionId: string, subscriptions: unknown): Promise<unknown> =>
      ipcRenderer.invoke('mqtt:subscribe', connectionId, subscriptions),
    unsubscribe: (connectionId: string, topics: string[]): Promise<unknown> =>
      ipcRenderer.invoke('mqtt:unsubscribe', connectionId, topics),
    onEvent: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mqtt:event', handler)
      return () => {
        ipcRenderer.removeListener('mqtt:event', handler)
      }
    },
    /** The broker closed the connection: `{ connectionId, reason }`. */
    onClosed: (callback: (event: unknown) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, data: unknown): void => {
        callback(data)
      }
      ipcRenderer.on('mqtt:closed', handler)
      return () => {
        ipcRenderer.removeListener('mqtt:closed', handler)
      }
    },
  },

  // ─── Mock Server ────────────────────────────────────────────
  mock: {
    server: {
      list: (projectId: string): Promise<unknown> =>
        ipcRenderer.invoke('mock:server:list', projectId),
      get: (id: string): Promise<unknown> => ipcRenderer.invoke('mock:server:get', id),
      create: (input: unknown): Promise<unknown> => ipcRenderer.invoke('mock:server:create', input),
      update: (id: string, patch: unknown): Promise<unknown> =>
        ipcRenderer.invoke('mock:server:update', id, patch),
      delete: (id: string): Promise<unknown> => ipcRenderer.invoke('mock:server:delete', id),
      start: (id: string): Promise<unknown> => ipcRenderer.invoke('mock:server:start', id),
      stop: (id: string): Promise<unknown> => ipcRenderer.invoke('mock:server:stop', id),
      status: (id: string): Promise<unknown> => ipcRenderer.invoke('mock:server:status', id),
    },
    endpoint: {
      list: (serverId: string): Promise<unknown> =>
        ipcRenderer.invoke('mock:endpoint:list', serverId),
      get: (id: string): Promise<unknown> => ipcRenderer.invoke('mock:endpoint:get', id),
      create: (input: unknown): Promise<unknown> =>
        ipcRenderer.invoke('mock:endpoint:create', input),
      update: (id: string, patch: unknown): Promise<unknown> =>
        ipcRenderer.invoke('mock:endpoint:update', id, patch),
      delete: (id: string): Promise<unknown> => ipcRenderer.invoke('mock:endpoint:delete', id),
    },
    response: {
      list: (endpointId: string): Promise<unknown> =>
        ipcRenderer.invoke('mock:response:list', endpointId),
      create: (input: unknown): Promise<unknown> =>
        ipcRenderer.invoke('mock:response:create', input),
      update: (id: string, patch: unknown): Promise<unknown> =>
        ipcRenderer.invoke('mock:response:update', id, patch),
      delete: (id: string): Promise<unknown> => ipcRenderer.invoke('mock:response:delete', id),
    },
    logs: {
      get: (serverId: string): Promise<unknown> => ipcRenderer.invoke('mock:logs:get', serverId),
      clear: (serverId: string): Promise<unknown> =>
        ipcRenderer.invoke('mock:logs:clear', serverId),
    },
    importOpenApi: (serverId: string, source: string): Promise<unknown> =>
      ipcRenderer.invoke('mock:import:openapi', serverId, source),
    importPostman: (serverId: string, source: string): Promise<unknown> =>
      ipcRenderer.invoke('mock:import:postman', serverId, source),
    onLog: (callback: (entry: unknown) => void): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown): void => callback(data)
      ipcRenderer.on('mock:log', handler)
      return () => ipcRenderer.removeListener('mock:log', handler)
    },
    onStatus: (callback: (info: unknown) => void): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown): void => callback(data)
      ipcRenderer.on('mock:status', handler)
      return () => ipcRenderer.removeListener('mock:status', handler)
    },
  },

  // ─── Mock MCP Server (issue #140) ───────────────────────────
  mockMcp: {
    server: {
      list: (projectId: string): Promise<unknown> =>
        ipcRenderer.invoke('mockMcp:server:list', projectId),
      get: (id: string): Promise<unknown> => ipcRenderer.invoke('mockMcp:server:get', id),
      create: (input: unknown): Promise<unknown> =>
        ipcRenderer.invoke('mockMcp:server:create', input),
      update: (id: string, patch: unknown): Promise<unknown> =>
        ipcRenderer.invoke('mockMcp:server:update', id, patch),
      delete: (id: string): Promise<unknown> => ipcRenderer.invoke('mockMcp:server:delete', id),
      start: (id: string): Promise<unknown> => ipcRenderer.invoke('mockMcp:server:start', id),
      stop: (id: string): Promise<unknown> => ipcRenderer.invoke('mockMcp:server:stop', id),
      status: (id: string): Promise<unknown> => ipcRenderer.invoke('mockMcp:server:status', id),
      notify: (id: string, kind: string): Promise<unknown> =>
        ipcRenderer.invoke('mockMcp:server:notify', id, kind),
    },
    logs: {
      get: (serverId: string): Promise<unknown> => ipcRenderer.invoke('mockMcp:logs:get', serverId),
      clear: (serverId: string): Promise<unknown> =>
        ipcRenderer.invoke('mockMcp:logs:clear', serverId),
    },
    onLog: (callback: (entry: unknown) => void): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown): void => callback(data)
      ipcRenderer.on('mockMcp:log', handler)
      return () => ipcRenderer.removeListener('mockMcp:log', handler)
    },
    onStatus: (callback: (state: unknown) => void): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown): void => callback(data)
      ipcRenderer.on('mockMcp:status', handler)
      return () => ipcRenderer.removeListener('mockMcp:status', handler)
    },
  },
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronInfo)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-expect-error fallback for non-isolated context
  window.electron = electronInfo
  // @ts-expect-error fallback
  window.api = api
}
