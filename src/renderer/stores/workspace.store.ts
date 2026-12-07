import { create } from 'zustand'
import type {
  Workspace,
  Project,
  TreeNode,
  Folder,
  Endpoint,
  SavedRequest,
  SavedResponseSummary,
  Tab,
} from '../types'
import { useEnvironmentStore } from './environment.store'
import { useBranchStore } from './branch.store'
import { useTabsStore } from './tabs.store'
import { useConsoleStore } from './console.store'
import { loadJson, saveJson } from '../lib/persist-helpers'
import { scrubTabCredentials } from '../lib/credential-text'
import { readRequestSettingsJson } from '../../shared/request-settings'
import { orderTreeLevel } from '../../shared/tree-order'
import { t } from '../lib/i18n'
import {
  LAST_SESSION_KEY,
  STARTUP_KEY,
  parseLastSession,
  parseStartupPreference,
  planStartup,
  type LastSession,
} from '../lib/startup-session'

/**
 * Did a write actually land?
 *
 * The bridge REPORTS failure as `{success:false, error}` and resolves; only a
 * missing bridge throws. Swallowing both meant `renameProject` / `updateProject`
 * reported nothing at all, and `ProjectDetailModal` went on to show
 * "Project settings saved" while the re-fetch quietly put the old name back.
 *
 * The store stays UI-agnostic; it returns the outcome and lets the caller say so.
 */
async function persisted(call: Promise<unknown> | undefined): Promise<boolean> {
  try {
    const res = (await call) as { success?: boolean } | undefined
    return !(res && res.success === false)
  } catch {
    return false
  }
}

interface ProjectTabSnapshot {
  tabs: Tab[]
  activeTabId: string | null
}

/**
 * Per-project open-tab snapshots (issue #1). Each project keeps its own set of
 * open tabs so switching projects no longer wipes them — the previous project's
 * tabs are stashed here and restored when you switch back.
 *
 * Persisted across app restarts (relaunch tab-loss fix): the map used to be
 * in-memory only, so on boot it was empty and the FIRST `setActiveProject`
 * restored an empty set via `replaceAllTabs([], …)`, wiping the tabs the user
 * had open. We now seed the map from localStorage on load and re-persist on
 * every mutation, so opening a project after a relaunch restores its tabs.
 */
const TABS_BY_PROJECT_KEY = 'testnizer-tabs-by-project'

const tabsByProject = new Map<string, ProjectTabSnapshot>(
  Object.entries(loadJson<Record<string, ProjectTabSnapshot>>(TABS_BY_PROJECT_KEY) ?? {}),
)

function persistTabsByProject(): void {
  // Issue #247: no literal credential in a stashed tab's display `url`.
  const clean: Record<string, ProjectTabSnapshot> = {}
  for (const [id, snap] of tabsByProject) {
    clean[id] = { ...snap, tabs: (snap?.tabs ?? []).map(scrubTabCredentials) }
  }
  saveJson(TABS_BY_PROJECT_KEY, clean)
}
// A snapshot an older build wrote with a credential in a tab URL is cleaned now.
if ([...tabsByProject.values()].some((s) => s?.tabs?.some((t) => scrubTabCredentials(t) !== t))) {
  persistTabsByProject()
}

/**
 * Every tab id stashed for another project (issue #199): the AI Chat startup
 * prune must not treat another project's open unsaved tab as a crash leftover.
 */
export function stashedProjectTabIds(): string[] {
  const ids: string[] = []
  for (const snap of tabsByProject.values()) {
    for (const t of snap?.tabs ?? []) if (t && typeof t.id === 'string') ids.push(t.id)
  }
  return ids
}

/**
 * The tabs a project has open right now: the live strip when it is the active
 * project, else its stashed snapshot (a hidden project's tabs live ONLY there).
 */
export function projectOpenTabs(projectId: string): Tab[] {
  if (useWorkspaceStore.getState().activeProjectId === projectId) {
    return useTabsStore.getState().tabs
  }
  return tabsByProject.get(projectId)?.tabs ?? []
}

/** The project's tabs holding unsaved edits — see `closeProjectTab`. */
export function projectDirtyTabs(projectId: string): Tab[] {
  return projectOpenTabs(projectId).filter((t) => t.isDirty)
}

/**
 * Per-project APIs-tree state (issue #123): the sidebar search box and the
 * expanded-folder set used to be global — a search typed in project A kept
 * filtering project B after a header-tab switch, and `setActiveProject`
 * always reset the expansion to defaults so the folder the user was on in B
 * was lost. Each project now keeps its own snapshot, restored on switch.
 *
 * In-memory only on purpose: expansion is cheap to recompute, and persisting
 * it would accumulate ids of deleted folders with no eviction path. A stale
 * search query on relaunch would be a footgun for the same reason.
 */
export interface ProjectTreeSnapshot {
  searchQuery: string
  openNodeIds: string[]
  activeNodeId: string | null
}

const treeStateByProject = new Map<string, ProjectTreeSnapshot>()

/** Default expansion for a freshly opened project: root + first-level folders. */
export function computeDefaultOpenIds(tree: TreeNode[]): Set<string> {
  const openIds = new Set<string>()
  for (const node of tree) {
    openIds.add(node.id)
    if (node.children) {
      for (const child of node.children) {
        if (child.type === 'folder') openIds.add(child.id)
      }
    }
  }
  return openIds
}

function snapshotProjectTree(projectId: string | null): void {
  if (!projectId) return
  const s = useWorkspaceStore.getState()
  // A project whose header tab was just closed (closeProjectTab filters
  // openProjectIds before switching away) must not be re-snapshotted, or
  // reopening it would restore the stale state instead of defaults.
  if (!s.openProjectIds.includes(projectId)) return
  treeStateByProject.set(projectId, {
    searchQuery: s.searchQuery,
    openNodeIds: Array.from(s.openNodeIds),
    activeNodeId: s.activeNodeId,
  })
}

/**
 * Tree state to apply for `projectId` given its freshly built tree: the
 * remembered snapshot when there is one (root always re-added so a stale
 * snapshot can never render an empty tree), else the defaults with the
 * search box cleared — a project opened for the first time must not inherit
 * the previous project's filter.
 */
export function restoreProjectTreeState(
  projectId: string,
  tree: TreeNode[],
): Pick<WorkspaceStore, 'openNodeIds' | 'searchQuery' | 'activeNodeId'> {
  const snap = treeStateByProject.get(projectId)
  if (!snap) {
    return { openNodeIds: computeDefaultOpenIds(tree), searchQuery: '', activeNodeId: null }
  }
  const openNodeIds = new Set(snap.openNodeIds)
  for (const node of tree) openNodeIds.add(node.id)
  return { openNodeIds, searchQuery: snap.searchQuery, activeNodeId: snap.activeNodeId }
}

/** Test seam — forget every remembered tree snapshot. */
export function _resetProjectTreeSnapshots(): void {
  treeStateByProject.clear()
}

function snapshotProjectTabs(projectId: string | null): void {
  if (!projectId) return
  const ts = useTabsStore.getState()
  // Drop `isLoading` so a tab mid-flight at shutdown doesn't return stuck in a
  // spinner — same normalisation the tabs store applies to its own snapshot.
  tabsByProject.set(projectId, {
    tabs: ts.tabs.map((t) => ({ ...t, isLoading: false })),
    activeTabId: ts.activeTabId,
  })
  persistTabsByProject()
}

/**
 * Wipe state that's scoped to a single project before switching contexts.
 * Tabs hold endpoint/saved-request IDs that no longer exist in the new
 * project, console entries reference closed tab ids, and any in-flight
 * merge-conflict modal belongs to the project being left. Centralising
 * here keeps the four call-sites (setActiveWorkspace, setActiveProject,
 * deleteProject, deleteWorkspace) honest about what gets cleared.
 */
function resetProjectScopedState(): void {
  useTabsStore.getState().closeAllTabs()
  useConsoleStore.getState().clear()
  useBranchStore.getState().clearPendingConflict()
}

interface WorkspaceStore {
  initialized: boolean
  workspaces: Workspace[]
  activeWorkspaceId: string | null
  projects: Project[]
  activeProjectId: string | null
  /** Projects with an open header tab (issue #1) — multiple stay open at once. */
  openProjectIds: string[]
  treeData: TreeNode[]
  openNodeIds: Set<string>
  activeNodeId: string | null
  searchQuery: string

  initialize: () => Promise<void>
  setActiveWorkspace: (id: string) => void
  setActiveProject: (id: string | null) => void
  setTreeData: (data: TreeNode[]) => void
  toggleNode: (id: string) => void
  /** Collapse every folder/request group in one action, keeping module roots open (issue #39). */
  /**
   * Bumped by collapse-all / expand-all. The tree ignores `openNodeIds` while
   * a search filter is active (matches are force-expanded), so without this
   * signal both buttons looked dead during a filter — the same defect issue
   * #70 reported for the per-folder chevron.
   */
  allNodesCommand: { kind: 'collapse' | 'expand'; seq: number }
  collapseAllNodes: () => void
  /** Expand every node that has children (issue #39). */
  expandAllNodes: () => void
  /**
   * Collapse every open descendant of the given folder, leaving the folder's
   * OWN open-state untouched — the user keeps seeing its direct children, now
   * all collapsed (issue #106, right-click → Collapse All). Unknown id = no-op.
   */
  collapseSubtree: (id: string) => void
  /**
   * Expand the given folder AND every descendant that has children (issue
   * #106, right-click → Expand All). Including the folder itself is
   * deliberate: expanding only the descendants of a closed folder would
   * visibly do nothing — the dead-control class of #39/#70. Unknown id = no-op.
   */
  expandSubtree: (id: string) => void
  setActiveNode: (id: string) => void
  /**
   * Signal for TreeView to scroll a revealed row into view (issue #115).
   * Bumped by `revealNode`; `seq === 0` means "nothing revealed yet".
   */
  revealCommand: { nodeId: string; seq: number }
  /**
   * Bring `id` into view in the APIs tree: open every ancestor folder, clear
   * the search box (a filtered tree can hide the very node being revealed),
   * select the row and ask TreeView to scroll to it.
   *
   * Returns false when the id is not in the tree — a request that has since
   * been deleted, or a suite item that never lived in APIs — so the caller can
   * say so instead of navigating to nothing.
   */
  revealNode: (id: string) => boolean
  /**
   * The Tests-sidebar twin of `revealCommand`: which suite item to bring into
   * view, its suite and the folders to open (outermost first). `stage` walks
   * `expand` (TestsPanel opens the suite) → `scroll` (the item row scrolls
   * itself into view) → `done`, so a later remount of the panel does not
   * replay an old reveal. `seq === 0` means "nothing revealed yet".
   */
  suiteRevealCommand: SuiteRevealCommand
  /** The suite item highlighted in the Tests sidebar (revealed or clicked). */
  activeSuiteItemId: string | null
  setActiveSuiteItem: (id: string | null) => void
  /**
   * Bring a test-suite item into view in the Tests sidebar — the counterpart
   * of `revealNode` for suite runs, whose result ids are `test_suite_items`
   * ids. Reads the item's OWN suite and folder chain from the DB (the item may
   * have moved since the run), selects it and publishes the reveal command.
   * The caller switches the sidebar page. Resolves false when the item no
   * longer exists, so the caller can say so instead of navigating to nothing.
   */
  revealSuiteItem: (itemId: string) => Promise<boolean>
  /** Advance the current reveal's stage — a stale `seq` is ignored. */
  advanceSuiteReveal: (seq: number, stage: SuiteRevealCommand['stage']) => void
  setSearchQuery: (query: string) => void
  fetchWorkspaces: () => Promise<void>
  createWorkspace: (name: string, description?: string) => Promise<void>
  fetchProjects: (workspaceId: string) => Promise<void>
  createProject: (
    name: string,
    type: 'http' | 'grpc' | 'websocket',
    saveMode?: string,
    localPath?: string,
    iconEmoji?: string,
    iconColor?: string,
    displayName?: string,
  ) => Promise<string | null>
  /** Resolves false when the write was refused — see `persisted()` below. */
  renameProject: (id: string, newName: string) => Promise<boolean>
  updateProject: (
    id: string,
    data: {
      name?: string
      display_name?: string | null
      /**
       * Was missing from this type only — the IPC handler and the repo have
       * always accepted it. Because the type omitted it, `ProjectDetailModal`
       * could drop the user's Description on save without a compile error.
       */
      description?: string
      save_mode?: string
      local_path?: string | null
      icon_emoji?: string | null
      icon_color?: string | null
    },
  ) => Promise<boolean>
  deleteProject: (id: string) => Promise<void>
  /** Close a project's header tab (#1): drops its tab snapshot and, if it was
   *  active, falls back to another open project or Home. */
  /**
   * Close a project's header tab, forgetting its open tabs. Refuses — returns
   * `false` and changes nothing — while any of them holds unsaved edits, unless
   * `discardUnsaved` says the user chose to throw them away (a dirty tab never
   * closes silently: issues #9, #259, #269). The header asks first through
   * `lib/close-project-tab.ts`, which also releases the tabs' editor state.
   */
  closeProjectTab: (id: string, opts?: { discardUnsaved?: boolean }) => boolean
  goHome: () => void
  /** Reload tree data from DB for active project */
  refreshTree: () => Promise<void>
  /** After a git pull / switch / merge / conflict resolution: the checkout may have renamed the project, so reload the project list before the tree. */
  syncAfterGit: (projectId: string) => Promise<void>
}

interface FolderRow {
  id: string
  project_id: string
  parent_id: string | null
  name: string
  sort_order: number
}

interface EndpointRow {
  id: string
  project_id: string
  folder_id: string | null
  name: string
  method: string | null
  path: string
  protocol: string
  request_schema?: string | null
}

interface SavedRequestRow {
  id: string
  project_id: string | null
  folder_id: string | null
  name: string
  method: string | null
  url: string
  protocol: string
  metadata?: string | null
}

/**
 * `{critical: true}` when the row's settings mark it Critical (issue #304) —
 * the Runner sequence shows the badge before the run. Cheap substring guard
 * first: most rows never carry the key, and this runs for every tree row.
 */
function criticalField(json: string | null | undefined): { critical?: true } {
  return json && json.includes('"critical"') && readRequestSettingsJson(json).critical
    ? { critical: true }
    : {}
}

/**
 * Branch scope (#8): null on the default branch (shows shared content), else
 * the active branch name (shows shared + that branch's content).
 */
async function buildTreeFromDB(
  projectId: string,
  projectName: string,
  branchScope: string | null,
): Promise<TreeNode[]> {
  try {
    // Four independent IPC calls — fan out in parallel. Examples come as ONE
    // per-project list (never one `savedResponse:list` per request row) and
    // are bound under their owner rows below.
    const [foldersResult, endpointsResult, savedResult, examplesResult] = await Promise.all([
      window.api?.folder?.list(projectId, branchScope) as Promise<{
        success: boolean
        data?: FolderRow[]
      }>,
      window.api?.endpoint?.listByProject(projectId, branchScope) as Promise<{
        success: boolean
        data?: EndpointRow[]
      }>,
      window.api?.savedRequest?.list(projectId, branchScope) as Promise<{
        success: boolean
        data?: SavedRequestRow[]
      }>,
      // Optional chaining on the method too: older preloads / test doubles
      // without the channel simply yield a tree with no example children.
      Promise.resolve(
        window.api?.savedResponse?.listByProject?.(projectId) as
          | Promise<{ success: boolean; data?: SavedResponseSummary[] }>
          | undefined,
      ),
    ])
    const folders: FolderRow[] =
      foldersResult?.success && foldersResult.data ? foldersResult.data : []
    const endpoints: EndpointRow[] =
      endpointsResult?.success && endpointsResult.data ? endpointsResult.data : []
    const savedRequests: SavedRequestRow[] =
      savedResult?.success && savedResult.data ? savedResult.data : []
    const examples: SavedResponseSummary[] =
      examplesResult?.success && examplesResult.data ? examplesResult.data : []
    const examplesByOwner = new Map<string, TreeNode[]>()
    for (const ex of examples) {
      if (ex.owner_type !== 'endpoint' && ex.owner_type !== 'saved_request') continue
      const key = `${ex.owner_type}:${ex.owner_id}`
      const list = examplesByOwner.get(key) ?? []
      list.push({
        id: ex.id,
        type: 'example',
        label: ex.name,
        method: ex.method || undefined,
        path: ex.url || undefined,
        statusCode: ex.status_code,
        ownerType: ex.owner_type,
        ownerId: ex.owner_id,
      })
      examplesByOwner.set(key, list)
    }
    /** Attach a request row's examples as its children (leaf when it has none). */
    const withExamples = (node: TreeNode, ownerType: 'endpoint' | 'saved_request'): TreeNode => {
      const children = examplesByOwner.get(`${ownerType}:${node.id}`)
      return children && children.length > 0 ? { ...node, children } : node
    }

    // Build folder map (id → TreeNode); its own requests are kept aside and
    // ordered together with its sub-folders below.
    const folderMap = new Map<string, TreeNode>()
    const folderRequests = new Map<string, { endpoints: TreeNode[]; savedRequests: TreeNode[] }>()
    for (const f of folders) {
      const folderEndpoints: TreeNode[] = endpoints
        .filter((e) => e.folder_id === f.id)
        .map((e) =>
          withExamples(
            {
              id: e.id,
              type: 'endpoint' as const,
              label: e.name,
              method: e.method || 'GET',
              protocol: e.protocol,
              path: e.path,
              ...criticalField(e.request_schema),
            },
            'endpoint',
          ),
        )

      const folderSaved: TreeNode[] = savedRequests
        .filter((r) => r.folder_id === f.id)
        .map((r) =>
          withExamples(
            {
              id: r.id,
              type: 'request' as const,
              label: r.name,
              method: r.method || 'GET',
              protocol: r.protocol,
              path: r.url,
              ...criticalField(r.metadata),
            },
            'saved_request',
          ),
        )

      folderMap.set(f.id, {
        id: f.id,
        type: 'folder' as const,
        label: f.name,
        icon: 'folder',
        children: [],
      })
      folderRequests.set(f.id, { endpoints: folderEndpoints, savedRequests: folderSaved })
    }

    // Nest child folders under their parents
    const rootFolderNodes: TreeNode[] = []
    const subfolders = new Map<string, TreeNode[]>()
    for (const f of folders) {
      const node = folderMap.get(f.id)!
      if (f.parent_id && folderMap.has(f.parent_id)) {
        // Child of its parent folder
        subfolders.set(f.parent_id, [...(subfolders.get(f.parent_id) ?? []), node])
      } else {
        // Root-level folder (no parent or parent not found)
        rootFolderNodes.push(node)
      }
    }
    // Each folder's children in tree order — the same rule the Postman
    // exports follow (`src/shared/tree-order.ts`, issue #257).
    for (const [id, node] of folderMap) {
      const own = folderRequests.get(id)!
      node.children = orderTreeLevel({ ...own, folders: subfolders.get(id) ?? [] }, false)
    }

    // Root-level endpoints (no folder)
    const rootEndpoints: TreeNode[] = endpoints
      .filter((e) => !e.folder_id)
      .map((e) =>
        withExamples(
          {
            id: e.id,
            type: 'endpoint' as const,
            label: e.name,
            method: e.method || 'GET',
            protocol: e.protocol,
            path: e.path,
            ...criticalField(e.request_schema),
          },
          'endpoint',
        ),
      )

    // Root-level saved requests (no folder)
    const rootSaved: TreeNode[] = savedRequests
      .filter((r) => !r.folder_id)
      .map((r) =>
        withExamples(
          {
            id: r.id,
            type: 'request' as const,
            label: r.name,
            method: r.method || 'GET',
            protocol: r.protocol,
            path: r.url,
            ...criticalField(r.metadata),
          },
          'saved_request',
        ),
      )

    // Build project root node
    const projectNode: TreeNode = {
      id: `project-${projectId}`,
      type: 'module',
      label: projectName,
      icon: 'collection',
      children: orderTreeLevel(
        { folders: rootFolderNodes, endpoints: rootEndpoints, savedRequests: rootSaved },
        true,
      ),
    }

    return [projectNode]
  } catch {
    return emptyTree()
  }
}

/**
 * Tree builds are async (four IPC reads) and can overlap: a refresh still in
 * flight while the user switches project or branch, or two refreshes of the
 * same project finishing out of order. Each build takes a number on the line
 * that reads its data; a build may write the tree only if no build that
 * started later has written already, and only while the same project and
 * branch scope are still active. A build of an older number that lands after
 * a newer one is dropped, so `await refreshTree()` still returns a tree at
 * least as new as the caller's change (the newer build read after it).
 * Deliberately not "latest started wins" (dropping a build as soon as a later
 * one starts): callers that `await refreshTree()` and then read the tree —
 * TreeView's new-folder reveal (`revealNode` right after the await) — would
 * find their own change missing while the later build is still in flight.
 */
let treeBuildSeq = 0
let treeWrittenSeq = 0
/** Up to this many rebuilds when the branch scope changes during a build. */
const MAX_TREE_REBUILDS = 3

/**
 * Build `projectId`'s tree and hand it to `commit` — synchronously with the
 * staleness check, so no other build can write in between. `newest` is false
 * when a build that started later has already written the tree. Not called
 * when the project is no longer active. A branch scope change mid-build
 * rebuilds with the new scope: on a project switch the branch store loads the
 * new project's branch while its tree is being built, and dropping that
 * build would leave the previous project's tree in the sidebar.
 */
async function buildActiveTree(
  projectId: string,
  projectName: string,
  commit: (tree: TreeNode[], newest: boolean, seq: number) => void,
): Promise<void> {
  for (let attempt = 0; attempt <= MAX_TREE_REBUILDS; attempt++) {
    const seq = ++treeBuildSeq
    const scope = useBranchStore.getState().getActiveBranchScope()
    const tree = await buildTreeFromDB(projectId, projectName, scope)
    if (useWorkspaceStore.getState().activeProjectId !== projectId) return
    if (useBranchStore.getState().getActiveBranchScope() !== scope) continue
    const newest = seq > treeWrittenSeq
    if (newest) treeWrittenSeq = seq
    commit(tree, newest, seq)
    return
  }
}

/**
 * Same rule for the per-project expansion + search restored on project entry
 * (issue #123): once a later `setActiveProject` build restored them, an older
 * one landing after it must not undo that. A plain `refreshTree` never
 * restores, so it does not count here.
 */
let treeRestoredSeq = 0

function emptyTree(): TreeNode[] {
  return [
    {
      id: 'default-module',
      type: 'module',
      label: t('tree.defaultModule'),
      icon: 'module',
      children: [],
    },
  ]
}

/**
 * Ids of every ancestor of `id`, outermost first — the folders that have to be
 * open for the node to be on screen. Empty when the node is a root, `null`
 * when it is not in the tree at all (the two are NOT the same: a root node is
 * revealable, a missing one is not).
 */
export function ancestorPath(nodes: TreeNode[], id: string): string[] | null {
  for (const n of nodes) {
    if (n.id === id) return []
    if (n.children) {
      const below = ancestorPath(n.children, id)
      if (below) return [n.id, ...below]
    }
  }
  return null
}

/** A suite folder's link to its parent — all `suiteFolderChain` reads. */
export interface SuiteFolderLink {
  id: string
  parent_id: string | null
}

export interface SuiteRevealCommand {
  itemId: string
  suiteId: string
  /** Folders to open, outermost first. */
  folderIds: string[]
  seq: number
  stage: 'expand' | 'scroll' | 'done'
}

/**
 * The suite folders holding `folderId`, outermost first, `folderId` itself
 * last. Cycle-safe: a corrupt parent loop stops at the first repeat.
 */
export function suiteFolderChain(
  folders: readonly SuiteFolderLink[],
  folderId: string | null,
): string[] {
  const byId = new Map(folders.map((f) => [f.id, f]))
  const chain: string[] = []
  const seen = new Set<string>()
  let cur = folderId
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    chain.unshift(cur)
    cur = byId.get(cur)?.parent_id ?? null
  }
  return chain
}

/** Depth-first lookup of a tree node by id. */
function findNodeById(nodes: TreeNode[], id: string): TreeNode | null {
  for (const n of nodes) {
    if (n.id === id) return n
    if (n.children) {
      const hit = findNodeById(n.children, id)
      if (hit) return hit
    }
  }
  return null
}

/**
 * Ids of every node in `nodes` — the nodes themselves included — that has
 * children, i.e. every expandable row. The ONLY subtree walker: the store's
 * expand/collapse actions and TreeView's search-session mirror all derive
 * from it (self-inclusive: pass `[node]`; descendants-only: pass
 * `node.children ?? []`), so the variants can't drift apart.
 */
export function collectExpandableIds(nodes: TreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.children && n.children.length > 0) {
      out.push(n.id)
      collectExpandableIds(n.children, out)
    }
  }
  return out
}

/**
 * Startup project restore + session recording (issue #326). The decision is
 * `lib/startup-session.ts`; this is the store side. Module state, because it
 * belongs to the renderer load, not to any project:
 *  - `initializing` makes concurrent `initialize()` calls share one run
 *    (AppShell calls it from render for a password-less guest);
 *  - `startupRestored`: the restore runs once per renderer load;
 *  - `sessionRecording` stays off until the restore has run, or the empty
 *    initial state would overwrite the session it is about to read. When it
 *    switches on, what the restore opened is written once: that is on screen
 *    now, so it is the last project even if the user never switches (a
 *    "project"-mode launch followed by a move to "last" must reopen it);
 *  - `sessionActiveId` is the last project that was on screen: Home keeps it
 *    while that project's header tab stays open, so the next launch reopens it.
 */
let initializing: Promise<void> | null = null
let startupRestored = false
let sessionRecording = false
let sessionActiveId: string | null = null
let lastWrittenSession = ''

/** A settings read that resolves the value or throws — a failed read must not look like "absent". */
async function readStoredSetting(key: string): Promise<unknown> {
  const res = (await window.api?.settings?.get?.(key)) as
    | { success?: boolean; data?: unknown }
    | undefined
  if (res?.success !== true) throw new Error(`settings read failed: ${key}`)
  return res.data
}

/**
 * Open what the user's startup preference asks for. Runs after the project
 * list is loaded and before `initialized`, so Project Home never flashes. Any
 * read failure leaves the project list on screen (the pre-#326 behaviour).
 * Each project's request tabs come back through `setActiveProject`'s own
 * `tabsByProject` restore. Resolves true when it opened a project.
 */
async function restoreStartupProjects(): Promise<boolean> {
  if (startupRestored) return false
  startupRestored = true
  let plan: ReturnType<typeof planStartup>
  try {
    const [pref, session] = await Promise.all([
      readStoredSetting(STARTUP_KEY),
      readStoredSetting(LAST_SESSION_KEY),
    ])
    const ids = useWorkspaceStore.getState().projects.map((p) => p.id)
    const stored = parseLastSession(session)
    plan = planStartup(parseStartupPreference(pref), stored, ids)
    // What is on disk already: reopening it unchanged writes nothing.
    if (stored) lastWrittenSession = JSON.stringify(stored)
  } catch {
    return false
  }
  if (plan.missingDefault) {
    // Lazy: the protocol stores import this one and must load without a DOM
    // (`tests/main/renderer-stores-node-import.test.ts`). Longer than the
    // default: it shows while the window is still coming up.
    void import('../lib/toast')
      .then(({ toast }) => toast.warning(t('toast.startupProjectMissing'), { duration: 10_000 }))
      .catch(() => {})
  }
  if (!plan.active) return false
  sessionActiveId = plan.active
  useWorkspaceStore.setState({ openProjectIds: plan.open })
  // Same path as a Project Home card click. Its synchronous part sets
  // `activeProjectId` + the tab strip; the env + tree load continues on its own.
  void Promise.resolve(useWorkspaceStore.getState().setActiveProject(plan.active)).catch(() => {})
  return true
}

/** Write `lastSession` when the open / active projects change — fire-and-forget. */
function recordLastSession(s: { openProjectIds: string[]; activeProjectId: string | null }): void {
  if (s.activeProjectId) sessionActiveId = s.activeProjectId
  if (!sessionRecording) return
  const active =
    sessionActiveId && s.openProjectIds.includes(sessionActiveId) ? sessionActiveId : null
  const session: LastSession = { openProjectIds: [...s.openProjectIds], activeProjectId: active }
  const json = JSON.stringify(session)
  if (json === lastWrittenSession) return
  lastWrittenSession = json
  void Promise.resolve(window.api?.settings?.set?.(LAST_SESSION_KEY, session))
    .then((res) => {
      // A refused write is retried by the next change instead of being skipped as "same".
      if ((res as { success?: boolean } | undefined)?.success === false) lastWrittenSession = ''
    })
    .catch(() => {
      lastWrittenSession = ''
    })
}

export const useWorkspaceStore = create<WorkspaceStore>((set, get) => ({
  initialized: false,
  workspaces: [],
  activeWorkspaceId: null,
  projects: [],
  activeProjectId: null,
  openProjectIds: [],
  treeData: emptyTree(),
  openNodeIds: new Set(['default-module']),
  revealCommand: { nodeId: '', seq: 0 },
  suiteRevealCommand: { itemId: '', suiteId: '', folderIds: [], seq: 0, stage: 'done' },
  activeSuiteItemId: null,
  allNodesCommand: { kind: 'expand', seq: 0 },
  activeNodeId: null,
  searchQuery: '',

  initialize: () => {
    if (get().initialized) return Promise.resolve()
    initializing ??= (async () => {
      try {
        const wsResult = await window.api?.workspace?.list()
        if (wsResult?.success && wsResult.data) {
          const workspaces = wsResult.data as Workspace[]
          set({ workspaces })

          if (workspaces.length > 0) {
            const wsId = workspaces[0].id
            set({ activeWorkspaceId: wsId })

            const projResult = await window.api?.project?.list(wsId)
            if (projResult?.success && projResult.data) {
              set({ projects: projResult.data as Project[] })
            }
          }
        }
      } catch {
        // IPC not available
      }

      // Issue #326: reopen the last / default project before the first paint.
      const opened = await restoreStartupProjects().catch(() => false)
      sessionRecording = true
      // Nothing opened (Home, a missing default, a failed read): the stored
      // session stays as it was until the user opens or closes a project.
      if (opened) recordLastSession(get())
      set({ initialized: true })
    })()
    return initializing
  },

  setActiveWorkspace: (id) => {
    const prev = get().activeWorkspaceId
    if (prev && prev !== id) {
      resetProjectScopedState()
      // A different workspace has its own projects — reset the open-project
      // header tabs + their cached tab sets (#1).
      tabsByProject.clear()
      persistTabsByProject()
      treeStateByProject.clear()
      set({ openProjectIds: [] })
    }
    set({ activeWorkspaceId: id, activeProjectId: null })
  },

  setActiveProject: async (id) => {
    const prevId = get().activeProjectId
    // Per-project tabs (#1): instead of wiping tabs on switch we restore the
    // incoming project's set. The leaving project's snapshot is kept current by
    // the tabs→localStorage subscription at the bottom of this file (it fires on
    // every tab change while a project is active), so no explicit stash is
    // needed here. Console + pending-conflict are scoped to the old project.
    // Remember the leaving project's search + expansion (issue #123) before
    // anything below mutates them.
    snapshotProjectTree(prevId)
    if (prevId && prevId !== id) {
      useConsoleStore.getState().clear()
      useBranchStore.getState().clearPendingConflict()
    }
    set({ activeProjectId: id })
    if (id) {
      // Restore (or seed empty) the target project's tab set and remember it
      // as an open header tab.
      const snap = tabsByProject.get(id)
      useTabsStore.getState().replaceAllTabs(snap?.tabs ?? [], snap?.activeTabId ?? null)
      set((s) =>
        s.openProjectIds.includes(id) ? s : { openProjectIds: [...s.openProjectIds, id] },
      )
    } else {
      // Home: keep the project tabs stashed; the tab bar isn't shown here.
      useTabsStore.getState().replaceAllTabs([], null)
    }
    // Reload environments/globals for the new scope
    await useEnvironmentStore.getState().setCurrentProject(id)
    // The user moved on during the await: that newer switch writes its own
    // tree and accent — an empty tree or this project's colour from here
    // would land on top of it.
    if (get().activeProjectId !== id) return
    if (!id) {
      set({ treeData: emptyTree() })
      // Reset accent color to default
      document.documentElement.style.removeProperty('--accent')
      document.documentElement.style.removeProperty('--accent-text')
      return
    }
    // Find project and apply its color. Prefer `display_name` (human-friendly,
    // entered in the wizard) over `name` (the slug used for filenames / git).
    // v1.3.1 B4 surfaced the slug as the tree root label, which clashed with
    // the rest of the UI that already used display_name.
    const project = get().projects.find((p) => p.id === id)
    const projectName = project?.display_name || project?.name || 'Project'
    if (project?.icon_color) {
      document.documentElement.style.setProperty('--accent', project.icon_color)
      document.documentElement.style.setProperty('--accent-text', project.icon_color)
    }

    await buildActiveTree(id, projectName, (tree, newest, seq) => {
      // A refresh that started later may already have written this project's
      // tree: keep that tree, but this entry's expansion + search still apply.
      const restore = seq > treeRestoredSeq
      if (!newest && !restore) return
      if (restore) treeRestoredSeq = seq
      // The restore is computed from the tree that stays on screen: when a
      // later refresh already wrote, that newer tree may have first-level
      // folders this build never saw.
      const kept = newest ? tree : get().treeData
      // Per-project search + expansion (issue #123): restore what the user had
      // in this project, or defaults (root + first-level folders, empty search).
      const restored = restoreProjectTreeState(id, kept)
      if (prevId === id) {
        // Same-project re-entry (branch switch, git pull): the tree content
        // changed under us — keep the user's expansion but also open any NEW
        // first-level folders, as the pre-#123 code always did.
        for (const n of computeDefaultOpenIds(kept)) restored.openNodeIds.add(n)
      }
      set({ ...(newest ? { treeData: tree } : {}), ...(restore ? restored : {}) })
    })
  },

  setTreeData: (data) => {
    // A direct write is newer than any build still in flight.
    treeWrittenSeq = ++treeBuildSeq
    set({ treeData: data })
  },

  toggleNode: (id) =>
    set((state) => {
      const next = new Set(state.openNodeIds)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return { openNodeIds: next }
    }),

  collapseAllNodes: () =>
    set((state) => {
      // Keep the top-level module roots open so the project stays visible,
      // but close every folder/group beneath them in one action (issue #39).
      const next = new Set<string>()
      const walk = (nodes: TreeNode[]) => {
        for (const n of nodes) {
          if (n.type === 'module') next.add(n.id)
          if (n.children) walk(n.children)
        }
      }
      walk(state.treeData)
      return {
        openNodeIds: next,
        allNodesCommand: { kind: 'collapse', seq: state.allNodesCommand.seq + 1 },
      }
    }),

  expandAllNodes: () =>
    set((state) => ({
      openNodeIds: new Set(collectExpandableIds(state.treeData)),
      allNodesCommand: { kind: 'expand', seq: state.allNodesCommand.seq + 1 },
    })),

  collapseSubtree: (id) =>
    set((state) => {
      const target = findNodeById(state.treeData, id)
      if (!target) return {}
      const next = new Set(state.openNodeIds)
      // Descendants only — the folder itself stays open so the collapsed
      // children remain in view (issue #106).
      for (const descendantId of collectExpandableIds(target.children ?? [])) {
        next.delete(descendantId)
      }
      return { openNodeIds: next }
    }),

  expandSubtree: (id) =>
    set((state) => {
      const target = findNodeById(state.treeData, id)
      if (!target) return {}
      const next = new Set(state.openNodeIds)
      // Self-inclusive — see the interface doc for why the folder opens too.
      for (const nodeId of collectExpandableIds([target])) {
        next.add(nodeId)
      }
      return { openNodeIds: next }
    }),

  setActiveNode: (id) => set({ activeNodeId: id }),

  revealNode: (id) => {
    const state = get()
    const path = ancestorPath(state.treeData, id)
    if (!path) return false
    const openNodeIds = new Set(state.openNodeIds)
    for (const ancestor of path) openNodeIds.add(ancestor)
    set({
      openNodeIds,
      activeNodeId: id,
      // A live filter force-expands its own matches and ignores `openNodeIds`
      // entirely, so revealing into a filtered tree would land on a row that
      // is not rendered. Clearing the box is the only way the reveal is
      // guaranteed to be visible.
      searchQuery: '',
      revealCommand: { nodeId: id, seq: state.revealCommand.seq + 1 },
    })
    return true
  },

  setActiveSuiteItem: (id) => set({ activeSuiteItemId: id }),

  revealSuiteItem: async (itemId) => {
    const api = window.api
    let item: { suite_id: string; folder_id: string | null } | null = null
    try {
      const res = (await api?.testSuiteItem?.get(itemId)) as
        | { success: boolean; data?: { suite_id: string; folder_id: string | null } | null }
        | undefined
      item = res?.success && res.data ? res.data : null
    } catch {
      item = null
    }
    if (!item) return false
    const { suite_id: suiteId, folder_id: folderId } = item
    let folders: SuiteFolderLink[] = []
    if (folderId) {
      try {
        const res = (await api?.testSuite?.listEndpoints(suiteId)) as
          | { success: boolean; data?: { folders?: SuiteFolderLink[] } }
          | undefined
        folders = res?.success ? (res.data?.folders ?? []) : []
      } catch {
        folders = []
      }
    }
    set((state) => ({
      activeSuiteItemId: itemId,
      suiteRevealCommand: {
        itemId,
        suiteId,
        folderIds: suiteFolderChain(folders, folderId),
        seq: state.suiteRevealCommand.seq + 1,
        stage: 'expand',
      },
    }))
    return true
  },

  advanceSuiteReveal: (seq, stage) =>
    set((state) =>
      state.suiteRevealCommand.seq === seq
        ? { suiteRevealCommand: { ...state.suiteRevealCommand, stage } }
        : {},
    ),

  setSearchQuery: (query) => set({ searchQuery: query }),

  fetchWorkspaces: async () => {
    try {
      const result = await window.api?.workspace?.list()
      if (result?.success && result.data) {
        set({ workspaces: result.data as Workspace[] })
      }
    } catch {
      // IPC not available
    }
  },

  createWorkspace: async (name, description) => {
    try {
      const result = await window.api?.workspace?.create({ name, description })
      if (result?.success) {
        await get().fetchWorkspaces()
      }
    } catch {
      // IPC not available
    }
  },

  fetchProjects: async (workspaceId) => {
    try {
      const result = await window.api?.project?.list(workspaceId)
      if (result?.success && result.data) {
        set({ projects: result.data as Project[] })
      }
    } catch {
      // IPC not available
    }
  },

  createProject: async (name, type, saveMode, localPath, iconEmoji, iconColor, displayName) => {
    try {
      const wsId = get().activeWorkspaceId
      if (!wsId) return null
      const result = await window.api?.project?.create({
        workspace_id: wsId,
        name,
        type,
        save_mode: saveMode,
        local_path: localPath,
        icon_emoji: iconEmoji,
        icon_color: iconColor,
        display_name: displayName,
      })
      if (result?.success && result.data) {
        await get().fetchProjects(wsId)
        const created = result.data as Project
        return created.id
      }
    } catch {
      // IPC not available
    }
    return null
  },

  renameProject: async (id, newName) => {
    const ok = await persisted(window.api?.project?.update(id, { display_name: newName }))
    const wsId = get().activeWorkspaceId
    if (wsId) await get().fetchProjects(wsId)
    return ok
  },

  updateProject: async (id, data) => {
    const ok = await persisted(window.api?.project?.update(id, data))
    const wsId = get().activeWorkspaceId
    if (wsId) await get().fetchProjects(wsId)
    return ok
  },

  deleteProject: async (id) => {
    try {
      await window.api?.project?.delete(id)
      const wsId = get().activeWorkspaceId
      if (wsId) {
        await get().fetchProjects(wsId)
      }
      // The project is gone — drop its open header tab + cached tabs (#1).
      tabsByProject.delete(id)
      persistTabsByProject()
      treeStateByProject.delete(id)
      set((s) => ({ openProjectIds: s.openProjectIds.filter((p) => p !== id) }))
      // If we just deleted the project we were viewing, drop all
      // project-scoped state (tabs / console / branch) so the UI stops
      // rendering against a dead row.
      if (get().activeProjectId === id) {
        // Null activeProjectId BEFORE resetProjectScopedState (its closeAllTabs
        // fires the snapshot subscription) so the deleted project isn't
        // re-persisted with an empty tab set.
        set({ activeProjectId: null })
        resetProjectScopedState()
        set({ treeData: emptyTree() })
      }
    } catch {
      // IPC not available
    }
  },

  goHome: () => {
    // The current project's tabs are already snapshotted live (subscription
    // below). Drop activeProjectId FIRST so the empty `replaceAllTabs` that
    // clears the view while Home (ProjectHome) is shown does NOT trip the
    // subscription into overwriting the project's stored tabs with an empty set.
    snapshotProjectTree(get().activeProjectId)
    set({ activeProjectId: null })
    useTabsStore.getState().replaceAllTabs([], null)
  },

  closeProjectTab: (id, opts) => {
    if (!opts?.discardUnsaved && projectDirtyTabs(id).length > 0) return false
    tabsByProject.delete(id)
    persistTabsByProject()
    treeStateByProject.delete(id)
    const wasActive = get().activeProjectId === id
    set((s) => ({ openProjectIds: s.openProjectIds.filter((p) => p !== id) }))
    if (wasActive) {
      // Fall back to another still-open project, else Home.
      const next = get().openProjectIds[0] ?? null
      if (next) {
        void get().setActiveProject(next)
      } else {
        // Null first, then clear the view — same ordering as goHome so the
        // subscription doesn't re-snapshot the just-closed project.
        set({ activeProjectId: null })
        useTabsStore.getState().replaceAllTabs([], null)
      }
    }
    return true
  },

  syncAfterGit: async (projectId) => {
    // A git re-import adopts the repository's project name / display name
    // (a rename made on the other machine). The tree root and the header
    // read those from `projects`, so refresh that list FIRST or the old
    // label survives until the next full reload.
    const wsId = get().activeWorkspaceId
    if (wsId) await get().fetchProjects(wsId)
    await get().refreshTree()
    await get().setActiveProject(projectId)
  },

  refreshTree: async () => {
    const projectId = get().activeProjectId
    if (!projectId) return
    const project = get().projects.find((p) => p.id === projectId)
    // Same preference as setActiveProject — display_name beats the slug so a
    // rename made via the project hub shows up immediately on the next tree
    // refresh, not just on a full reload (B4).
    const projectName = project?.display_name || project?.name || 'Project'
    // Preserve existing openNodeIds. Dropped when the user switched project
    // or branch meanwhile, or a refresh that started later already wrote.
    await buildActiveTree(projectId, projectName, (tree, newest) => {
      if (newest) set({ treeData: tree })
    })
  },
}))

// Keep the ACTIVE project's snapshot live + persisted. `snapshotProjectTabs` is
// otherwise only called when leaving a project; without this, closing the app
// while a project is focused would persist a stale snapshot (or none, on first
// open) and the just-opened/edited tabs would be lost on the next relaunch.
// While on Home (no active project) there is nothing to snapshot — the empty
// `replaceAllTabs([], null)` that drives Home must NOT overwrite a project's
// stored tabs.
useTabsStore.subscribe(() => {
  const projectId = useWorkspaceStore.getState().activeProjectId
  if (projectId) snapshotProjectTabs(projectId)
})

// Issue #326: remember which projects are open for the next launch. The one
// writer of `lastSession`; idle until the startup restore has run.
useWorkspaceStore.subscribe((s, prev) => {
  if (s.openProjectIds === prev.openProjectIds && s.activeProjectId === prev.activeProjectId) return
  recordLastSession(s)
})
