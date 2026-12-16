import { ipcMain, dialog } from 'electron'
import { closeSync, openSync, readFileSync, readSync, statSync } from 'fs'
import { randomUUID } from 'crypto'
import { getDb } from '../db/database'
import { parseWsdl, type WsdlParseResult } from '../protocols/soap.engine'
import { loadProto, type GrpcServiceDescription } from '../protocols/grpc.engine'
import { ensureDefaultExtension, saveFileFiltersFor } from '../lib/save-file-filters'
import { assertNotFolder, openFileDialogOptions } from '../lib/open-dialog'
import { withProjectImportCheck } from './save.handler'
import {
  encodeFollowRedirects,
  readRequestSettings,
  readRequestSettingsJson,
  requestFollowRedirects,
} from '../../shared/request-settings'
import { normalizeAuthConfig } from '../../shared/auth-config'
import { binaryBodyPath } from '../../shared/binary-body'
import { orderSuiteFolders, orderSuiteItems } from '../../shared/suite-order'
import { orderTreeLevel, orderTreeRequests } from '../../shared/tree-order'
import { chooseGraphqlOperation } from '../../shared/graphql-row'
import {
  applyPathVariables,
  bracesToPathVariables,
  pathVariableNames,
  readPathVariables,
  type PathVariableLike,
} from '../../shared/path-variables'
import {
  buildFolderChain,
  resolveStoredRequestAuth,
  type StoredRequestRef,
} from '../lib/folder-chain'
import {
  projectAuthToAuthConfig,
  resolveEffectiveAuth,
  type AuthConfigLike,
} from '../lib/auth-inheritance'
import {
  curlToRequest,
  parseCurl,
  renderCurl,
  startsWithCurl,
  tokenizeShell,
  type CurlArg,
} from '../../shared/curl'
import { withAssertionScript, type AssertionScriptPrefix } from '../../shared/assertions-to-script'
import { readSharedProjectSettings, type StoredProjectAuth } from '../lib/project-settings'
import {
  soapTransportFromMeta,
  withSoapTransportHeaders,
  type SoapTransportMeta,
} from '../../shared/soap-transport'
import {
  exportProtocolOf,
  isCollectionExportable,
  type CollectionExportResult,
  type ExportSkippedItem,
} from '../../shared/collection-export'
import { stripProjectSharedSettings } from '../lib/local-secrets'
import { importPostman, importPostmanEnvironment } from '../import/postman'
import { absoluteFileWarnings } from '../lib/body-file-paths'
import { InputDocumentError } from '../../shared/bounded-document'
import {
  openApiProblem,
  openApiProblemMessage,
  openApiServersProblem,
} from '../../shared/openapi-detect'
import { boundedJson, dereferenceLocalRefs, newJsonBudget } from '../import/openapi-refs'
import {
  chooseWsdlRoot,
  peekWsdlSource,
  readPickedWsdl,
  rememberWsdlSource,
  requireWsdlSource,
  takeWsdlRoot,
  wsdlFailure,
  wsdlLinkOf,
  wsdlRootDetail,
  wsdlSourcePick,
  WSDL_FILE_FILTERS,
} from '../import/wsdl'
import type { WsdlLinkNote, WsdlSourceIssue } from '../../shared/wsdl-source'
import { promptLocale } from '../lib/project-script-trust'
import {
  assertImportableFile,
  importErrorText,
  MAX_IMPORT_BYTES,
  parseJsonFile,
  parseJsonOrYamlBounded,
  parseYamlBounded,
} from '../import/safe-input'
import {
  pickedFolderSummary,
  rememberPickedFolder,
  takePickedFolder,
} from '../import/postman/v3/picked-folders'
import { readV3Folder, V3InputError } from '../import/postman/v3'
import { importPickedPostman, readPostmanArchive } from '../import/postman/archive'
import { checkArchiveSize } from '../import/archive/zip'
import {
  BRUNO_FILE_FILTERS,
  BRUNO_FOLDER_DIALOG_TITLE,
  importPickedBruno,
  pickBruno,
} from '../import/bruno'
import { isZipMagic } from '../../shared/postman-detect'
import { authToPostmanParts } from '../export/postman-v3/auth'
import { exportedProjectVariables } from '../export/project-variables'
import { loadExamples } from '../export/postman-v3/rows'
import {
  buildPostmanV3ProjectExport,
  v3FolderBundle,
  v3JsonText,
  writeV3Folder,
} from '../export/postman-v3'
import type {
  PostmanAuth,
  PostmanBody,
  PostmanCollection,
  PostmanEnvironment,
  PostmanItem,
  PostmanRequest,
  PostmanResponse,
  PostmanUrl,
  PostmanVariable,
} from '../import/postman/types'
import { extractPath, genKvId } from '../import/postman/normalize'
import { importedGrpcMetadata } from '../../shared/grpc-import-meta'
import { importedSoapRowMeta } from '../../shared/soap-meta'
import {
  insomniaEnvRows,
  writeInsomniaBaseEnvironment,
  writeInsomniaSubEnvironment,
} from '../import/insomnia-environment'
import {
  convertInsomniaStrings,
  convertInsomniaText,
  noteInsomniaTemplates,
} from '../import/insomnia-templates'
import { importWarningsOf, pushImportWarning } from '../import/import-warnings'
import type { ImportWarning } from '../../shared/import-warnings'
import {
  assertionsToXApinizer,
  bodyTypeToApinizerRowType,
  protocolToApinizerTypes,
  type TestAssertionLike,
  type XApinizerExtension,
} from '../import/postman/x-apinizer'

// Re-exported for existing callers (save.handler suite import, tests).
export { importPostman, importPostmanEnvironment } from '../import/postman'
export { reconstructPostmanUrl } from '../import/postman/normalize'
export { mapPostmanBodyToUi } from '../import/postman/body'
export { mapPostmanAuthToUi } from '../import/postman/auth'
export { extractPostmanEventScripts } from '../import/postman/scripts'

interface ImportResult {
  success: boolean
  collectionId?: string
  endpointCount?: number
  folderCount?: number
  /**
   * Newly inserted endpoint IDs in insertion order. Populated by Postman /
   * Insomnia importers so callers (e.g. test suite import) can attach the
   * fresh endpoints to suites without re-querying the DB.
   */
  endpointIds?: string[]
  /** Set when the importer creates an environment row (Postman / Insomnia v4 / v5 environment exports). */
  environmentId?: string
  environmentName?: string
  suggestedEnvVars?: Record<string, string>
  warnings?: string[]
  /** The `warnings` lines the renderer words in the UI language (`src/shared/import-warnings.ts`). */
  importWarnings?: ImportWarning[]
  error?: string
  /** WSDL from the local file system (issue #339): the link every imported request stores, or null. */
  wsdlLink?: string | null
  /** Why `wsdlLink` is null. */
  wsdlLinkNote?: WsdlLinkNote
  /** The `warnings` as codes the renderer words in the UI language. */
  wsdlIssues?: WsdlSourceIssue[]
  /** A coded failure (`error` holds its English sentence). */
  errorCode?: string
  errorParams?: Record<string, string>
}

interface OpenApiPath {
  [method: string]: {
    summary?: string
    description?: string
    operationId?: string
    tags?: string[]
    parameters?: Array<{
      name: string
      in: string
      required?: boolean
      schema?: { type?: string; default?: string }
      description?: string
    }>
    requestBody?: {
      content?: Record<
        string,
        {
          schema?: Record<string, unknown>
          example?: unknown
          examples?: Record<string, { value?: unknown }>
        }
      >
    }
    responses?: Record<
      string,
      {
        description?: string
        content?: Record<string, { schema?: Record<string, unknown> }>
      }
    >
    security?: Array<Record<string, string[]>>
  }
}

/**
 * Round-trip metadata captured from an imported OpenAPI doc and stashed under
 * `request_schema.openApi`. Lets the exporter rebuild the original spec as
 * faithfully as possible. All fields are optional; older rows without this
 * namespace fall back to sensible defaults during export.
 */
interface OpenApiRoundtripMeta {
  /** First operation tag — exporter emits as `operation.tags[0]`. */
  tags?: string[]
  /** Original `operationId`. Falls back to a slug of the endpoint name. */
  operationId?: string
  /** Security scheme name(s) referenced from operation-level `security[]`. */
  securitySchemeNames?: string[]
  /**
   * Referenced schemes the request's auth cannot carry — an API key in a
   * cookie (issue #336) — by name, so the export writes them back as they were
   * instead of guessing.
   */
  keptSecuritySchemes?: Record<string, OpenApiSecurityScheme>
  /**
   * Parameter metadata keyed by `${in}:${name}`. Captures `required` and
   * `schema.type` so the exporter doesn't blanket-default every param to
   * `required:false, type:'string'`.
   */
  parameters?: Record<string, { required?: boolean; type?: string }>
  /** Original requestBody content keyed by media type — used to round-trip xml/html. */
  requestBodyContent?: Record<string, string>
  /**
   * Named `examples` keyed by media type → example name → value. OpenAPI lets a
   * requestBody carry multiple named examples; the body editor only surfaces one,
   * so we stash the full set here to round-trip them back to `examples` on export
   * instead of silently dropping all but the first (B-08).
   */
  requestBodyExamples?: Record<string, Record<string, unknown>>
}

interface OpenApiSecurityScheme {
  /** `basic` is Swagger 2.0's (`securityDefinitions`); OpenAPI 3 says `http` + `scheme`. */
  type: 'http' | 'basic' | 'apiKey' | 'oauth2' | 'openIdConnect'
  scheme?: string // for type:'http' — 'basic', 'bearer'
  bearerFormat?: string
  in?: 'header' | 'query' | 'cookie' // for type:'apiKey'
  name?: string // for type:'apiKey'
}

interface OpenApiDoc {
  openapi?: string
  swagger?: string
  info?: { title?: string; description?: string; version?: string }
  servers?: Array<{ url: string; description?: string }>
  host?: string
  basePath?: string
  schemes?: string[]
  paths?: Record<string, OpenApiPath>
  tags?: Array<{ name: string; description?: string }>
  security?: Array<Record<string, string[]>>
  components?: {
    securitySchemes?: Record<string, OpenApiSecurityScheme>
    schemas?: Record<string, JsonSchema>
  }
  // Swagger 2.0 schema definitions
  definitions?: Record<string, JsonSchema>
  // Swagger 2.0 securityDefinitions
  securityDefinitions?: Record<string, OpenApiSecurityScheme & { flow?: string }>
}

type JsonSchema = Record<string, unknown>

/** Enough for any starter body a person reads. */
const SAMPLE_NODE_LIMIT = 2000

/**
 * Produces a sample JSON value from a JSON Schema definition.
 * Used as a fallback when an OpenAPI spec has no inline `example`/`examples`.
 * Keeps generated payloads human-readable instead of dumping raw schema JSON.
 */
function generateJsonExample(
  schema: JsonSchema,
  schemas?: Record<string, JsonSchema> | null,
  _visited: Set<string> = new Set(),
  walk: { path: Set<object>; left: number } = { path: new Set(), left: SAMPLE_NODE_LIMIT },
): unknown {
  if (!schema || typeof schema !== 'object') return null
  // Resolved refs leave no names to remember: a self-referencing schema is a cycle
  // and a shared one multiplies, so the walk watches the objects themselves.
  if (walk.path.has(schema) || walk.left <= 0) return null
  walk.left -= 1
  walk.path.add(schema)
  try {
    return sampleOfSchema(schema, schemas, _visited, walk)
  } finally {
    walk.path.delete(schema)
  }
}

function sampleOfSchema(
  schema: JsonSchema,
  schemas: Record<string, JsonSchema> | null | undefined,
  _visited: Set<string>,
  walk: { path: Set<object>; left: number },
): unknown {
  // $ref resolution
  const ref = schema['$ref'] as string | undefined
  if (ref) {
    const name = ref.replace('#/components/schemas/', '').replace('#/definitions/', '')
    if (_visited.has(name)) return {}
    const resolved = schemas?.[name] as JsonSchema | undefined
    if (resolved) {
      const next = new Set(_visited)
      next.add(name)
      return generateJsonExample(resolved, schemas, next, walk)
    }
    return {}
  }

  // allOf / oneOf / anyOf → use first sub-schema
  for (const key of ['allOf', 'oneOf', 'anyOf'] as const) {
    const arr = schema[key]
    if (Array.isArray(arr) && arr.length > 0) {
      return generateJsonExample(arr[0] as JsonSchema, schemas, _visited, walk)
    }
  }

  // enum
  const enumVals = schema['enum']
  if (Array.isArray(enumVals) && enumVals.length > 0) return enumVals[0]

  const type = schema['type'] as string | string[] | undefined
  const resolvedType = Array.isArray(type) ? type[0] : type

  if (resolvedType === 'object' || schema['properties']) {
    const props = schema['properties'] as Record<string, JsonSchema> | undefined
    if (!props) return {}
    const out: Record<string, unknown> = {}
    for (const [key, propSchema] of Object.entries(props)) {
      out[key] = generateJsonExample(propSchema, schemas, _visited, walk)
    }
    return out
  }

  if (resolvedType === 'array') {
    const items = schema['items'] as JsonSchema | undefined
    if (items) return [generateJsonExample(items, schemas, _visited, walk)]
    return []
  }

  if (resolvedType === 'string') {
    const format = schema['format'] as string | undefined
    if (format === 'date-time') return new Date().toISOString()
    if (format === 'date') return new Date().toISOString().slice(0, 10)
    if (format === 'uuid') return '00000000-0000-0000-0000-000000000000'
    if (format === 'email') return 'user@example.com'
    if (format === 'uri') return 'https://example.com'
    return ''
  }

  if (resolvedType === 'integer' || resolvedType === 'number') return 0
  if (resolvedType === 'boolean') return false
  if (resolvedType === 'null') return null

  return null
}

/** The WSDL folder dialog's title, in the UI language (issue #339). */
const WSDL_FOLDER_DIALOG_TITLE = {
  en: 'Import WSDL folder',
  tr: 'WSDL klasörünü içe aktar',
} as const

export function registerImportExportHandlers(): void {
  // Fetch content from a URL (for importing from URL)
  ipcMain.handle('import:fetchUrl', async (_event, url: string) => {
    try {
      const axios = (await import('axios')).default
      const response = await axios.get(url, {
        timeout: 30000,
        responseType: 'text',
        maxContentLength: MAX_IMPORT_BYTES,
        maxBodyLength: MAX_IMPORT_BYTES,
      })
      return { success: true, data: response.data }
    } catch (e) {
      const message = (e as Error).message
      return {
        success: false,
        error: /maxContentLength/.test(message)
          ? `The file at this URL is larger than ${MAX_IMPORT_BYTES / (1024 * 1024)} MB, too large to import.`
          : message,
      }
    }
  })

  // `format` is the Import modal card. A .zip (decided by its bytes, not its
  // name) is read only for the Postman / Apinizer cards, in main and in
  // memory (issue #276 follow-up): the renderer gets a one-time handle and a
  // summary — the same shape as a picked v3 folder — never the bytes.
  ipcMain.handle('import:openFile', async (_event, options?: { format?: string }) => {
    try {
      const postman = options?.format === 'postman' || options?.format === 'apinizer'
      const result = await dialog.showOpenDialog(
        openFileDialogOptions({
          properties: ['openFile'],
          filters: [
            // `raml` was missing here even though the importer handles RAML
            // — the OS file dialog greyed out .raml files and forced users
            // to fall back to the URL-import path (v1.4.4 §6.1).
            {
              name: 'API Specs',
              extensions: [
                'json',
                'yaml',
                'yml',
                'raml',
                'wsdl',
                'xml',
                'proto',
                ...(postman ? ['zip'] : []),
              ],
            },
            { name: 'All Files', extensions: ['*'] },
          ],
        }),
      )
      if (result.canceled || result.filePaths.length === 0) {
        return { success: true, data: null }
      }
      const filePath = result.filePaths[0]
      assertNotFolder(filePath)
      // Before anything opens it: opening a FIFO blocks until a writer comes.
      assertImportableFile(filePath, Number.POSITIVE_INFINITY)
      // The first bytes decide; a zip's size is checked before it is read.
      const head = Buffer.alloc(4)
      const fd = openSync(filePath, 'r')
      try {
        readSync(fd, head, 0, 4, 0)
      } finally {
        closeSync(fd)
      }
      if (isZipMagic(head)) {
        if (!postman) {
          return {
            success: false,
            error:
              'This file is a .zip archive. Only the Postman import reads .zip files; pick the file inside the archive instead.',
          }
        }
        let content: Awaited<ReturnType<typeof readPostmanArchive>>
        try {
          checkArchiveSize(statSync(filePath).size)
          content = await readPostmanArchive(readFileSync(filePath))
        } catch (e) {
          if (e instanceof V3InputError) return { success: false, error: e.message }
          throw e
        }
        const handle = rememberPickedFolder(filePath, content)
        return {
          success: true,
          data: {
            filePath,
            content: '',
            archive: { handle, ...pickedFolderSummary(filePath, content, 'zip') },
          },
        }
      }
      assertImportableFile(filePath)
      return { success: true, data: { filePath, content: readFileSync(filePath, 'utf-8') } }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle(
    'import:openApi',
    async (
      _event,
      payload: {
        projectId: string
        content: string
        format: string
        folderId?: string | null
        sourceUrl?: string
      },
    ) => {
      try {
        const result = await withProjectImportCheck(payload.projectId, () =>
          importOpenApi(
            payload.projectId,
            payload.content,
            payload.folderId ?? null,
            payload.sourceUrl,
          ),
        )
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  // `data` stays the file text (callers JSON.parse it); `skipped` lists the
  // items the format could not carry (issue #197) so the UI can name them.
  ipcMain.handle('export:openApi', async (_event, projectId: string) => {
    try {
      const { content, skipped, notes } = buildOpenApiProjectExport(projectId)
      return { success: true, data: content, skipped, notes }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('export:saveFile', async (_event, content: string, defaultName: string) => {
    try {
      // Filters follow the suggested name — a fixed JSON-first list made the
      // macOS dialog rewrite `report.html` to `report.json` (issue #142).
      const result = await dialog.showSaveDialog({
        defaultPath: defaultName,
        filters: saveFileFiltersFor(defaultName),
      })
      if (result.canceled || !result.filePath) {
        return { success: true, data: null }
      }
      const filePath = ensureDefaultExtension(result.filePath, defaultName)
      const { writeFileSync } = await import('fs')
      writeFileSync(filePath, content, 'utf-8')
      return { success: true, data: filePath }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── Postman Import ─────────────────────────────────────────
  ipcMain.handle(
    'import:postman',
    async (
      _event,
      payload: {
        projectId: string
        content: string
        folderId?: string | null
      },
    ) => {
      try {
        const result = await withProjectImportCheck(payload.projectId, () =>
          importPostman(payload.projectId, payload.content, payload.folderId ?? null, {
            apisTree: true,
          }),
        )
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  // ─── Postman v3 folder import (issue #276 part 2) ───────────
  // The renderer never hands main a path: main shows the folder dialog, reads
  // and checks the folder now (errors show in the modal before the user picks
  // a destination) and returns an opaque one-time handle; `import:postmanFolder`
  // accepts only that handle and imports what was read.
  ipcMain.handle('import:pickPostmanFolder', async () => {
    try {
      const result = await dialog.showOpenDialog({
        title: 'Import Postman v3 folder',
        properties: ['openDirectory'],
      })
      if (result.canceled || result.filePaths.length === 0) return { success: true, data: null }
      const folderPath = result.filePaths[0]
      let content: ReturnType<typeof readV3Folder>
      try {
        content = readV3Folder(folderPath)
      } catch (e) {
        if (e instanceof V3InputError) return { success: false, error: e.message }
        throw e
      }
      const handle = rememberPickedFolder(folderPath, content)
      return { success: true, data: { handle, ...pickedFolderSummary(folderPath, content) } }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle(
    'import:postmanFolder',
    async (_event, payload: { projectId: string; handle: string; folderId?: string | null }) => {
      try {
        const picked = takePickedFolder(payload.handle)
        if (!picked) {
          return {
            success: true,
            data: { success: false, error: 'The picked folder expired; pick it again.' },
          }
        }
        // A picked v3 folder, or a .zip prepared by `import:openFile`.
        const result = await withProjectImportCheck(payload.projectId, () =>
          importPickedPostman(payload.projectId, picked.content, payload.folderId ?? null, {
            apisTree: true,
          }),
        )
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  // ─── Bruno collection (issue #355) ───────────────────────────
  // Same shape as the local WSDL import: main shows the dialog (a folder, or a
  // .zip / Bruno JSON / OpenCollection YAML file), reads and parses the whole
  // collection NOW (errors show before the destination step) and returns a
  // one-time handle + summary; `import:bruno` takes only the handle.
  ipcMain.handle('import:bruno:pick', async (_event, request?: { kind?: 'file' | 'folder' }) => {
    try {
      const kind = request?.kind === 'folder' ? 'folder' : 'file'
      const result = await dialog.showOpenDialog(
        kind === 'folder'
          ? {
              title: BRUNO_FOLDER_DIALOG_TITLE[await promptLocale()],
              properties: ['openDirectory'],
            }
          : openFileDialogOptions({ properties: ['openFile'], filters: BRUNO_FILE_FILTERS }),
      )
      if (result.canceled || result.filePaths.length === 0) return { success: true, data: null }
      return { success: true, data: await pickBruno(result.filePaths[0], kind) }
    } catch (e) {
      return { success: false, error: importErrorText(e) }
    }
  })

  ipcMain.handle(
    'import:bruno',
    async (_event, payload: { projectId: string; handle: string; folderId?: string | null }) => {
      try {
        const result = await withProjectImportCheck(payload.projectId, () =>
          importPickedBruno(payload.projectId, payload.handle, payload.folderId ?? null),
        )
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  // ─── Postman Export ─────────────────────────────────────────
  ipcMain.handle('export:postman', async (_event, projectId: string) => {
    try {
      const { content, skipped, notes } = buildPostmanProjectExport(projectId)
      return { success: true, data: content, skipped, notes }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── Postman v3 Export (issue #277) ─────────────────────────
  // JSON: the monolith the public v3 JSON Schema validates; the renderer saves
  // it like the other collection formats. Folder: main asks where to create
  // the Native Git folder and writes it (never overwrites — see folder-writer).
  ipcMain.handle('export:postmanV3Json', async (_event, projectId: string) => {
    try {
      const r = buildPostmanV3ProjectExport(projectId)
      return { success: true, data: v3JsonText(r), skipped: r.skipped, notes: r.notes }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('export:postmanV3Folder', async (_event, projectId: string) => {
    try {
      const r = buildPostmanV3ProjectExport(projectId)
      const picked = await dialog.showOpenDialog({
        title: 'Choose where to create the Postman v3 folder',
        properties: ['openDirectory', 'createDirectory'],
      })
      if (picked.canceled || picked.filePaths.length === 0) return { success: true, data: null }
      const written = writeV3Folder(picked.filePaths[0], v3FolderBundle(r))
      return { success: true, data: written, skipped: r.skipped, notes: r.notes }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── HAR Import ───────────────────────────────────────────
  ipcMain.handle(
    'import:har',
    async (
      _event,
      payload: {
        projectId: string
        content: string
        folderId?: string | null
      },
    ) => {
      try {
        const result = await withProjectImportCheck(payload.projectId, () =>
          importHar(payload.projectId, payload.content, payload.folderId ?? null),
        )
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  // ─── Environment-only imports (called by EnvironmentModal, not by the
  // APIs Import flow). Keeping these on dedicated channels lets us reject
  // env files coming through the APIs flow without breaking env imports
  // from the Environments modal.
  ipcMain.handle(
    'import:postmanEnvironment',
    async (_event, payload: { projectId: string; content: string }) => {
      try {
        const parsed = parseJsonFile(payload.content, 'Postman environment export')
        // Environment AND globals exports (issue #276): globals become the
        // "Globals" project environment.
        const scope = isRecord(parsed) ? parsed['_postman_variable_scope'] : undefined
        if (scope !== 'environment' && scope !== 'globals') {
          return {
            success: false,
            error: 'Not a Postman environment export (`_postman_variable_scope` missing).',
          }
        }
        const result = await importPostmanEnvironment(
          payload.projectId,
          parsed as unknown as PostmanEnvironment,
        )
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  ipcMain.handle(
    'import:insomniaEnvironment',
    async (_event, payload: { projectId: string; content: string }) => {
      try {
        const doc = parseJsonOrYamlBounded(payload.content, 'Insomnia environment')
        if (!isInsomniaV5Environment(doc)) {
          return {
            success: false,
            error:
              'Not an Insomnia environment export (expected `type: environment.insomnia.rest/5.0`).',
          }
        }
        const result = getDb().transaction(() =>
          importInsomniaV5Environment(payload.projectId, doc, []),
        )()
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  // ─── Insomnia Import ────────────────────────────────────────
  ipcMain.handle(
    'import:insomnia',
    async (
      _event,
      payload: {
        projectId: string
        content: string
        folderId?: string | null
      },
    ) => {
      try {
        const result = await withProjectImportCheck(payload.projectId, () =>
          importInsomnia(payload.projectId, payload.content, payload.folderId ?? null),
        )
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  // ─── Insomnia Export ────────────────────────────────────────
  ipcMain.handle('export:insomnia', async (_event, projectId: string) => {
    try {
      const { content, skipped, notes } = buildInsomniaProjectExport(projectId)
      return { success: true, data: content, skipped, notes }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── cURL Import ──────────────────────────────────────────
  ipcMain.handle(
    'import:curl',
    async (
      _event,
      payload: {
        projectId: string
        curlCommand: string
        folderId?: string | null
      },
    ) => {
      try {
        const result = await withProjectImportCheck(payload.projectId, () =>
          importCurl(payload.projectId, payload.curlCommand, payload.folderId ?? null),
        )
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  // ─── cURL Export ──────────────────────────────────────────
  ipcMain.handle('export:curl', async (_event, request: CurlExportRequest) => {
    try {
      const curl = exportAsCurl(await withEffectiveCurlAuth(request))
      return { success: true, data: curl }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── WSDL Parse for Import (returns parsed services) ─────
  // ─── Proto / gRPC collection import ─────────────────────
  ipcMain.handle(
    'import:proto',
    async (
      _event,
      payload: {
        projectId: string
        protoPath: string
        folderId?: string | null
        serverAddress?: string
      },
    ) => {
      try {
        const result = await withProjectImportCheck(payload.projectId, () => importProto(payload))
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  ipcMain.handle('import:wsdl:parse', async (_event, url: string) => {
    try {
      const result = await parseWsdl(url)
      return { success: true, data: result }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── WSDL from the local file system (issue #339) ────────
  // Main shows the dialog, reads the file / folder / .zip, resolves the
  // references inside it and parses every root WSDL NOW (errors show before
  // the destination step). The renderer gets a one-time handle + summary,
  // never a path nor the content; `import:wsdl:inspect` previews one root,
  // `import:wsdl` (and the SOAP editor's `wsdl:parseFile`) takes the handle.
  ipcMain.handle('import:wsdl:pick', async (_event, request?: { kind?: 'file' | 'folder' }) => {
    try {
      const kind = request?.kind === 'folder' ? 'folder' : 'file'
      const result = await dialog.showOpenDialog(
        kind === 'folder'
          ? {
              // In the UI language, like the native prompts (`ui.locale`).
              title: WSDL_FOLDER_DIALOG_TITLE[await promptLocale()],
              properties: ['openDirectory'],
            }
          : openFileDialogOptions({ properties: ['openFile'], filters: WSDL_FILE_FILTERS }),
      )
      if (result.canceled || result.filePaths.length === 0) return { success: true, data: null }
      const source = await readPickedWsdl(result.filePaths[0], kind)
      return { success: true, data: wsdlSourcePick(rememberWsdlSource(source), source) }
    } catch (e) {
      return { success: false, ...wsdlFailure(e) }
    }
  })

  ipcMain.handle(
    'import:wsdl:inspect',
    async (_event, request: { handle?: string; rootId?: string; projectId?: string }) => {
      try {
        const source = requireWsdlSource(peekWsdlSource(request?.handle))
        const root = chooseWsdlRoot(source, request?.rootId)
        return { success: true, data: await wsdlRootDetail(source, root, request?.projectId) }
      } catch (e) {
        return { success: false, ...wsdlFailure(e) }
      }
    },
  )

  // ─── WSDL Import (create folder + endpoints) ─────────────
  // `handle` + `rootId`: a local source picked through `import:wsdl:pick`
  // (the handle is consumed). Otherwise the URL flow, unchanged. A WSDL's
  // text never comes from the renderer any more (issue #339).
  ipcMain.handle(
    'import:wsdl',
    async (
      _event,
      payload: {
        projectId: string
        targetFolderId?: string | null
        createNewFolder?: boolean
        newFolderName?: string
        wsdlUrl?: string
        parsedWsdl?: WsdlParseResult
        handle?: string
        rootId?: string
      },
    ) => {
      try {
        const result = await withProjectImportCheck(payload.projectId, () => importWsdl(payload))
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  // ─── SoapUI / ReadyAPI Project Import ───────────────────
  ipcMain.handle(
    'import:soapui',
    async (
      _event,
      payload: {
        projectId: string
        content: string
        folderId?: string | null
      },
    ) => {
      try {
        const result = await withProjectImportCheck(payload.projectId, () => importSoapUi(payload))
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )

  // ─── RAML 1.0 Import ────────────────────────────────────
  ipcMain.handle(
    'import:raml',
    async (
      _event,
      payload: {
        projectId: string
        content: string
        folderId?: string | null
      },
    ) => {
      try {
        const result = await withProjectImportCheck(payload.projectId, () =>
          importRaml(payload.projectId, payload.content, payload.folderId ?? null),
        )
        return { success: true, data: result }
      } catch (e) {
        return { success: false, error: importErrorText(e) }
      }
    },
  )
}

/**
 * Map OpenAPI / Swagger security requirements to the app's AuthConfig shape.
 * Picks the FIRST scheme listed (OpenAPI's `security[]` is an OR-list, so
 * any one works; user can switch later in the UI).
 *
 * A scheme the API Key auth cannot send (a key in a cookie) imports as no auth
 * and is put in `notCarried` (scheme name → cookie name) — one report line per
 * scheme.
 */
function mapOpenApiSecurityToAuth(
  securityRef: Array<Record<string, string[]>> | undefined,
  schemes: Record<string, OpenApiSecurityScheme> | undefined,
  notCarried: Map<string, string>,
): Record<string, unknown> {
  if (!Array.isArray(securityRef) || !isRecord(schemes)) {
    return { type: 'none' }
  }
  // securityRef[0] is the first OR-alternative — keys are scheme names.
  const firstAlt: unknown = securityRef[0]
  if (!isRecord(firstAlt)) return { type: 'none' }
  const schemeName = Object.keys(firstAlt)[0]
  if (!schemeName) return { type: 'none' }
  const scheme = schemes[schemeName]
  if (!isRecord(scheme)) return { type: 'none' }

  if (scheme.type === 'http') {
    if (scheme.scheme === 'bearer') {
      return { type: 'bearer', bearer: { token: '' } }
    }
    if (scheme.scheme === 'basic') {
      return { type: 'basic', basic: { username: '', password: '' } }
    }
  }
  if (scheme.type === 'basic') {
    return { type: 'basic', basic: { username: '', password: '' } }
  }
  if (scheme.type === 'apiKey') {
    if (scheme.in === 'cookie') {
      notCarried.set(schemeName, textOf(scheme.name))
      return { type: 'none' }
    }
    // The app's type is 'api-key' (`AuthType`); 1.6.0 wrote 'apiKey' here,
    // which no reader knew, so the key was lost (issue #336).
    return {
      type: 'api-key',
      apiKey: {
        key: textOf(scheme.name),
        value: '',
        in: scheme.in === 'query' ? 'query' : 'header',
      },
    }
  }
  if (scheme.type === 'oauth2') {
    return { type: 'oauth2', oauth2: { token: '' } }
  }
  return { type: 'none' }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/** `scheme` when it is an API key sent in a cookie (no app auth carries it), else undefined. */
function cookieApiKeyScheme(scheme: unknown): OpenApiSecurityScheme | undefined {
  if (!isRecord(scheme) || scheme.type !== 'apiKey' || scheme.in !== 'cookie') return undefined
  return { type: 'apiKey', in: 'cookie', name: textOf(scheme.name) }
}

/** A value from a file, when it has to be text. */
const textOf = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback)

const isText = (v: unknown): v is string => typeof v === 'string'

type OpenApiParameter = {
  name: string
  in: string
  required?: boolean
  schema?: { type?: string; default?: unknown; example?: unknown }
  description?: string
  example?: unknown
  default?: unknown
}

/** A path item's parameters, then the operation's: on the same `in` + `name` the operation wins. */
function openApiParameters(
  pathLevel: unknown,
  operationLevel: unknown,
  where: string,
  warnings: string[],
): OpenApiParameter[] {
  const byKey = new Map<string, OpenApiParameter>()
  for (const list of [pathLevel, operationLevel]) {
    if (!Array.isArray(list)) continue
    for (const p of list) {
      if (isRecord(p) && isText(p.name) && isText(p.in)) {
        byKey.set(`${p.in}:${p.name}`, p as unknown as OpenApiParameter)
      } else if (isRecord(p) && isText(p.$ref)) {
        warnings.push(`${where}: the parameter reference "${p.$ref}" was not followed.`)
      } else {
        warnings.push(`${where}: skipped a parameter with no name.`)
      }
    }
  }
  return [...byKey.values()]
}

/** A default of any JSON type as editor text: the Params table reads strings only. */
function defaultText(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw === 'string') return raw
  return typeof raw === 'object' ? JSON.stringify(raw) : String(raw)
}

function openApiBaseUrl(
  doc: OpenApiDoc,
  sourceUrl: string | undefined,
  warnings: string[],
): string {
  const serversProblem = openApiServersProblem(doc)
  if (serversProblem) {
    warnings.push(serversProblem)
    return ''
  }
  if (Array.isArray(doc.servers) && doc.servers.length > 0) {
    const serverUrl = doc.servers[0].url
    if (serverUrl.startsWith('http://') || serverUrl.startsWith('https://')) return serverUrl
    // Relative server URL — resolve from source URL if available
    if (!sourceUrl) return serverUrl
    try {
      const parsed = new URL(sourceUrl)
      return `${parsed.protocol}//${parsed.host}${serverUrl}`
    } catch {
      return serverUrl
    }
  }
  if (isText(doc.host)) {
    const scheme = Array.isArray(doc.schemes) && isText(doc.schemes[0]) ? doc.schemes[0] : 'https'
    return `${scheme}://${doc.host}${textOf(doc.basePath)}`
  }
  return ''
}

async function importOpenApi(
  projectId: string,
  content: string,
  parentFolderId: string | null = null,
  sourceUrl?: string,
): Promise<ImportResult> {
  const warnings: string[] = []
  // Security schemes the app's auth cannot carry (scheme → cookie name), one
  // report line each (issue #336).
  const authNotCarried = new Map<string, string>()
  let parsed: unknown
  try {
    parsed = parseJsonOrYamlBounded(content, 'OpenAPI document')
  } catch (e) {
    return {
      success: false,
      error: e instanceof InputDocumentError ? e.message : 'Failed to parse file as JSON or YAML',
    }
  }

  const problem = openApiProblem(parsed)
  if (problem) return { success: false, error: openApiProblemMessage(problem) }

  // Every async step is above this line: the rows below go in one transaction.
  const doc = await dereferenceLocalRefs(parsed as OpenApiDoc, warnings)
  const budget = newJsonBudget()
  const jsonOf = (value: unknown, indent?: number): string => boundedJson(value, budget, indent)

  const db = getDb()
  const now = Date.now()
  let endpointCount = 0
  let folderCount = 0
  const suggestedEnvVars: Record<string, string> = {}

  const baseUrl = openApiBaseUrl(doc, sourceUrl, warnings)
  if (baseUrl) {
    suggestedEnvVars['baseUrl'] = baseUrl
  }

  const insertFolder = db.prepare(
    `INSERT INTO folders (id, project_id, parent_id, name, sort_order) VALUES (?, ?, ?, ?, ?)`,
  )
  const httpMethods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']

  db.transaction(() => {
    // Create folders from tags
    const tagFolderMap = new Map<string, string>()
    const folderForTag = (tagName: string): string => {
      const existing = tagFolderMap.get(tagName)
      if (existing) return existing
      const folderId = randomUUID()
      insertFolder.run(folderId, projectId, parentFolderId, tagName, folderCount)
      tagFolderMap.set(tagName, folderId)
      folderCount++
      return folderId
    }
    for (const tag of Array.isArray(doc.tags) ? doc.tags : []) {
      if (isRecord(tag) && isText(tag.name)) folderForTag(tag.name)
      else warnings.push('Skipped a tag with no name.')
    }

    // Import paths
    for (const [path, pathItem] of Object.entries(doc.paths ?? {})) {
      if (!isRecord(pathItem)) {
        warnings.push(`Skipped "${path}": it is not a path definition.`)
        continue
      }
      for (const method of httpMethods) {
        const rawOperation: unknown = pathItem[method]
        if (rawOperation === undefined || rawOperation === null) continue
        const where = `${method.toUpperCase()} ${path}`
        if (!isRecord(rawOperation)) {
          warnings.push(`Skipped ${where}: it is not an operation.`)
          continue
        }
        const operation = rawOperation as OpenApiPath[string]
        const unreadable = (
          [
            ['requestBody', isRecord],
            ['responses', isRecord],
            ['tags', Array.isArray],
            ['security', Array.isArray],
          ] as const
        )
          .filter(([key, fits]) => rawOperation[key] != null && !fits(rawOperation[key]))
          .map(([key]) => key)
        if (unreadable.length > 0) {
          warnings.push(
            `${where}: ignored ${unreadable.join(', ')}, in a form that cannot be read.`,
          )
        }

        const endpointId = randomUUID()
        const name = textOf(operation.summary) || textOf(operation.operationId) || where
        const operationTags = Array.isArray(operation.tags) ? operation.tags.filter(isText) : []

        // Determine folder
        const folderId = operationTags[0] ? folderForTag(operationTags[0]) : parentFolderId

        // Build full URL
        const template = bracesToPathVariables(path, warnings)
        const fullUrl = baseUrl ? `${baseUrl.replace(/\/$/, '')}${template}` : template

        // Convert OpenAPI parameters to app format
        const params: Array<{
          id: string
          key: string
          value: string
          description: string
          enabled: boolean
        }> = []
        const headers: Array<{
          id: string
          key: string
          value: string
          description: string
          enabled: boolean
        }> = []

        // Swagger 2.0: body parameters live inside `parameters[]` with
        // `in: 'body'` or `in: 'formData'`. We collect them here so they
        // can populate the body editor as a usable starter payload (a
        // JSON-schema dump or, for form-data, the form fields).
        let swagger2BodyParam:
          | { name: string; schema?: Record<string, unknown>; description?: string }
          | undefined
        const swagger2FormParams: Array<{ name: string; type?: string; description?: string }> = []

        const parameters = openApiParameters(
          pathItem.parameters,
          operation.parameters,
          where,
          warnings,
        )
        for (const param of parameters) {
          // Coerced to string: the KeyValuePair `value` field is rendered through
          // string-only APIs, so a raw `1` from `schema.default: 1` crashed the
          // request editor on tab open → white screen for the rest of the session
          // (v1.4.3 user-reported OpenAPI 3 import crash).
          const item = {
            id: randomUUID(),
            key: param.name,
            value: defaultText(param.schema?.default),
            description: textOf(param.description),
            enabled: true,
          }
          if (param.in === 'query') params.push(item)
          else if (param.in === 'header') headers.push(item)
          else if (param.in === 'body') {
            swagger2BodyParam = {
              name: param.name,
              schema: param.schema as Record<string, unknown> | undefined,
              description: param.description,
            }
          } else if (param.in === 'formData') {
            swagger2FormParams.push({
              name: param.name,
              type: (param as { type?: string }).type,
              description: param.description,
            })
          }
        }

        // The URL's `:name` segments, with the values the spec gives them.
        const pathVariables = pathVariableNames(fullUrl).map((key) => {
          const param = parameters.find((p) => p.in === 'path' && p.name === key)
          return {
            id: randomUUID(),
            key,
            value: defaultText(
              param?.schema?.default ?? param?.schema?.example ?? param?.default ?? param?.example,
            ),
            description: textOf(param?.description),
          }
        })

        // Convert request body — prefer the operation's `example` /
        // first `examples.*.value` over a JSON-schema dump (which is far
        // less useful as a starter request body).
        const schemasByName = () => ({ ...doc.definitions, ...doc.components?.schemas })
        const rawRequestBody: unknown = operation.requestBody
        const requestBodyMedia =
          isRecord(rawRequestBody) && isRecord(rawRequestBody.content)
            ? rawRequestBody.content
            : null
        if (isRecord(rawRequestBody) && isText(rawRequestBody.$ref)) {
          warnings.push(
            `${where}: the request body reference "${rawRequestBody.$ref}" was not followed.`,
          )
        }
        let body: { type: string; content?: string; formData?: unknown[] } = { type: 'none' }
        if (requestBodyMedia) {
          const contentTypes = Object.keys(requestBodyMedia)
          const pickExample = (mt: string): string | undefined => {
            const entry: unknown = requestBodyMedia[mt]
            if (!isRecord(entry)) return undefined
            if (entry.example !== undefined) {
              return isText(entry.example) ? entry.example : jsonOf(entry.example, 2)
            }
            if (isRecord(entry.examples)) {
              const first = Object.values(entry.examples)[0]
              if (isRecord(first) && first.value !== undefined) {
                return isText(first.value) ? first.value : jsonOf(first.value, 2)
              }
            }
            return isRecord(entry.schema)
              ? jsonOf(generateJsonExample(entry.schema, schemasByName()), 2)
              : undefined
          }
          const jsonMt = contentTypes.find((ct) => ct.includes('json'))
          const xmlMt = contentTypes.find((ct) => ct.includes('xml'))
          if (jsonMt) {
            body = { type: 'json', content: pickExample(jsonMt) ?? '{}' }
          } else if (xmlMt) {
            body = { type: 'xml', content: pickExample(xmlMt) ?? '' }
          } else if (contentTypes.some((ct) => ct.includes('form'))) {
            body = { type: 'form-data' }
          }
        } else if (swagger2BodyParam) {
          // Swagger 2.0 JSON body parameter — generate a JSON example from
          // its schema so the user sees a starter payload instead of an
          // empty editor (v1.4.2 #6).
          const example = isRecord(swagger2BodyParam.schema)
            ? generateJsonExample(swagger2BodyParam.schema, schemasByName())
            : {}
          body = { type: 'json', content: jsonOf(example, 2) }
        } else if (swagger2FormParams.length > 0) {
          // Swagger 2.0 formData — populate the form-data list with each
          // form parameter so the body editor opens pre-filled.
          body = {
            type: 'form-data',
            formData: swagger2FormParams.map((p) => ({
              id: randomUUID(),
              key: p.name,
              value: '',
              description: textOf(p.description),
              type: 'text',
              enabled: true,
            })),
          }
        }

        // Resolve auth from operation-level OR doc-level `security[]`
        // pointing into components.securitySchemes / Swagger securityDefinitions.
        const securityRef = operation.security ?? doc.security
        const schemes = doc.components?.securitySchemes ?? doc.securityDefinitions
        const auth = mapOpenApiSecurityToAuth(securityRef, schemes, authNotCarried)
        // Capture the scheme names that were actually referenced — exporter
        // uses these to round-trip the operation-level `security[]` block and
        // rebuild `components.securitySchemes` with the original names.
        const securitySchemeNames: string[] = []
        if (Array.isArray(securityRef)) {
          for (const alt of securityRef) {
            if (!isRecord(alt)) continue
            for (const name of Object.keys(alt)) {
              if (!securitySchemeNames.includes(name)) securitySchemeNames.push(name)
            }
          }
        }
        // …and the ones the auth cannot carry, verbatim (issue #336).
        const keptSecuritySchemes = Object.fromEntries(
          securitySchemeNames.flatMap((name) => {
            const kept =
              isRecord(schemes) && Object.hasOwn(schemes, name)
                ? cookieApiKeyScheme(schemes[name])
                : undefined
            return kept ? [[name, kept] as const] : []
          }),
        )

        // Build round-trip metadata for the exporter. Stored under a dedicated
        // `openApi` namespace so other importers (Postman, Insomnia, …) don't
        // bump into it.
        const paramMeta: Record<string, { required?: boolean; type?: string }> = {}
        for (const p of parameters) {
          paramMeta[`${p.in}:${p.name}`] = {
            required: p.required === true,
            type: textOf(p.schema?.type, 'string'),
          }
        }
        const requestBodyContent: Record<string, string> = {}
        const requestBodyExamples: Record<string, Record<string, unknown>> = {}
        for (const [mt, entry] of Object.entries(requestBodyMedia ?? {})) {
          if (!isRecord(entry)) continue
          if (entry.example !== undefined) {
            requestBodyContent[mt] = isText(entry.example)
              ? entry.example
              : jsonOf(entry.example, 2)
          } else if (isRecord(entry.examples)) {
            // Plural named `examples` — keep EVERY entry so the exporter can
            // round-trip them back to `examples`, and seed requestBodyContent
            // from the first so non-JSON (xml/html) bodies retain a payload (B-08).
            const named: Record<string, unknown> = {}
            for (const [exName, exVal] of Object.entries(entry.examples)) {
              if (isRecord(exVal) && exVal.value !== undefined) {
                named[exName] = JSON.parse(jsonOf(exVal.value))
              }
            }
            if (Object.keys(named).length > 0) {
              requestBodyExamples[mt] = named
              const firstVal = Object.values(named)[0]
              requestBodyContent[mt] = isText(firstVal) ? firstVal : jsonOf(firstVal, 2)
            }
          }
        }
        const openApiMeta: OpenApiRoundtripMeta = {
          tags: operationTags.length > 0 ? operationTags : undefined,
          operationId: isText(operation.operationId) ? operation.operationId : undefined,
          securitySchemeNames: securitySchemeNames.length > 0 ? securitySchemeNames : undefined,
          keptSecuritySchemes:
            Object.keys(keptSecuritySchemes).length > 0 ? keptSecuritySchemes : undefined,
          parameters: Object.keys(paramMeta).length > 0 ? paramMeta : undefined,
          requestBodyContent:
            Object.keys(requestBodyContent).length > 0 ? requestBodyContent : undefined,
          requestBodyExamples:
            Object.keys(requestBodyExamples).length > 0 ? requestBodyExamples : undefined,
        }

        // Build request_schema in app's expected format
        const requestSchema = {
          method: method.toUpperCase(),
          url: fullUrl,
          params,
          headers,
          body,
          auth,
          ...(pathVariables.length > 0 ? { pathVariables } : {}),
          openApi: openApiMeta,
        }

        // Build response schemas
        const responseSchemas = isRecord(operation.responses) ? jsonOf(operation.responses) : null

        db.prepare(
          `
          INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        ).run(
          endpointId,
          projectId,
          folderId,
          name,
          isText(operation.description) ? operation.description : null,
          'http',
          method.toUpperCase(),
          fullUrl,
          'developing',
          JSON.stringify(requestSchema),
          responseSchemas,
          endpointCount,
          now,
          now,
        )
        endpointCount++
      }
    }
  })()

  for (const [scheme, name] of authNotCarried) {
    pushImportWarning(warnings, 'openApiCookieApiKey', { scheme, name })
  }
  if (endpointCount === 0) {
    warnings.push('No endpoints found in the document')
  }
  if (budget.trimmed > 0) {
    warnings.push(
      `${budget.trimmed} response or example value(s) were too large and were cut short.`,
    )
  }

  return {
    success: true,
    collectionId: projectId,
    endpointCount,
    folderCount,
    suggestedEnvVars,
    warnings: warnings.length > 0 ? warnings : undefined,
    importWarnings: importWarningsOf(warnings),
  }
}

/** Slugify an endpoint name into a usable operationId fallback. */
function slugifyOperationId(name: string, method: string, path: string): string {
  const base = (name || `${method} ${path}`).trim()
  const slug = base.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return slug.length > 0 ? slug : `${method.toLowerCase()}_endpoint`
}

/**
 * Map an in-memory AuthConfig back to an OpenAPI `securitySchemes[]` entry.
 * Returns null when the auth type isn't expressible in OpenAPI 3.0.3.
 */
function authToOpenApiScheme(
  stored: { type?: string; apiKey?: { key?: string; in?: string } } | undefined,
): { name: string; scheme: OpenApiSecurityScheme } | null {
  // 'apiKey' rows from a 1.6.0 OpenAPI import read as 'api-key' (issue #336).
  const auth = normalizeAuthConfig(stored)
  if (!auth || !auth.type || auth.type === 'none') return null
  switch (auth.type) {
    case 'bearer':
      return { name: 'bearerAuth', scheme: { type: 'http', scheme: 'bearer' } }
    case 'basic':
      return { name: 'basicAuth', scheme: { type: 'http', scheme: 'basic' } }
    case 'api-key':
      return {
        name: 'apiKeyAuth',
        scheme: {
          type: 'apiKey',
          in: auth.apiKey?.in === 'query' ? 'query' : 'header',
          name: auth.apiKey?.key || 'X-API-Key',
        },
      }
    case 'oauth2':
      // Minimal placeholder — full flows would require client/token URLs we
      // don't necessarily have. Emit so consumers see auth was required.
      return { name: 'oauth2Auth', scheme: { type: 'oauth2' } }
    default:
      return null
  }
}

/**
 * OpenAPI 3.0.3 document of a project — endpoints AND Ctrl+S-saved requests
 * (issue #197). Rows OpenAPI cannot describe (non-HTTP protocols) and rows
 * whose path + method an earlier row already took are returned as `skipped`.
 */
/**
 * Split a stored request URL into an OpenAPI path key and the query pairs its
 * query string carries (issue #197).
 *
 * - `https://api.x.com/users/{id}?a=1` → `/users/{id}` + `[a=1]`
 * - `{{baseUrl}}/users/{{id}}` → `/users/{id}` (the leading host variable is
 *   the server, not part of the path; `{{x}}` path segments are app variables
 *   and become OpenAPI `{x}` templates so a path parameter `x` is emitted —
 *   a raw `{{id}}` used to yield a parameter named `{id`)
 * - `/users?a=1` → `/users` + `[a=1]`
 *
 * An OpenAPI path key cannot carry a query string, so it is always removed
 * from the key and returned separately for `in: query` parameters.
 */
export function openApiPathAndQuery(rawUrl: string): {
  path: string
  query: Array<{ key: string; value: string }>
} {
  const raw = (rawUrl ?? '').trim()
  const noFragment = raw.split('#', 1)[0]
  const qIdx = noFragment.indexOf('?')
  const base = qIdx >= 0 ? noFragment.slice(0, qIdx) : noFragment
  const queryString = qIdx >= 0 ? noFragment.slice(qIdx + 1) : ''

  const query: Array<{ key: string; value: string }> = []
  if (queryString) {
    for (const pair of queryString.split('&')) {
      if (!pair) continue
      const eq = pair.indexOf('=')
      const rawKey = eq >= 0 ? pair.slice(0, eq) : pair
      const rawValue = eq >= 0 ? pair.slice(eq + 1) : ''
      const key = safeDecodeQueryComponent(rawKey)
      if (!key) continue
      query.push({ key, value: safeDecodeQueryComponent(rawValue) })
    }
  }

  return { path: toOpenApiTemplates(openApiPathOf(base)), query }
}

function safeDecodeQueryComponent(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '))
  } catch {
    return s
  }
}

/**
 * `{{ name }}` → `{name}` — app variables in a path key become OpenAPI
 * templates; so do Postman-style `:name` path variables (issue #276).
 */
function toOpenApiTemplates(path: string): string {
  return path
    .replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_m, name: string) => `{${name}}`)
    .split('/')
    .map((seg) => (seg.length > 1 && seg.startsWith(':') ? `{${seg.slice(1)}}` : seg))
    .join('/')
}

/** The path part of a stored URL (query string already removed). */
function openApiPathOf(base: string): string {
  if (!base) return '/'
  if (base.startsWith('/')) return base
  // By hand: `new URL` percent-encodes `{id}` and rejects `{{host}}:{{port}}`.
  // A host, variable or not, goes with its scheme and port; what is left is the path.
  const noOrigin = base.replace(/^(?:[a-z][a-z0-9+.-]*|\{\{[^{}]+\}\}):\/\/[^/]*/i, '')
  if (noOrigin !== base) return noOrigin || '/'
  // `{{baseUrl}}/users` — the form Ctrl+S-saved requests (issue #197) and
  // requests built in the app store: the host is the variable.
  const templated = base.match(/^\{\{[^{}]+\}\}(?::\d+)?(\/.*)?$/)
  if (templated) return templated[1] || '/'
  // A bare path without a leading slash — as-is.
  return base
}

export function buildOpenApiProjectExport(projectId: string): CollectionExportResult {
  const db = getDb()

  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
    | {
        name: string
        description: string | null
      }
    | undefined

  if (!project) {
    throw new Error('Project not found')
  }

  const { rows: endpoints, skipped } = partitionExportable(loadProjectExportRows(db, projectId))

  // Build folder lookup so operations can carry a `tags: [folderName]` entry
  // that mirrors what the importer does in reverse.
  const folderRows = db
    .prepare('SELECT id, name FROM folders WHERE project_id = ?')
    .all(projectId) as Array<{ id: string; name: string }>
  const folderNameById = new Map<string, string>()
  for (const f of folderRows) folderNameById.set(f.id, f.name)

  // Pull a base server URL from the first endpoint's full URL (renderer stores
  // it in request_schema.url) so the exported spec is browseable.
  let baseServer: string | undefined
  for (const ep of endpoints) {
    if (!ep.request_schema) continue
    try {
      const schema = JSON.parse(ep.request_schema) as { url?: string }
      // Only a host known here: `https://{{host}}/v1` has no server to name, and
      // the path keys below still carry `/v1`.
      const origin = schema.url?.match(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)/i)?.[1]
      if (origin && !/[{}]/.test(origin)) {
        try {
          const u = new URL(origin)
          baseServer = `${u.protocol}//${u.host}`
          break
        } catch {
          // Not a URL after all — try next.
        }
      }
    } catch {
      // ignore
    }
  }

  const paths: Record<string, Record<string, unknown>> = {}
  // Accumulate distinct security schemes across all endpoints so we can emit a
  // single `components.securitySchemes` block at the end.
  const securitySchemes: Record<string, OpenApiSecurityScheme> = {}
  // An `inherit` request's security is its folder's / the project's (issue
  // #276) — only the scheme TYPE reaches the document, never a value.
  const projectAuth = readProjectAuthConfig(projectId)

  for (const ep of endpoints) {
    let schema: UiRequestSchema = {}
    if (ep.request_schema) {
      try {
        schema = JSON.parse(ep.request_schema) as UiRequestSchema
      } catch {
        // Skip schema-derived fields for this endpoint; basic operation
        // (summary/responses/path parameters) still emits.
      }
    }
    // The URL, not `ep.path`: an import kept only the path there, and older rows
    // have `/pets/*` for `/pets/{{id}}`.
    const { path, query: urlQuery } = openApiPathAndQuery(schema.url || ep.path || '/')
    if (!paths[path]) {
      paths[path] = {}
    }
    const method = (ep.method || 'GET').toLowerCase()
    // OpenAPI keys an operation by path + method. A second row on the same
    // slot (an endpoint and a saved request both `GET /users`) used to
    // overwrite the first silently — report it instead (issue #197).
    if (paths[path][method] !== undefined) {
      skipped.push({
        name: ep.name,
        protocol: exportProtocolOf(ep.protocol),
        reason: 'duplicate-operation',
      })
      continue
    }
    let parsedResponses: unknown = { '200': { description: 'OK' } }
    if (ep.response_schemas) {
      try {
        parsedResponses = JSON.parse(ep.response_schemas)
      } catch {
        // Corrupted row — fall back to a 200 stub so the rest of the export
        // succeeds. Exported spec is still valid OpenAPI.
      }
    }
    const operation: Record<string, unknown> = {
      summary: ep.name,
      description: ep.description || undefined,
      responses: parsedResponses,
    }

    // Tags from the round-trip metadata, falling back to the parent folder
    // name. This keeps imported docs round-trippable even after the user
    // moves an endpoint between folders.
    const openApiMeta: OpenApiRoundtripMeta | undefined = schema.openApi
    const storedAuth = (resolveEffectiveAuth(
      schema.auth as AuthConfigLike | undefined,
      buildFolderChain(ep.folder_id),
      projectAuth,
    ) ?? undefined) as UiRequestSchema['auth'] | undefined
    const params: Array<Record<string, unknown>> = []
    const paramMeta = openApiMeta?.parameters ?? {}

    // Path templating from `{vars}` in the path key — always required by
    // definition. `{{id}}` segments were already turned into `{id}` by
    // `openApiPathAndQuery` (issue #197). Honour stored type info if present.
    const pathVarRe = /\{([^}]+)\}/g
    const seenPathVars = new Set<string>()
    let m: RegExpExecArray | null
    while ((m = pathVarRe.exec(path)) !== null) {
      if (seenPathVars.has(m[1])) continue
      seenPathVars.add(m[1])
      const meta = paramMeta[`path:${m[1]}`]
      params.push({
        name: m[1],
        in: 'path',
        required: true,
        schema: { type: meta?.type ?? 'string' },
      })
    }

    // Query params — the `params` rows first, then anything only the URL's
    // query string carries (a row whose URL has `?a=1` but no params row must
    // not lose it now that the path key drops the query, issue #197). A key
    // listed in `params` — even a disabled one — is not re-emitted from the URL.
    const paramRowKeys = new Set<string>()
    for (const p of schema.params ?? []) {
      if (typeof p.key === 'string') paramRowKeys.add(p.key)
      if (p.enabled === false) continue
      const meta = paramMeta[`query:${p.key}`]
      params.push({
        name: p.key,
        in: 'query',
        description: p.description,
        required: meta?.required ?? false,
        schema: { type: meta?.type ?? 'string', default: p.value },
      })
    }
    const seenUrlQuery = new Set<string>()
    for (const q of urlQuery) {
      if (paramRowKeys.has(q.key) || seenUrlQuery.has(q.key)) continue
      seenUrlQuery.add(q.key)
      const meta = paramMeta[`query:${q.key}`]
      params.push({
        name: q.key,
        in: 'query',
        required: meta?.required ?? false,
        schema: { type: meta?.type ?? 'string', default: q.value },
      })
    }

    // Headers
    for (const h of schema.headers ?? []) {
      if (h.enabled === false) continue
      // Skip headers OpenAPI doesn't want (Content-Type covered by requestBody)
      if (h.key.toLowerCase() === 'content-type') continue
      const meta = paramMeta[`header:${h.key}`]
      params.push({
        name: h.key,
        in: 'header',
        description: h.description,
        required: meta?.required ?? false,
        schema: { type: meta?.type ?? 'string', default: h.value },
      })
    }

    if (params.length > 0) operation.parameters = params

    if (ep.request_schema) {
      // Body → requestBody.content
      const body = schema.body
      if (body && body.type && body.type !== 'none') {
        let mediaType = 'text/plain'
        const example = body.content
        let exampleObj: unknown = example
        switch (body.type) {
          case 'json':
            mediaType = 'application/json'
            try {
              exampleObj = example ? JSON.parse(example) : undefined
            } catch {
              exampleObj = example
            }
            break
          case 'xml':
            mediaType = 'application/xml'
            break
          case 'html':
            mediaType = 'text/html'
            break
          case 'javascript':
            mediaType = 'application/javascript'
            break
          case 'form-data':
            mediaType = 'multipart/form-data'
            break
          case 'urlencoded':
            mediaType = 'application/x-www-form-urlencoded'
            break
          case 'binary':
            mediaType = 'application/octet-stream'
            break
        }
        if (body.type === 'form-data' || body.type === 'urlencoded') {
          const properties: Record<string, unknown> = {}
          const items = body.type === 'form-data' ? (body.formData ?? []) : (body.urlEncoded ?? [])
          for (const kv of items) {
            properties[kv.key] = { type: 'string', example: kv.value }
          }
          operation.requestBody = {
            content: {
              [mediaType]: { schema: { type: 'object', properties } },
            },
          }
        } else if (body.type === 'xml' || body.type === 'html') {
          // For non-JSON text bodies, the current `body.content` (what the user
          // edited and saved — `openApi` survives Ctrl+S, issue #336). The
          // import already wrote the captured example into `body.content`, so
          // that example stands in only when the row has no content at all: a
          // body the user cleared stays empty (placeholder below) instead of
          // the imported example coming back.
          const original = openApiMeta?.requestBodyContent?.[mediaType]
          const content = typeof example === 'string' ? example : (original ?? '')
          operation.requestBody = {
            content: {
              [mediaType]: {
                schema: { type: 'string' },
                example:
                  content.length > 0
                    ? content
                    : body.type === 'xml'
                      ? '<!-- payload -->'
                      : '<!-- html payload -->',
              },
            },
          }
        } else if (exampleObj !== undefined) {
          // When the import captured multiple named `examples`, round-trip the
          // whole set — refreshing the first entry from the (possibly edited)
          // body content so user edits aren't lost — instead of collapsing to a
          // single `example` and dropping the rest (B-08).
          const namedExamples = openApiMeta?.requestBodyExamples?.[mediaType]
          if (namedExamples && Object.keys(namedExamples).length > 0) {
            const examples = Object.fromEntries(
              Object.entries(namedExamples).map(([name, value], i) => [
                name,
                { value: i === 0 ? exampleObj : value },
              ]),
            )
            operation.requestBody = { content: { [mediaType]: { examples } } }
          } else {
            operation.requestBody = { content: { [mediaType]: { example: exampleObj } } }
          }
        }
      }
    }

    // Tags — prefer round-trip metadata, fall back to folder name.
    const tagsToEmit =
      openApiMeta?.tags && openApiMeta.tags.length > 0
        ? openApiMeta.tags
        : ep.folder_id && folderNameById.has(ep.folder_id)
          ? [folderNameById.get(ep.folder_id)!]
          : undefined
    if (tagsToEmit) operation.tags = tagsToEmit

    // operationId — round-trip if available, else slug of name.
    operation.operationId =
      openApiMeta?.operationId ?? slugifyOperationId(ep.name, ep.method ?? 'GET', path)

    // Security — prefer the original scheme names from the imported doc; if
    // none are stored but the endpoint has a non-none auth, emit a synthesised
    // entry so the auth survives the round-trip.
    if (openApiMeta?.securitySchemeNames && openApiMeta.securitySchemeNames.length > 0) {
      const opSec: Array<Record<string, string[]>> = []
      const synth = authToOpenApiScheme(
        storedAuth as { type?: string; apiKey?: { key?: string; in?: string } } | undefined,
      )
      const kept = openApiMeta.keptSecuritySchemes
      let synthUsed = false
      for (const name of openApiMeta.securitySchemeNames) {
        // A scheme the auth could not carry (a cookie API key) goes back as it
        // was; otherwise the live auth shape under the original name, so apiKey
        // header names etc. round-trip. Neither: this request sends no such
        // credential — no requirement, never a made-up bearer (issue #336).
        const keptScheme = cookieApiKeyScheme(
          isRecord(kept) && Object.hasOwn(kept, name) ? kept[name] : undefined,
        )
        const scheme = keptScheme ?? synth?.scheme
        if (!scheme) continue
        if (!keptScheme) synthUsed = true
        opSec.push({ [name]: [] })
        if (!securitySchemes[name]) securitySchemes[name] = scheme
      }
      // An auth set after import that no original name took: its own entry.
      if (synth && !synthUsed) {
        securitySchemes[synth.name] ??= synth.scheme
        opSec.push({ [synth.name]: [] })
      }
      if (opSec.length > 0) operation.security = opSec
    } else {
      const synth = authToOpenApiScheme(
        storedAuth as { type?: string; apiKey?: { key?: string; in?: string } } | undefined,
      )
      if (synth) {
        securitySchemes[synth.name] = synth.scheme
        operation.security = [{ [synth.name]: [] }]
      }
    }

    paths[path][method] = operation
  }

  const doc: Record<string, unknown> = {
    openapi: '3.0.3',
    info: {
      title: project.name,
      description: project.description || '',
      version: '1.0.0',
    },
    paths,
  }
  if (baseServer) doc.servers = [{ url: baseServer }]
  if (Object.keys(securitySchemes).length > 0) {
    doc.components = { securitySchemes }
  }

  return {
    content: JSON.stringify(doc, null, 2),
    skipped,
    notes: connectionInitNotes(endpoints, 'OpenAPI'),
  }
}

// ─── Postman import → src/main/import/postman/ (issue #276) ───────────

// ─── Insomnia script helper ────────────────────────────────

/**
 * Insomnia after-response / pre-request scripts are stored VERBATIM — no
 * `insomnia.*`→`pm.*` rewrite.
 *
 * Since v1.4.19 the shared script runtime (`src/shared/script`) provides a
 * native `insomnia` binding (`aliases.ts` → `buildInsomnia`) with the correct
 * Insomnia semantics, notably **numeric `insomnia.response.status`** (Postman's
 * `pm.response.status` is the reason-phrase text) and `insomnia.baseEnvironment`
 * → collection variables. The old blanket rewrite silently flipped
 * `insomnia.response.status` to the reason phrase, so a user guard like
 * `if (status < 200 || status >= 300) throw` fired before the body was read
 * whenever the server sent an empty reason phrase — every body assertion failed
 * while `Status code is 200` still passed (issue #47). It also mangled
 * `insomnia.baseEnvironment` into the non-existent `pm.baseEnvironment`.
 *
 * Keeping the script untouched means Send and Run execute the identical text
 * through the same shared `insomnia` binding — one source, no parity drift.
 */
export function normalizeInsomniaScript(script: string): string {
  return script ?? ''
}

// ─── Postman Export ─────────────────────────────────────────

// ─── Postman Export ─────────────────────────────────────────

interface UiKeyValuePair {
  id?: string
  key: string
  value: string
  description?: string
  enabled?: boolean
  type?: 'text' | 'file'
  filePath?: string
}

interface UiRequestSchema {
  url?: string
  method?: string
  params?: UiKeyValuePair[]
  headers?: UiKeyValuePair[]
  body?: {
    type?: string
    content?: string
    formData?: UiKeyValuePair[]
    urlEncoded?: UiKeyValuePair[]
    /** A file body's path (issue #357). */
    binaryPath?: string
  }
  auth?: Record<string, unknown>
  preScript?: string
  postScript?: string
  /**
   * Test assertions. Endpoint rows keep their assertions INSIDE request_schema
   * (no separate column — see save-active-request.ts / open-endpoint-tab.ts);
   * the Apinizer interop reads/writes them here for the Postman x-apinizer
   * round-trip.
   */
  assertions?: TestAssertionLike[]
  /** The request's own timeout in ms (issue #185) — exported as x-apinizer.timeoutSeconds. */
  timeout?: number
  /** Legacy: what imports wrote before issue #185 (seconds). Read, never written. */
  timeoutSeconds?: number
  /**
   * OpenAPI round-trip metadata. Populated by `importOpenApi`; consumed by
   * `buildOpenApiProjectExport` to preserve tags / operationId / security /
   * parameter `required` flags / xml body content. Optional — older rows
   * exported just fine without it (with sensible fallbacks).
   */
  openApi?: OpenApiRoundtripMeta
}

function buildPostmanUrl(
  rawUrl: string,
  params: UiKeyValuePair[] = [],
  pathVariables: readonly PathVariableLike[] = [],
): PostmanUrl {
  // `new URL` rejects `{{…}}` and lowercases a host: a stand-in that survives both.
  const vars: string[] = []
  const safe = (rawUrl || '').replace(/\{\{[^}]+\}\}/g, (variable) => {
    vars.push(variable)
    return `tnzvar${vars.length - 1}tnz`
  })
  const restore = (part: string): string =>
    part.replace(/tnzvar(\d+)tnz/g, (_, i: string) => vars[Number(i)] ?? '')
  let parsed: URL | null = null
  try {
    parsed = new URL(safe)
  } catch {
    parsed = null
  }

  const result: PostmanUrl = { raw: rawUrl }
  if (parsed) {
    result.protocol = parsed.protocol.replace(':', '')
    result.host = parsed.hostname.split('.').map(restore)
    if (parsed.port) result.port = parsed.port
    result.path = parsed.pathname
      .split('/')
      .filter((s) => s.length > 0)
      .map(restore)
  } else {
    // `{{baseUrl}}/users/{{id}}`: the first part is the host, as Postman writes it.
    const [first, ...rest] = (rawUrl ?? '').split(/[?#]/, 1)[0].split('/')
    if (first.startsWith('{{')) result.host = [first]
    result.path = (first.startsWith('{{') ? rest : [first, ...rest]).filter((s) => s)
  }

  if (params.length > 0) {
    result.query = params.map((p) => ({
      key: p.key,
      value: p.value,
      description: p.description,
      disabled: p.enabled === false ? true : undefined,
    }))
  }

  // `:name` path variable values (issue #276) — Postman's `url.variable[]`.
  if (pathVariables.length > 0) {
    result.variable = pathVariables.map((v) => ({
      key: v.key,
      value: v.value,
      ...(v.description ? { description: v.description } : {}),
    }))
  }

  return result
}

export function bodyToPostman(body: UiRequestSchema['body']): PostmanBody | undefined {
  if (!body || !body.type || body.type === 'none') return undefined
  // GraphQL requests imported from Postman are stored as `{type:'json', content:
  // '{"query":"...","variables":{...}}'}` (see line 1435). Detect that shape on
  // the way out so a Postman → Testnizer → Postman round-trip preserves the
  // GraphQL editor mode rather than degrading to a raw JSON body.
  if (body.type === 'json' && body.content) {
    try {
      const parsed = JSON.parse(body.content) as {
        query?: unknown
        variables?: unknown
        operationName?: unknown
      }
      if (typeof parsed?.query === 'string') {
        return {
          mode: 'graphql',
          graphql: {
            query: parsed.query,
            variables: parsed.variables !== undefined ? JSON.stringify(parsed.variables) : '{}',
            ...(typeof parsed.operationName === 'string'
              ? { operationName: parsed.operationName }
              : {}),
          },
        }
      }
    } catch {
      // Not valid JSON — fall through to raw json export.
    }
  }
  switch (body.type) {
    case 'json':
      return { mode: 'raw', raw: body.content ?? '', options: { raw: { language: 'json' } } }
    case 'xml':
      return { mode: 'raw', raw: body.content ?? '', options: { raw: { language: 'xml' } } }
    case 'html':
      return { mode: 'raw', raw: body.content ?? '', options: { raw: { language: 'html' } } }
    case 'javascript':
      return { mode: 'raw', raw: body.content ?? '', options: { raw: { language: 'javascript' } } }
    case 'text':
      return { mode: 'raw', raw: body.content ?? '', options: { raw: { language: 'text' } } }
    case 'form-data':
      return {
        mode: 'formdata',
        formdata: (body.formData ?? []).map((kv) => {
          if (kv.type === 'file') {
            // Postman v2.1 file field: `{ key, type: 'file', src: '...' }`.
            return {
              key: kv.key,
              type: 'file',
              src: kv.filePath ?? kv.value ?? '',
              disabled: kv.enabled === false ? true : undefined,
            }
          }
          return {
            key: kv.key,
            value: kv.value,
            disabled: kv.enabled === false ? true : undefined,
            type: 'text',
          }
        }),
      }
    case 'urlencoded':
      return {
        mode: 'urlencoded',
        urlencoded: (body.urlEncoded ?? []).map((kv) => ({
          key: kv.key,
          value: kv.value,
          disabled: kv.enabled === false ? true : undefined,
        })),
      }
    case 'binary':
      // The path is `binaryPath`; a row an older build imported keeps it in
      // `content` (issue #357).
      return { mode: 'file', file: { src: binaryBodyPath(body) ?? '' } }
    default:
      return undefined
  }
}

function authToPostman(stored: UiRequestSchema['auth']): PostmanAuth | undefined {
  // 'apiKey' rows from a 1.6.0 OpenAPI import read as 'api-key' (issue #336).
  const auth = normalizeAuthConfig(stored)
  if (!auth || !auth.type || auth.type === 'none') return undefined
  const t = auth.type as string
  switch (t) {
    case 'basic': {
      const a = (auth.basic ?? {}) as { username?: string; password?: string }
      return {
        type: 'basic',
        basic: [
          { key: 'username', value: a.username ?? '', type: 'string' },
          { key: 'password', value: a.password ?? '', type: 'string' },
        ],
      }
    }
    case 'bearer': {
      const a = (auth.bearer ?? {}) as { token?: string }
      return { type: 'bearer', bearer: [{ key: 'token', value: a.token ?? '', type: 'string' }] }
    }
    case 'api-key': {
      const a = (auth.apiKey ?? {}) as { key?: string; value?: string; in?: string }
      return {
        type: 'apikey',
        apikey: [
          { key: 'key', value: a.key ?? '', type: 'string' },
          { key: 'value', value: a.value ?? '', type: 'string' },
          { key: 'in', value: a.in ?? 'header', type: 'string' },
        ],
      }
    }
    case 'digest': {
      const a = (auth.digest ?? {}) as { username?: string; password?: string }
      return {
        type: 'digest',
        digest: [
          { key: 'username', value: a.username ?? '' },
          { key: 'password', value: a.password ?? '' },
        ],
      }
    }
    case 'ntlm': {
      const a = (auth.ntlm ?? {}) as {
        username?: string
        password?: string
        domain?: string
        workstation?: string
      }
      return {
        type: 'ntlm',
        ntlm: [
          { key: 'username', value: a.username ?? '' },
          { key: 'password', value: a.password ?? '' },
          { key: 'domain', value: a.domain ?? '' },
          { key: 'workstation', value: a.workstation ?? '' },
        ],
      }
    }
    case 'oauth2': {
      const a = (auth.oauth2 ?? {}) as Record<string, string>
      return {
        type: 'oauth2',
        oauth2: [
          { key: 'accessToken', value: a.token ?? '' },
          { key: 'accessTokenUrl', value: a.tokenUrl ?? '' },
          { key: 'authUrl', value: a.authUrl ?? '' },
          { key: 'clientId', value: a.clientId ?? '' },
          { key: 'clientSecret', value: a.clientSecret ?? '' },
          { key: 'scope', value: a.scope ?? '' },
        ],
      }
    }
    default: {
      // AWS Signature, Hawk (issue #277): the shared attribute writer, the
      // inverse of the importer's mapping.
      const parts = authToPostmanParts(auth)
      if (!parts || parts.type === 'noauth' || parts.type === 'inherit') return undefined
      return {
        type: parts.type,
        [parts.type]: parts.attrs.map((a) => ({ key: a.key, value: a.value, type: 'string' })),
      }
    }
  }
}

// ─── Shared export row shapes ──────────────────────────────────
// Both project endpoints and test-suite items export through the same
// collection / Insomnia builders. Suite items keep their request URL in `url`
// rather than `path`, so the suite wrappers map onto this shape.
interface ExportFolderRow {
  id: string
  parent_id: string | null
  name: string
  /** Suite folders carry cascade auth/scripts; project folders pass these undefined. */
  auth?: string | null
  pre_script?: string | null
  post_script?: string | null
}

interface ExportEndpointRow {
  id: string
  folder_id: string | null
  method: string | null
  path: string
  name: string
  description: string | null
  request_schema: string | null
  /** Suite items store assertions in their own column (not in request_schema);
   *  project endpoints keep them inside request_schema. Threaded here so the
   *  x-apinizer export reads whichever the source uses. */
  assertions?: string | null
  /** Source protocol (http/soap/grpc/…) — drives the derived x-apinizer
   *  apiType/testType and which rows a collection format can carry
   *  (`isCollectionExportable`). Missing = plain HTTP. */
  protocol?: string | null
  /** OpenAPI export only — the endpoint's stored response schemas. */
  response_schemas?: string | null
  /** Which table the row comes from — the owner type of its saved examples. */
  owner_type?: 'endpoint' | 'saved_request' | 'test_suite_item'
}

/** A `saved_requests` row (Ctrl+S) as the collection exports read it. */
interface SavedRequestExportRow {
  id: string
  folder_id: string | null
  name: string
  protocol: string | null
  method: string | null
  url: string
  params: string | null
  headers: string | null
  body: string | null
  auth: string | null
  pre_script: string | null
  post_script: string | null
  assertions: string | null
  metadata: string | null
  sort_order: number
}

function parseJsonColumn<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    const v = JSON.parse(raw) as T | null
    return v ?? fallback
  } catch {
    return fallback
  }
}

/**
 * A saved GraphQL request keeps the query as `{type:'graphql', content}` and
 * its variables in `metadata.graphql.variables`. The collection writers detect
 * GraphQL from a JSON body carrying `{query, variables}` (the shape imports
 * store), so the saved body is rewritten into that shape — otherwise the query
 * would be dropped as an unknown body type.
 */
function graphqlBodyForExport(
  body: UiRequestSchema['body'],
  metadata: Record<string, unknown> | null,
): UiRequestSchema['body'] {
  if (!body || body.type !== 'graphql') return body
  const gql = metadata?.graphql as { variables?: unknown; operationName?: unknown } | undefined
  let variables: unknown = {}
  if (typeof gql?.variables === 'string' && gql.variables.trim()) {
    variables = parseJsonColumn<unknown>(gql.variables, {})
  } else if (gql?.variables && typeof gql.variables === 'object') {
    variables = gql.variables
  }
  const query = body.content ?? ''
  const operationName = chooseGraphqlOperation(
    query,
    typeof gql?.operationName === 'string' ? gql.operationName : undefined,
  ).operationName
  return {
    type: 'json',
    content: JSON.stringify({ query, ...(operationName ? { operationName } : {}), variables }),
  }
}

/**
 * The subscription `connection_init` payload has no field in the collection formats,
 * and `x-apinizer` cannot bring it back either: a v2.1 re-import is an HTTP row, with
 * no GraphQL editor to hold it. So it is reported, by request name, never by value.
 * The project file and git keep it (`metadata.graphql`).
 */
function connectionInitNotes(rows: ExportEndpointRow[], format: string): string[] {
  return rows
    .filter((row) => {
      const schema = parseJsonColumn<{
        metadata?: { graphql?: { connectionInit?: unknown } }
      } | null>(row.request_schema, null)
      const text = schema?.metadata?.graphql?.connectionInit
      return typeof text === 'string' && text.trim() !== ''
    })
    .map(
      (row) =>
        `"${row.name}": the subscription connection_init payload has no ${format} field and was not exported.`,
    )
}

/**
 * Headers a saved request sends that live only in its protocol metadata
 * (Ctrl+S keeps the protocol editor's state there, not in the `headers`
 * column): the GraphQL editor's headers, the SSE custom headers, and SOAP's
 * transport headers (Content-Type + SOAPAction, from the version / action the
 * Runner also derives — `soap-transport.ts`). Without these an exported
 * GraphQL / SSE request lost its Authorization header and a SOAP request its
 * SOAPAction. A header already in the column wins (case-insensitive).
 */
function protocolHeadersForExport(
  protocol: string | null,
  headers: UiKeyValuePair[],
  metadata: Record<string, unknown> | null,
): UiKeyValuePair[] {
  const p = exportProtocolOf(protocol)
  if (p === 'soap') {
    const transport = soapTransportFromMeta(metadata?.soap as SoapTransportMeta | undefined)
    if (!transport) return headers
    return withSoapTransportHeaders(
      headers.map((h) => ({ ...h, enabled: h.enabled !== false })),
      transport.version,
      transport.action,
    )
  }
  const block =
    p === 'graphql'
      ? (metadata?.graphql as { headers?: unknown } | undefined)?.headers
      : p === 'sse'
        ? (metadata?.sse as { customHeaders?: unknown } | undefined)?.customHeaders
        : undefined
  if (!Array.isArray(block)) return headers
  const have = new Set(headers.map((h) => h.key.trim().toLowerCase()))
  const extra = (block as UiKeyValuePair[]).filter(
    (h) =>
      h &&
      typeof h.key === 'string' &&
      h.key.trim() !== '' &&
      !have.has(h.key.trim().toLowerCase()),
  )
  return [...headers, ...extra]
}

/**
 * Adapt a saved request (issue #197) into the endpoint row the collection
 * writers consume. `saved_requests` has no `request_schema`: its columns are
 * folded into the same schema an endpoint stores (url, params, headers, body,
 * auth, scripts, assertions), and the per-request settings riding in
 * `metadata` (issue #185 — timeout) are lifted to the top level where endpoint
 * rows keep them. Mirrors the Runner's `savedRequestToEndpoint`.
 */
function savedRequestToExportRow(row: SavedRequestExportRow): ExportEndpointRow & {
  sort_order: number
} {
  const metadata = parseJsonColumn<Record<string, unknown> | null>(row.metadata, null)
  const body = parseJsonColumn<UiRequestSchema['body'] | null>(row.body, null) ?? undefined
  const auth = parseJsonColumn<UiRequestSchema['auth'] | null>(row.auth, null) ?? undefined
  const schema: UiRequestSchema = {
    url: row.url,
    method: row.method ?? 'GET',
    params: parseJsonColumn<UiKeyValuePair[]>(row.params, []),
    headers: protocolHeadersForExport(
      row.protocol,
      parseJsonColumn<UiKeyValuePair[]>(row.headers, []),
      metadata,
    ),
    body: graphqlBodyForExport(body, metadata),
    auth,
    preScript: row.pre_script ?? undefined,
    postScript: row.post_script ?? undefined,
    assertions: parseJsonColumn<TestAssertionLike[]>(row.assertions, []),
    ...readRequestSettingsJson(row.metadata),
    ...(metadata ? { metadata } : {}),
  }
  return {
    id: row.id,
    folder_id: row.folder_id,
    method: row.method,
    path: row.url,
    name: row.name,
    description: null,
    request_schema: JSON.stringify(schema),
    protocol: row.protocol,
    sort_order: row.sort_order,
    owner_type: 'saved_request',
  }
}

/**
 * The same fold for an endpoint row, whose schema keeps the protocol editor's
 * state in `metadata`: without it a GraphQL endpoint lost its query (an unknown
 * body type to the writers) and its headers.
 */
function endpointToExportRow<T extends ExportEndpointRow>(row: T): T {
  const schema = parseJsonColumn<(UiRequestSchema & { metadata?: unknown }) | null>(
    row.request_schema,
    null,
  )
  if (!schema) return row
  const metadata =
    schema.metadata && typeof schema.metadata === 'object'
      ? (schema.metadata as Record<string, unknown>)
      : null
  const request_schema = JSON.stringify({
    ...schema,
    headers: protocolHeadersForExport(row.protocol ?? null, schema.headers ?? [], metadata),
    body: graphqlBodyForExport(schema.body, metadata),
  })
  return { ...row, request_schema }
}

/**
 * Every request of a project in tree order: imported / created endpoints AND
 * the requests saved with Ctrl+S (`saved_requests`). Exports read only
 * `endpoints` before issue #197, so saved requests vanished from every
 * collection file. Order = the APIs tree's (issue #257, `src/shared/tree-order.ts`):
 * a level's endpoints, then its saved requests, each by `sort_order` — the
 * tree never interleaves the two tables, so neither does the export.
 */
function loadProjectExportRows(
  db: ReturnType<typeof getDb>,
  projectId: string,
): ExportEndpointRow[] {
  const endpoints = db
    .prepare('SELECT * FROM endpoints WHERE project_id = ? ORDER BY sort_order ASC')
    .all(projectId) as Array<ExportEndpointRow & { sort_order: number }>
  const saved = db
    .prepare('SELECT * FROM saved_requests WHERE project_id = ? ORDER BY sort_order ASC')
    .all(projectId) as SavedRequestExportRow[]
  return orderTreeRequests<ExportEndpointRow>(
    [
      ...endpoints.map((e) => ({ ...endpointToExportRow(e), owner_type: 'endpoint' as const })),
      ...saved.map(savedRequestToExportRow),
    ],
    (r) => r.owner_type === 'saved_request',
  )
}

/**
 * Split rows into what a collection format can carry and what it cannot
 * (`isCollectionExportable`). The left-out rows are reported, never dropped
 * silently (issue #197).
 */
function partitionExportable(rows: ExportEndpointRow[]): {
  rows: ExportEndpointRow[]
  skipped: ExportSkippedItem[]
} {
  const kept: ExportEndpointRow[] = []
  const skipped: ExportSkippedItem[] = []
  for (const row of rows) {
    if (isCollectionExportable(row.protocol)) kept.push(row)
    else
      skipped.push({
        name: row.name,
        protocol: exportProtocolOf(row.protocol),
        reason: 'unsupported-protocol',
      })
  }
  return { rows: kept, skipped }
}

type PostmanScriptEvent = {
  listen: 'prerequest' | 'test'
  script: { type: string; exec: string[] }
}

/**
 * A row's Tests-tab assertions: suite items keep them in their own column,
 * project endpoints / saved requests inside request_schema — prefer the
 * column, fall back to the schema. Shared by the Postman and Insomnia builders.
 */
function exportRowAssertions(ep: ExportEndpointRow, schema: UiRequestSchema): TestAssertionLike[] {
  if (ep.assertions) {
    try {
      const parsed = JSON.parse(ep.assertions) as TestAssertionLike[]
      if (Array.isArray(parsed) && parsed.length > 0) return parsed
    } catch {
      /* malformed assertions column — fall back to the schema */
    }
  }
  return Array.isArray(schema.assertions) ? schema.assertions : []
}

/** Project-level pre/test scripts (`projects.shared_settings`) carried by a collection export. */
interface ProjectScripts {
  preScript?: string
  testScript?: string
}

/**
 * The project's own pre-request / test scripts — the first link of the
 * project → folder → request cascade Send and Run both apply. Only the two
 * scripts: project auth may hold literal credentials (issue #177) and stays out.
 */
function readProjectScripts(projectId: string): ProjectScripts | undefined {
  let shared: Record<string, unknown> | null
  try {
    shared = readSharedProjectSettings(projectId)
  } catch {
    return undefined // best effort — never fail an export over the project scripts
  }
  if (!shared) return undefined
  const pick = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v : undefined
  const out: ProjectScripts = {
    preScript: pick(shared.preScript),
    testScript: pick(shared.testScript),
  }
  return out.preScript || out.testScript ? out : undefined
}

/** Map a request schema's pre/post scripts onto Postman's event[]. */
function scriptsToPostmanEvents(pre?: string | null, post?: string | null): PostmanScriptEvent[] {
  const events: PostmanScriptEvent[] = []
  if (pre && pre.trim()) {
    events.push({
      listen: 'prerequest',
      script: { type: 'text/javascript', exec: pre.split('\n') },
    })
  }
  if (post && post.trim()) {
    events.push({ listen: 'test', script: { type: 'text/javascript', exec: post.split('\n') } })
  }
  return events
}

/**
 * The project variables ("Globals") as Postman collection variables (issue
 * #281) — a Testnizer project is the Postman collection, and a Postman import
 * writes collection variables back to the project variables. This used to
 * export the ACTIVE ENVIRONMENT here; environments travel as environment
 * files. Secrets: `exportedProjectVariables` strips them (`stripLocalSecrets`)
 * — the key and Postman's `secret` type stay, never the value.
 */
function collectPostmanVariables(projectId: string): PostmanVariable[] | undefined {
  const vars = exportedProjectVariables(projectId)
  if (vars.length === 0) return undefined
  return vars.map((v) => ({
    key: v.key,
    value: v.value,
    type: v.secret ? 'secret' : 'string',
    ...(v.enabled ? {} : { disabled: true }),
    ...(v.description ? { description: v.description } : {}),
  }))
}

/** Request settings (issue #185) → `protocolProfileBehavior` (issue #277); undefined when none is set. */
function ppbFromSettings(schema: UiRequestSchema): Record<string, unknown> | undefined {
  const s = readRequestSettings(schema)
  const out: Record<string, unknown> = {}
  // Issue #287: a legacy bare `true` is "inherit", not a choice to export
  // (ssl's reader already drops it) — so an export → import round-trip does
  // not turn it into an explicit override.
  const follow = requestFollowRedirects(s)
  if (follow !== undefined) out.followRedirects = follow
  if (s.maxRedirects !== undefined) out.maxRedirects = s.maxRedirects
  if (s.sslVerification !== undefined) out.strictSSL = s.sslVerification
  return Object.keys(out).length > 0 ? out : undefined
}

/** `_postman_previewlanguage` of an example from its Content-Type. */
function previewLanguage(headers: Record<string, string>): string {
  const ct = (
    Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? ''
  ).toLowerCase()
  if (ct.includes('json')) return 'json'
  if (ct.includes('xml')) return 'xml'
  if (ct.includes('html')) return 'html'
  if (ct.includes('javascript')) return 'javascript'
  return 'text'
}

/**
 * Saved examples of one row (`saved_responses`) → v2.1 `response[]` with the
 * example's own request as `originalRequest` (issue #277). The importer maps
 * `response[]` back to saved examples (issue #276).
 */
function postmanResponsesOf(
  db: ReturnType<typeof getDb>,
  ep: ExportEndpointRow,
  itemRequest: PostmanRequest,
): PostmanResponse[] {
  if (!ep.owner_type) return []
  const out: PostmanResponse[] = []
  for (const e of loadExamples(db, ep.owner_type, ep.id)) {
    const r = e.response as {
      status?: number
      statusText?: string
      headers?: Record<string, unknown>
      body?: unknown
      timing?: { total?: number }
    }
    const headers: Record<string, string> = {}
    if (r.headers && typeof r.headers === 'object') {
      for (const [k, v] of Object.entries(r.headers)) headers[k] = v == null ? '' : String(v)
    }
    const c = (e.configured ?? {}) as {
      method?: string
      url?: string
      params?: UiKeyValuePair[]
      headers?: UiKeyValuePair[]
      body?: UiRequestSchema['body']
    }
    const originalRequest: PostmanRequest = e.configured
      ? {
          method: (c.method || e.method || itemRequest.method || 'GET').toUpperCase(),
          header: (c.headers ?? []).map((h) => ({
            key: h.key,
            value: h.value,
            disabled: h.enabled === false ? true : undefined,
          })),
          url: buildPostmanUrl(c.url || e.url || '', c.params ?? []),
          ...(bodyToPostman(c.body) ? { body: bodyToPostman(c.body) } : {}),
        }
      : itemRequest
    const code = e.statusCode ?? (typeof r.status === 'number' ? r.status : undefined)
    out.push({
      name: e.name,
      originalRequest,
      status: r.statusText ?? '',
      code,
      header: Object.entries(headers).map(([key, value]) => ({ key, value })),
      body: typeof r.body === 'string' ? r.body : r.body == null ? '' : JSON.stringify(r.body),
      _postman_previewlanguage: previewLanguage(headers),
      ...(typeof r.timing?.total === 'number' && r.timing.total > 0
        ? { responseTime: r.timing.total }
        : {}),
    })
  }
  return out
}

/** Build a Postman v2.1 collection from folder + endpoint rows (shared by project & suite export). */
function buildPostmanCollection(
  name: string,
  description: string | null,
  folders: ExportFolderRow[],
  endpoints: ExportEndpointRow[],
  variables?: PostmanVariable[],
  /** Project-level pre/test scripts → collection-level `event` (issue #270). */
  collectionScripts?: ProjectScripts,
  /**
   * Issue #277: `info._postman_id` (stable — the project / suite id) and
   * the saved examples of each row as `response[]`.
   */
  extra: {
    postmanId?: string
    responsesOf?: (ep: ExportEndpointRow, request: PostmanRequest) => PostmanResponse[]
  } = {},
): PostmanCollection {
  type PostmanFolderNode = PostmanItem & {
    auth?: ReturnType<typeof authToPostman>
    event?: PostmanScriptEvent[]
  }
  const folderMap = new Map<string, PostmanItem>()
  const rootItems: PostmanItem[] = []

  for (const folder of folders) {
    const node: PostmanFolderNode = { name: folder.name, item: [] }
    // Suite folders carry cascade auth/scripts → Postman folder-level auth + event.
    if (folder.auth) {
      try {
        const a = authToPostman(JSON.parse(folder.auth) as UiRequestSchema['auth'])
        if (a) node.auth = a
      } catch {
        /* malformed folder auth — skip rather than abort the export */
      }
    }
    const fEvents = scriptsToPostmanEvents(folder.pre_script, folder.post_script)
    if (fEvents.length > 0) node.event = fEvents
    folderMap.set(folder.id, node)
  }

  for (const folder of folders) {
    const node = folderMap.get(folder.id)
    if (!node) continue
    if (folder.parent_id && folderMap.has(folder.parent_id)) {
      folderMap.get(folder.parent_id)!.item!.push(node)
    } else {
      rootItems.push(node)
    }
  }

  for (const ep of endpoints) {
    const method = (ep.method ?? 'GET').toUpperCase()
    let schema: UiRequestSchema = {}
    if (ep.request_schema) {
      try {
        schema = JSON.parse(ep.request_schema) as UiRequestSchema
      } catch {
        schema = {}
      }
    }
    const url = schema.url ?? ep.path

    const request: PostmanRequest = {
      method,
      header: (schema.headers ?? []).map((h) => ({
        key: h.key,
        value: h.value,
        description: h.description,
        disabled: h.enabled === false ? true : undefined,
      })),
      url: buildPostmanUrl(url, schema.params, readPathVariables(schema)),
      description: ep.description ?? undefined,
    }
    const item: PostmanItem = { name: ep.name, request }

    const body = bodyToPostman(schema.body)
    if (body) request.body = body
    const auth = authToPostman(schema.auth)
    if (auth) request.auth = auth
    // An explicit "No auth" must survive the trip: without a block the
    // request would inherit the folder / collection auth on re-import
    // (issue #276 — imports now keep inheritance instead of baking).
    else if (schema.auth?.type === 'none') request.auth = { type: 'noauth' }

    const itemAssertions = exportRowAssertions(ep, schema)

    // Pre-request and test scripts → Postman event[]. The Tests-tab rows ride
    // in the test script as generated pm.test code (issue #270) — Postman and
    // Newman ignore x-apinizer, so without it the checks never ran there.
    const events = scriptsToPostmanEvents(
      schema.preScript,
      withAssertionScript(schema.postScript, itemAssertions, 'pm'),
    )
    if (events.length > 0) {
      ;(item as PostmanItem & { event?: PostmanScriptEvent[] }).event = events
    }

    // Request settings → protocolProfileBehavior; saved examples → response[]
    // (issue #277) — both read back by the importer (issue #276).
    const ppb = ppbFromSettings(schema)
    if (ppb) item.protocolProfileBehavior = ppb
    const responses = extra.responsesOf?.(ep, request) ?? []
    if (responses.length > 0) item.response = responses

    // ── Apinizer interop: attach x-apinizer when there's carryable fidelity ──
    // We only attach the extension when there's something Apinizer can
    // actually carry (mapped assertions or a timeout) so pure Postman exports
    // stay clean.
    const xaAssertions = assertionsToXApinizer(itemAssertions)
    // `timeout` (ms) is the request's own timeout (issue #185); rows imported
    // before it carry the legacy `timeoutSeconds` — `readRequestSettings`
    // reads both. Apinizer takes whole seconds; 0 (= no limit) is not sent.
    const ownSettings = readRequestSettings(schema)
    const ownTimeout = ownSettings.timeout
    const timeoutSeconds =
      ownTimeout !== undefined && ownTimeout > 0
        ? Math.max(1, Math.round(ownTimeout / 1000))
        : undefined
    // Critical (issue #304) has no Postman field — it rides in x-apinizer, the
    // same carrier as the timeout, and the v2 importer reads it back.
    const critical = ownSettings.critical === true
    if (xaAssertions.length > 0 || timeoutSeconds !== undefined || critical) {
      const { apiType, testType } = protocolToApinizerTypes(ep.protocol ?? undefined)
      const ext: XApinizerExtension = {
        schemaVersion: '1.0',
        source: 'testnizer',
        testType,
        apiType,
      }
      const rowType = bodyTypeToApinizerRowType(schema.body?.type)
      if (rowType) ext.bodyRowType = rowType
      if (timeoutSeconds !== undefined) ext.timeoutSeconds = timeoutSeconds
      if (critical) ext.critical = true
      if (xaAssertions.length > 0) ext.assertions = xaAssertions
      ;(item as PostmanItem)['x-apinizer'] = ext
    }

    if (ep.folder_id && folderMap.has(ep.folder_id)) {
      folderMap.get(ep.folder_id)!.item!.push(item)
    } else {
      rootItems.push(item)
    }
  }

  // Issue #257: each level in APIs-tree order (root: folders first; inside a
  // folder: requests first). The rows already arrive endpoints-then-saved, so
  // the requests keep their order. A suite export reorders on top of this.
  const inTreeOrder = (list: PostmanItem[], atRoot: boolean): PostmanItem[] => {
    for (const node of list) if (node.item) node.item = inTreeOrder(node.item, false)
    return orderTreeLevel(
      {
        folders: list.filter((n) => !!n.item),
        endpoints: list.filter((n) => !n.item),
        savedRequests: [],
      },
      atRoot,
    )
  }

  const collection: PostmanCollection = {
    info: {
      ...(extra.postmanId ? { _postman_id: extra.postmanId } : {}),
      name,
      description: description ?? undefined,
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    item: inTreeOrder(rootItems, true),
  }
  if (variables) collection.variable = variables
  const collectionEvents = scriptsToPostmanEvents(
    collectionScripts?.preScript,
    collectionScripts?.testScript,
  )
  if (collectionEvents.length > 0) collection.event = collectionEvents
  return collection
}

/**
 * Postman v2.1 collection of a project — endpoints AND Ctrl+S-saved requests
 * in their folders (issue #197). Rows Postman cannot carry are `skipped`.
 */
export function buildPostmanProjectExport(projectId: string): CollectionExportResult {
  const db = getDb()

  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
    | { name: string; description: string | null }
    | undefined
  if (!project) throw new Error('Project not found')

  // Folder auth + pre/post scripts cascade on Send and Run (issue #270) — the
  // collection carries them as folder-level auth / event, like a suite export.
  const folders = db
    .prepare(
      `SELECT id, parent_id, name, auth, pre_script, post_script
       FROM folders WHERE project_id = ? ORDER BY sort_order ASC`,
    )
    .all(projectId) as ExportFolderRow[]
  const { rows: endpoints, skipped } = partitionExportable(loadProjectExportRows(db, projectId))
  const notes = connectionInitNotes(endpoints, 'Postman v2.1')

  const collection = buildPostmanCollection(
    project.name,
    project.description ?? null,
    folders,
    endpoints,
    collectPostmanVariables(projectId),
    readProjectScripts(projectId),
    {
      postmanId: projectId,
      responsesOf: (ep, request) => postmanResponsesOf(db, ep, request),
    },
  )
  const projectAuth = readProjectAuthForExport(projectId)
  if (projectAuth) collection.auth = projectAuth
  return { content: JSON.stringify(collection, null, 2), skipped, notes }
}

/**
 * Project auth → collection-level `auth` (issue #276: a Postman import keeps
 * the collection auth on the project when it can, so the export must give it
 * back or the inheriting requests lose their auth). Literal credentials are
 * blanked — project-auth credentials never leave the machine (issue #177
 * rule 5, same filter as the project file); `{{variable}}` references travel.
 */
/**
 * The project auth as an AuthConfig, literal credentials blanked (#177 rule
 * 5) — what a file export may carry. `null` when the project sets none.
 */
function readProjectAuthConfig(projectId: string): AuthConfigLike | null {
  let raw: unknown
  try {
    raw = readSharedProjectSettings(projectId)
  } catch {
    return null
  }
  if (!raw) return null
  const stripped = stripProjectSharedSettings(JSON.stringify(raw))
  const settings =
    typeof stripped === 'string' ? (JSON.parse(stripped) as Record<string, unknown>) : null
  return projectAuthToAuthConfig(settings?.auth as StoredProjectAuth | undefined)
}

function readProjectAuthForExport(projectId: string): PostmanAuth | undefined {
  const config = readProjectAuthConfig(projectId)
  return config ? authToPostman(config as UiRequestSchema['auth']) : undefined
}

/** The Postman v2.1 collection text of a project (see `buildPostmanProjectExport`). */
export function exportAsPostman(projectId: string): string {
  return buildPostmanProjectExport(projectId).content
}

/**
 * Export a test suite as a Postman v2.1 collection. Suite items carry their
 * full request snapshot inline (url + request_schema), and suite folders carry
 * cascade auth / pre / post scripts — both round-trip into the collection so the
 * suite runs in Postman the way it does here.
 */
export function buildPostmanSuiteExport(suiteId: string): CollectionExportResult {
  const db = getDb()

  const suite = db.prepare('SELECT * FROM test_suites WHERE id = ?').get(suiteId) as
    | { name: string; description: string | null; project_id: string }
    | undefined
  if (!suite) throw new Error('Test suite not found')

  // Execution order (src/shared/suite-order.ts): folders in tree order, items
  // depth-first. A suite-wide `ORDER BY sort_order` interleaved folders.
  const folders = orderSuiteFolders(
    db
      .prepare(
        `SELECT id, parent_id, name, sort_order, created_at, auth, pre_script, post_script
         FROM test_suite_folders WHERE suite_id = ? ORDER BY sort_order ASC, created_at ASC`,
      )
      .all(suiteId) as Array<ExportFolderRow & { sort_order: number; created_at: number }>,
  )
  const items = orderSuiteItems(
    db
      .prepare(
        'SELECT * FROM test_suite_items WHERE suite_id = ? ORDER BY sort_order ASC, created_at ASC',
      )
      .all(suiteId) as Array<{
      id: string
      folder_id: string | null
      method: string | null
      url: string | null
      name: string
      request_schema: string | null
      assertions: string | null
      protocol: string | null
      sort_order: number
      created_at: number
    }>,
    folders,
  )
  const endpoints: ExportEndpointRow[] = items.map((it) =>
    endpointToExportRow({
      id: it.id,
      folder_id: it.folder_id,
      method: it.method,
      path: it.url ?? '',
      name: it.name,
      description: null,
      request_schema: it.request_schema,
      // Suite items carry assertions in their own column → thread so the
      // x-apinizer export can emit them.
      assertions: it.assertions,
      protocol: it.protocol,
      owner_type: 'test_suite_item' as const,
    }),
  )
  const { rows, skipped } = partitionExportable(endpoints)

  const collection = buildPostmanCollection(
    suite.name,
    suite.description ?? null,
    folders,
    rows,
    collectPostmanVariables(suite.project_id),
    // A suite Run cascades its project's scripts too.
    readProjectScripts(suite.project_id),
    {
      postmanId: suiteId,
      responsesOf: (ep, request) => postmanResponsesOf(db, ep, request),
    },
  )
  // Postman runs a collection in array order. The builder lists a level's
  // folders before its requests; a suite runs a level's own requests first,
  // so reorder each level to match — the file then runs in Postman / Newman
  // exactly as it does in Testnizer.
  const requestsFirst = (list: PostmanItem[]): PostmanItem[] => {
    for (const node of list) if (node.item) node.item = requestsFirst(node.item)
    return [...list.filter((n) => !n.item), ...list.filter((n) => !!n.item)]
  }
  collection.item = requestsFirst(collection.item)
  return {
    content: JSON.stringify(collection, null, 2),
    skipped,
    notes: connectionInitNotes(rows, 'Postman v2.1'),
  }
}

/** The Postman v2.1 collection text of a test suite (see `buildPostmanSuiteExport`). */
export function exportSuiteAsPostman(suiteId: string): string {
  return buildPostmanSuiteExport(suiteId).content
}

// ─── cURL Types ─────────────────────────────────────────────

interface CurlExportRequest {
  method: string
  url: string
  headers?: Array<{ key: string; value: string; enabled: boolean }>
  body?: {
    type: string
    content?: string
    formData?: Array<{
      key: string
      value: string
      enabled: boolean
      type?: 'text' | 'file'
      filePath?: string
    }>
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
  /** `:name` path variable values (issue #276) — substituted into the URL. */
  pathVariables?: PathVariableLike[]
  /**
   * The stored request this is (optional). With it, an `inherit` (or absent)
   * auth resolves through the folder chain / project like Send and Run.
   */
  endpointId?: string
  savedRequestId?: string
  testSuiteItemId?: string
  projectId?: string
}

/** `export:curl` input with `inherit` auth replaced by the effective one. */
export async function withEffectiveCurlAuth(
  request: CurlExportRequest,
): Promise<CurlExportRequest> {
  const ref: StoredRequestRef | null = request.endpointId
    ? { endpointId: request.endpointId }
    : request.savedRequestId
      ? { savedRequestId: request.savedRequestId }
      : request.testSuiteItemId
        ? { testSuiteItemId: request.testSuiteItemId }
        : null
  const inherits = !request.auth || request.auth.type === 'inherit'
  // 'apiKey' rows from a 1.6.0 OpenAPI import read as 'api-key' (issue #336).
  if (!ref || !inherits) return { ...request, auth: normalizeAuthConfig(request.auth) }
  const auth = await resolveStoredRequestAuth(
    ref,
    request.auth as AuthConfigLike | undefined,
    request.projectId,
  )
  return { ...request, auth: (auth ?? undefined) as CurlExportRequest['auth'] }
}

// ─── cURL Import ────────────────────────────────────────────
//
// The parser lives in `src/shared/curl/` (issue #279) — ONE parser for this
// importer and the renderer's URL-bar paste (issue #278), in all three shell
// dialects (bash / Windows CMD / PowerShell). This file only persists what
// `curlToRequest` returns, in the same row shape the HAR importer writes:
// `request_schema = { method, url, params?, headers?, body?, auth?, …settings }`
// (the old importer kept only the pathname in `path` and no `url`, so an
// imported request opened as `/users/42` and could not be sent).

function importCurl(
  projectId: string,
  curlCommand: string,
  parentFolderId: string | null = null,
): ImportResult {
  const db = getDb()
  const now = Date.now()

  // Reject input that obviously isn't a cURL command before parsing —
  // protects against the same wrong-file-type confusion as the Postman /
  // Insomnia importers (v1.4.6). A real cURL starts with `curl` / `curl.exe`
  // (optionally after a `$ ` / `PS> ` prompt or PowerShell's `&`). Anything
  // else gets a single generic message.
  if (!startsWithCurl(curlCommand || '')) {
    return {
      success: false,
      error: "This is not a cURL command. You can't upload this file type from here.",
    }
  }

  const parsed = parseCurl(curlCommand)
  if (!parsed.url) {
    return { success: false, error: 'No URL found in cURL command' }
  }
  const req = curlToRequest(parsed, { makeId: randomUUID })

  const endpointId = randomUUID()
  let path = ''
  try {
    path = new URL(req.url).pathname
  } catch {
    path = req.url
  }
  const name = `${req.method} ${path}`

  const requestSchema: Record<string, unknown> = { method: req.method, url: req.url }
  if (req.params.length > 0) requestSchema.params = req.params
  if (req.headers.length > 0) requestSchema.headers = req.headers
  if (req.body.type !== 'none') requestSchema.body = req.body
  if (req.auth) requestSchema.auth = req.auth
  // A curl flag is an explicit choice: `-L` keeps its issue #287 marker (a
  // bare stored `true` reads as "inherit").
  Object.assign(requestSchema, req.settings, encodeFollowRedirects(req.settings.followRedirects))

  db.prepare(
    `
    INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    endpointId,
    projectId,
    parentFolderId,
    name,
    null,
    'http',
    req.method,
    path,
    'developing',
    JSON.stringify(requestSchema),
    null,
    0,
    now,
    now,
  )

  const warnings = req.warnings.map((w) => w.message)
  return {
    success: true,
    collectionId: projectId,
    endpointCount: 1,
    folderCount: 0,
    warnings: warnings.length > 0 ? warnings : undefined,
  }
}

/**
 * The pre-#279 parse shape, kept for callers / tests that read it. Built
 * from the shared parser: `headers` as a map (last value wins), the implicit
 * urlencoded Content-Type curl sends for `-d`, `-b` as a string.
 */
interface ParsedCurlLegacy {
  method: string
  url: string
  headers: Record<string, string>
  body?: string
  formData?: Array<{
    key: string
    value: string
    type?: 'text' | 'file'
    filePath?: string
  }>
  auth?: {
    type: string
    basic?: { username: string; password: string }
    digest?: { username: string; password: string }
    ntlm?: { username: string; password: string }
  }
  insecure: boolean
  cookies?: string
}

/** @deprecated Use `parseCurl` + `curlToRequest` from `src/shared/curl`. */
export function parseCurlCommand(command: string): ParsedCurlLegacy {
  const p = parseCurl(command)
  const headers: Record<string, string> = {}
  for (const h of p.headers) headers[h.key] = h.value
  const result: ParsedCurlLegacy = { method: p.method, url: p.url, headers, insecure: p.insecure }
  if (p.body !== undefined) {
    result.body = p.body
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
    }
  }
  if (p.form.length > 0) {
    result.formData = p.form.map((f) =>
      f.kind === 'file'
        ? { key: f.name, value: f.value, type: 'file' as const, filePath: f.path }
        : { key: f.name, value: f.value, type: 'text' as const },
    )
  }
  if (p.user) {
    const creds = { username: p.user.username, password: p.user.password }
    if (p.authScheme === 'digest') result.auth = { type: 'digest', digest: creds }
    else if (p.authScheme === 'ntlm') result.auth = { type: 'ntlm', ntlm: creds }
    else result.auth = { type: 'basic', basic: creds }
  }
  if (p.cookies.length > 0) result.cookies = p.cookies.join('; ')
  return result
}

/** @deprecated POSIX-shell tokens of a command (`tokenizeShell(text, 'bash')`). */
export function tokenizeCurl(command: string): string[] {
  return tokenizeShell(command, 'bash').tokens
}

// ─── cURL Export ────────────────────────────────────────────

/**
 * `export:curl` — a bash command, one option per line. Quoting is the shared
 * `renderCurl` (`src/shared/curl/generate.ts`): every user-controlled string
 * (URL, header values, cookies, passwords, body content, form values) is a
 * single-quoted bash word with `'` → `'\''`.
 */
export function exportAsCurl(request: CurlExportRequest): string {
  const args: CurlArg[] = []

  if (request.method && request.method !== 'GET') {
    args.push({ flag: '-X', value: request.method.toUpperCase(), literal: true })
  }
  // `:name` path segments (issue #276) — the helper Send and Run use.
  let url = applyPathVariables(request.url, request.pathVariables)
  const apiKey = request.auth?.type === 'api-key' ? request.auth.apiKey : undefined
  if (apiKey?.key && apiKey.in === 'query') {
    const pair = `${encodeURIComponent(apiKey.key)}=${encodeURIComponent(apiKey.value ?? '')}`
    url = url.includes('?') ? `${url}&${pair}` : `${url}?${pair}`
  }
  args.push({ value: url })

  for (const h of request.headers ?? []) {
    if (h.enabled && h.key) args.push({ flag: '-H', value: `${h.key}: ${h.value}` })
  }
  if (apiKey?.key && apiKey.in !== 'query') {
    args.push({ flag: '-H', value: `${apiKey.key}: ${apiKey.value ?? ''}` })
  }

  if (request.auth?.type === 'basic' && request.auth.basic) {
    args.push({
      flag: '-u',
      value: `${request.auth.basic.username}:${request.auth.basic.password}`,
    })
  } else if (request.auth?.type === 'bearer' && request.auth.bearer) {
    const prefix = request.auth.bearer.prefix || 'Bearer'
    args.push({ flag: '-H', value: `Authorization: ${prefix} ${request.auth.bearer.token}` })
  }

  const body = request.body
  if (body && body.type !== 'none') {
    switch (body.type) {
      case 'json':
      case 'xml':
      case 'text':
      case 'html':
      case 'javascript':
        if (body.content) args.push({ flag: '-d', value: body.content })
        break
      case 'urlencoded':
        for (const item of body.urlEncoded ?? []) {
          if (item.enabled)
            args.push({ flag: '--data-urlencode', value: `${item.key}=${item.value}` })
        }
        break
      case 'form-data':
        for (const item of body.formData ?? []) {
          if (!item.enabled) continue
          // cURL convention for file uploads: -F 'field=@/path/to/file'
          if (item.type === 'file' && item.filePath) {
            args.push({ flag: '-F', value: `${item.key}=@${item.filePath}` })
          } else {
            args.push({ flag: '-F', value: `${item.key}=${item.value}` })
          }
        }
        break
    }
  }

  if (request.cookies) args.push({ flag: '-b', value: request.cookies })
  if (request.sslVerification === false) args.push({ flag: '-k' })

  return renderCurl(args, { dialect: 'bash', inline: 0 })
}

// ─── HAR Types ──────────────────────────────────────────────

interface HarLog {
  log: {
    version: string
    entries: HarEntry[]
  }
}

interface HarEntry {
  request: {
    method: string
    url: string
    httpVersion?: string
    // HAR 1.2 doesn't define a `disabled` field, but some exporters (e.g.
    // browser extensions, request capture tools) include one — honor it on
    // import so a captured-but-disabled header doesn't get re-sent on replay.
    headers: Array<{ name: string; value: string; disabled?: boolean }>
    queryString: Array<{ name: string; value: string; disabled?: boolean }>
    postData?: {
      mimeType?: string
      text?: string
      params?: Array<{ name: string; value: string; disabled?: boolean }>
    }
  }
  response?: {
    status: number
    statusText?: string
    headers?: Array<{ name: string; value: string }>
    content?: {
      size?: number
      mimeType?: string
      text?: string
    }
  }
  time?: number
  timings?: {
    send?: number
    wait?: number
    receive?: number
  }
}

// ─── HAR Import ─────────────────────────────────────────────

type HarEntryRow = { name: string; value: string; disabled?: boolean }

async function importHar(
  projectId: string,
  content: string,
  folderId: string | null = null,
): Promise<ImportResult> {
  const warnings: string[] = []
  let har: HarLog

  try {
    har = parseJsonFile(content, 'HAR file') as HarLog
  } catch (e) {
    return {
      success: false,
      error:
        e instanceof InputDocumentError && !/not JSON/.test(e.message)
          ? e.message
          : 'Failed to parse HAR file as JSON',
    }
  }

  if (!isRecord(har) || !isRecord(har.log) || har.log.version !== '1.2') {
    return { success: false, error: 'Not a valid HAR 1.2 file (expected log.version === "1.2")' }
  }

  if (!Array.isArray(har.log.entries) || har.log.entries.length === 0) {
    return { success: false, error: 'HAR file contains no entries' }
  }

  const db = getDb()
  const now = Date.now()
  let endpointCount = 0
  /** `{name, value}` rows of an entry; one without a name is skipped, and said so. */
  const namedRows = <T extends { name: string; value: string; disabled?: boolean }>(
    rows: unknown,
    what: string,
    where: string,
  ): T[] => {
    if (rows === undefined || rows === null) return []
    const list = Array.isArray(rows) ? rows : []
    const good = list.filter((r): r is T => isRecord(r) && isText(r.name))
    if (good.length < list.length || !Array.isArray(rows)) {
      warnings.push(`${where}: skipped ${what} with no name.`)
    }
    return good.map((r) => ({ ...r, value: defaultText(r.value) }))
  }

  db.transaction(() => {
    for (const entry of har.log.entries) {
      const req = isRecord(entry) ? entry.request : undefined
      if (!isRecord(req) || !isText(req.url) || !req.url) {
        warnings.push('Skipped entry with missing URL')
        continue
      }

      const method = textOf(req.method, 'GET').toUpperCase() || 'GET'
      let path = ''
      let urlForName = req.url

      try {
        const parsedUrl = new URL(req.url)
        path = parsedUrl.pathname
        urlForName = parsedUrl.pathname
      } catch {
        path = req.url
      }

      const endpointId = randomUUID()
      const name = `${method} ${urlForName}`

      const requestSchema: Record<string, unknown> = { method, url: req.url }

      // Query string parameters → KeyValuePair[]
      const queryRows = namedRows<HarEntryRow>(req.queryString, 'a query parameter', name)
      if (queryRows.length > 0) {
        requestSchema.params = queryRows.map((q) => ({
          id: genKvId(),
          key: q.name,
          value: q.value,
          enabled: !q.disabled,
        }))
      }

      // Headers → KeyValuePair[]
      const headerRows = namedRows<HarEntryRow>(req.headers, 'a header', name)
      if (headerRows.length > 0) {
        const headerList: Array<{
          id: string
          key: string
          value: string
          enabled: boolean
        }> = []
        for (const h of headerRows) {
          const lowerName = h.name.toLowerCase()
          if (lowerName.startsWith(':') || lowerName === 'host' || lowerName === 'connection') {
            continue
          }
          headerList.push({ id: genKvId(), key: h.name, value: h.value, enabled: !h.disabled })
        }
        if (headerList.length > 0) requestSchema.headers = headerList
      }

      // Body → RequestBody (UI shape)
      if (isRecord(req.postData)) {
        const postData = req.postData
        const mimeType = textOf(postData.mimeType)
        const params = namedRows<HarEntryRow>(postData.params, 'a form field', name)
        const text = textOf(postData.text)
        if (text && text.length <= 1_000_000) {
          let bodyType: 'json' | 'xml' | 'html' | 'text' | 'javascript' | 'urlencoded' = 'text'
          if (mimeType.includes('json')) bodyType = 'json'
          else if (mimeType.includes('xml')) bodyType = 'xml'
          else if (mimeType.includes('html')) bodyType = 'html'
          else if (mimeType.includes('javascript')) bodyType = 'javascript'
          else if (mimeType.includes('x-www-form-urlencoded')) bodyType = 'urlencoded'
          if (bodyType === 'urlencoded' && params.length > 0) {
            requestSchema.body = {
              type: 'urlencoded',
              urlEncoded: params.map((p) => ({
                id: genKvId(),
                key: p.name,
                value: p.value,
                enabled: !p.disabled,
              })),
            }
          } else {
            requestSchema.body = { type: bodyType, content: text }
          }
        } else if (params.length > 0) {
          requestSchema.body = {
            type: 'urlencoded',
            urlEncoded: params.map((p) => ({
              id: genKvId(),
              key: p.name,
              value: p.value,
              enabled: !p.disabled,
            })),
          }
        } else if (text.length > 1_000_000) {
          warnings.push(`Skipped large body for ${method} ${path} (${text.length} bytes)`)
        }
      }

      // Map response status as metadata
      const responseSchemas: Record<string, unknown> = {}
      if (isRecord(entry.response)) {
        const statusCode = String(entry.response.status)
        responseSchemas[statusCode] = {
          description: textOf(entry.response.statusText, 'Response') || 'Response',
        }
      }

      db.prepare(
        `
      INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      ).run(
        endpointId,
        projectId,
        folderId,
        name,
        null,
        'http',
        method,
        path,
        'developing',
        Object.keys(requestSchema).length > 0 ? JSON.stringify(requestSchema) : null,
        Object.keys(responseSchemas).length > 0 ? JSON.stringify(responseSchemas) : null,
        endpointCount,
        now,
        now,
      )
      endpointCount++
    }
  })()

  if (endpointCount === 0) {
    warnings.push('No valid entries found in HAR file')
  }

  return {
    success: true,
    collectionId: projectId,
    endpointCount,
    folderCount: 0,
    warnings: warnings.length > 0 ? warnings : undefined,
  }
}

// ─── Insomnia Types ─────────────────────────────────────────

interface InsomniaExport {
  __export_format?: number
  __export_date?: string
  __export_source?: string
  _type?: string
  resources?: InsomniaResource[]
}

interface InsomniaResource {
  _id: string
  _type: string
  parentId?: string
  name?: string
  description?: string
  url?: string
  method?: string
  body?: InsomniaBody
  headers?: Array<{ name: string; value: string; disabled?: boolean }>
  parameters?: Array<{ name: string; value: string; disabled?: boolean; type?: string }>
  authentication?: InsomniaAuth
  data?: Array<{ name: string; value: string }>
  preRequestScript?: string
  afterResponseScript?: string
  /** v4 spelling of the sibling sort key (v5 nests it under meta.sortKey).
   *  Insomnia renders/runs siblings by this ascending — see sortByInsomniaSortKey. */
  metaSortKey?: number
}

interface InsomniaBody {
  mimeType?: string
  text?: string
  /** A "Binary File" body's path (issue #357; Insomnia's model has it on the body). */
  fileName?: string
  params?: Array<{
    name: string
    value: string
    fileName?: string
    type?: string
    disabled?: boolean
  }>
}

interface InsomniaAuth {
  type?: string
  username?: string
  password?: string
  token?: string
  prefix?: string
  key?: string
  value?: string
  addTo?: string
  disabled?: boolean
}

// ─── Insomnia Import ────────────────────────────────────────

// Insomnia v5 (Insomnia 8+) exports YAML with a different shape:
// `type: collection.insomnia.rest/5.0`, `collection: [{ children: [...] }]`,
// `meta: { id, name, ... }`. We accept both v4 JSON and v5 YAML/JSON here.
interface InsomniaV5Doc {
  type?: string
  name?: string
  meta?: { id?: string; name?: string }
  collection?: InsomniaV5Item[]
  /** The collection's BASE environment (`data`) and its switchable sub-environments. */
  environments?: {
    data?: Record<string, unknown>
    name?: string
    subEnvironments?: Array<{ name?: string; data?: Record<string, unknown> }>
  }
  /** Collection-root authentication that every request inherits unless it
   *  carries (or a closer folder carries) its own block. */
  authentication?: InsomniaAuth
}

interface InsomniaV5Item {
  meta?: { id?: string; name?: string; sortKey?: number }
  name?: string
  url?: string
  method?: string
  headers?: Array<{ name: string; value: string; disabled?: boolean }>
  parameters?: Array<{ name: string; value: string; disabled?: boolean }>
  body?: InsomniaBody
  authentication?: InsomniaAuth
  description?: string
  children?: InsomniaV5Item[] // request groups
  scripts?: { preRequest?: string; afterResponse?: string }
}

/**
 * Insomnia renders and *runs* a folder's children ordered by `meta.sortKey`
 * ascending (more-negative first), NOT by their position in the exported YAML
 * array — the two routinely disagree. Importing in raw array order therefore
 * scrambled folders/requests, so a Run fired them out of sequence and
 * order-dependent chains (token setup → protected calls) broke. Sort every
 * sibling level by sortKey; stable on the original index so items that share or
 * lack a key keep their array order.
 */
function sortByInsomniaSortKey<T extends { meta?: { sortKey?: number }; metaSortKey?: number }>(
  items: T[],
): T[] {
  // v4 `resources` can contain null/garbage entries (the importer filters them
  // AFTER sorting), so guard before touching .meta / .metaSortKey.
  const keyOf = (it: T): number => {
    if (!it || typeof it !== 'object') return 0
    if (typeof it.meta?.sortKey === 'number') return it.meta.sortKey
    if (typeof it.metaSortKey === 'number') return it.metaSortKey
    return 0
  }
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => keyOf(a.item) - keyOf(b.item) || a.index - b.index)
    .map((entry) => entry.item)
}

function isInsomniaV5(doc: unknown): doc is InsomniaV5Doc {
  if (!doc || typeof doc !== 'object') return false
  const d = doc as Record<string, unknown>
  // Insomnia 8+ exports several document subtypes under the same shape:
  // `collection.insomnia.rest`, `spec.insomnia.rest` (OpenAPI-spec-wrapped
  // collections), and `proxy.insomnia.rest`. All carry a `collection: [...]`
  // array we can walk, so we accept any of them rather than blocking the
  // user with an "unknown format" error.
  return (
    typeof d.type === 'string' && /\binsomnia\.rest\b/.test(d.type) && Array.isArray(d.collection)
  )
}

/**
 * v5 environment exports are YAML with `type: environment.insomnia.rest/5.0`
 * and a top-level `data` map (`{ key: value }`). Detected separately from
 * collections so they can route to the environment importer instead of
 * falling through to v4 and erroring with "Insomnia v4 export contains no
 * resources" — the v1.3.1 M12 bug.
 */
function isInsomniaV5Environment(doc: unknown): doc is {
  type: string
  name?: string
  data?: Record<string, unknown>
} {
  if (!doc || typeof doc !== 'object') return false
  const d = doc as Record<string, unknown>
  return (
    typeof d.type === 'string' && /\benvironment\.insomnia\.rest\b/.test(d.type) && isRecord(d.data)
  )
}

export async function importInsomnia(
  projectId: string,
  content: string,
  rootFolderId: string | null = null,
): Promise<ImportResult> {
  const warnings: string[] = []
  let doc: unknown

  // Try JSON first; fall back to YAML for v5 exports.
  try {
    doc = parseJsonOrYamlBounded(content, 'Insomnia export')
  } catch (e) {
    if (e instanceof InputDocumentError) return { success: false, error: e.message }
    return {
      success: false,
      error: 'Failed to parse Insomnia export (not valid JSON or YAML): ' + (e as Error).message,
    }
  }

  if (!isRecord(doc)) {
    return { success: false, error: 'This file is not an Insomnia export.' }
  }

  if (isInsomniaV5Environment(doc)) {
    return {
      success: false,
      error:
        "This file is not an Insomnia request collection. You can't upload this file type from here.",
    }
  }
  if (isInsomniaV5(doc)) {
    const v5 = doc
    return getDb().transaction(() => importInsomniaV5(projectId, v5, rootFolderId, warnings))()
  }
  const v4 = doc as InsomniaExport
  return getDb().transaction(() => importInsomniaV4(projectId, v4, rootFolderId, warnings))()
}

/**
 * Import an Insomnia v5 environment YAML export. Creates (or replaces) a
 * project-scoped environment whose name matches the export's `name`. The
 * variables live under `data` as a flat `{ key: value }` map. Falls back to
 * the file's logical name when `name` is missing.
 */
function importInsomniaV5Environment(
  projectId: string,
  doc: { type: string; name?: string; data?: Record<string, unknown> },
  warnings: string[],
): ImportResult & { environmentId?: string; environmentName?: string } {
  const db = getDb()
  const now = Date.now()
  const envName = textOf(doc.name) || 'Imported Insomnia Environment'

  const projectRow = db.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(projectId) as
    | { workspace_id: string }
    | undefined
  if (!projectRow) {
    return { success: false, error: 'Project not found: ' + projectId }
  }

  const existing = db
    .prepare('SELECT id FROM environments WHERE project_id = ? AND name = ?')
    .get(projectId, envName) as { id: string } | undefined

  let envId: string
  if (existing) {
    envId = existing.id
    db.prepare('DELETE FROM environment_variables WHERE environment_id = ?').run(envId)
  } else {
    envId = randomUUID()
    const hasActive = db
      .prepare('SELECT 1 AS x FROM environments WHERE project_id = ? AND is_active = 1')
      .get(projectId) as { x: number } | undefined
    db.prepare(
      `INSERT INTO environments (id, workspace_id, project_id, name, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(envId, projectRow.workspace_id, projectId, envName, hasActive ? 0 : 1, now, now)
  }

  const insertVar = db.prepare(
    `INSERT INTO environment_variables (id, environment_id, key, value, description, enabled, secret, initial_value)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  let varCount = 0
  // `{{ _.x }}` in a value → `{{x}}` (issue #337).
  const kept = new Set<string>()
  for (const [k, v] of Object.entries(doc.data ?? {})) {
    if (!k) continue
    const raw = typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v)
    const stringValue = convertInsomniaText(raw, kept)
    insertVar.run(randomUUID(), envId, k, stringValue, null, 1, 0, stringValue)
    varCount++
  }
  noteInsomniaTemplates(warnings, 'environment', envName, kept)
  if (varCount === 0) {
    warnings.push('Insomnia v5 environment had no variables — created an empty environment.')
  }
  return {
    success: true,
    environmentId: envId,
    environmentName: envName,
    endpointCount: 0,
    folderCount: 0,
    warnings: warnings.length > 0 ? warnings : undefined,
    importWarnings: importWarningsOf(warnings),
  }
}

/**
 * Insomnia stores query parameters in a separate `parameters[]` array and
 * keeps the request `url` clean, whereas Postman's `url.raw` carries the
 * `?query`. Without folding the params back into the URL, an Insomnia-imported
 * request shows no query in the URL bar (issue #12). Append enabled params the
 * same way Postman's raw URL would (unencoded so `{{vars}}` survive).
 */
export function insomniaUrlWithParams(
  url: string,
  params: Array<{ key: string; value: string; enabled: boolean }>,
): string {
  if (url.includes('?')) return url // already carries a query — leave it
  const qs = params
    .filter((p) => p.enabled && p.key.trim() !== '')
    .map((p) => (p.value !== '' ? `${p.key}=${p.value}` : p.key))
    .join('&')
  return qs ? `${url}?${qs}` : url
}

/** Insomnia's `{name, value, disabled}` rows; a row with no name is skipped, and said so. */
function insomniaRows(
  rows: unknown,
  what: string,
  label: string,
  warnings: string[],
): Array<{ id: string; key: string; value: string; enabled: boolean }> {
  if (rows === undefined || rows === null) return []
  const list = Array.isArray(rows) ? rows : []
  const good = list.filter(
    (r): r is { name: string; value?: unknown; disabled?: boolean } =>
      isRecord(r) && isText(r.name),
  )
  if (good.length < list.length || !Array.isArray(rows)) {
    warnings.push(`"${label}": skipped ${what} with no name.`)
  }
  return good.map((r) => ({
    id: genKvId(),
    key: r.name,
    value: defaultText(r.value),
    enabled: !r.disabled,
  }))
}

const scriptText = (script: unknown): string | undefined =>
  isText(script) && script ? normalizeInsomniaScript(script) : undefined

function importInsomniaV4(
  projectId: string,
  doc: InsomniaExport,
  rootFolderId: string | null,
  warnings: string[],
): ImportResult {
  if (!Array.isArray(doc.resources) || doc.resources.length === 0) {
    return { success: false, error: 'Insomnia v4 export contains no resources' }
  }

  if (doc.__export_format && doc.__export_format !== 4) {
    warnings.push(`Unexpected __export_format=${doc.__export_format}; importing best-effort.`)
  }

  // Insomnia renders/runs siblings by metaSortKey ascending, NOT export array
  // order (the two disagree). Sort the flat resource list once so folder + request
  // sort_order (assigned sequentially below) reflects the real execution order —
  // otherwise order-dependent chains (token setup → protected calls) run scrambled.
  const resources = sortByInsomniaSortKey(doc.resources)
  const db = getDb()
  const now = Date.now()
  let endpointCount = 0
  let folderCount = 0
  const endpointIds: string[] = []
  const suggestedEnvVars: Record<string, string> = {}

  const folderMap = new Map<string, string>()

  // First pass: create folders. Insomnia v4 lists resources flat with parentId
  // pointers, and parents may appear after children — so we do this in two
  // passes (first create, then re-parent). Folder-level auth + scripts are
  // persisted so the suite importer can cascade them at run time.
  for (const resource of resources) {
    if (!resource || typeof resource !== 'object') continue
    if (resource._type === 'request_group' && resource._id) {
      const folderId = randomUUID()
      const folderName = textOf(resource.name) || 'Folder'
      // `{{ _.x }}` → `{{x}}` (issue #337).
      const kept = new Set<string>()
      const folderAuthUi = convertInsomniaStrings(
        mapInsomniaAuthToUi(resource.authentication),
        kept,
      )
      noteInsomniaTemplates(warnings, 'request', folderName, kept)
      const folderPre = scriptText(resource.preRequestScript) ?? null
      const folderPost = scriptText(resource.afterResponseScript) ?? null
      db.prepare(
        `INSERT INTO folders (id, project_id, parent_id, name, sort_order, auth, pre_script, post_script)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        folderId,
        projectId,
        rootFolderId,
        folderName,
        folderCount,
        folderAuthUi ? JSON.stringify(folderAuthUi) : null,
        folderPre,
        folderPost,
      )
      folderMap.set(resource._id, folderId)
      folderCount++
    }
  }

  for (const resource of resources) {
    if (!resource || typeof resource !== 'object') continue
    if (resource._type === 'request_group' && resource.parentId && resource._id) {
      const folderId = folderMap.get(resource._id)
      const parentFolderId = folderMap.get(resource.parentId) ?? rootFolderId
      if (folderId) {
        db.prepare(`UPDATE folders SET parent_id = ? WHERE id = ?`).run(parentFolderId, folderId)
      }
    }
  }

  for (const resource of resources) {
    if (!resource || typeof resource !== 'object') continue
    if (resource._type !== 'request') continue
    // Insomnia `{{ _.x }}` → `{{x}}` in every templated field (issue #337).
    const kept = new Set<string>()
    const t = <T>(value: T): T => convertInsomniaStrings(value, kept)
    const method = textOf(resource.method, 'GET').toUpperCase()
    const url = t(textOf(resource.url))
    const path = extractPath(url)
    const label = textOf(resource.name) || `${method} ${path}`
    const parentFolderId = resource.parentId
      ? (folderMap.get(resource.parentId) ?? rootFolderId)
      : rootFolderId

    const params = t(insomniaRows(resource.parameters, 'a query parameter', label, warnings))
    const headers = t(insomniaRows(resource.headers, 'a header', label, warnings))
    const body = t(mapInsomniaBodyToUi(isRecord(resource.body) ? resource.body : undefined))
    warnings.push(...absoluteFileWarnings(label, body))
    const auth = t(
      mapInsomniaAuthToUi(isRecord(resource.authentication) ? resource.authentication : undefined),
    )
    noteInsomniaTemplates(warnings, 'request', label, kept)

    const preScript = scriptText(resource.preRequestScript)
    const postScript = scriptText(resource.afterResponseScript)

    const requestSchema: Record<string, unknown> = {
      url: insomniaUrlWithParams(url, params),
      method,
      params,
      headers,
      body,
    }
    if (auth) requestSchema.auth = auth
    if (preScript) requestSchema.preScript = preScript
    if (postScript) requestSchema.postScript = postScript

    const endpointId = randomUUID()
    db.prepare(
      `INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      endpointId,
      projectId,
      parentFolderId,
      label,
      textOf(resource.description) || null,
      'http',
      method,
      path || '/',
      'developing',
      JSON.stringify(requestSchema),
      null,
      endpointCount,
      now,
      now,
    )
    endpointIds.push(endpointId)
    endpointCount++
  }

  // Insomnia v4 environment resources (v1.4.2 #3: they used to land only in
  // `suggestedEnvVars`). The BASE environment — parent is the workspace, not
  // another environment — is the collection's variables and goes to the
  // project variables (issue #281 follow-up: `insomnia.baseEnvironment` reads
  // them); sub-environments stay project environments.
  const projectRow = db.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(projectId) as
    | { workspace_id: string }
    | undefined
  let environmentCount = 0
  const lastEnv: { id: string; name: string } | null = (() => {
    if (!projectRow) return null
    const envResources = resources.filter(
      (r) => r && typeof r === 'object' && (r as InsomniaResource)._type === 'environment',
    ) as Array<InsomniaResource & { name?: string; data?: unknown }>
    const envIds = new Set(envResources.map((r) => r._id).filter(Boolean))
    let last: { id: string; name: string } | null = null
    for (const r of envResources) {
      const rawName = (r.name || '').trim() || 'Imported Insomnia Environment'
      for (const row of insomniaEnvRows(r.data)) suggestedEnvVars[row.key] = row.value
      if (!r.parentId || !envIds.has(r.parentId)) {
        writeInsomniaBaseEnvironment(projectId, projectRow.workspace_id, rawName, r.data, warnings)
      } else {
        last = writeInsomniaSubEnvironment(
          db,
          projectId,
          projectRow.workspace_id,
          rawName,
          r.data,
          warnings,
          now,
        )
      }
      environmentCount++
    }
    return last
  })()

  if (endpointCount === 0 && folderCount === 0 && environmentCount === 0) {
    warnings.push('No request or environment resources found in Insomnia export')
  }

  return {
    success: true,
    collectionId: projectId,
    endpointCount,
    folderCount,
    endpointIds,
    environmentId: lastEnv?.id,
    environmentName: lastEnv?.name,
    suggestedEnvVars: Object.keys(suggestedEnvVars).length > 0 ? suggestedEnvVars : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    importWarnings: importWarningsOf(warnings),
  }
}

function importInsomniaV5(
  projectId: string,
  doc: InsomniaV5Doc,
  rootFolderId: string | null,
  warnings: string[],
): ImportResult {
  const db = getDb()
  const now = Date.now()
  let endpointCount = 0
  let folderCount = 0
  const endpointIds: string[] = []
  const suggestedEnvVars: Record<string, string> = {}

  function walk(
    items: InsomniaV5Item[],
    parentFolderId: string | null,
    inheritedAuth: InsomniaAuth | undefined,
  ): void {
    for (const item of sortByInsomniaSortKey(items)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        warnings.push('Skipped an entry that is not a request or a folder.')
        continue
      }
      const isFolder = Array.isArray(item.children)
      if (isFolder) {
        const folderId = randomUUID()
        // Persist folder-level auth + pre/post scripts so the suite importer can
        // carry them into test_suite_folders and they cascade at run time (the
        // collection's "00 Collection Setup"-style preRequest is folder-scoped).
        // We KEEP the down-cascade into child requests below (childAuth) too, so
        // existing per-request 401 fixes don't regress — belt and suspenders.
        const folderName = textOf(item.name, 'Folder')
        // `{{ _.x }}` → `{{x}}` (issue #337).
        const kept = new Set<string>()
        const folderAuthUi = convertInsomniaStrings(mapInsomniaAuthToUi(item.authentication), kept)
        noteInsomniaTemplates(warnings, 'request', folderName, kept)
        const folderPre = scriptText(item.scripts?.preRequest) ?? null
        const folderPost = scriptText(item.scripts?.afterResponse) ?? null
        db.prepare(
          `INSERT INTO folders (id, project_id, parent_id, name, sort_order, auth, pre_script, post_script)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          folderId,
          projectId,
          parentFolderId,
          folderName,
          folderCount,
          folderAuthUi ? JSON.stringify(folderAuthUi) : null,
          folderPre,
          folderPost,
        )
        folderCount++
        // A folder may carry its own auth that overrides the inherited one for
        // its whole subtree (including an explicit "No Auth" → {type:'none'}).
        // Absent a block, inheritance flows straight through.
        const childAuth = item.authentication !== undefined ? item.authentication : inheritedAuth
        walk(item.children ?? [], folderId, childAuth)
        continue
      }

      // Insomnia `{{ _.x }}` → `{{x}}` in every templated field (issue #337).
      const kept = new Set<string>()
      const t = <T>(value: T): T => convertInsomniaStrings(value, kept)
      const method = textOf(item.method, 'GET').toUpperCase()
      const url = t(textOf(item.url))
      const path = extractPath(url)
      const label = textOf(item.name) || `${method} ${path}`

      const params = t(insomniaRows(item.parameters, 'a query parameter', label, warnings))
      const headers = t(insomniaRows(item.headers, 'a header', label, warnings))
      const body = t(mapInsomniaBodyToUi(isRecord(item.body) ? item.body : undefined))
      warnings.push(...absoluteFileWarnings(label, body))
      // A request with no `authentication` block inherits the nearest ancestor's
      // (folder → collection root). Insomnia exports the common "Bearer
      // {{accessToken}}" once at the collection root and leaves child requests
      // bare; without inheriting it the imported requests sent no Authorization
      // and the server replied 401 "Empty Key" even though the token variable
      // was populated. An explicit `{type:'none'}` still maps to null (override).
      const effectiveAuth = item.authentication !== undefined ? item.authentication : inheritedAuth
      const auth = t(mapInsomniaAuthToUi(effectiveAuth))
      noteInsomniaTemplates(warnings, 'request', label, kept)

      const requestSchema: Record<string, unknown> = {
        url: insomniaUrlWithParams(url, params),
        method,
        params,
        headers,
        body,
      }
      if (auth) requestSchema.auth = auth

      // Insomnia v5 scripts → pm-compatible scripts
      const preScript = scriptText(item.scripts?.preRequest)
      const postScript = scriptText(item.scripts?.afterResponse)
      if (preScript) requestSchema.preScript = preScript
      if (postScript) requestSchema.postScript = postScript

      const endpointId = randomUUID()
      db.prepare(
        `INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        endpointId,
        projectId,
        parentFolderId,
        label,
        textOf(item.description) || null,
        'http',
        method,
        path || '/',
        'developing',
        JSON.stringify(requestSchema),
        null,
        endpointCount,
        now,
        now,
      )
      endpointIds.push(endpointId)
      endpointCount++
    }
  }

  walk(doc.collection ?? [], rootFolderId, doc.authentication)

  // The bundled environments (issue #11: they used to land only in
  // `suggestedEnvVars`). `environments.data` is the collection's BASE
  // environment → the project variables, where `insomnia.baseEnvironment`
  // reads them and which resolve whatever environment is active (issue #281
  // follow-up). `subEnvironments` → project environments.
  let lastEnv: { id: string; name: string } | undefined
  const projectRow = doc.environments
    ? (db.prepare('SELECT workspace_id FROM projects WHERE id = ?').get(projectId) as
        | { workspace_id: string }
        | undefined)
    : undefined
  if (doc.environments && projectRow) {
    const baseName =
      doc.environments.name ||
      (doc.name ? `${doc.name} Environment` : 'Imported Insomnia Environment')
    for (const row of insomniaEnvRows(doc.environments.data)) suggestedEnvVars[row.key] = row.value
    writeInsomniaBaseEnvironment(
      projectId,
      projectRow.workspace_id,
      baseName,
      doc.environments.data,
      warnings,
    )
    const subs = Array.isArray(doc.environments.subEnvironments)
      ? doc.environments.subEnvironments
      : []
    for (const sub of subs) {
      if (!sub || typeof sub !== 'object') continue
      const subName =
        (typeof sub.name === 'string' && sub.name.trim()) || 'Imported Insomnia Environment'
      lastEnv = writeInsomniaSubEnvironment(
        db,
        projectId,
        projectRow.workspace_id,
        subName,
        sub.data,
        warnings,
        now,
      )
    }
  }

  if (endpointCount === 0 && folderCount === 0) {
    warnings.push('No requests or folders found in Insomnia v5 export')
  }

  return {
    success: true,
    collectionId: projectId,
    endpointCount,
    folderCount,
    endpointIds,
    environmentId: lastEnv?.id,
    environmentName: lastEnv?.name,
    suggestedEnvVars: Object.keys(suggestedEnvVars).length > 0 ? suggestedEnvVars : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    importWarnings: importWarningsOf(warnings),
  }
}

/** Map Insomnia body onto the renderer's RequestBody shape. */
export function mapInsomniaBodyToUi(body: InsomniaBody | undefined): {
  type: string
  content?: string
  formData?: Array<{
    id: string
    key: string
    value: string
    enabled: boolean
    type?: 'text' | 'file'
    filePath?: string
  }>
  urlEncoded?: Array<{ id: string; key: string; value: string; enabled: boolean }>
  binaryPath?: string
} {
  if (!body) return { type: 'none' }
  const mime = body.mimeType ?? ''
  // Insomnia's "Binary File" body: the path is `fileName` on the body itself
  // (its model, `insomnia-data/src/models/request.ts`). It used to fall to the
  // default branch and import as no body (issue #357).
  if (
    typeof body.fileName === 'string' &&
    body.fileName !== '' &&
    mime !== 'multipart/form-data' &&
    mime !== 'application/x-www-form-urlencoded'
  ) {
    return { type: 'binary', binaryPath: body.fileName }
  }

  switch (mime) {
    case 'application/json':
      return { type: 'json', content: body.text ?? '' }
    // Insomnia's GraphQL body: `{query, variables, operationName?}` as JSON text.
    case 'application/graphql':
    case 'graphql/json':
      return body.text ? { type: 'json', content: body.text } : { type: 'none' }
    case 'application/xml':
    case 'text/xml':
      return { type: 'xml', content: body.text ?? '' }
    case 'text/html':
      return { type: 'html', content: body.text ?? '' }
    case 'application/javascript':
      return { type: 'javascript', content: body.text ?? '' }
    case 'text/plain':
    case '':
      return body.text ? { type: 'text', content: body.text } : { type: 'none' }
    case 'multipart/form-data':
      return {
        type: 'form-data',
        formData: (body.params ?? []).map((p) => {
          const isFile = (p.type ?? '').toLowerCase() === 'file'
          if (isFile) {
            const fp = p.fileName ?? ''
            const fname = fp ? (fp.split(/[\\/]/).pop() ?? fp) : ''
            return {
              id: genKvId(),
              key: p.name,
              value: fname,
              enabled: !(p as { disabled?: boolean }).disabled,
              type: 'file' as const,
              filePath: fp || undefined,
            }
          }
          return {
            id: genKvId(),
            key: p.name,
            value: p.value ?? p.fileName ?? '',
            enabled: !(p as { disabled?: boolean }).disabled,
            type: 'text' as const,
          }
        }),
      }
    case 'application/x-www-form-urlencoded':
      return {
        type: 'urlencoded',
        urlEncoded: (body.params ?? []).map((p) => ({
          id: genKvId(),
          key: p.name,
          value: p.value ?? '',
          enabled: !(p as { disabled?: boolean }).disabled,
        })),
      }
    default:
      // Unknown mime — preserve raw text under that media type as best-effort.
      return body.text ? { type: 'text', content: body.text } : { type: 'none' }
  }
}

// ─── Insomnia Export ────────────────────────────────────────

function bodyToInsomnia(body: UiRequestSchema['body']): InsomniaBody | undefined {
  if (!body || !body.type || body.type === 'none') return undefined
  // Insomnia represents GraphQL with `mimeType: 'application/graphql'` (or the
  // newer `'graphql/json'`) and a `text` field carrying `{"query","variables"}`.
  // Detect imported-from-Postman GraphQL bodies the same way we do for the
  // Postman exporter so round-tripping doesn't lose the editor mode.
  if (body.type === 'json' && body.content) {
    try {
      const parsed = JSON.parse(body.content) as {
        query?: unknown
        variables?: unknown
        operationName?: unknown
      }
      if (typeof parsed?.query === 'string') {
        return {
          mimeType: 'application/graphql',
          text: JSON.stringify({
            query: parsed.query,
            ...(typeof parsed.operationName === 'string'
              ? { operationName: parsed.operationName }
              : {}),
            variables: parsed.variables ?? {},
          }),
        }
      }
    } catch {
      // Not valid JSON — fall through to raw json export.
    }
  }
  switch (body.type) {
    case 'json':
      return { mimeType: 'application/json', text: body.content ?? '' }
    case 'xml':
      return { mimeType: 'application/xml', text: body.content ?? '' }
    case 'html':
      return { mimeType: 'text/html', text: body.content ?? '' }
    case 'javascript':
      return { mimeType: 'application/javascript', text: body.content ?? '' }
    case 'text':
      return { mimeType: 'text/plain', text: body.content ?? '' }
    case 'form-data':
      return {
        mimeType: 'multipart/form-data',
        params: (body.formData ?? []).map((kv) => {
          const isFile = kv.type === 'file'
          if (isFile) {
            return {
              name: kv.key,
              value: '',
              type: 'file' as const,
              fileName: kv.filePath ?? kv.value ?? '',
              ...(kv.enabled === false ? { disabled: true } : {}),
            }
          }
          return {
            name: kv.key,
            value: kv.value,
            ...(kv.enabled === false ? { disabled: true } : {}),
          }
        }),
      }
    case 'urlencoded':
      return {
        mimeType: 'application/x-www-form-urlencoded',
        params: (body.urlEncoded ?? []).map((kv) => ({
          name: kv.key,
          value: kv.value,
          ...(kv.enabled === false ? { disabled: true } : {}),
        })),
      }
    case 'binary': {
      // Insomnia's "Binary File" body (issue #357); the binary body used to be
      // dropped. A row an older build imported keeps the path in `content`.
      const fileName = binaryBodyPath(body)
      return fileName ? { mimeType: 'application/octet-stream', fileName } : undefined
    }
    default:
      return undefined
  }
}

function authToInsomnia(stored: UiRequestSchema['auth']): InsomniaAuth | undefined {
  // 'apiKey' rows from a 1.6.0 OpenAPI import read as 'api-key' (issue #336).
  const auth = normalizeAuthConfig(stored)
  if (!auth || !auth.type || auth.type === 'none') return undefined
  const t = auth.type as string
  switch (t) {
    case 'basic': {
      const a = (auth.basic ?? {}) as { username?: string; password?: string }
      return { type: 'basic', username: a.username ?? '', password: a.password ?? '' }
    }
    case 'bearer': {
      const a = (auth.bearer ?? {}) as { token?: string; prefix?: string }
      return { type: 'bearer', token: a.token ?? '', prefix: a.prefix ?? 'Bearer' }
    }
    case 'api-key': {
      const a = (auth.apiKey ?? {}) as { key?: string; value?: string; in?: string }
      return {
        type: 'apikey',
        key: a.key ?? '',
        value: a.value ?? '',
        addTo: a.in === 'query' ? 'queryParams' : 'header',
      }
    }
    case 'digest': {
      const a = (auth.digest ?? {}) as { username?: string; password?: string }
      return { type: 'digest', username: a.username ?? '', password: a.password ?? '' }
    }
    case 'ntlm': {
      const a = (auth.ntlm ?? {}) as { username?: string; password?: string }
      return { type: 'ntlm', username: a.username ?? '', password: a.password ?? '' }
    }
    case 'oauth2': {
      const a = (auth.oauth2 ?? {}) as { token?: string }
      return { type: 'oauth2', token: a.token ?? '' }
    }
    default:
      return undefined
  }
}

/**
 * A request's Insomnia `authentication` (issue #276). Insomnia reads a
 * missing block as "inherit from the folder", so:
 *  - own concrete auth → that auth;
 *  - own `none` → an explicit `{type:'none'}` when an ancestor would
 *    otherwise give it one (left out it would silently inherit);
 *  - `inherit` → left out when a folder carries auth (Insomnia inherits it),
 *    otherwise the project auth, which Insomnia has no place for.
 */
function insomniaRequestAuth(
  auth: UiRequestSchema['auth'],
  folderId: string | null | undefined,
  folders: readonly ExportFolderRow[],
  projectAuth: AuthConfigLike | null | undefined,
): InsomniaAuth | undefined {
  const own = authToInsomnia(auth)
  if (own) return own
  // A type Insomnia cannot carry (awsv4, hawk, …) is not "inherit".
  const ownType = auth?.type
  if (ownType && ownType !== 'none' && ownType !== 'inherit') return undefined
  const byId = new Map(folders.map((f) => [f.id, f]))
  let folderGivesAuth = false
  const seen = new Set<string>()
  for (let id = folderId ?? null; id && !seen.has(id); ) {
    seen.add(id)
    const f = byId.get(id)
    if (!f) break
    if (f.auth) {
      try {
        const a = JSON.parse(f.auth) as { type?: string }
        if (a && a.type && a.type !== 'inherit') {
          folderGivesAuth = true
          break
        }
      } catch {
        /* unparseable folder auth — ignored like the folder export does */
      }
    }
    id = f.parent_id
  }
  if (auth?.type === 'none') {
    return folderGivesAuth || projectAuth ? { type: 'none' } : undefined
  }
  if (folderGivesAuth || !projectAuth) return undefined
  return authToInsomnia(projectAuth as UiRequestSchema['auth'])
}

/** Insomnia's scripts use its own `insomnia` object (it does not bind `pm`). */
const INSOMNIA_SCRIPT_PREFIX: AssertionScriptPrefix = 'insomnia'

/** Build Insomnia v4 resources from folder + endpoint rows (shared by project & suite export). */
function buildInsomniaResources(
  workspaceId: string,
  name: string,
  description: string | null,
  folders: ExportFolderRow[],
  endpoints: ExportEndpointRow[],
  /**
   * `executionOrder`: `endpoints` are already in run order (a suite) — stamp
   * every folder and request with a `metaSortKey` so Insomnia, which orders
   * siblings by that key and not by array position, runs them in that order:
   * a level's own requests first, then its subfolders.
   */
  opts: {
    executionOrder?: boolean
    /**
     * The project auth (issue #276). Insomnia has no workspace-level auth, so
     * an `inherit` request no folder gives an auth to carries it itself.
     */
    projectAuth?: AuthConfigLike | null
  } = {},
): InsomniaResource[] {
  const resources: InsomniaResource[] = []
  const sortKeys = new Map<string, number>()
  if (opts.executionOrder) {
    let next = 0
    const folderIds = new Set(folders.map((f) => f.id))
    const childFolders = new Map<string | null, ExportFolderRow[]>()
    for (const f of folders) {
      const key = f.parent_id && folderIds.has(f.parent_id) ? f.parent_id : null
      childFolders.set(key, [...(childFolders.get(key) ?? []), f])
    }
    const walk = (folderId: string | null, seen: Set<string>): void => {
      for (const ep of endpoints) {
        const at = ep.folder_id && folderIds.has(ep.folder_id) ? ep.folder_id : null
        if (at === folderId) sortKeys.set(`req_${ep.id}`, next++)
      }
      for (const f of childFolders.get(folderId) ?? []) {
        if (seen.has(f.id)) continue
        seen.add(f.id)
        sortKeys.set(`fld_${f.id}`, next++)
        walk(f.id, seen)
      }
    }
    walk(null, new Set())
  }

  // Workspace root resource
  resources.push({
    _id: workspaceId,
    _type: 'workspace',
    name,
    description: description ?? undefined,
  })

  for (const folder of folders) {
    const group: InsomniaResource = {
      _id: `fld_${folder.id}`,
      _type: 'request_group',
      parentId: folder.parent_id ? `fld_${folder.parent_id}` : workspaceId,
      name: folder.name,
    }
    // Folder auth + scripts (suite folders carry them; the v4 importer reads
    // these same fields back onto the folder).
    if (folder.pre_script?.trim()) group.preRequestScript = folder.pre_script
    if (folder.post_script?.trim()) group.afterResponseScript = folder.post_script
    if (folder.auth) {
      try {
        const auth = authToInsomnia(JSON.parse(folder.auth) as UiRequestSchema['auth'])
        if (auth) group.authentication = auth
      } catch {
        /* unparseable folder auth — leave it out rather than fail the export */
      }
    }
    const key = sortKeys.get(group._id)
    if (key !== undefined) group.metaSortKey = key
    resources.push(group)
  }

  for (const ep of endpoints) {
    let schema: UiRequestSchema = {}
    if (ep.request_schema) {
      try {
        schema = JSON.parse(ep.request_schema) as UiRequestSchema
      } catch {
        schema = {}
      }
    }
    const rawUrl = schema.url ?? ep.path
    const method = (ep.method ?? 'GET').toUpperCase()
    const parentId = ep.folder_id ? `fld_${ep.folder_id}` : workspaceId
    // The editor URL carries the query string AND `params` lists it — Insomnia
    // appends `parameters` to the URL when sending, so keeping both sends every
    // query parameter twice. With params present, they are the source.
    const url =
      (schema.params ?? []).length > 0 && rawUrl.includes('?')
        ? rawUrl.slice(0, rawUrl.indexOf('?'))
        : rawUrl

    const headers = (schema.headers ?? []).map((h) => ({
      name: h.key,
      value: h.value,
      ...(h.enabled === false ? { disabled: true } : {}),
    }))
    const parameters = (schema.params ?? []).map((p) => ({
      name: p.key,
      value: p.value,
      ...(p.enabled === false ? { disabled: true } : {}),
    }))

    const body = bodyToInsomnia(schema.body)
    const authentication = insomniaRequestAuth(schema.auth, ep.folder_id, folders, opts.projectAuth)

    const resource: InsomniaResource = {
      _id: `req_${ep.id}`,
      _type: 'request',
      parentId,
      name: ep.name,
      method,
      url,
      description: ep.description ?? undefined,
      headers,
      parameters,
    }
    if (body) resource.body = body
    if (authentication) resource.authentication = authentication
    // Scripts — the v4 importer reads these same two fields back.
    if (schema.preScript && schema.preScript.trim()) resource.preRequestScript = schema.preScript
    // Tests-tab rows → generated `insomnia.test` code ahead of the user's
    // after-response script (issue #270); Insomnia has no x-apinizer channel.
    const afterResponse = withAssertionScript(
      schema.postScript,
      exportRowAssertions(ep, schema),
      INSOMNIA_SCRIPT_PREFIX,
    )
    if (afterResponse) resource.afterResponseScript = afterResponse
    const key = sortKeys.get(resource._id)
    if (key !== undefined) resource.metaSortKey = key

    resources.push(resource)
  }

  return resources
}

function wrapInsomniaExport(resources: InsomniaResource[]): InsomniaExport {
  return {
    __export_format: 4,
    __export_date: new Date().toISOString(),
    __export_source: 'testnizer',
    _type: 'export',
    resources,
  }
}

/**
 * Insomnia v4 export of a project — endpoints AND Ctrl+S-saved requests in
 * their folders (issue #197). Rows Insomnia cannot carry are `skipped`.
 */
export function buildInsomniaProjectExport(projectId: string): CollectionExportResult {
  const db = getDb()

  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
    | { id: string; name: string; description: string | null }
    | undefined
  if (!project) throw new Error('Project not found')

  // Folder auth + scripts travel like a suite export's (issue #270).
  const folders = db
    .prepare(
      `SELECT id, parent_id, name, auth, pre_script, post_script
       FROM folders WHERE project_id = ? ORDER BY sort_order ASC`,
    )
    .all(projectId) as ExportFolderRow[]
  const { rows: endpoints, skipped } = partitionExportable(loadProjectExportRows(db, projectId))

  const resources = buildInsomniaResources(
    `wrk_${project.id}`,
    project.name,
    project.description ?? null,
    folders,
    endpoints,
    { projectAuth: readProjectAuthConfig(projectId) },
  )
  return {
    content: JSON.stringify(wrapInsomniaExport(resources), null, 2),
    skipped,
    notes: connectionInitNotes(endpoints, 'Insomnia'),
  }
}

/** The Insomnia v4 export text of a project (see `buildInsomniaProjectExport`). */
export function exportAsInsomnia(projectId: string): string {
  return buildInsomniaProjectExport(projectId).content
}

/**
 * Export a test suite as an Insomnia v4 export document. Suite items carry their
 * full request snapshot inline, so each becomes a `request` resource under the
 * folder tree rebuilt from `test_suite_folders`.
 */
export function buildInsomniaSuiteExport(suiteId: string): CollectionExportResult {
  const db = getDb()

  const suite = db.prepare('SELECT * FROM test_suites WHERE id = ?').get(suiteId) as
    | { id: string; name: string; description: string | null }
    | undefined
  if (!suite) throw new Error('Test suite not found')

  // Execution order + folder auth/scripts, as in the Postman suite export.
  const folders = orderSuiteFolders(
    db
      .prepare(
        `SELECT id, parent_id, name, sort_order, created_at, auth, pre_script, post_script
         FROM test_suite_folders WHERE suite_id = ? ORDER BY sort_order ASC, created_at ASC`,
      )
      .all(suiteId) as Array<ExportFolderRow & { sort_order: number; created_at: number }>,
  )
  const items = orderSuiteItems(
    db
      .prepare(
        'SELECT * FROM test_suite_items WHERE suite_id = ? ORDER BY sort_order ASC, created_at ASC',
      )
      .all(suiteId) as Array<{
      id: string
      folder_id: string | null
      method: string | null
      url: string | null
      name: string
      request_schema: string | null
      assertions: string | null
      protocol: string | null
      sort_order: number
      created_at: number
    }>,
    folders,
  )
  const { rows: endpoints, skipped } = partitionExportable(
    items.map((it) =>
      endpointToExportRow({
        id: it.id,
        folder_id: it.folder_id,
        method: it.method,
        path: it.url ?? '',
        name: it.name,
        description: null,
        request_schema: it.request_schema,
        // Suite items keep their Tests-tab rows in their own column (issue #270).
        assertions: it.assertions,
        protocol: it.protocol,
      }),
    ),
  )

  const resources = buildInsomniaResources(
    `wrk_${suite.id}`,
    suite.name,
    suite.description ?? null,
    folders,
    endpoints,
    { executionOrder: true },
  )
  return {
    content: JSON.stringify(wrapInsomniaExport(resources), null, 2),
    skipped,
    notes: connectionInitNotes(endpoints, 'Insomnia'),
  }
}

/** The Insomnia v4 export text of a test suite (see `buildInsomniaSuiteExport`). */
export function exportSuiteAsInsomnia(suiteId: string): string {
  return buildInsomniaSuiteExport(suiteId).content
}

/** Map Insomnia authentication onto the renderer's AuthConfig shape. */
export function mapInsomniaAuthToUi(
  auth: InsomniaAuth | undefined,
): Record<string, unknown> | null {
  if (!auth || !auth.type || auth.type === 'none' || auth.disabled) return null
  switch (auth.type) {
    case 'basic':
      return {
        type: 'basic',
        basic: { username: auth.username ?? '', password: auth.password ?? '' },
      }
    case 'bearer':
      // Insomnia exports bearer auth with `prefix: ""` by default and itself
      // treats an empty prefix as "Bearer" (`prefix || 'Bearer'`). Use `||`,
      // not `??`, so the imported request stores "Bearer" rather than a blank
      // prefix that shows empty in the auth editor.
      return {
        type: 'bearer',
        bearer: { token: auth.token ?? '', prefix: auth.prefix || 'Bearer' },
      }
    case 'apikey':
      return {
        type: 'api-key',
        apiKey: {
          key: auth.key ?? '',
          value: auth.value ?? '',
          in: auth.addTo === 'queryParams' || auth.addTo === 'query' ? 'query' : 'header',
        },
      }
    case 'digest':
      return {
        type: 'digest',
        digest: { username: auth.username ?? '', password: auth.password ?? '' },
      }
    case 'ntlm':
      return {
        type: 'ntlm',
        ntlm: { username: auth.username ?? '', password: auth.password ?? '' },
      }
    case 'oauth2':
      return {
        type: 'oauth2',
        oauth2: {
          grantType: 'client_credentials',
          tokenUrl: '',
          clientId: '',
          token: auth.token ?? '',
        },
      }
    default:
      return null
  }
}

// ─── gRPC / Proto Import ────────────────────────────────────

export async function importProto(payload: {
  projectId: string
  protoPath: string
  folderId?: string | null
  serverAddress?: string
}): Promise<ImportResult> {
  const warnings: string[] = []
  const db = getDb()
  const now = Date.now()
  let endpointCount = 0
  let folderCount = 0

  let parsed: GrpcServiceDescription
  try {
    parsed = await loadProto(payload.protoPath)
  } catch (e) {
    if (e instanceof InputDocumentError) return { success: false, error: e.message }
    return { success: false, error: 'Failed to parse proto file: ' + (e as Error).message }
  }

  if (!parsed.services || parsed.services.length === 0) {
    return { success: false, error: 'Proto file contains no gRPC services' }
  }

  const rootFolderId = payload.folderId ?? null
  const serverAddress = payload.serverAddress ?? 'localhost:50051'

  db.transaction(() => {
    for (const service of parsed.services) {
      // One folder per service so the tree mirrors `package.Service`.
      const serviceFolderId = randomUUID()
      db.prepare(
        `INSERT INTO folders (id, project_id, parent_id, name, sort_order) VALUES (?, ?, ?, ?, ?)`,
      ).run(serviceFolderId, payload.projectId, rootFolderId, service.name, folderCount)
      folderCount++

      for (const method of service.methods) {
        const endpointId = randomUUID()

        const streamingType =
          method.requestStream && method.responseStream
            ? 'bidi'
            : method.requestStream
              ? 'client-stream'
              : method.responseStream
                ? 'server-stream'
                : 'unary'

        const skeletonContent = method.requestSkeleton ?? '{}'
        const grpc = {
          protoPath: payload.protoPath,
          packageName: parsed.packageName,
          serviceName: service.fullName || service.name,
          methodName: method.name,
          requestType: method.requestType,
          responseType: method.responseType,
          requestStream: method.requestStream,
          responseStream: method.responseStream,
          streamingType,
          serverAddress,
        }
        const requestSchema = JSON.stringify({
          method: 'POST',
          url: serverAddress,
          body: { type: 'json', content: skeletonContent },
          headers: [],
          params: [],
          auth: { type: 'none' },
          // `metadata` is what a tab opens with; `grpc` is what the Postman v3 export reads.
          metadata: importedGrpcMetadata(grpc, skeletonContent),
          grpc,
        })

        db.prepare(
          `INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          endpointId,
          payload.projectId,
          serviceFolderId,
          method.name,
          `gRPC ${streamingType} method: ${service.fullName || service.name}.${method.name} (${method.requestType} → ${method.responseType})`,
          'grpc',
          'POST',
          `${service.fullName || service.name}/${method.name}`,
          'developing',
          requestSchema,
          null,
          endpointCount,
          now,
          now,
        )
        endpointCount++
      }
    }
  })()

  if (endpointCount === 0) {
    warnings.push('No gRPC methods found in proto file')
  }

  return {
    success: true,
    collectionId: payload.projectId,
    endpointCount,
    folderCount,
    warnings: warnings.length > 0 ? warnings : undefined,
  }
}

// ─── WSDL Import (Postman-like flow) ───────────────────────
// Kullanıcı WSDL URL verir → uygulama parse eder → klasör seçimi sorar → tüm operasyonları endpoint olarak oluşturur

type ParsedWsdl = WsdlParseResult & { warnings?: string[] }

/** A picked local WSDL (issue #339): the parsed root, its link and its coded warnings. */
async function pickedWsdlForImport(payload: {
  projectId: string
  handle?: string
  rootId?: string
}): Promise<
  | { parsed: ParsedWsdl; link: string | null; linkNote?: WsdlLinkNote; issues: WsdlSourceIssue[] }
  | { failure: ImportResult }
> {
  try {
    const { source, root } = takeWsdlRoot(payload.handle, payload.rootId)
    const issues = [...source.warnings, ...root.issues]
    const { link, linkNote } = await wsdlLinkOf(source, root, payload.projectId)
    return { parsed: root.parsed as ParsedWsdl, link, linkNote, issues }
  } catch (e) {
    const f = wsdlFailure(e)
    return {
      failure: {
        success: false,
        error: f.error,
        ...(f.errorCode ? { errorCode: f.errorCode, errorParams: { ...f.errorParams } } : {}),
      },
    }
  }
}

async function importWsdl(payload: {
  projectId: string
  targetFolderId?: string | null
  createNewFolder?: boolean
  newFolderName?: string
  wsdlUrl?: string
  parsedWsdl?: WsdlParseResult
  handle?: string
  rootId?: string
}): Promise<ImportResult> {
  const warnings: string[] = []
  const db = getDb()
  const now = Date.now()
  let endpointCount = 0
  let folderCount = 0
  // A local source: what every request stores to reopen its WSDL (issue #339).
  let local: { link: string | null; linkNote?: WsdlLinkNote; issues: WsdlSourceIssue[] } | null =
    null

  // Step 1: Get parsed WSDL (either pre-parsed or parse now)
  let parsed: ParsedWsdl
  if (payload.handle !== undefined) {
    const picked = await pickedWsdlForImport(payload)
    if ('failure' in picked) return picked.failure
    parsed = picked.parsed
    local = { link: picked.link, linkNote: picked.linkNote, issues: picked.issues }
    warnings.push(...picked.issues.map((i) => i.text))
  } else if (payload.parsedWsdl) {
    parsed = payload.parsedWsdl
  } else if (payload.wsdlUrl) {
    parsed = await parseWsdl(payload.wsdlUrl)
  } else {
    return { success: false, error: 'No WSDL URL or local source provided' }
  }

  if (!parsed.services || parsed.services.length === 0) {
    return { success: false, error: 'No services found in WSDL' }
  }
  warnings.push(...(parsed.warnings ?? []))

  db.transaction(() => {
    // Step 2: Determine target folder
    let rootFolderId: string | null = payload.targetFolderId ?? null

    if (payload.createNewFolder) {
      rootFolderId = randomUUID()
      const folderName = payload.newFolderName || parsed.services[0]?.name || 'WSDL Import'
      db.prepare(
        `
      INSERT INTO folders (id, project_id, parent_id, name, sort_order)
      VALUES (?, ?, ?, ?, ?)
    `,
      ).run(rootFolderId, payload.projectId, payload.targetFolderId ?? null, folderName, 0)
      folderCount++
    }

    // Step 3: Create folder hierarchy and endpoints for each service/port/operation
    // Matches Postman/Apidog: Service folder > Port folders > Operations
    // When user created a new folder AND there's only 1 service, use the new folder as the
    // service container (avoids double-nesting like Calculator > Calculator > CalculatorSoap)
    const skipServiceFolder = payload.createNewFolder && parsed.services.length === 1

    for (const service of parsed.services) {
      let serviceFolderId: string

      if (skipServiceFolder) {
        // The user-created folder IS the service folder
        serviceFolderId = rootFolderId!
      } else {
        // Create a service-level folder (matches Postman/Apidog behavior)
        serviceFolderId = randomUUID()
        db.prepare(
          `
        INSERT INTO folders (id, project_id, parent_id, name, sort_order)
        VALUES (?, ?, ?, ?, ?)
      `,
        ).run(serviceFolderId, payload.projectId, rootFolderId, service.name, folderCount)
        folderCount++
      }

      for (const port of service.ports) {
        // Always create port-level folders under the service folder
        const portFolderId = randomUUID()
        db.prepare(
          `
        INSERT INTO folders (id, project_id, parent_id, name, sort_order)
        VALUES (?, ?, ?, ?, ?)
      `,
        ).run(portFolderId, payload.projectId, serviceFolderId, port.name, folderCount)
        folderCount++
        const parentForEndpoints = portFolderId

        for (const operation of port.operations) {
          const endpointId = randomUUID()
          const endpointUrl = port.endpointUrl || parsed.endpointUrl

          // Exactly what the SOAP editor saves (issue #330): `metadata.soap`
          // through its writer, WSDL mode, this operation selected. No
          // Content-Type / SOAPAction rows: Send and Run derive them from the
          // block (`soap-transport.ts`), and a stored row would win over the
          // operation the user picks later.
          const requestSchema = JSON.stringify({
            method: 'POST',
            url: endpointUrl,
            headers: [],
            body: { type: 'xml', content: operation.exampleRequest },
            metadata: {
              soap: importedSoapRowMeta({
                wsdlUrl: local ? '' : payload.wsdlUrl || '',
                ...(local ? { wsdlFile: local.link, wsdlFileNote: local.linkNote } : {}),
                serviceName: service.name,
                portName: port.name,
                operation,
                soapVersion: parsed.soapVersion,
                endpointUrl,
                rawXml: operation.exampleRequest,
              }),
            },
          })

          const responseSchemas = JSON.stringify({
            '200': {
              description: 'SOAP Response',
              content: { 'text/xml': { example: operation.exampleResponse } },
            },
          })

          db.prepare(
            `
          INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
          ).run(
            endpointId,
            payload.projectId,
            parentForEndpoints,
            operation.name,
            `SOAP operation: ${operation.name} (${service.name}/${port.name})`,
            'soap',
            'POST',
            endpointUrl,
            'developing',
            requestSchema,
            responseSchemas,
            endpointCount,
            now,
            now,
          )
          endpointCount++
        }
      }
    }
  })()

  if (endpointCount === 0) {
    warnings.push('No operations found in WSDL')
  }

  return {
    success: true,
    collectionId: payload.projectId,
    endpointCount,
    folderCount,
    warnings: warnings.length > 0 ? warnings : undefined,
    ...(local
      ? {
          wsdlLink: local.link,
          ...(local.linkNote ? { wsdlLinkNote: local.linkNote } : {}),
          wsdlIssues: local.issues,
        }
      : {}),
  }
}

// ─── SoapUI / ReadyAPI Project Import ──────────────────────
// Parses a SoapUI project XML export: each <con:call> under <con:operation> under
// <con:interface> becomes one SOAP endpoint (POST text/xml). Each interface becomes
// a sub-folder under the user's chosen target folder (or under the root).

export interface SoapUiCall {
  /** Name of the request/call as authored in SoapUI (e.g. "Request 1") */
  name: string
  /** Endpoint URL the SoapUI request was pointed at (may be empty if absent) */
  endpointUrl: string
  /** SOAP envelope body (raw XML string from <con:request>) */
  rawXml: string
  /** SOAPAction header value inherited from the operation (may be empty) */
  soapAction: string
}

export interface SoapUiOperation {
  name: string
  /** SOAPAction declared at the operation level */
  soapAction: string
  calls: SoapUiCall[]
}

export interface SoapUiInterface {
  name: string
  /** WSDL definition URL/path if the interface declared one */
  definition: string
  operations: SoapUiOperation[]
  /**
   * REST methods (when the interface is `con:RestService`). SOAP interfaces
   * leave this empty; REST interfaces leave `operations` empty. Splitting the
   * two surfaces lets `importSoapUi` create the right endpoint shape (SOAP vs
   * vanilla HTTP) without re-detecting the interface type.
   */
  restMethods: SoapUiRestMethod[]
  /** Base path captured at the interface level (RestService → con:endpoints) */
  baseUrl: string
}

export interface SoapUiRestMethod {
  /** Operation-level name (resource + method label) */
  name: string
  /** HTTP verb */
  method: string
  /** Concrete path (resource path joined to base url where possible) */
  url: string
  /** Headers extracted from the request node (Authorization, Content-Type…) */
  headers: Array<{ key: string; value: string }>
  /** Optional request body (when SoapUI stored an inline body) */
  body?: string
  /** Optional query parameters defined at the operation level */
  params: Array<{ key: string; value: string }>
}

export interface SoapUiParseResult {
  projectName: string
  interfaces: SoapUiInterface[]
}

/**
 * Pull a string attribute from a fast-xml-parser node, tolerating multiple
 * candidate names (e.g. SoapUI uses both `action` and `soapAction` across
 * project versions). fast-xml-parser emits attributes with the `@_` prefix
 * when `attributeNamePrefix` is left at its default.
 */
function readSoapUiAttr(node: unknown, ...names: string[]): string {
  if (!node || typeof node !== 'object') return ''
  const obj = node as Record<string, unknown>
  for (const n of names) {
    const direct = obj[`@_${n}`]
    if (typeof direct === 'string') return direct
    if (typeof direct === 'number') return String(direct)
  }
  return ''
}

/**
 * Coerce a possibly-single-or-array fast-xml-parser child into a flat array.
 * fast-xml-parser collapses single-element arrays to scalars by default; we
 * always want list semantics for repeated SoapUI children.
 */
function asSoapUiArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

/**
 * Extract a string body from a fast-xml-parser node that may be a string scalar
 * or an object with a `#text` property. Returns '' for missing values.
 */
function readSoapUiText(node: unknown): string {
  if (node === undefined || node === null) return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number' || typeof node === 'boolean') return String(node)
  if (typeof node === 'object') {
    const obj = node as Record<string, unknown>
    const text = obj['#text']
    if (typeof text === 'string') return text
    if (typeof text === 'number') return String(text)
  }
  return ''
}

/**
 * Parse a SoapUI / ReadyAPI project XML string into our internal shape.
 *
 * SoapUI project files use `con:` namespace prefixes throughout. We keep the
 * prefixes (`removeNSPrefix: false`) so we don't accidentally collide with
 * unrelated tags inside CDATA-encoded SOAP envelopes.
 *
 * Multiple <con:request> children inside a single <con:call> are *all*
 * preserved — they typically represent SoapUI's "test request" variants. We
 * surface each as a separate endpoint so users see every variant rather than
 * silently dropping all but the first. Variant names are disambiguated with
 * " - request N" so the endpoint list stays readable.
 */
export function parseSoapUiProject(content: string): SoapUiParseResult {
  // Use a fresh fast-xml-parser per call; cheap and avoids shared state.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { XMLParser } = require('fast-xml-parser') as typeof import('fast-xml-parser')

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    cdataPropName: '#cdata',
    parseAttributeValue: false,
    parseTagValue: false,
    trimValues: false,
    removeNSPrefix: false,
  })

  const doc = parser.parse(content) as Record<string, unknown>
  const project =
    (doc['con:soapui-project'] as Record<string, unknown> | undefined) ??
    (doc['soapui-project'] as Record<string, unknown> | undefined)

  if (!project) {
    throw new Error('Not a valid SoapUI project file (missing <con:soapui-project> root)')
  }

  const projectName = readSoapUiAttr(project, 'name') || 'SoapUI Import'
  const rawInterfaces = asSoapUiArray(project['con:interface'] ?? project['interface']) as Record<
    string,
    unknown
  >[]

  const interfaces: SoapUiInterface[] = []
  for (const iface of rawInterfaces) {
    const ifaceName = readSoapUiAttr(iface, 'name') || 'Interface'
    const definition = readSoapUiAttr(iface, 'definition')
    const ifaceType = readSoapUiAttr(iface, 'type', 'xsi:type')

    // REST services live under `con:resource` with `con:method` / `con:request`
    // children. v1.3.1 B20: the parser only walked `con:operation`, so the 6
    // REST methods Dilek imported produced an empty interface folder. We now
    // walk REST resources separately and collect the methods.
    const isRestService =
      /RestService/i.test(ifaceType) ||
      Array.isArray(iface['con:resource']) ||
      iface['con:resource'] !== undefined

    const baseUrl = readSoapUiAttr(iface, 'basePath') || readBaseEndpoint(iface)

    const restMethods: SoapUiRestMethod[] = []
    if (isRestService) {
      collectRestResources(iface, '', baseUrl, restMethods)
    }

    const rawOps = asSoapUiArray(iface['con:operation'] ?? iface['operation']) as Record<
      string,
      unknown
    >[]

    const operations: SoapUiOperation[] = []
    for (const op of rawOps) {
      const opName = readSoapUiAttr(op, 'name') || 'Operation'
      // SoapUI stores the SOAPAction either under `action` (current schema) or
      // `soapAction` (legacy). Tolerate both.
      const soapAction = readSoapUiAttr(op, 'action', 'soapAction')

      const rawCalls = asSoapUiArray(op['con:call'] ?? op['call']) as Record<string, unknown>[]

      const calls: SoapUiCall[] = []
      for (const call of rawCalls) {
        const callName = readSoapUiAttr(call, 'name') || 'Request'
        const endpointUrl = readSoapUiText(call['con:endpoint'] ?? call['endpoint'])

        const requestNodes = asSoapUiArray(call['con:request'] ?? call['request']) as Array<
          Record<string, unknown> | string
        >

        if (requestNodes.length === 0) {
          calls.push({ name: callName, endpointUrl, rawXml: '', soapAction })
          continue
        }

        for (let i = 0; i < requestNodes.length; i++) {
          const node = requestNodes[i]
          let rawXml = ''
          if (typeof node === 'string') {
            rawXml = node
          } else if (node && typeof node === 'object') {
            const obj = node as Record<string, unknown>
            const cdata = obj['#cdata']
            if (typeof cdata === 'string') rawXml = cdata
            else if (Array.isArray(cdata)) rawXml = cdata.join('')
            else rawXml = readSoapUiText(node)
          }

          const variantName = requestNodes.length > 1 ? `${callName} - request ${i + 1}` : callName

          calls.push({
            name: variantName,
            endpointUrl: endpointUrl || '',
            rawXml,
            soapAction,
          })
        }
      }

      operations.push({ name: opName, soapAction, calls })
    }

    interfaces.push({
      name: ifaceName,
      definition,
      operations,
      restMethods,
      baseUrl,
    })
  }

  return { projectName, interfaces }
}

/** Walk a single SoapUI `con:endpoints` block to extract the first URL. */
function readBaseEndpoint(iface: Record<string, unknown>): string {
  const endpoints = iface['con:endpoints'] ?? iface['endpoints']
  if (!endpoints) return ''
  const list = asSoapUiArray(endpoints) as Array<Record<string, unknown> | string>
  for (const item of list) {
    if (typeof item === 'string') return item
    if (item && typeof item === 'object') {
      const inner = (item as Record<string, unknown>)['con:endpoint']
      const text = readSoapUiText(inner ?? item)
      if (text) return text
    }
  }
  return ''
}

/**
 * Recursively walk SoapUI REST resources. Resources can nest (one resource
 * declaring sub-resources via further `con:resource` children) so we
 * concatenate their paths as we descend, matching SoapUI's own URL building.
 */
function collectRestResources(
  parent: Record<string, unknown>,
  parentPath: string,
  baseUrl: string,
  out: SoapUiRestMethod[],
): void {
  const resources = asSoapUiArray(parent['con:resource'] ?? parent['resource']) as Record<
    string,
    unknown
  >[]
  for (const res of resources) {
    const resPath = readSoapUiAttr(res, 'path')
    const resName = readSoapUiAttr(res, 'name')
    const combinedPath = joinUrlPath(parentPath, resPath)

    const methods = asSoapUiArray(res['con:method'] ?? res['method']) as Record<string, unknown>[]
    for (const method of methods) {
      const httpMethod = (readSoapUiAttr(method, 'method', 'httpMethod') || 'GET').toUpperCase()
      const methodName = readSoapUiAttr(method, 'name') || `${httpMethod} ${combinedPath}`

      // SoapUI stores per-method `con:parameter` for query parameters and one
      // or more `con:request` children for the example body / headers.
      const params: Array<{ key: string; value: string }> = []
      const rawParams = asSoapUiArray(method['con:parameter'] ?? method['parameter']) as Record<
        string,
        unknown
      >[]
      for (const p of rawParams) {
        const k = readSoapUiAttr(p, 'name')
        if (!k) continue
        const v = readSoapUiText(p['con:value'] ?? p['value'])
        params.push({ key: k, value: v })
      }

      const reqList = asSoapUiArray(method['con:request'] ?? method['request']) as Array<
        Record<string, unknown> | string
      >
      const headers: Array<{ key: string; value: string }> = []
      let body: string | undefined
      if (reqList.length > 0) {
        const first = reqList[0]
        if (first && typeof first === 'object') {
          const obj = first as Record<string, unknown>
          // Headers are stored as `con:header`/`con:settings.con:setting` rows.
          const rawHeaders = asSoapUiArray(obj['con:header'] ?? obj['header']) as Array<
            Record<string, unknown>
          >
          for (const h of rawHeaders) {
            const k = readSoapUiAttr(h, 'name')
            const v = readSoapUiText(h['con:value'] ?? h['value'])
            if (k) headers.push({ key: k, value: v })
          }
          const inlineBody = obj['con:request'] ?? obj['#cdata'] ?? obj['#text']
          if (typeof inlineBody === 'string') body = inlineBody
          else if (Array.isArray(inlineBody)) body = inlineBody.join('')
        } else if (typeof first === 'string') {
          body = first
        }
      }

      const url = joinUrlPath(baseUrl, combinedPath)
      out.push({
        name: resName ? `${resName} ${methodName}` : methodName,
        method: httpMethod,
        url,
        headers,
        body,
        params,
      })
    }

    // Recurse into sub-resources, threading the current combined path.
    collectRestResources(res, combinedPath, baseUrl, out)
  }
}

function joinUrlPath(left: string, right: string): string {
  if (!left) return right || ''
  if (!right) return left
  if (left.endsWith('/') && right.startsWith('/')) return left + right.slice(1)
  if (left.endsWith('/') || right.startsWith('/')) return left + right
  return `${left}/${right}`
}

async function importSoapUi(payload: {
  projectId: string
  content: string
  folderId?: string | null
}): Promise<ImportResult> {
  const warnings: string[] = []
  const db = getDb()
  const now = Date.now()
  let endpointCount = 0
  let folderCount = 0

  // SoapUI files are XML rooted at `<con:soapui-project ...>` (the
  // `con` prefix maps to https://eviware.com/soapui/config). Reject
  // input that doesn't match this shape with the generic wrong-file
  // message so other XML / JSON / YAML exports don't accidentally
  // pass through (v1.4.6).
  const head = (payload.content || '').trim().slice(0, 4096)
  if (!/<con:soapui-project[\s>]/i.test(head)) {
    return {
      success: false,
      error: "This is not a SoapUI project file. You can't upload this file type from here.",
    }
  }

  let parsed: SoapUiParseResult
  try {
    parsed = parseSoapUiProject(payload.content)
  } catch (e) {
    return { success: false, error: (e as Error).message }
  }

  if (parsed.interfaces.length === 0) {
    return {
      success: true,
      collectionId: payload.projectId,
      endpointCount: 0,
      folderCount: 0,
      warnings: ['No <con:interface> elements found in project'],
    }
  }

  const rootFolderId: string | null = payload.folderId ?? null

  db.transaction(() => {
    for (const iface of parsed.interfaces) {
      // Each interface gets its own folder so SoapUI services stay grouped.
      const interfaceFolderId = randomUUID()
      db.prepare(
        `INSERT INTO folders (id, project_id, parent_id, name, sort_order)
       VALUES (?, ?, ?, ?, ?)`,
      ).run(interfaceFolderId, payload.projectId, rootFolderId, iface.name, folderCount)
      folderCount++

      for (const op of iface.operations) {
        for (const call of op.calls) {
          const endpointId = randomUUID()
          const endpointName = `${op.name} - ${call.name}`

          if (!call.endpointUrl) {
            warnings.push(`Endpoint URL missing for ${iface.name}/${op.name}/${call.name}`)
          }

          // The SOAP editor's block, like the WSDL import (issue #330). SoapUI
          // calls are SOAP 1.1 here (`text/xml`), as before.
          const requestSchema = JSON.stringify({
            method: 'POST',
            url: call.endpointUrl,
            headers: [],
            body: { type: 'xml', content: call.rawXml },
            metadata: {
              soap: importedSoapRowMeta({
                wsdlUrl: iface.definition,
                serviceName: iface.name,
                portName: null,
                operation: {
                  name: op.name,
                  soapAction: op.soapAction || call.soapAction || '',
                  exampleRequest: call.rawXml,
                },
                soapVersion: 'soap11',
                endpointUrl: call.endpointUrl,
                rawXml: call.rawXml,
              }),
            },
          })

          db.prepare(
            `INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            endpointId,
            payload.projectId,
            interfaceFolderId,
            endpointName,
            `SoapUI call: ${iface.name}/${op.name}/${call.name}`,
            'soap',
            'POST',
            call.endpointUrl,
            'developing',
            requestSchema,
            null,
            endpointCount,
            now,
            now,
          )
          endpointCount++
        }
      }

      // v1.3.1 B20: REST methods nested inside `con:resource` elements were
      // silently dropped because we only walked `con:operation`. The parser now
      // hands us a flat list of REST methods per interface; insert each as a
      // plain HTTP endpoint with whatever headers/params SoapUI captured.
      for (const restMethod of iface.restMethods) {
        const endpointId = randomUUID()
        if (!restMethod.url) {
          warnings.push(`Endpoint URL missing for REST method ${iface.name}/${restMethod.name}`)
        }
        const requestSchema = JSON.stringify({
          method: restMethod.method,
          url: restMethod.url,
          params: restMethod.params.map((p) => ({
            id: randomUUID(),
            key: p.key,
            value: p.value,
            enabled: true,
          })),
          headers: restMethod.headers.map((h) => ({
            id: randomUUID(),
            key: h.key,
            value: h.value,
            enabled: true,
          })),
          body: restMethod.body ? { type: 'json', content: restMethod.body } : { type: 'none' },
        })
        db.prepare(
          `INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          endpointId,
          payload.projectId,
          interfaceFolderId,
          restMethod.name,
          `SoapUI REST: ${iface.name}/${restMethod.name}`,
          'http',
          restMethod.method,
          restMethod.url,
          'developing',
          requestSchema,
          null,
          endpointCount,
          now,
          now,
        )
        endpointCount++
      }
    }
  })()

  if (endpointCount === 0) {
    warnings.push('No <con:call> or REST <con:method> entries found in any interface')
  }

  return {
    success: true,
    collectionId: payload.projectId,
    endpointCount,
    folderCount,
    warnings: warnings.length > 0 ? warnings : undefined,
  }
}

// ─── RAML 1.0 Import ─────────────────────────────────────────
//
// Minimal RAML 1.0 importer. Handles the 80% case:
//   - title / version / baseUri (with {version} substitution)
//   - Nested resources (e.g. /users, /users/{id})
//   - HTTP methods (get/post/put/patch/delete/head/options) with:
//       * displayName / description
//       * queryParameters → params
//       * headers
//       * body (application/json | application/xml | text/plain)
//
// Deferred to a follow-up (NOT supported here):
//   - types / schemas (no $ref expansion)
//   - resourceTypes / traits inheritance
//   - securitySchemes
//   - protocols / mediaType global defaults beyond fallback
//   - !include directives (cross-file resolution)

interface RamlMethodLike {
  displayName?: unknown
  description?: unknown
  queryParameters?: unknown
  headers?: unknown
  body?: unknown
}

export interface ParsedRamlMethod {
  method: string
  displayName: string | null
  description: string | null
  queryParameters: Array<{ name: string; description: string | null; defaultValue: string }>
  headers: Array<{ name: string; description: string | null; defaultValue: string }>
  body: { type: 'none' | 'json' | 'xml' | 'text'; content?: string }
}

export interface ParsedRamlEndpoint {
  fullPath: string
  /** `uriParameters` of this resource and its parents; the nearest declaration wins. */
  uriParameters: Array<{ name: string; description: string | null; defaultValue: string }>
  resourceDisplayName: string | null
  parentSegments: string[]
  method: ParsedRamlMethod
}

export interface ParsedRamlSpec {
  title: string | null
  version: string | null
  baseUri: string | null
  resolvedBaseUri: string | null
  endpoints: ParsedRamlEndpoint[]
  /** Parts of the document in a form that could not be read. */
  skipped: string[]
}

const RAML_HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRamlString(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

function extractRamlNamedFields(
  raw: unknown,
): Array<{ name: string; description: string | null; defaultValue: string }> {
  if (!isPlainObject(raw)) return []
  const out: Array<{ name: string; description: string | null; defaultValue: string }> = []
  for (const [name, def] of Object.entries(raw)) {
    if (isPlainObject(def)) {
      const description = asRamlString(def.description)
      const defaultValue = asRamlString(def.default) ?? asRamlString(def.example) ?? ''
      out.push({ name, description, defaultValue })
    } else {
      // Shorthand form e.g. queryParameters: { foo: string }
      out.push({ name, description: null, defaultValue: '' })
    }
  }
  return out
}

function extractRamlBody(raw: unknown): {
  type: 'none' | 'json' | 'xml' | 'text'
  content?: string
} {
  if (!isPlainObject(raw)) return { type: 'none' }

  // Media-type-keyed form: body: { application/json: { ... } }
  if ('application/json' in raw && isPlainObject(raw['application/json'])) {
    const def = raw['application/json'] as Record<string, unknown>
    const example = asRamlString(def.example)
    return { type: 'json', content: example ?? '{}' }
  }
  if ('application/xml' in raw && isPlainObject(raw['application/xml'])) {
    const def = raw['application/xml'] as Record<string, unknown>
    const example = asRamlString(def.example)
    return { type: 'xml', content: example ?? '' }
  }
  if ('text/plain' in raw && isPlainObject(raw['text/plain'])) {
    const def = raw['text/plain'] as Record<string, unknown>
    const example = asRamlString(def.example)
    return { type: 'text', content: example ?? '' }
  }

  // Direct type form: body: { type: object, properties: {...}, example: ... }
  if ('type' in raw || 'properties' in raw || 'example' in raw) {
    const example = asRamlString(raw.example)
    return { type: 'json', content: example ?? '{}' }
  }

  return { type: 'none' }
}

function parseRamlMethod(method: string, raw: unknown): ParsedRamlMethod {
  const obj: RamlMethodLike = isPlainObject(raw) ? (raw as RamlMethodLike) : {}
  return {
    method: method.toUpperCase(),
    displayName: asRamlString(obj.displayName),
    description: asRamlString(obj.description),
    queryParameters: extractRamlNamedFields(obj.queryParameters),
    headers: extractRamlNamedFields(obj.headers),
    body: extractRamlBody(obj.body),
  }
}

function walkRamlResource(
  resourcePath: string,
  resource: Record<string, unknown>,
  parentSegments: string[],
  acc: ParsedRamlEndpoint[],
  skipped: string[],
  inheritedUriParameters: ParsedRamlEndpoint['uriParameters'] = [],
): void {
  const displayName = asRamlString(resource.displayName)
  const newParents = [...parentSegments, displayName ?? resourcePath]
  const own = extractRamlNamedFields(resource.uriParameters)
  const uriParameters = [
    ...inheritedUriParameters.filter((p) => !own.some((o) => o.name === p.name)),
    ...own,
  ]

  for (const method of RAML_HTTP_METHODS) {
    if (method in resource) {
      const parsed = parseRamlMethod(method, resource[method])
      const declared = resource[method]
      if (isPlainObject(declared)) {
        for (const section of ['queryParameters', 'headers', 'body']) {
          const value = declared[section]
          if (value !== undefined && value !== null && !isPlainObject(value)) {
            skipped.push(`${method.toUpperCase()} ${resourcePath}: ${section}`)
          }
        }
      }
      acc.push({
        fullPath: resourcePath,
        uriParameters,
        resourceDisplayName: displayName,
        parentSegments,
        method: parsed,
      })
    }
  }

  // Recurse into nested resources (any key that starts with '/')
  for (const [key, value] of Object.entries(resource)) {
    if (key.startsWith('/') && isPlainObject(value)) {
      walkRamlResource(resourcePath + key, value, newParents, acc, skipped, uriParameters)
    }
  }
}

function resolveRamlBaseUri(baseUri: string | null, version: string | null): string | null {
  if (!baseUri) return null
  if (!version) return baseUri
  return baseUri.replace(/\{version\}/g, version)
}

function stripRamlHeader(content: string): string {
  // Strip the leading `#%RAML 1.0` directive — it's a YAML comment so js-yaml
  // treats it as harmless, but stripping makes the parser inputs deterministic.
  return content.replace(/^#%RAML[^\n]*\n/, '')
}

export function parseRamlSpec(content: string): ParsedRamlSpec {
  const stripped = stripRamlHeader(content)

  /* eslint-disable @typescript-eslint/no-require-imports */
  const yamlMod = require('js-yaml') as {
    load: (s: string, opts?: { schema?: unknown }) => unknown
    Type: new (
      tag: string,
      opts: { kind: 'scalar' | 'mapping' | 'sequence'; construct: (data: unknown) => unknown },
    ) => unknown
    DEFAULT_SCHEMA: { extend: (types: unknown[]) => unknown }
  }
  /* eslint-enable @typescript-eslint/no-require-imports */

  // RAML uses `!include path/to/file.raml` to fan a spec out across multiple
  // files. We don't resolve those includes yet (that would mean an extra
  // I/O pass and security review for arbitrary path traversal), but unknown
  // tags blow up `js-yaml.load` with "unknown tag !<!include>". Registering
  // a no-op constructor lets the parse succeed — the included payload is
  // dropped, but the rest of the spec (resources, endpoints) loads.
  // v1.4.4 §6.1 reported this as a hard import failure.
  const includeType = new yamlMod.Type('!include', {
    kind: 'scalar',
    construct: (data) => (typeof data === 'string' ? data : ''),
  })
  const ramlSchema = yamlMod.DEFAULT_SCHEMA.extend([includeType])

  let parsed: unknown
  try {
    parsed = parseYamlBounded(stripped, 'RAML document', ramlSchema)
  } catch (e) {
    if (e instanceof InputDocumentError) throw e
    throw new Error('Failed to parse RAML as YAML: ' + (e as Error).message)
  }

  if (!isPlainObject(parsed)) {
    throw new Error('RAML root is not an object')
  }

  const title = asRamlString(parsed.title)
  const version = asRamlString(parsed.version)
  const baseUri = asRamlString(parsed.baseUri)
  const resolvedBaseUri = resolveRamlBaseUri(baseUri, version)

  const endpoints: ParsedRamlEndpoint[] = []
  const skipped: string[] = []
  for (const [key, value] of Object.entries(parsed)) {
    if (!key.startsWith('/')) continue
    if (isPlainObject(value)) walkRamlResource(key, value, [], endpoints, skipped)
    else if (value !== null) skipped.push(key)
  }
  if (parsed.baseUri !== undefined && parsed.baseUri !== null && !baseUri) skipped.push('baseUri')

  return { title, version, baseUri, resolvedBaseUri, endpoints, skipped }
}

async function importRaml(
  projectId: string,
  content: string,
  parentFolderId: string | null = null,
): Promise<ImportResult> {
  const warnings: string[] = []
  let spec: ParsedRamlSpec
  try {
    spec = parseRamlSpec(content)
  } catch (e) {
    return { success: false, error: (e as Error).message }
  }

  const db = getDb()
  const now = Date.now()
  let endpointCount = 0
  let folderCount = 0
  const suggestedEnvVars: Record<string, string> = {}

  if (spec.resolvedBaseUri) {
    suggestedEnvVars['baseUrl'] = spec.resolvedBaseUri
  }

  // Group endpoints by their top-level resource segment so we get a tidy folder
  // tree (one folder per top-level resource).
  const topLevelFolderMap: Record<string, string> = {}
  for (const key of spec.skipped) warnings.push(`Skipped "${key}": it could not be read.`)

  db.transaction(() => {
    for (const ep of spec.endpoints) {
      const topSegment = '/' + (ep.fullPath.split('/').filter(Boolean)[0] ?? '')

      let folderId: string | null = parentFolderId
      if (topSegment !== '/') {
        if (!topLevelFolderMap[topSegment]) {
          const newFolderId = randomUUID()
          db.prepare(
            `
          INSERT INTO folders (id, project_id, parent_id, name, sort_order)
          VALUES (?, ?, ?, ?, ?)
        `,
          ).run(newFolderId, projectId, parentFolderId, topSegment, folderCount)
          topLevelFolderMap[topSegment] = newFolderId
          folderCount++
        }
        folderId = topLevelFolderMap[topSegment]
      }

      const baseUrl = spec.resolvedBaseUri ?? ''
      const template = bracesToPathVariables(ep.fullPath, warnings)
      const fullUrl = baseUrl ? `${baseUrl.replace(/\/$/, '')}${template}` : template
      const pathVariables = pathVariableNames(fullUrl).map((key) => {
        const param = ep.uriParameters.find((p) => p.name === key)
        return {
          id: randomUUID(),
          key,
          value: param?.defaultValue ?? '',
          description: param?.description ?? '',
        }
      })

      const params = ep.method.queryParameters.map((p) => ({
        id: randomUUID(),
        key: p.name,
        value: p.defaultValue,
        description: p.description ?? '',
        enabled: true,
      }))
      const headers = ep.method.headers.map((h) => ({
        id: randomUUID(),
        key: h.name,
        value: h.defaultValue,
        description: h.description ?? '',
        enabled: true,
      }))

      const requestSchema = {
        method: ep.method.method,
        url: fullUrl,
        params,
        headers,
        body: ep.method.body,
        auth: { type: 'none' },
        ...(pathVariables.length > 0 ? { pathVariables } : {}),
      }

      const name =
        ep.method.displayName ?? ep.resourceDisplayName ?? `${ep.method.method} ${ep.fullPath}`

      const endpointId = randomUUID()
      db.prepare(
        `
      INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      ).run(
        endpointId,
        projectId,
        folderId,
        name,
        ep.method.description ?? null,
        'http',
        ep.method.method,
        fullUrl,
        'developing',
        JSON.stringify(requestSchema),
        null,
        endpointCount,
        now,
        now,
      )
      endpointCount++
    }
  })()

  if (endpointCount === 0) {
    warnings.push('No endpoints found in the RAML document')
  }

  return {
    success: true,
    collectionId: projectId,
    endpointCount,
    folderCount,
    suggestedEnvVars: Object.keys(suggestedEnvVars).length ? suggestedEnvVars : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  }
}
