/**
 * A read Bruno collection → rows of the active project (issue #355), in ONE
 * SQLite transaction: anything that throws rolls everything back, so a failed
 * import leaves nothing behind.
 *
 * The collection maps the way the Postman importer maps a collection, with the
 * same shared helpers:
 *   - collection auth and scripts → the import's own empty folder, or the
 *     project (auth only when `{{var}}`-only basic / bearer / API key and the
 *     project has none) — `placeCollectionAuth` / `placeCollectionScripts`;
 *     requests under a carrier get `inherit`;
 *   - collection variables → the project variables (`writeProjectVariables`);
 *   - collection and folder headers → copied onto each request below them
 *     (Testnizer projects and folders have no headers), reported;
 *   - folder auth and scripts → the folder row (`auth`, `pre_script`,
 *     `post_script`), which Send and Run cascade (project → folder → request);
 *   - environments → project environments, secret values empty (Bruno keeps
 *     them on the machine that set them) and sealed (`upsertProjectEnvironment`).
 * Order: `seq`, then name — the reader sorted every level; sort_order follows.
 */
import { randomUUID } from 'crypto'
import type { Database } from 'better-sqlite3'
import { getDb } from '../../db/database'
import { invalidateSecretInventory } from '../../lib/secret-inventory-cache'
import { pushImportWarning, importWarningsOf } from '../import-warnings'
import { isImportWarningCode, type ImportWarning } from '../../../shared/import-warnings'
import { itemLabel } from '../postman/normalize'
import {
  upsertProjectEnvironment,
  writeProjectVariables,
  type SourcedVariable,
  type VariableRow,
} from '../postman/environment'
import { folderIsEmpty, placeCollectionAuth, placeCollectionScripts } from '../postman/v2'
import { mapBrunoAuth } from './auth'
import { composeScripts, scriptText } from './scripts'
import {
  examplesAndTags,
  mapGraphqlRequest,
  mapHttpRequest,
  reportScriptFindings,
  reportVars,
  skippedKind,
  type MappedRow,
  type RequestContext,
} from './map-request'
import type { BrunoCollection, BrunoNode } from './source'
import { arr, isRec, listOf, rec, rows, str, valueText, type Rec } from './shape'

export interface BrunoImportResult {
  success: boolean
  error?: string
  collectionId?: string
  endpointCount?: number
  folderCount?: number
  environmentCount?: number
  projectVariableCount?: number
  warnings?: string[]
  importWarnings?: ImportWarning[]
}

/** Enabled header rows of a folder / collection `request`. */
function enabledHeaders(request: Rec): Array<{ key: string; value: string }> {
  return rows(request.headers)
    .filter((h) => h.enabled)
    .map((h) => ({ key: h.name, value: valueText(h.value) }))
}

/** `{{process.env.NAME}}` references anywhere in the collection. */
function processEnvNames(collection: BrunoCollection): string[] {
  const text = JSON.stringify([collection.root, collection.items, collection.environments])
  const names = new Set<string>()
  for (const m of text.matchAll(/\{\{\s*process\.env\.([A-Za-z0-9_.-]+)\s*\}\}/g)) names.add(m[1])
  return [...names].sort()
}

/** `bruno.json` / OpenCollection config keys Testnizer has no place for. */
function reportConfig(config: Rec, warnings: string[]): void {
  // `{ inherit, config }` (current) or `{ enabled, hostname }` (older bruno.json):
  // only a proxy of the collection's own, not "use the app's proxy settings".
  const proxy = rec(config.proxy)
  const ownProxy =
    proxy.inherit === false
      ? !!str(rec(proxy.config).hostname).trim()
      : proxy.enabled === true && !!str(proxy.hostname).trim()
  if (ownProxy) pushImportWarning(warnings, 'brunoProxy', {})
  const certs = arr(rec(config.clientCertificates).certs).filter(isRec)
  if (certs.length > 0) {
    const domains = certs.map((c) => str(c.domain)).filter(Boolean)
    pushImportWarning(warnings, 'brunoClientCerts', {
      domains: listOf(domains.length ? domains : ['?']),
    })
  }
  const keys: string[] = []
  const presets = rec(config.presets)
  if (
    str(presets.requestUrl).trim() ||
    (str(presets.requestType) && str(presets.requestType) !== 'http')
  ) {
    keys.push('presets')
  }
  const scripts = rec(config.scripts)
  if (arr(scripts.moduleWhitelist).length > 0) keys.push('scripts.moduleWhitelist')
  if (arr(scripts.additionalContextRoots).length > 0) keys.push('scripts.additionalContextRoots')
  if (scripts.filesystemAccess && rec(scripts.filesystemAccess).allow === true) {
    keys.push('scripts.filesystemAccess')
  }
  const protobuf = rec(config.protobuf)
  if (arr(protobuf.protoFiles).length > 0 || arr(protobuf.importPaths).length > 0)
    keys.push('protobuf')
  if (keys.length > 0) pushImportWarning(warnings, 'brunoConfigNotCarried', { keys: listOf(keys) })
}

/** Environment variable rows: a secret is imported empty (Bruno does not write its value to share). */
function environmentRows(variables: unknown[]): { rows: VariableRow[]; secrets: string[] } {
  const out: VariableRow[] = []
  const secrets: string[] = []
  for (const v of variables) {
    if (!isRec(v) || !str(v.name)) continue
    const secret = v.secret === true
    if (secret) secrets.push(str(v.name))
    out.push({
      key: str(v.name),
      value: secret ? '' : valueText(v.value),
      description: null,
      enabled: v.enabled !== false,
      secret,
    })
  }
  return { rows: out, secrets }
}

interface Counters {
  endpoints: number
  folders: number
}

export function importBrunoCollectionTx(
  db: Database,
  projectId: string,
  collection: BrunoCollection,
  rootFolderId: string | null,
  warnings: string[],
  counters: Counters,
): { projectVariableCount: number; environmentCount: number } {
  const projectRow = db
    .prepare('SELECT workspace_id, description FROM projects WHERE id = ?')
    .get(projectId) as { workspace_id: string; description: string | null } | undefined
  if (!projectRow) throw new Error('Project not found: ' + projectId)
  const now = Date.now()
  const collName = collection.name
  const collLabel = `Collection "${collName}"`
  const root = rec(collection.root)
  const rootRequest = rec(root.request)
  const rootFolderEmpty = rootFolderId ? folderIsEmpty(db, rootFolderId) : false
  const sequentialFlow = str(rec(collection.config.scripts).flow) === 'sequential'
  let laterScriptsAbove = false

  // ── Collection variables → project variables ──
  const vars: SourcedVariable[] = rows(rec(rootRequest.vars).req).map((v) => ({
    row: {
      key: v.name,
      value: valueText(v.value),
      description: null,
      enabled: v.enabled,
      secret: false,
    },
    where: collLabel,
  }))
  const { added: projectVariableCount } = writeProjectVariables(
    projectId,
    projectRow.workspace_id,
    vars,
    collLabel,
    warnings,
  )

  // ── Collection docs, auth, scripts, headers ──
  const undocumented: string[] = []
  const collDocs = str(root.docs).trim() ? str(root.docs) : ''
  if (collDocs) {
    if (!rootFolderId && !(projectRow.description ?? '').trim()) {
      db.prepare('UPDATE projects SET description = ? WHERE id = ?').run(collDocs, projectId)
    } else if (!rootFolderId) {
      pushImportWarning(warnings, 'brunoCollectionDocsKept', {})
    } else {
      undocumented.push(collName)
    }
  }
  const collAuth = mapBrunoAuth(rootRequest.auth, collLabel, warnings)
  const placement = placeCollectionAuth(db, projectId, rootFolderId, rootFolderEmpty, collAuth, {
    apisTree: true,
  })
  const collScripts = composeScripts(rootRequest, '', false)
  reportVars(collLabel, [], collScripts.postVarNames, warnings)
  reportScriptFindings(scriptText(rootRequest), collLabel, warnings)
  if (collScripts.postScript) laterScriptsAbove = true
  placeCollectionScripts(
    db,
    projectId,
    rootFolderId,
    rootFolderEmpty,
    {
      ...(collScripts.preScript ? { preScript: collScripts.preScript } : {}),
      ...(collScripts.postScript ? { postScript: collScripts.postScript } : {}),
    },
    { apisTree: true },
    warnings,
  )
  const collHeaders = enabledHeaders(rootRequest)
  if (collHeaders.length > 0) {
    pushImportWarning(warnings, 'brunoCollectionHeaders', {
      names: listOf(collHeaders.map((h) => h.key)),
    })
  }

  const insertFolder = db.prepare(
    `INSERT INTO folders (id, project_id, parent_id, name, sort_order, auth, pre_script, post_script)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertEndpoint = db.prepare(
    `INSERT INTO endpoints (id, project_id, folder_id, name, description, protocol, method, path, status, request_schema, response_schemas, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const tags = new Set<string>()
  const graphqlAuthHeaders: string[] = []

  const writeRow = (row: MappedRow, folderId: string | null): void => {
    insertEndpoint.run(
      randomUUID(),
      projectId,
      folderId,
      row.name,
      row.description,
      row.protocol,
      row.method,
      row.path,
      'developing',
      JSON.stringify(row.schema),
      null,
      counters.endpoints,
      now,
      now,
    )
    counters.endpoints++
  }

  const walk = (nodes: BrunoNode[], parentId: string | null, ctx: RequestContext): void => {
    for (const node of nodes) {
      if (node.kind === 'folder') {
        const label = itemLabel(ctx.path, node.name)
        const folderRoot = rec(node.root)
        const request = rec(folderRoot.request)
        const folderAuth = mapBrunoAuth(request.auth, label, warnings)
        const scripts = composeScripts(request)
        reportVars(label, scripts.preVarNames, scripts.postVarNames, warnings)
        reportScriptFindings(scriptText(request), label, warnings)
        if (scripts.postScript) laterScriptsAbove = true
        const headers = enabledHeaders(request)
        if (headers.length > 0) {
          pushImportWarning(warnings, 'brunoFolderHeaders', {
            name: label,
            names: listOf(headers.map((h) => h.key)),
          })
        }
        if (str(folderRoot.docs).trim()) undocumented.push(label)
        const folderId = randomUUID()
        insertFolder.run(
          folderId,
          projectId,
          parentId,
          node.name,
          counters.folders,
          folderAuth ? JSON.stringify(folderAuth) : null,
          scripts.preScript || null,
          scripts.postScript || null,
        )
        counters.folders++
        walk(node.items, folderId, {
          path: [...ctx.path, node.name],
          headers: [...ctx.headers, ...headers],
          inheritCarrier: ctx.inheritCarrier || !!folderAuth,
          bakedAuth: folderAuth ?? ctx.bakedAuth,
          effectiveAuth: folderAuth ?? ctx.effectiveAuth,
          settings: [rec(folderRoot.settings), ...ctx.settings],
        })
        continue
      }
      const item = node.item
      const type = str(item.type)
      const label = itemLabel(ctx.path, str(item.name))
      if (type !== 'http-request' && type !== 'graphql-request') {
        pushImportWarning(warnings, 'brunoRequestSkipped', { name: label, kind: skippedKind(type) })
        continue
      }
      const row =
        type === 'graphql-request'
          ? mapGraphqlRequest(item, ctx, label, warnings)
          : mapHttpRequest(item, ctx, label, warnings)
      if (row.graphqlAuthAsHeader) graphqlAuthHeaders.push(label)
      const extras = examplesAndTags(item)
      if (extras.examples > 0) {
        pushImportWarning(warnings, 'brunoExamples', {
          name: label,
          count: String(extras.examples),
        })
      }
      for (const t of extras.tags) tags.add(t)
      writeRow(row, parentId)
    }
  }

  walk(collection.items, rootFolderId, {
    path: [],
    headers: collHeaders,
    inheritCarrier: placement === 'folder' || placement === 'project',
    bakedAuth: placement === 'bake' || placement === 'none' ? collAuth : null,
    effectiveAuth: collAuth,
    settings: [rec(root.settings)],
  })

  if (laterScriptsAbove && !sequentialFlow) pushImportWarning(warnings, 'brunoScriptOrder', {})
  if (graphqlAuthHeaders.length > 0) {
    pushImportWarning(warnings, 'brunoGraphqlAuthHeader', { names: listOf(graphqlAuthHeaders) })
  }
  if (undocumented.length > 0) {
    pushImportWarning(warnings, 'brunoDocsNotImported', { names: listOf(undocumented) })
  }
  if (tags.size > 0) pushImportWarning(warnings, 'brunoTags', { tags: listOf([...tags].sort()) })

  // ── Environments ──
  for (const env of collection.environments) {
    const { rows: envRows, secrets } = environmentRows(env.variables)
    const res = upsertProjectEnvironment(
      db,
      projectId,
      projectRow.workspace_id,
      env.name,
      envRows,
      now,
    )
    if (secrets.length > 0) {
      pushImportWarning(warnings, 'brunoSecretsEmpty', { name: env.name, names: listOf(secrets) })
    }
    if (!res.active && res.activeOtherName && res.activeOtherName !== env.name) {
      pushImportWarning(warnings, 'brunoEnvNotActive', {
        name: env.name,
        active: res.activeOtherName,
      })
    }
  }

  const envRefs = processEnvNames(collection)
  if (envRefs.length > 0) pushImportWarning(warnings, 'brunoProcessEnv', { names: listOf(envRefs) })
  reportConfig(collection.config, warnings)
  return { projectVariableCount, environmentCount: collection.environments.length }
}

/** Import one read collection into `projectId` under `rootFolderId` (null = project root). */
export function importBrunoCollection(
  projectId: string,
  collection: BrunoCollection,
  rootFolderId: string | null,
): BrunoImportResult {
  const warnings: string[] = []
  // The reader's lines first (files skipped, links not followed), coded.
  for (const n of collection.notes) {
    if (isImportWarningCode(n.code)) pushImportWarning(warnings, n.code, n.params)
  }
  const db = getDb()
  const counters: Counters = { endpoints: 0, folders: 0 }
  const out = db.transaction(() =>
    importBrunoCollectionTx(db, projectId, collection, rootFolderId, warnings, counters),
  )()
  invalidateSecretInventory()
  return {
    success: true,
    collectionId: projectId,
    endpointCount: counters.endpoints,
    folderCount: counters.folders,
    environmentCount: out.environmentCount,
    projectVariableCount: out.projectVariableCount,
    warnings: warnings.length > 0 ? warnings : undefined,
    importWarnings: importWarningsOf(warnings),
  }
}
