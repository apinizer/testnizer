import { ipcMain } from 'electron'
import { randomUUID } from 'crypto'
import { getDb } from '../db/database'
import {
  createItem,
  updateItem,
  deleteItem,
  getItemById,
  listItemsBySuite,
  moveItem,
  bulkInsertItems,
  type CreateTestSuiteItemInput,
} from '../db/test-suite-item.repo'
import {
  createFolder,
  renameFolder,
  deleteFolder,
  getFolderById,
  listFoldersBySuite,
  moveFolder,
  isDescendantOf,
  updateFolderSettings,
} from '../db/test-suite-folder.repo'
import {
  getEndpointById,
  getSavedRequestById,
  getCasesByEndpoint,
  type EndpointCaseRow,
} from '../db/endpoint.repo'
import { readRequestSettingsJson } from '../../shared/request-settings'
import { orderSuiteItems, type SuiteOrderFolder } from '../../shared/suite-order'
import { removeByOwners, suiteFolderOwnerIds, suiteOwnerIds } from '../db/ai-conversation.repo'

interface TestSuiteRow {
  id: string
  project_id: string
  name: string
  description: string | null
  sort_order: number
  created_at: number
  updated_at: number
}

/**
 * Returns `name` if there is no test suite with that exact name in the project;
 * otherwise appends " (1)", " (2)"… until the result is unique. Used by the
 * create and import flows so re-importing an exported suite produces a clearly
 * disambiguated copy instead of two suites with identical names (v1.3.1 §5.9).
 */
export function ensureUniqueSuiteName(
  db: ReturnType<typeof getDb>,
  projectId: string,
  baseName: string,
): string {
  const taken = new Set<string>(
    (
      db.prepare('SELECT name FROM test_suites WHERE project_id = ?').all(projectId) as Array<{
        name: string
      }>
    ).map((r) => r.name),
  )
  if (!taken.has(baseName)) return baseName
  for (let i = 1; i < 1000; i++) {
    const candidate = `${baseName} (${i})`
    if (!taken.has(candidate)) return candidate
  }
  // Astronomically unlikely; fall through with a uuid suffix rather than loop forever.
  return `${baseName} (${randomUUID().slice(0, 8)})`
}

/**
 * Build a unified `request_schema` JSON string from either an endpoint
 * (whose `request_schema` is already a JSON blob produced by the importer)
 * or a saved_request (whose request fields live in separate columns).
 * Returns null when the source can't be resolved — the caller treats this
 * as a hard error.
 */
export interface SnapshotForSuite {
  protocol: string
  name: string
  method: string | null
  url: string | null
  request_schema: string
  assertions: string | null
  source_endpoint_id: string
  /** Which APIs folder the source sat in, so the import can rebuild the tree. */
  source_folder_id: string | null
  /** The source's sibling index in that folder — orders the import like the APIs Run. */
  source_sort_order: number
  /** The APIs tree lists a folder's endpoints before its saved requests. */
  source_kind: 'endpoint' | 'saved'
}

/**
 * Exported so the project-export importer (save.handler.ts) can turn
 * Postman / Insomnia endpoints into self-contained test_suite_items rows
 * instead of writing into the dropped `test_suite_endpoints` junction.
 */
export function snapshotEndpointForSuite(endpointId: string): SnapshotForSuite | null {
  const ep = getEndpointById(endpointId)
  if (ep) {
    // Endpoint serialises *template* shape (URL pattern, body schema) into
    // request_schema, but per-environment values — params, headers, body,
    // auth, assertions — live on endpoint_cases. The "default" case is
    // what the APIs editor reads on tab open. Without it the snapshot is
    // empty of real values and test suite items show blank request panes
    // even though the source endpoint had fully-populated requests
    // (v1.4.4 §4: "bazı environmtlar gelmemiş gözüküyor").
    const cases = getCasesByEndpoint(ep.id)
    const defaultCase: EndpointCaseRow | undefined =
      cases.find((c) => c.is_default === 1) ?? cases[0]

    const baseSchema = tryParseJSON<Record<string, unknown>>(ep.request_schema, {})
    const mergedSchema: Record<string, unknown> = { ...baseSchema }
    if (defaultCase) {
      // Overlay each case column only when it carries an actual value.
      // `endpoint_cases.{params,headers,body,auth}` are nullable; an
      // unconditional `tryParseJSON(null, [])` would emit the empty
      // fallback and clobber whatever the endpoint's `request_schema`
      // already had at the template level — an OpenAPI-imported endpoint
      // with populated `headers` but a default case row whose `headers`
      // column was never set would lose its template headers in the
      // snapshot. Keep base values when the case is silent.
      if (defaultCase.params !== null) {
        mergedSchema.params = tryParseJSON(defaultCase.params, [])
      }
      if (defaultCase.headers !== null) {
        mergedSchema.headers = tryParseJSON(defaultCase.headers, [])
      }
      if (defaultCase.body !== null) {
        mergedSchema.body = tryParseJSON(defaultCase.body, { type: 'none', content: '' })
      }
      if (defaultCase.auth !== null) {
        mergedSchema.auth = tryParseJSON(defaultCase.auth, { type: 'none' })
      }
    }
    /*
     * The URL the user sees is `request_schema.url`, not `endpoints.path`.
     *
     * An importer splits them: `path` keeps the path only, while the schema
     * keeps the whole thing INCLUDING any `{{variable}}` prefix — a Postman
     * collection's `{{baseUrl}}/employee` is stored as path `/employee` plus
     * schema url `{{baseUrl}}/employee`. `open-endpoint-tab.ts` reflects that
     * (`let url = ep.path` … `if (schema.url) url = schema.url`), so the APIs
     * editor showed the full URL while a suite built from the same folder got
     * the bare path — every request in the new suite was unrunnable, with
     * `{{baseUrl}}` neither preserved nor resolved (reported 30 July).
     *
     * The placeholder is kept rather than expanded: collection variables are
     * imported into a PROJECT-scoped environment, and a suite belongs to the
     * same project, so `{{baseUrl}}` resolves at run time and keeps following
     * the active environment — expanding it here would freeze one environment's
     * value into the suite.
     */
    const schemaUrl = typeof mergedSchema.url === 'string' ? mergedSchema.url : null
    return {
      protocol: ep.protocol || 'http',
      name: ep.name,
      method: ep.method,
      url: schemaUrl || ep.path || null,
      request_schema: JSON.stringify(mergedSchema),
      assertions: defaultCase?.assertions ?? null,
      source_endpoint_id: ep.id,
      source_folder_id: ep.folder_id ?? null,
      source_sort_order: ep.sort_order ?? 0,
      source_kind: 'endpoint',
    }
  }
  const sr = getSavedRequestById(endpointId)
  if (sr) {
    // saved_requests has individual columns; rebuild a schema object that
    // mirrors what the renderer's request store expects on load.
    const protocolMeta = savedRequestProtocolMetadata(sr.metadata)
    const schema = {
      params: tryParseJSON(sr.params, []),
      headers: tryParseJSON(sr.headers, []),
      body: tryParseJSON(sr.body, { type: 'none', content: '' }),
      auth: tryParseJSON(sr.auth, { type: 'none' }),
      preScript: sr.pre_script ?? '',
      postScript: sr.post_script ?? '',
      // Timeout / redirects / SSL ride in `metadata` on saved_requests and at
      // the top level of a suite item's schema (issue #185).
      ...readRequestSettingsJson(sr.metadata),
      // The protocol blocks (`mcp`, `soap`, `websocket`, `grpc`, …) go where
      // an endpoint row keeps them — `request_schema.metadata` — which is what
      // the suite tab and Run (`readSavedMcpRequest`) read (issue #191).
      ...(protocolMeta ? { metadata: protocolMeta } : {}),
    }
    return {
      protocol: sr.protocol || 'http',
      name: sr.name,
      method: sr.method,
      url: sr.url ?? null,
      request_schema: JSON.stringify(schema),
      assertions: sr.assertions ?? null,
      source_endpoint_id: sr.id,
      source_folder_id: sr.folder_id ?? null,
      source_sort_order: sr.sort_order ?? 0,
      source_kind: 'saved',
    }
  }
  return null
}

/** The request-settings keys that sit at the top of `saved_requests.metadata` (issue #185). */
const REQUEST_SETTINGS_KEYS = new Set([
  'timeout',
  'timeoutSeconds',
  'followRedirects',
  'maxRedirects',
  'sslVerification',
])

/**
 * `saved_requests.metadata` minus the request-settings keys (lifted to the top
 * of the suite item's schema separately) — i.e. the protocol blocks, in the
 * shape an endpoint keeps under `request_schema.metadata`. `undefined` when
 * there is nothing left or the column is not a JSON object.
 */
function savedRequestProtocolMetadata(raw: string | null): Record<string, unknown> | undefined {
  const parsed = tryParseJSON<unknown>(raw, null)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!REQUEST_SETTINGS_KEYS.has(k)) out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function tryParseJSON<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/* ── Folder mirroring on import (issue #94) ──────────────────
 *
 * A collection turned into a suite used to arrive as one flat list: every row
 * was written to a single `folder_id`, and the source hierarchy was read
 * nowhere. The runner's suite path already renders a tree and already reads
 * `parent_id` (issue #90) — it was simply never given anything to render, so
 * the same collection ran as a tree from APIs and as a flat list from Tests.
 *
 * `folders` and `test_suite_folders` have the same shape (id, parent_id, name),
 * so this is a straight copy of the chain above each request, minus a prefix.
 */

interface SourceFolderRow {
  id: string
  parent_id: string | null
  name: string
  auth: string | null
  pre_script: string | null
  post_script: string | null
}

/** Folder auth / pre-request / post-response — what cascades onto a request at run time. */
const hasFolderSettings = (f: {
  auth: string | null
  pre_script: string | null
  post_script: string | null
}): boolean => !!(f.auth || f.pre_script?.trim() || f.post_script?.trim())

/** The chain of source folders above `folderId`, outermost first. */
function sourceFolderChain(folderId: string | null, byId: Map<string, SourceFolderRow>): string[] {
  const chain: string[] = []
  const seen = new Set<string>()
  let cur = folderId
  // `seen` guards against a cycle in `parent_id`; a corrupted row must not
  // spin the import forever.
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const row = byId.get(cur)
    if (!row) break
    chain.unshift(cur)
    cur = row.parent_id
  }
  return chain
}

/** How many leading folders every chain shares. */
function commonPrefixLength(chains: string[][]): number {
  if (chains.length === 0) return 0
  let i = 0
  for (; ; i++) {
    const head = chains[0][i]
    if (head === undefined) break
    if (!chains.every((c) => c[i] === head)) break
  }
  return i
}

/**
 * Rebuild each request's folder chain inside the suite and return a map from
 * source endpoint id to the suite folder it belongs in.
 *
 * Everything at or above the import's root is dropped, because the suite (or
 * the chosen target folder) already stands for it — mirroring `ApiOps` into a
 * suite named `ApiOps` would nest the whole collection one pointless level
 * down. The root is `rootSourceFolderId` when the caller names one ("create a
 * suite from THIS folder"), and otherwise the deepest folder every selected
 * request shares, which is the same answer for a folder-shaped selection and a
 * sensible one for an arbitrary one.
 *
 * Folders already in the suite are reused by (parent, name), so importing the
 * same collection twice updates one tree instead of growing a second copy
 * beside it.
 */
function mirrorSourceFolders(opts: {
  suiteId: string
  targetFolderId: string | null
  rootSourceFolderId?: string | null
  sources: Array<{ endpointId: string; sourceFolderId: string | null }>
}): Map<string, string | null> {
  const placement = new Map<string, string | null>()
  const withFolder = opts.sources.filter((s) => s.sourceFolderId)
  if (withFolder.length === 0) {
    for (const s of opts.sources) placement.set(s.endpointId, opts.targetFolderId)
    return placement
  }

  const db = getDb()
  const byId = new Map<string, SourceFolderRow>(
    (
      db
        .prepare('SELECT id, parent_id, name, auth, pre_script, post_script FROM folders')
        .all() as SourceFolderRow[]
    ).map((r) => [r.id, r]),
  )

  const chains = new Map<string, string[]>()
  for (const s of opts.sources) {
    chains.set(s.endpointId, sourceFolderChain(s.sourceFolderId, byId))
  }

  let trim: number
  if (opts.rootSourceFolderId) {
    const rootChain = sourceFolderChain(opts.rootSourceFolderId, byId)
    trim = rootChain.length
  } else {
    // Requests sitting directly at the project root have an empty chain, which
    // would make the common prefix 0 and keep every folder — the right answer,
    // since there is no shared root to drop.
    trim = commonPrefixLength([...chains.values()])
  }
  /*
   * A dropped ancestor that carries auth or scripts cannot simply vanish: its
   * pre-request script is part of how every request below it runs (the
   * tester's `01 Setup` / module scripts set `ApiProxyName` from `runId`), and
   * a suite has no level of its own to hold it. Keep the chain from the
   * outermost such folder down, so the suite runs with the same cascade the
   * APIs folder Run does.
   */
  const sharedChain = [...chains.values()][0] ?? []
  const rootChain = opts.rootSourceFolderId
    ? sourceFolderChain(opts.rootSourceFolderId, byId)
    : sharedChain
  for (let i = 0; i < trim; i++) {
    const row = byId.get(rootChain[i])
    if (row && hasFolderSettings(row)) {
      trim = i
      break
    }
  }

  // (parent id in the suite, folder name) → suite folder id. Seeded with what
  // the suite already has so a re-import lands in the existing tree.
  const existing = new Map<string, string>()
  const key = (parentId: string | null, name: string): string => `${parentId ?? ''} ${name}`
  for (const f of listFoldersBySuite(opts.suiteId)) {
    existing.set(key(f.parent_id ?? null, f.name), f.id)
  }

  for (const [endpointId, chain] of chains) {
    let parent = opts.targetFolderId
    for (const sourceId of chain.slice(trim)) {
      const row = byId.get(sourceId)
      if (!row) break
      const k = key(parent, row.name)
      const found = existing.get(k)
      if (found) {
        // A folder an earlier import (or a pre-fix build) created without its
        // settings picks them up now; one the user already configured is kept.
        const current = getFolderById(found)
        if (current && !hasFolderSettings(current) && hasFolderSettings(row)) {
          updateFolderSettings(found, {
            auth: row.auth,
            pre_script: row.pre_script,
            post_script: row.post_script,
          })
        }
        parent = found
        continue
      }
      const created = createFolder({ suite_id: opts.suiteId, parent_id: parent, name: row.name })
      // Folder auth + scripts travel with the folder, exactly as the
      // Postman / Insomnia suite import already did — the mirror used to copy
      // the name only, so folder pre-request scripts silently stopped running.
      if (hasFolderSettings(row)) {
        updateFolderSettings(created.id, {
          auth: row.auth,
          pre_script: row.pre_script,
          post_script: row.post_script,
        })
      }
      existing.set(k, created.id)
      parent = created.id
    }
    placement.set(endpointId, parent)
  }
  return placement
}

export function registerTestSuiteHandlers(): void {
  // ─── List suites for a project ────────────────────────────
  ipcMain.handle('testSuite:list', async (_event, projectId: string) => {
    try {
      const db = getDb()
      const suites = db
        .prepare('SELECT * FROM test_suites WHERE project_id = ? ORDER BY sort_order, created_at')
        .all(projectId) as TestSuiteRow[]
      return { success: true, data: suites }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── Get single suite ─────────────────────────────────────
  ipcMain.handle('testSuite:get', async (_event, suiteId: string) => {
    try {
      const db = getDb()
      const suite = db.prepare('SELECT * FROM test_suites WHERE id = ?').get(suiteId) as
        | TestSuiteRow
        | undefined
      if (!suite) return { success: false, error: 'Test suite not found' }
      return { success: true, data: suite }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── Create suite ─────────────────────────────────────────
  ipcMain.handle(
    'testSuite:create',
    async (_event, payload: { project_id: string; name: string; description?: string }) => {
      try {
        const db = getDb()
        const id = randomUUID()
        const now = Date.now()
        // De-duplicate suite names within a project. v1.3.1 §5.9 reported that
        // re-importing an export of the same suite produced two suites with
        // identical names sitting side-by-side in the sidebar. Auto-append
        // " (1)", " (2)"… until the name is unique so the user can still see
        // both copies, but the names disambiguate clearly.
        const uniqueName = ensureUniqueSuiteName(db, payload.project_id, payload.name)
        // Append, like the duplicate path below. A hard-coded 0 only LOOKED
        // like an append because `testSuite:list` breaks ties by created_at —
        // as soon as any suite in the project had sort_order > 0 (import,
        // duplicate, manual reorder) the new suite jumped somewhere else,
        // which is the mismatch issue #57 reported between the inline name
        // input's position and where the suite actually landed.
        const maxOrder = db
          .prepare(
            'SELECT COALESCE(MAX(sort_order), -1) as mx FROM test_suites WHERE project_id = ?',
          )
          .get(payload.project_id) as { mx: number }
        db.prepare(
          `INSERT INTO test_suites (id, project_id, name, description, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          payload.project_id,
          uniqueName,
          payload.description || null,
          maxOrder.mx + 1,
          now,
          now,
        )
        const suite = db.prepare('SELECT * FROM test_suites WHERE id = ?').get(id) as TestSuiteRow
        return { success: true, data: suite }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  // ─── Update suite ─────────────────────────────────────────
  ipcMain.handle(
    'testSuite:update',
    async (
      _event,
      id: string,
      payload: { name?: string; description?: string; sort_order?: number },
    ) => {
      try {
        const db = getDb()
        const now = Date.now()
        db.prepare(
          `UPDATE test_suites SET
             name = COALESCE(?, name),
             description = COALESCE(?, description),
             sort_order = COALESCE(?, sort_order),
             updated_at = ?
           WHERE id = ?`,
        ).run(
          payload.name ?? null,
          payload.description ?? null,
          payload.sort_order ?? null,
          now,
          id,
        )
        const suite = db.prepare('SELECT * FROM test_suites WHERE id = ?').get(id) as TestSuiteRow
        return { success: true, data: suite }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  // ─── Duplicate suite ──────────────────────────────────────
  // Clones the suite metadata + every test_suite_item (full request snapshots)
  // and every test_suite_folder underneath. Items are independent copies —
  // editing one suite never bleeds into another.
  // `name`: the copy's name, worded by the renderer in the UI language
  // (`lib/copy-name.ts`); without one the English suffix is the fallback.
  ipcMain.handle('testSuite:duplicate', async (_event, id: string, name?: string) => {
    try {
      const db = getDb()
      const original = db
        .prepare('SELECT id, project_id, name, description FROM test_suites WHERE id = ?')
        .get(id) as
        | { id: string; project_id: string; name: string; description: string | null }
        | undefined
      if (!original) return { success: false, error: 'Suite not found' }

      const newId = randomUUID()
      const now = Date.now()
      const maxOrder = db
        .prepare('SELECT COALESCE(MAX(sort_order), -1) as mx FROM test_suites WHERE project_id = ?')
        .get(original.project_id) as { mx: number }

      const txn = db.transaction(() => {
        db.prepare(
          `INSERT INTO test_suites (id, project_id, name, description, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          newId,
          original.project_id,
          // De-dupe so duplicating twice yields "X (copy)", "X (copy) (1)", …
          // rather than two suites named identically.
          ensureUniqueSuiteName(
            db,
            original.project_id,
            typeof name === 'string' && name.trim() ? name : `${original.name} (copy)`,
          ),
          original.description,
          maxOrder.mx + 1,
          now,
          now,
        )

        // Copy folders first. `listFoldersBySuite` returns them in tree order
        // (every parent before its children), so a child's parent id is always
        // in the map by the time it is copied. The old "roots first, then
        // sort_order" sort handled two levels only: a grandchild met before its
        // parent became a root folder and the copy came out flattened.
        const folderIdMap = new Map<string, string>()
        const orderedFolders = listFoldersBySuite(id)
        const insertFolderStmt = db.prepare(
          `INSERT INTO test_suite_folders
             (id, suite_id, parent_id, name, sort_order, auth, pre_script, post_script, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const f of orderedFolders) {
          const newFolderId = randomUUID()
          folderIdMap.set(f.id, newFolderId)
          const newParent = f.parent_id ? (folderIdMap.get(f.parent_id) ?? null) : null
          insertFolderStmt.run(
            newFolderId,
            newId,
            newParent,
            f.name,
            f.sort_order,
            f.auth ?? null,
            f.pre_script ?? null,
            f.post_script ?? null,
            now,
          )
        }

        // Copy items, remapping folder_id through the map.
        const items = listItemsBySuite(id)
        const insertItemStmt = db.prepare(
          `INSERT INTO test_suite_items
             (id, suite_id, folder_id, protocol, name, method, url,
              request_schema, assertions, source_endpoint_id,
              sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const it of items) {
          const newItemId = randomUUID()
          const newFolderId = it.folder_id ? (folderIdMap.get(it.folder_id) ?? null) : null
          insertItemStmt.run(
            newItemId,
            newId,
            newFolderId,
            it.protocol,
            it.name,
            it.method,
            it.url,
            it.request_schema,
            it.assertions,
            it.source_endpoint_id,
            it.sort_order,
            now,
            now,
          )
        }
      })
      txn()

      const row = db.prepare('SELECT * FROM test_suites WHERE id = ?').get(newId)
      return { success: true, data: row }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── Run configuration (issue #100) ───────────────────────
  // The Runner's per-suite run configuration — sequence selection + lifecycle
  // roles, iterations/delays, stop-on-error, run hook scripts — stored as an
  // opaque JSON string in `test_suites.run_config`. The renderer owns the
  // shape (`SuiteRunConfig`); main just persists the blob so closing and
  // reopening a suite restores the last saved setup. NULL = never saved.
  ipcMain.handle('testSuite:getRunConfig', async (_event, suiteId: string) => {
    try {
      const db = getDb()
      const row = db.prepare('SELECT run_config FROM test_suites WHERE id = ?').get(suiteId) as
        | { run_config: string | null }
        | undefined
      if (!row) return { success: false, error: 'Test suite not found' }
      return { success: true, data: row.run_config ?? null }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle(
    'testSuite:saveRunConfig',
    async (_event, suiteId: string, runConfig: string | null) => {
      try {
        if (runConfig !== null && typeof runConfig !== 'string') {
          return { success: false, error: 'run config must be a JSON string or null' }
        }
        const db = getDb()
        const exists = db.prepare('SELECT id FROM test_suites WHERE id = ?').get(suiteId)
        if (!exists) return { success: false, error: 'Test suite not found' }
        db.prepare('UPDATE test_suites SET run_config = ?, updated_at = ? WHERE id = ?').run(
          runConfig,
          Date.now(),
          suiteId,
        )
        return { success: true, data: true }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  // ─── Delete suite ─────────────────────────────────────────
  ipcMain.handle('testSuite:delete', async (_event, id: string) => {
    try {
      const db = getDb()
      // AI Chat conversations of the suite's items (issue #199) — explicit delete only.
      const owners = suiteOwnerIds(id)
      // FK cascade handles folders + items
      db.prepare('DELETE FROM test_suites WHERE id = ?').run(id)
      removeByOwners(owners)
      return { success: true, data: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── List items + folders in a suite ──────────────────────
  // Single round-trip for the TestsPanel tree render. Channel name is kept
  // as `testSuite:listEndpoints` for backward compat with renderer code that
  // hasn't migrated yet; payload now carries folders alongside items.
  ipcMain.handle('testSuite:listEndpoints', async (_event, suiteId: string) => {
    try {
      const items = listItemsBySuite(suiteId)
      const folders = listFoldersBySuite(suiteId)
      return { success: true, data: { items, folders } }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // ─── Import endpoints from APIs tree as copies ────────────
  // Reads each endpoint/saved_request, snapshots its full request shape,
  // and writes one test_suite_items row per input. `source_endpoint_id` is
  // populated for traceability but the bond is severed afterwards — editing
  // the original endpoint never propagates to the suite item.
  ipcMain.handle(
    'testSuite:importEndpoints',
    async (
      _event,
      payload: {
        suite_id: string
        endpoint_ids: string[]
        folder_id?: string | null
        /**
         * The APIs folder this import was launched from, if any. Names the
         * level that becomes the suite's root, so "create a suite from this
         * folder" does not nest everything under a copy of that folder
         * (issue #94). Omit it and the shared ancestor is used instead.
         */
        source_folder_id?: string | null
      },
    ) => {
      try {
        const db = getDb()
        const suite = db
          .prepare('SELECT project_id FROM test_suites WHERE id = ?')
          .get(payload.suite_id) as { project_id: string } | undefined
        if (!suite) return { success: false, error: 'Suite not found' }

        const folderId = payload.folder_id ?? null
        const picked: Array<{ id: string; snap: SnapshotForSuite }> = []
        const rejected: string[] = []
        for (const eid of payload.endpoint_ids ?? []) {
          if (typeof eid !== 'string' || !eid) continue
          const snap = snapshotEndpointForSuite(eid)
          if (!snap) {
            rejected.push(eid)
            continue
          }
          picked.push({ id: eid, snap })
        }
        // Write the requests in the order the APIs tree runs them: items are
        // appended per folder and folders are created on first sight, so this
        // order becomes the suite's `sort_order`s and folder order. "Create
        // suite from folder" already sends the tree order and is kept as is; a
        // hand-picked selection (a set, in click order) is put into tree order
        // — per folder, endpoints by sort_order, then saved requests, then
        // subfolders, as `buildTreeFromDB` + the APIs folder Run do.
        let snapshots = picked
        if (!payload.source_folder_id) {
          const sourceFolders = db
            .prepare('SELECT id, parent_id, sort_order FROM folders WHERE project_id = ?')
            .all(suite.project_id) as SuiteOrderFolder[]
          const SAVED_AFTER_ENDPOINTS = 1_000_000_000
          const rankOf = new Map(
            orderSuiteItems(
              picked.map((p) => ({
                id: p.id,
                folder_id: p.snap.source_folder_id,
                sort_order:
                  p.snap.source_sort_order +
                  (p.snap.source_kind === 'saved' ? SAVED_AFTER_ENDPOINTS : 0),
              })),
              sourceFolders,
            ).map((p, idx) => [p.id, idx]),
          )
          snapshots = [...picked].sort((a, b) => (rankOf.get(a.id) ?? 0) - (rankOf.get(b.id) ?? 0))
        }

        const placement = mirrorSourceFolders({
          suiteId: payload.suite_id,
          targetFolderId: folderId,
          rootSourceFolderId: payload.source_folder_id ?? null,
          sources: snapshots.map((s) => ({
            endpointId: s.id,
            sourceFolderId: s.snap.source_folder_id,
          })),
        })

        const rows: CreateTestSuiteItemInput[] = snapshots.map(({ id, snap }) => ({
          suite_id: payload.suite_id,
          folder_id: placement.get(id) ?? folderId,
          protocol: snap.protocol,
          name: snap.name,
          method: snap.method,
          url: snap.url,
          request_schema: snap.request_schema,
          assertions: snap.assertions,
          source_endpoint_id: snap.source_endpoint_id,
        }))
        const inserted = bulkInsertItems(rows)
        return {
          success: true,
          data: { added: inserted.length, rejected: rejected.length, rejectedIds: rejected },
        }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  // ─── Test Suite Items: CRUD + move ────────────────────────

  ipcMain.handle('testSuiteItem:list', async (_event, suiteId: string) => {
    try {
      return { success: true, data: listItemsBySuite(suiteId) }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('testSuiteItem:get', async (_event, id: string) => {
    try {
      const row = getItemById(id)
      if (!row) return { success: false, error: 'Item not found', notFound: true }
      return { success: true, data: row }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle(
    'testSuiteItem:create',
    async (
      _event,
      input: {
        suite_id: string
        folder_id?: string | null
        protocol: string
        name: string
        method?: string | null
        url?: string | null
        request_schema?: string
        assertions?: string | null
      },
    ) => {
      try {
        const row = createItem({
          suite_id: input.suite_id,
          folder_id: input.folder_id ?? null,
          protocol: input.protocol,
          name: input.name,
          method: input.method ?? null,
          url: input.url ?? null,
          // Start every new item with an empty schema so the renderer's
          // RequestEditor has something deterministic to deserialise.
          request_schema: input.request_schema ?? '{}',
          assertions: input.assertions ?? null,
        })
        return { success: true, data: row }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  ipcMain.handle(
    'testSuiteItem:update',
    async (
      _event,
      id: string,
      patch: {
        name?: string
        folder_id?: string | null
        protocol?: string
        method?: string | null
        url?: string | null
        request_schema?: string
        assertions?: string | null
      },
    ) => {
      try {
        const row = updateItem(id, patch)
        // `notFound` lets the renderer offer Save As for a deleted item (issue #269).
        if (!row) return { success: false, error: 'Item not found', notFound: true }
        return { success: true, data: row }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  ipcMain.handle('testSuiteItem:delete', async (_event, id: string) => {
    try {
      const ok = deleteItem(id)
      if (ok) removeByOwners([id])
      return { success: true, data: { deleted: ok } }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle(
    'testSuiteItem:move',
    async (
      _event,
      payload: {
        id: string
        targetSuiteId: string
        targetFolderId: string | null
        insertBeforeId: string | null
      },
    ) => {
      try {
        // Guard BOTH sides. Checking only the target folder let a drop carry an
        // item OUT of its own suite: `moveItem` rewrites `folder_id` but never
        // `suite_id`, so the item ended up parented into another suite's folder
        // while still listed under its original suite — visible in one tree,
        // executed by the other.
        const item = getItemById(payload.id)
        if (!item) return { success: false, error: 'Item not found' }
        if (item.suite_id !== payload.targetSuiteId) {
          return { success: false, error: 'Cannot move item across suites' }
        }
        if (payload.targetFolderId) {
          const f = getFolderById(payload.targetFolderId)
          if (!f) return { success: false, error: 'Target folder not found' }
          if (f.suite_id !== payload.targetSuiteId) {
            return { success: false, error: 'Cannot move item across suites' }
          }
        }
        const row = moveItem(payload)
        if (!row) return { success: false, error: 'Item not found' }
        return { success: true, data: row }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  // Back-compat alias for `testSuite:removeEndpoint` — old renderer code
  // calls this; route to the new item-delete path.
  ipcMain.handle(
    'testSuite:removeEndpoint',
    async (_event, payload: { suite_id: string; endpoint_id: string }) => {
      try {
        // The old payload referred to endpoint_id but the new model has
        // suite item ids; treat it as the item id.
        const ok = deleteItem(payload.endpoint_id)
        if (ok) removeByOwners([payload.endpoint_id])
        return { success: true, data: ok }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  // ─── Test Suite Folders: CRUD + move ──────────────────────

  ipcMain.handle(
    'testSuiteFolder:create',
    async (_event, input: { suite_id: string; parent_id?: string | null; name: string }) => {
      try {
        const row = createFolder(input)
        return { success: true, data: row }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  ipcMain.handle('testSuiteFolder:rename', async (_event, id: string, name: string) => {
    try {
      const row = renameFolder(id, name)
      if (!row) return { success: false, error: 'Folder not found' }
      return { success: true, data: row }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('testSuiteFolder:delete', async (_event, id: string) => {
    try {
      const owners = suiteFolderOwnerIds(id)
      const ok = deleteFolder(id)
      if (ok) removeByOwners(owners)
      return { success: true, data: { deleted: ok } }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  // Folder-level auth + cascade scripts (mirrors the APIs `folder:update` path).
  ipcMain.handle('testSuiteFolder:getSettings', async (_event, id: string) => {
    try {
      const row = getFolderById(id)
      if (!row) return { success: false, error: 'Folder not found' }
      return {
        success: true,
        data: { auth: row.auth, pre_script: row.pre_script, post_script: row.post_script },
      }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle(
    'testSuiteFolder:updateSettings',
    async (
      _event,
      id: string,
      settings: { auth?: string | null; pre_script?: string | null; post_script?: string | null },
    ) => {
      try {
        const row = updateFolderSettings(id, settings)
        // Same `notFound` marker as `folder:update` (issues #269, #368).
        if (!row) return { success: false, error: 'Folder not found', notFound: true }
        return { success: true, data: row }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )

  ipcMain.handle(
    'testSuiteFolder:move',
    async (
      _event,
      payload: {
        id: string
        targetSuiteId: string
        targetParentId: string | null
        insertBeforeId: string | null
      },
    ) => {
      try {
        // Prevent folder cycles: dropping a folder into itself or one of
        // its descendants would orphan an entire subtree.
        if (payload.targetParentId && isDescendantOf(payload.targetParentId, payload.id)) {
          return { success: false, error: 'Cannot move a folder into itself or its descendants' }
        }
        const row = moveFolder(payload)
        if (!row) return { success: false, error: 'Folder not found' }
        return { success: true, data: row }
      } catch (e) {
        return { success: false, error: (e as Error).message }
      }
    },
  )
}
