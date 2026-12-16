import Database from 'better-sqlite3'
import { app } from 'electron'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { existsSync, renameSync, statSync } from 'fs'
import { repairedSuiteItemUrl } from '../lib/suite-url-repair'
import { currentBuildIdentity, type BuildIdentity } from '../lib/build-identity'
import {
  backupBeforeMigration,
  writeBuildMarker,
  type BackupFailureCode,
  type PreMigrationBackupOptions,
  type PreMigrationBackupOutcome,
} from './pre-migration-backup'

let db: Database.Database | null = null

/**
 * Result of {@link initDatabase}. When the on-disk DB file was corrupt and we
 * had to back it up + start fresh, `recovered` is true and `backupPath` points
 * at the renamed corrupt file (kept, never deleted) so the user can recover it
 * manually or send it for support.
 */
export interface InitDatabaseResult {
  /** True when a corrupt DB file was detected, backed up, and recreated. */
  recovered: boolean
  /**
   * True when this launch created the database: there was no `testnizer.db`
   * (or an empty one, which SQLite treats as new), or a corrupt one was
   * quarantined and recreated. Decides the Welcome screen (issue #327).
   */
  created: boolean
  /** Absolute path of the backed-up corrupt DB file (only when recovered). */
  backupPath?: string
  /** What the pre-migration copy did (issue #297), for the log. */
  preMigrationBackup: PreMigrationBackupOutcome
  /**
   * Set when the pre-migration copy failed and the user should be told once.
   * Not set when the DB was corrupt and recovered: that dialog covers it.
   */
  backupFailed?: string
  /** Why the copy failed, when the notice should name it (e.g. low disk space). */
  backupFailedCode?: BackupFailureCode
  /** Set when the "last started build" marker could not be written. */
  markerError?: string
}

export function getDb(): Database.Database {
  if (!db) {
    throw new Error('Database not initialized. Call initDatabase() first.')
  }
  return db
}

/**
 * Detect the "file is not a database" failure class. better-sqlite3 surfaces a
 * garbage / non-SQLite file as a SqliteError with code `SQLITE_NOTADB`; older
 * builds and some platforms only carry the message. We match on both so the
 * recovery path is robust. A truncated / zero-byte file is NOT this case —
 * SQLite treats an empty file as a brand-new database, so it opens cleanly and
 * never reaches here.
 */
export function isCorruptDbError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code
  if (code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT') return true
  const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase()
  return (
    message.includes('file is not a database') ||
    message.includes('not a database') ||
    message.includes('database disk image is malformed')
  )
}

/**
 * Move a corrupt DB file and its WAL/SHM sidecars out of the way using a
 * timestamped `.corrupt-<ts>` suffix. The real DB filename is preserved in the
 * backup name (e.g. `testnizer.db.corrupt-1234567890`) so the origin is
 * obvious. Stale `-wal` / `-shm` sidecars MUST be moved too: leaving them next
 * to a freshly recreated DB can re-corrupt it on the next open. Returns the
 * backup path of the main DB file, or null when there was nothing to move.
 */
export function quarantineCorruptDb(dbPath: string): string | null {
  if (!existsSync(dbPath)) return null
  const timestamp = Date.now()
  const backupPath = `${dbPath}.corrupt-${timestamp}`
  renameSync(dbPath, backupPath)
  for (const ext of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${ext}`
    if (existsSync(sidecar)) {
      // Mirror the suffix so the trio stays grouped: `…db-wal.corrupt-<ts>`.
      renameSync(sidecar, `${sidecar}.corrupt-${timestamp}`)
    }
  }
  return backupPath
}

/** A DB file with content: missing and zero-byte files both open as a new database. */
function hasDbContent(dbPath: string): boolean {
  try {
    return statSync(dbPath).size > 0
  } catch {
    return false
  }
}

/**
 * Open the DB at `dbPath`, run pragmas + migrations + seed. Throws if the file
 * cannot be opened (e.g. corrupt). Extracted so {@link initDatabase} can retry
 * after quarantining a corrupt file.
 */
export function openAndMigrate(dbPath: string): Database.Database {
  const database = new Database(dbPath)
  try {
    database.pragma('journal_mode = WAL')
    database.pragma('foreign_keys = ON')
    // Freed pages are zeroed (issue #239): a secret overwritten by its
    // ciphertext, or a deleted row, does not linger in the file.
    database.pragma('secure_delete = ON')
    runMigrations(database)
    seedDefaults(database)
    return database
  } catch (err) {
    // Release the file handle before propagating. On Windows an open handle on
    // the corrupt file would block the subsequent rename in quarantineCorruptDb.
    try {
      database.close()
    } catch {
      // Best-effort — the handle may already be unusable.
    }
    throw err
  }
}

/**
 * Initialize the database. If the on-disk file is corrupt ("file is not a
 * database"), the corrupt file (and any WAL/SHM sidecars) are renamed aside
 * with a `.corrupt-<timestamp>` suffix (never deleted) and a fresh DB is
 * created in its place. The returned {@link InitDatabaseResult} tells the
 * caller whether recovery happened so it can inform the user.
 *
 * @throws if even the fresh-DB creation fails — the caller is expected to show
 *   an error and quit gracefully rather than leave a windowless process.
 */
export function initDatabase(
  options: {
    build?: BuildIdentity
    /** Test seam for the pre-migration copy (e.g. a fake free-space probe). */
    backup?: Pick<PreMigrationBackupOptions, 'freeBytes'>
  } = {},
): InitDatabaseResult {
  const userData = app.getPath('userData')
  const dbPath = join(userData, 'testnizer.db')
  const build = options.build ?? currentBuildIdentity()

  // Issue #327: did this launch find a database? Read before `openAndMigrate`
  // creates the file (the read-only backup below never does).
  const existedBefore = hasDbContent(dbPath)

  // Issue #297: copy the DB before this build's migrations touch it. Opens the
  // file read-only and never throws; a corrupt file simply fails here and is
  // then quarantined below exactly as before.
  const preMigrationBackup = backupBeforeMigration({ userData, dbPath, build, ...options.backup })

  let recovered = false
  let backupPath: string | undefined
  try {
    db = openAndMigrate(dbPath)
  } catch (err) {
    if (!isCorruptDbError(err)) {
      // Not a recognised corruption — re-throw so the caller can surface it.
      // The build marker stays unchanged, so this build is still "new" on the
      // next start (the copy taken now is kept, see pre-migration-backup.ts).
      throw err
    }
    // Corrupt file: quarantine it (+ sidecars) and start fresh.
    backupPath = quarantineCorruptDb(dbPath) ?? undefined
    db = openAndMigrate(dbPath)
    recovered = true
  }

  // Only now — open + migrate succeeded — record this build as started.
  let markerError: string | undefined
  try {
    writeBuildMarker(userData, build)
  } catch (err) {
    markerError = err instanceof Error ? err.message : String(err)
  }

  return {
    recovered,
    created: recovered || !existedBefore,
    backupPath,
    preMigrationBackup,
    backupFailed:
      !recovered && preMigrationBackup.status === 'failed' ? preMigrationBackup.error : undefined,
    backupFailedCode:
      !recovered && preMigrationBackup.status === 'failed' ? preMigrationBackup.code : undefined,
    markerError,
  }
}

function runMigrations(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      color TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      type TEXT NOT NULL DEFAULT 'http',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      auth TEXT,
      pre_script TEXT,
      post_script TEXT,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS endpoints (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      folder_id TEXT,
      name TEXT NOT NULL,
      description TEXT,
      protocol TEXT NOT NULL DEFAULT 'http',
      method TEXT,
      path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'developing',
      request_schema TEXT,
      response_schemas TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS endpoint_cases (
      id TEXT PRIMARY KEY,
      endpoint_id TEXT NOT NULL,
      name TEXT NOT NULL,
      params TEXT,
      headers TEXT,
      body TEXT,
      auth TEXT,
      assertions TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (endpoint_id) REFERENCES endpoints(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS saved_requests (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      folder_id TEXT,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'http',
      method TEXT,
      url TEXT NOT NULL,
      params TEXT NOT NULL DEFAULT '[]',
      headers TEXT NOT NULL DEFAULT '[]',
      body TEXT,
      auth TEXT,
      pre_script TEXT,
      post_script TEXT,
      assertions TEXT NOT NULL DEFAULT '[]',
      metadata TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL,
      FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS environments (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS environment_variables (
      id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL DEFAULT '',
      description TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      secret INTEGER NOT NULL DEFAULT 0,
      initial_value TEXT,
      FOREIGN KEY (environment_id) REFERENCES environments(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS global_variables (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL DEFAULT '',
      description TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      secret INTEGER NOT NULL DEFAULT 0,
      initial_value TEXT,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS history (
      id TEXT PRIMARY KEY,
      workspace_id TEXT,
      project_id TEXT,
      endpoint_id TEXT,
      protocol TEXT NOT NULL DEFAULT 'http',
      method TEXT,
      url TEXT NOT NULL,
      status_code INTEGER,
      duration_ms INTEGER,
      request_snapshot TEXT NOT NULL DEFAULT '{}',
      response_snapshot TEXT,
      executed_at INTEGER NOT NULL
    );

    -- Named response examples pinned to a request (issue #125). owner_type is
    -- 'endpoint' | 'saved_request' | 'test_suite_item'; response_json is the
    -- same shape as history.response_snapshot.
    CREATE TABLE IF NOT EXISTS saved_responses (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      owner_type TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'http',
      method TEXT,
      url TEXT,
      status_code INTEGER,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_saved_responses_owner ON saved_responses(owner_type, owner_id);
    CREATE INDEX IF NOT EXISTS idx_saved_responses_project ON saved_responses(project_id);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_folders_project ON folders(project_id);
    CREATE INDEX IF NOT EXISTS idx_endpoints_project ON endpoints(project_id);
    CREATE INDEX IF NOT EXISTS idx_endpoints_folder ON endpoints(folder_id);
    CREATE INDEX IF NOT EXISTS idx_endpoint_cases_endpoint ON endpoint_cases(endpoint_id);
    CREATE INDEX IF NOT EXISTS idx_saved_requests_project ON saved_requests(project_id);
    CREATE INDEX IF NOT EXISTS idx_environments_workspace ON environments(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_env_vars_environment ON environment_variables(environment_id);
    CREATE INDEX IF NOT EXISTS idx_global_vars_workspace ON global_variables(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_history_workspace ON history(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_history_executed_at ON history(executed_at);

    CREATE TABLE IF NOT EXISTS branches (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      parent_branch_id TEXT REFERENCES branches(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      is_default INTEGER DEFAULT 0,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_branches_project ON branches(project_id);

    CREATE TABLE IF NOT EXISTS save_history (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'local',
      path TEXT NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      timestamp INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_save_history_project ON save_history(project_id);
  `)

  // ─── Incremental migrations ─────────────────────────────────
  // Add save settings columns to projects (safe to re-run)
  const cols = database.pragma('table_info(projects)') as Array<{ name: string }>
  const colNames = cols.map((c) => c.name)
  if (!colNames.includes('save_mode')) {
    database.exec(`ALTER TABLE projects ADD COLUMN save_mode TEXT NOT NULL DEFAULT 'local'`)
  }
  if (!colNames.includes('local_path')) {
    database.exec(`ALTER TABLE projects ADD COLUMN local_path TEXT`)
  }
  if (!colNames.includes('icon_emoji')) {
    database.exec(`ALTER TABLE projects ADD COLUMN icon_emoji TEXT`)
  }
  if (!colNames.includes('icon_color')) {
    database.exec(`ALTER TABLE projects ADD COLUMN icon_color TEXT DEFAULT '#2D5FA0'`)
  }
  if (!colNames.includes('display_name')) {
    database.exec(`ALTER TABLE projects ADD COLUMN display_name TEXT`)
  }

  // Scope environments to a project. Postman has environments per workspace
  // but the user wants per-project isolation. NULL project_id means legacy
  // workspace-scoped (shown only when no project is active).
  const envCols = database.pragma('table_info(environments)') as Array<{ name: string }>
  const envColNames = envCols.map((c) => c.name)
  if (!envColNames.includes('project_id')) {
    database.exec(`ALTER TABLE environments ADD COLUMN project_id TEXT`)
    database.exec(`CREATE INDEX IF NOT EXISTS idx_environments_project ON environments(project_id)`)
  }

  // Same for global_variables: per-project scope for globals that should only
  // apply within one project.
  const gvCols = database.pragma('table_info(global_variables)') as Array<{ name: string }>
  const gvColNames = gvCols.map((c) => c.name)
  if (!gvColNames.includes('project_id')) {
    database.exec(`ALTER TABLE global_variables ADD COLUMN project_id TEXT`)
    database.exec(
      `CREATE INDEX IF NOT EXISTS idx_global_vars_project ON global_variables(project_id)`,
    )
  }

  // ─── Branch isolation (issue #8) ────────────────────────────
  // Tag tree content with the branch it was created on. A NULL branch_id
  // means "shared" — content that pre-dates branching or was created on the
  // default branch stays visible on every branch (this is what lets a new
  // branch inherit the base tree). Content created while a NON-default branch
  // is active carries that branch's id and is hidden on the others.
  // Deliberately NO backfill: existing rows keep branch_id NULL, so nothing a
  // user already has ever disappears when this migration runs.
  for (const tbl of ['folders', 'endpoints', 'saved_requests']) {
    const tcols = (database.pragma(`table_info(${tbl})`) as Array<{ name: string }>).map(
      (c) => c.name,
    )
    if (!tcols.includes('branch_id')) {
      database.exec(`ALTER TABLE ${tbl} ADD COLUMN branch_id TEXT`)
      database.exec(`CREATE INDEX IF NOT EXISTS idx_${tbl}_branch ON ${tbl}(project_id, branch_id)`)
    }
  }

  // ─── Folder-level auth + scripts (inheritance) ──────────────
  // Folders can carry their own auth (JSON AuthConfig) and pre/test scripts.
  // Requests whose auth is 'inherit' fall back to the nearest folder, then the
  // project; scripts cascade project → folder(s) → request. NULL = unset.
  const folderCols = (database.pragma('table_info(folders)') as Array<{ name: string }>).map(
    (c) => c.name,
  )
  if (!folderCols.includes('auth')) {
    database.exec(`ALTER TABLE folders ADD COLUMN auth TEXT`)
  }
  if (!folderCols.includes('pre_script')) {
    database.exec(`ALTER TABLE folders ADD COLUMN pre_script TEXT`)
  }
  if (!folderCols.includes('post_script')) {
    database.exec(`ALTER TABLE folders ADD COLUMN post_script TEXT`)
  }

  // Scheduled tasks table
  database.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      endpoint_ids TEXT NOT NULL DEFAULT '[]',
      folder_id TEXT,
      environment_id TEXT,
      interval_value INTEGER NOT NULL DEFAULT 60,
      interval_unit TEXT NOT NULL DEFAULT 'minutes',
      delay_ms INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at INTEGER,
      next_run_at INTEGER,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_project ON scheduled_tasks(project_id);
  `)

  // Runner history table
  database.exec(`
    CREATE TABLE IF NOT EXISTS runner_history (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      environment_name TEXT,
      source TEXT NOT NULL DEFAULT 'Runner',
      iterations INTEGER NOT NULL DEFAULT 1,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      total_endpoints INTEGER NOT NULL DEFAULT 0,
      passed_endpoints INTEGER NOT NULL DEFAULT 0,
      failed_endpoints INTEGER NOT NULL DEFAULT 0,
      total_tests INTEGER NOT NULL DEFAULT 0,
      passed_tests INTEGER NOT NULL DEFAULT 0,
      failed_tests INTEGER NOT NULL DEFAULT 0,
      skipped_tests INTEGER NOT NULL DEFAULT 0,
      avg_resp_time INTEGER NOT NULL DEFAULT 0,
      results_json TEXT,
      started_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_runner_history_project ON runner_history(project_id);
    CREATE INDEX IF NOT EXISTS idx_runner_history_started ON runner_history(started_at);
  `)

  // Add folder_name column to runner_history if missing
  const rhCols = database.pragma('table_info(runner_history)') as Array<{ name: string }>
  const rhColNames = rhCols.map((c) => c.name)
  if (!rhColNames.includes('folder_name')) {
    database.exec(`ALTER TABLE runner_history ADD COLUMN folder_name TEXT`)
  }
  if (!rhColNames.includes('source_label')) {
    database.exec(`ALTER TABLE runner_history ADD COLUMN source_label TEXT`)
  }
  // scheduled_task_id ties runner_history rows back to the scheduled_tasks
  // row that produced them. We used to filter by source_label match on the
  // task name, which broke as soon as a task was renamed or deleted (the
  // history orphaned with no way to look it up). A dedicated FK column is
  // the durable answer.
  if (!rhColNames.includes('scheduled_task_id')) {
    database.exec(`ALTER TABLE runner_history ADD COLUMN scheduled_task_id TEXT`)
    database.exec(
      `CREATE INDEX IF NOT EXISTS idx_runner_history_scheduled_task ON runner_history(scheduled_task_id)`,
    )
  }
  // run_plan: what the run was started with — suite, ids per phase, the
  // environment it used and its run settings, as JSON `RunPlan`
  // (`src/shared/run-plan.ts`). "Run Again" on a report starts exactly that
  // plan (issue #361). NULL on rows written before it: their Run Again is
  // disabled. Local-only table, never exported.
  if (!rhColNames.includes('run_plan')) {
    database.exec(`ALTER TABLE runner_history ADD COLUMN run_plan TEXT`)
  }

  // scheduled_tasks: richer scheduling than "every N {minutes/hours/days}".
  // schedule_type:
  //   'interval' (default, legacy): every interval_value × interval_unit
  //   'daily': fires at schedule_time (HH:MM) every day
  //   'weekly': fires at schedule_time on the weekdays in schedule_days
  //            (JSON array of 0–6, Sunday = 0 matching Date#getDay)
  //   'cron': fires per schedule_cron expression (basic 5-field)
  // schedule_time / schedule_days / schedule_cron are nullable for legacy
  // rows. The migration leaves existing tasks on 'interval' so they keep
  // running unchanged.
  const stCols = database.pragma('table_info(scheduled_tasks)') as Array<{ name: string }>
  const stColNames = stCols.map((c) => c.name)
  if (!stColNames.includes('schedule_type')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN schedule_type TEXT DEFAULT 'interval'`)
  }
  if (!stColNames.includes('schedule_time')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN schedule_time TEXT`)
  }
  if (!stColNames.includes('schedule_days')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN schedule_days TEXT`)
  }
  if (!stColNames.includes('schedule_cron')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN schedule_cron TEXT`)
  }
  if (!stColNames.includes('suite_id')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN suite_id TEXT`)
  }
  // Run lifecycle (issue #72). A scheduled run must execute the SAME phases the
  // user configured interactively — without these the schedule silently
  // demoted setup/teardown requests to ordinary flow requests, so cleanup
  // failures started counting against the verdict. NULL/'[]' = a task saved
  // before phases existed, i.e. everything is flow.
  if (!stColNames.includes('setup_endpoint_ids')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN setup_endpoint_ids TEXT`)
  }
  if (!stColNames.includes('teardown_endpoint_ids')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN teardown_endpoint_ids TEXT`)
  }
  if (!stColNames.includes('run_pre_script')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN run_pre_script TEXT`)
  }
  if (!stColNames.includes('run_post_script')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN run_post_script TEXT`)
  }
  // Run FAIL script (issue #267) — scheduled runs are its main consumer.
  if (!stColNames.includes('run_fail_script')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN run_fail_script TEXT`)
  }
  // Same parity rule as the phase columns above: a scheduled run must grade the
  // way the interactive run it was created from does. Without this the "Stop run
  // if an error occurs" choice was dropped on the way to the schedule, so an
  // unattended nightly run kept going after a failure. DEFAULT 1 (and the
  // `!== 0` read in scheduler.handler) puts pre-migration rows on the safer side.
  if (!stColNames.includes('stop_on_error')) {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN stop_on_error INTEGER DEFAULT 1`)
  }

  // ─── Auth tables ─────────────────────────────────────────
  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT,
      password_hash TEXT,
      salt TEXT,
      avatar_url TEXT,
      auth_provider TEXT NOT NULL DEFAULT 'local',
      provider_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
  `)

  // Add recovery_email column to users (safe to re-run)
  const userCols = database.pragma('table_info(users)') as Array<{ name: string }>
  const userColNames = userCols.map((c) => c.name)
  if (!userColNames.includes('recovery_email')) {
    database.exec(`ALTER TABLE users ADD COLUMN recovery_email TEXT`)
  }

  // ─── Certificates (per-project: CA + Client) ──────────────
  // `source` discriminates HOW the material is obtained (Key Material Provider,
  // #60): 'file' = the classic crt/key/pfx paths (unchanged default — every
  // pre-existing row stays byte-for-byte on the old path), 'keystore' = the
  // row points at a `keystores` library entry + alias and carries NO paths.
  // R11 double-password: the STORE password lives on the keystores row
  // (`store_password`), the per-alias KEY password lives here in `passphrase`
  // (both encryptSecret-wrapped at the handler boundary).
  // NOTE: a keystore-backed row STILL needs a `host` (or '*') or
  // `listCertificatesForHost`/`certHostMatches` will never select it.
  database.exec(`
    CREATE TABLE IF NOT EXISTS certificates (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'client',
      host TEXT,
      crt_path TEXT,
      key_path TEXT,
      pfx_path TEXT,
      passphrase TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT 'file',
      keystore_id TEXT,
      keystore_alias TEXT,
      keystore_key_password TEXT,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_certificates_project ON certificates(project_id);
  `)

  // ─── OTP authenticator vault (GLOBAL — no project scope) ───
  // Lives in the always-available Tools panel; holds TOTP/HOTP account
  // credentials reused across projects. `secret` is stored encrypted
  // (enc:v1:…) via secure-storage at the handler boundary.
  database.exec(`
    CREATE TABLE IF NOT EXISTS otp_entries (
      id TEXT PRIMARY KEY,
      label TEXT,
      issuer TEXT,
      account TEXT,
      secret TEXT NOT NULL,
      algorithm TEXT NOT NULL DEFAULT 'SHA1',
      digits INTEGER NOT NULL DEFAULT 6,
      period INTEGER NOT NULL DEFAULT 30,
      type TEXT NOT NULL DEFAULT 'totp',
      counter INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)

  // ─── Keystore library (Model B — GLOBAL, no project scope) ───
  // Persisted Keystore Studio library. `blob` = base64(keystore bytes) and
  // `store_password` are BOTH encryptSecret-wrapped (enc:v1:…) at the handler
  // boundary — this repo is secret-agnostic (mirrors otp_entries/certificates).
  // NULL store_password = "remember password" disabled → prompt on open.
  database.exec(`
    CREATE TABLE IF NOT EXISTS keystores (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      blob TEXT NOT NULL,
      store_password TEXT,
      alias_count INTEGER NOT NULL DEFAULT 0,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)

  // ─── Test Suites ──────────────────────────────────────────
  // Self-contained item model: suites own folders + items (full request
  // snapshots), and items are decoupled from APIs-tree endpoints once
  // imported. This replaced the old `test_suite_endpoints` junction; the
  // legacy table is dropped below as part of the same migration so
  // dev-mode users boot up clean.
  database.exec(`
    CREATE TABLE IF NOT EXISTS test_suites (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      run_config TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_test_suites_project ON test_suites(project_id);

    -- Folders that organise items inside a suite. Optional parent_id for
    -- nesting. Cascading delete: dropping a suite or parent folder removes
    -- everything beneath.
    CREATE TABLE IF NOT EXISTS test_suite_folders (
      id TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL,
      parent_id TEXT,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      auth TEXT,
      pre_script TEXT,
      post_script TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (suite_id) REFERENCES test_suites(id) ON DELETE CASCADE,
      FOREIGN KEY (parent_id) REFERENCES test_suite_folders(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_tsf_suite ON test_suite_folders(suite_id);
    CREATE INDEX IF NOT EXISTS idx_tsf_parent ON test_suite_folders(parent_id);

    -- One row per inline request in a suite. Carries the entire request
    -- (URL, method, headers, body, scripts, assertions) so a suite is fully
    -- self-describing and survives deletion of the original endpoint it was
    -- imported from. source_endpoint_id is advisory only -- no FK.
    CREATE TABLE IF NOT EXISTS test_suite_items (
      id TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL,
      folder_id TEXT,
      protocol TEXT NOT NULL,
      name TEXT NOT NULL,
      method TEXT,
      url TEXT,
      request_schema TEXT NOT NULL,
      assertions TEXT,
      source_endpoint_id TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (suite_id) REFERENCES test_suites(id) ON DELETE CASCADE,
      FOREIGN KEY (folder_id) REFERENCES test_suite_folders(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_tsi_suite ON test_suite_items(suite_id);
    CREATE INDEX IF NOT EXISTS idx_tsi_folder ON test_suite_items(folder_id);
    CREATE INDEX IF NOT EXISTS idx_tsi_suite_sort ON test_suite_items(suite_id, sort_order);

    -- One-shot drop of the legacy junction. Dev phase only — production
    -- migration would have moved rows into test_suite_items first; here we
    -- just discard. Idempotent.
    DROP TABLE IF EXISTS test_suite_endpoints;

    CREATE TABLE IF NOT EXISTS mock_servers (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      host TEXT NOT NULL DEFAULT '127.0.0.1',
      port INTEGER NOT NULL,
      base_path TEXT NOT NULL DEFAULT '',
      auto_start INTEGER NOT NULL DEFAULT 0,
      cors_enabled INTEGER NOT NULL DEFAULT 0,
      cors_allow_origins TEXT NOT NULL DEFAULT '*',
      cors_allow_methods TEXT NOT NULL DEFAULT 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS,QUERY',
      cors_allow_headers TEXT NOT NULL DEFAULT '*',
      cors_allow_credentials INTEGER NOT NULL DEFAULT 0,
      cors_max_age INTEGER NOT NULL DEFAULT 600,
      auth_config TEXT NOT NULL DEFAULT '{"type":"none"}',
      failure_config TEXT NOT NULL DEFAULT '{"enabled":false,"probability":0,"mode":"status","status":500,"timeoutMs":30000}',
      rate_limit_config TEXT NOT NULL DEFAULT '{"enabled":false,"requestsPerWindow":100,"windowMs":60000,"scope":"ip"}',
      echo_enabled INTEGER NOT NULL DEFAULT 0,
      proxy_enabled INTEGER NOT NULL DEFAULT 0,
      proxy_target TEXT NOT NULL DEFAULT '',
      proxy_record INTEGER NOT NULL DEFAULT 0,
      -- 'http' | 'sse' | 'ai' (src/shared/mock-kind.ts) — a presentation
      -- profile; the engine never reads it.
      kind TEXT NOT NULL DEFAULT 'http',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_mock_servers_project ON mock_servers(project_id);

    CREATE TABLE IF NOT EXISTS mock_endpoints (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT 'GET',
      path TEXT NOT NULL,
      path_mode TEXT NOT NULL DEFAULT 'exact',
      description TEXT NOT NULL DEFAULT '',
      priority INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      auth_override TEXT NOT NULL DEFAULT '',
      schema_validation TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (server_id) REFERENCES mock_servers(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_mock_endpoints_server ON mock_endpoints(server_id);

    CREATE TABLE IF NOT EXISTS mock_responses (
      id TEXT PRIMARY KEY,
      endpoint_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      status_code INTEGER NOT NULL DEFAULT 200,
      headers TEXT NOT NULL DEFAULT '[]',
      body_type TEXT NOT NULL DEFAULT 'json',
      body TEXT NOT NULL DEFAULT '',
      delay_ms INTEGER NOT NULL DEFAULT 0,
      condition TEXT NOT NULL DEFAULT '{"type":"always"}',
      script TEXT NOT NULL DEFAULT '',
      response_order INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      -- Streaming knobs for the 'sse' / 'llm' body types (JSON). NULL = unset.
      stream_config TEXT,
      FOREIGN KEY (endpoint_id) REFERENCES mock_endpoints(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_mock_responses_endpoint ON mock_responses(endpoint_id);

    -- Mock MCP servers (issue #140). One row per server; tools / resources /
    -- prompts / error mode are JSON so the schema mirrors stay small. Mirrors:
    -- tests/main/handlers/helpers.ts + tests/main/project-export-import-roundtrip.test.ts.
    CREATE TABLE IF NOT EXISTS mock_mcp_servers (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      host TEXT NOT NULL DEFAULT '127.0.0.1',
      port INTEGER NOT NULL,
      path TEXT NOT NULL DEFAULT '/mcp',
      legacy_sse INTEGER NOT NULL DEFAULT 0,
      auth_mode TEXT NOT NULL DEFAULT 'none',
      bearer_token TEXT NOT NULL DEFAULT '',
      latency_ms INTEGER NOT NULL DEFAULT 0,
      error_mode TEXT NOT NULL DEFAULT '{"kind":"none"}',
      protocol_pin TEXT,
      tools_json TEXT NOT NULL DEFAULT '[]',
      resources_json TEXT NOT NULL DEFAULT '[]',
      prompts_json TEXT NOT NULL DEFAULT '[]',
      options_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_mock_mcp_servers_project ON mock_mcp_servers(project_id);

    -- AI Chat conversations (issue #199). LOCAL ONLY: never part of a project
    -- export, git checkout or Duplicate — exportProjectData selects tables by
    -- name and this one is not among them. No owner FK / trigger: they survive
    -- git reimports; explicit request deletes clean up in the IPC handlers.
    -- owner_id = the saved request's id
    -- (endpoint / saved_request / test_suite_item) or 'tab:<tabId>' for an
    -- unsaved tab (rehomed on its first Save). messages_json = AiTurn[]
    -- (src/shared/ai-chat-types.ts), tool results capped on write. Mirrors:
    -- tests/main/handlers/helpers.ts + tests/main/schema-sync.test.ts.
    CREATE TABLE IF NOT EXISTS ai_conversations (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      messages_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ai_conversations_owner ON ai_conversations(owner_id);
    CREATE INDEX IF NOT EXISTS idx_ai_conversations_project ON ai_conversations(project_id);
  `)

  // Idempotent column additions for existing installs. Each ALTER is wrapped
  // in its own try/catch — SQLite errors when a column already exists.
  const alters = [
    `ALTER TABLE mock_responses ADD COLUMN script TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE mock_servers ADD COLUMN cors_allow_methods TEXT NOT NULL DEFAULT 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS'`,
    `ALTER TABLE mock_servers ADD COLUMN cors_allow_headers TEXT NOT NULL DEFAULT '*'`,
    `ALTER TABLE mock_servers ADD COLUMN cors_allow_credentials INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE mock_servers ADD COLUMN cors_max_age INTEGER NOT NULL DEFAULT 600`,
    `ALTER TABLE mock_servers ADD COLUMN auth_config TEXT NOT NULL DEFAULT '{"type":"none"}'`,
    `ALTER TABLE mock_servers ADD COLUMN failure_config TEXT NOT NULL DEFAULT '{"enabled":false,"probability":0,"mode":"status","status":500,"timeoutMs":30000}'`,
    `ALTER TABLE mock_servers ADD COLUMN rate_limit_config TEXT NOT NULL DEFAULT '{"enabled":false,"requestsPerWindow":100,"windowMs":60000,"scope":"ip"}'`,
    `ALTER TABLE mock_endpoints ADD COLUMN auth_override TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE mock_endpoints ADD COLUMN schema_validation TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE mock_servers ADD COLUMN echo_enabled INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE mock_servers ADD COLUMN proxy_enabled INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE mock_servers ADD COLUMN proxy_target TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE mock_servers ADD COLUMN proxy_record INTEGER NOT NULL DEFAULT 0`,
    // Suite folders carry their own auth (JSON AuthConfig) + pre/post scripts so
    // an imported collection's folder-level setup/teardown cascades at run time,
    // mirroring the APIs `folders` table. NULL = unset/inherit.
    `ALTER TABLE test_suite_folders ADD COLUMN auth TEXT`,
    `ALTER TABLE test_suite_folders ADD COLUMN pre_script TEXT`,
    `ALTER TABLE test_suite_folders ADD COLUMN post_script TEXT`,
    // Per-suite Runner configuration (issue #100): sequence selection + roles,
    // iterations/delays, stop-on-error, run lifecycle scripts — one opaque
    // JSON blob owned by the renderer. NULL = never saved.
    `ALTER TABLE test_suites ADD COLUMN run_config TEXT`,
    // Saved examples (issue #125 follow-up): the request that produced the
    // response — the editor template AND the resolved wire form — so an
    // example shows "what was sent" without re-sending. NULL on old rows.
    `ALTER TABLE saved_responses ADD COLUMN request_json TEXT`,
    // Mock MCP protocol-era knobs (issue #152): `{ legacyMode, cacheTtlMs }`.
    // Nullable on purpose — the project-file importer writes NULL for a key an
    // older export lacks, and NULL reads back as the defaults.
    `ALTER TABLE mock_mcp_servers ADD COLUMN options_json TEXT`,
    // Key Material Provider (#60) — keystore-backed client certificate rows.
    // Additive: existing installs get source='file' for every row, so the
    // classic crt/key/pfx path is untouched.
    `ALTER TABLE certificates ADD COLUMN source TEXT NOT NULL DEFAULT 'file'`,
    `ALTER TABLE certificates ADD COLUMN keystore_id TEXT`,
    `ALTER TABLE certificates ADD COLUMN keystore_alias TEXT`,
    // Per-alias ENTRY password (R11) for keystore-backed rows. Deliberately NOT
    // `passphrase`: that column is the PFX passphrase of the file path, and
    // reusing it would let the added keystore option destroy a working file
    // setting the moment an alias is picked.
    `ALTER TABLE certificates ADD COLUMN keystore_key_password TEXT`,
    // Project settings that travel with the project (auth, scripts, timeout,
    // SSL / redirects / TLS) — JSON, NULL = never set. Before this they lived
    // only in electron-store, so a teammate's Pull got requests that inherit
    // a project auth / script it never received. Machine-local settings
    // (proxy, working directory, UI) stay in electron-store
    // (`lib/project-settings.ts` owns the split).
    `ALTER TABLE projects ADD COLUMN shared_settings TEXT`,
    // HTTP mock server kind (issue #221): 'http' | 'sse' | 'ai'
    // (src/shared/mock-kind.ts). Existing servers become 'http' — the editor
    // and the engine behave exactly as before. Changeable from the editor's
    // Settings tab since issue #222 (presentation only).
    `ALTER TABLE mock_servers ADD COLUMN kind TEXT NOT NULL DEFAULT 'http'`,
    // Streaming knobs for a mock response (issue #221) — JSON, read by the
    // 'sse' / 'llm' body types. Nullable, no default: NULL reads back as the
    // body type's defaults. The project-file importer keeps the local value
    // when an older file lacks the key (fillAbsentColumns, issue #186).
    `ALTER TABLE mock_responses ADD COLUMN stream_config TEXT`,
  ]
  for (const sql of alters) {
    try {
      database.exec(sql)
    } catch {
      // Column already exists — fine.
    }
  }

  // saved_responses cascade triggers (issue #125). They reference endpoints,
  // saved_requests, test_suite_items and projects, so they MUST run after every
  // CREATE TABLE above — creating a trigger on a not-yet-existing table throws
  // and would abort startup.
  database.exec(`
    -- Examples die with their owner (issue #125 follow-up): the owner tables
    -- carry no FK to saved_responses, so cascade via triggers. Bulk deletes
    -- (folder delete, git re-import) fire them row by row too.
    CREATE TRIGGER IF NOT EXISTS trg_saved_responses_endpoint_del
      AFTER DELETE ON endpoints BEGIN
        DELETE FROM saved_responses WHERE owner_type = 'endpoint' AND owner_id = OLD.id;
      END;
    CREATE TRIGGER IF NOT EXISTS trg_saved_responses_saved_request_del
      AFTER DELETE ON saved_requests BEGIN
        DELETE FROM saved_responses WHERE owner_type = 'saved_request' AND owner_id = OLD.id;
      END;
    CREATE TRIGGER IF NOT EXISTS trg_saved_responses_suite_item_del
      AFTER DELETE ON test_suite_items BEGIN
        DELETE FROM saved_responses WHERE owner_type = 'test_suite_item' AND owner_id = OLD.id;
      END;
    CREATE TRIGGER IF NOT EXISTS trg_saved_responses_project_del
      AFTER DELETE ON projects BEGIN
        DELETE FROM saved_responses WHERE project_id = OLD.id;
      END;
    -- FK cascades (suite → items, workspace → projects) do NOT fire row
    -- triggers on the children, so catch them one level up, BEFORE the
    -- children disappear.
    CREATE TRIGGER IF NOT EXISTS trg_saved_responses_suite_del
      BEFORE DELETE ON test_suites BEGIN
        DELETE FROM saved_responses WHERE owner_type = 'test_suite_item'
          AND owner_id IN (SELECT id FROM test_suite_items WHERE suite_id = OLD.id);
      END;
    CREATE TRIGGER IF NOT EXISTS trg_saved_responses_suite_folder_del
      BEFORE DELETE ON test_suite_folders BEGIN
        DELETE FROM saved_responses WHERE owner_type = 'test_suite_item'
          AND owner_id IN (SELECT id FROM test_suite_items WHERE folder_id = OLD.id);
      END;
    -- AI Chat conversations (issue #199) have NO owner-delete triggers: a git
    -- branch switch deletes and re-inserts request rows (replace-mode
    -- reimport), and conversations are local data that must survive it. Only
    -- an explicit user delete (the IPC delete paths) removes them; the project
    -- FK cascades the rest. Builds that shipped the triggers drop them here.
    DROP TRIGGER IF EXISTS trg_ai_conversations_endpoint_del;
    DROP TRIGGER IF EXISTS trg_ai_conversations_saved_request_del;
    DROP TRIGGER IF EXISTS trg_ai_conversations_suite_item_del;
    DROP TRIGGER IF EXISTS trg_ai_conversations_suite_del;
    DROP TRIGGER IF EXISTS trg_ai_conversations_suite_folder_del;
    CREATE TRIGGER IF NOT EXISTS trg_saved_responses_workspace_del
      BEFORE DELETE ON workspaces BEGIN
        DELETE FROM saved_responses
          WHERE project_id IN (SELECT id FROM projects WHERE workspace_id = OLD.id);
      END;
  `)

  repairSuiteItemUrls(database)
}

/**
 * Repair suite items already on disk whose URL lost its `{{variable}}` prefix
 * at creation time (reported 30 July; 4 August for rows already on disk).
 *
 * The decision of WHAT to repair lives in `lib/suite-url-repair.ts`, because
 * the suite IMPORT path needs exactly the same rule — an export taken on an
 * affected build carries the truncated URL, and without the shared rule the
 * import would quietly reintroduce what this migration just fixed.
 */
/** Bumped when a one-shot data repair is added below. */
const SUITE_URL_REPAIR_VERSION = 1

function repairSuiteItemUrls(database: Database.Database): void {
  /*
   * Run once per database, not once per launch.
   *
   * The repair is idempotent, so repeating it is harmless — but it would mean
   * reading and JSON-parsing every suite item's `request_schema` on every cold
   * start, forever, to find nothing. `user_version` is SQLite's built-in slot
   * for exactly this and is otherwise unused here, so it costs no schema
   * change.
   */
  let applied = 0
  try {
    applied = Number((database.pragma('user_version', { simple: true }) as number) ?? 0)
  } catch {
    // Cannot read the marker — fall through and repair; doing it twice is safe.
  }
  if (applied >= SUITE_URL_REPAIR_VERSION) return

  let rows: Array<{ id: string; url: string | null; request_schema: string }>
  try {
    rows = database
      .prepare(
        `SELECT id, url, request_schema FROM test_suite_items
          WHERE url IS NOT NULL AND url <> '' AND request_schema IS NOT NULL`,
      )
      .all() as Array<{ id: string; url: string | null; request_schema: string }>
  } catch {
    // Table not present yet (fresh DB mid-migration) — nothing to repair, and
    // no marker either: a later launch with the table present must still run.
    return
  }

  const update = database.prepare(`UPDATE test_suite_items SET url = ? WHERE id = ?`)
  const repair = database.transaction(
    (items: Array<{ id: string; url: string | null; request_schema: string }>) => {
      for (const item of items) {
        const fixed = repairedSuiteItemUrl(item.url, item.request_schema)
        if (fixed !== null) update.run(fixed, item.id)
      }
    },
  )
  repair(rows)
  try {
    database.pragma(`user_version = ${SUITE_URL_REPAIR_VERSION}`)
  } catch {
    // Marker could not be written — the repair still happened, and running it
    // again next launch is a no-op.
  }
}

function seedDefaults(database: Database.Database): void {
  const count = database.prepare('SELECT COUNT(*) as cnt FROM workspaces').get() as { cnt: number }
  if (count.cnt > 0) return

  const now = Date.now()
  const workspaceId = randomUUID()
  const projectId = randomUUID()

  database
    .prepare(
      `
    INSERT INTO workspaces (id, name, description, color, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `,
    )
    .run(workspaceId, 'Default Workspace', 'Your first workspace', '#2D5FA0', now, now)

  database
    .prepare(
      `
    INSERT INTO projects (id, workspace_id, name, description, type, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `,
    )
    .run(projectId, workspaceId, 'My Project', 'Default project', 'http', 0, now, now)
}

export function closeDatabase(): void {
  if (db) {
    db.close()
    db = null
  }
}
