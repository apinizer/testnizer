/**
 * What Testnizer opens when it starts (issue #326) — the one place that reads
 * the two electron-store keys and decides which projects come back.
 *
 * Both keys live in electron-store (userData, machine-local, survives app
 * updates), not localStorage: the dev and prod renderer origins differ, the
 * same reason `auth.welcomeDone` lives there (issue #240). They are separate
 * top-level keys on purpose: Settings → Save writes through `settings:setAll`,
 * which replaces a whole top-level key, so the session must not live under the
 * preference.
 *
 *  - `startup` — the user's choice (Settings → On startup). Absent = `last`.
 *  - `lastSession` — written only by `workspace.store.ts`, as projects are
 *    opened and closed.
 */

import type { LastSession, StartupMode, StartupPreference } from '../types'

export type { LastSession, StartupMode, StartupPreference }

export const STARTUP_KEY = 'startup'
export const LAST_SESSION_KEY = 'lastSession'

export interface StartupPlan {
  /** Header tabs to reopen, in order. Empty = show the project list. */
  open: string[]
  /** The project to show; null = show the project list. */
  active: string | null
  /** `project` mode whose project is gone: say so instead of opening nothing silently. */
  missingDefault: boolean
}

const MODES: readonly StartupMode[] = ['last', 'project', 'home']

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** The stored preference; anything absent or malformed reads as the default (`last`). */
export function parseStartupPreference(raw: unknown): StartupPreference {
  if (!isRecord(raw)) return { mode: 'last' }
  const mode = MODES.find((m) => m === raw.mode) ?? 'last'
  const projectId =
    typeof raw.projectId === 'string' && raw.projectId !== '' ? raw.projectId : undefined
  return projectId ? { mode, projectId } : { mode }
}

/** The stored session, or null when there is none worth reading. */
export function parseLastSession(raw: unknown): LastSession | null {
  if (!isRecord(raw) || !Array.isArray(raw.openProjectIds)) return null
  const openProjectIds = raw.openProjectIds.filter(
    (id): id is string => typeof id === 'string' && id !== '',
  )
  const activeProjectId =
    typeof raw.activeProjectId === 'string' && raw.activeProjectId !== ''
      ? raw.activeProjectId
      : null
  return { openProjectIds, activeProjectId }
}

/** Which projects to open now that the project list (`existingIds`) is known. */
export function planStartup(
  pref: StartupPreference,
  session: LastSession | null,
  existingIds: readonly string[],
): StartupPlan {
  const exists = new Set(existingIds)
  if (pref.mode === 'home') return { open: [], active: null, missingDefault: false }
  if (pref.mode === 'project') {
    const id = pref.projectId
    return id && exists.has(id)
      ? { open: [id], active: id, missingDefault: false }
      : { open: [], active: null, missingDefault: true }
  }
  // `last`: the projects that are still there, in the order they were open.
  const open = [...new Set(session?.openProjectIds ?? [])].filter((id) => exists.has(id))
  const stored = session?.activeProjectId
  const active = stored && open.includes(stored) ? stored : (open[0] ?? null)
  return { open, active, missingDefault: false }
}

/** Settings → On startup as dialog draft fields. */
export interface StartupDraft {
  startupMode: StartupMode
  /** '' = none chosen. May name a project that no longer exists (shown as "Choose a project"). */
  startupProjectId: string
}

/** The stored preference as draft fields. */
export function startupDraftOf(pref: StartupPreference): StartupDraft {
  return { startupMode: pref.mode, startupProjectId: pref.projectId ?? '' }
}

/** The draft as the `startup` settings value; a project id only for `project` mode. */
export function startupPreferenceOf(draft: StartupDraft): StartupPreference {
  return draft.startupMode === 'project' && draft.startupProjectId
    ? { mode: 'project', projectId: draft.startupProjectId }
    : { mode: draft.startupMode }
}
