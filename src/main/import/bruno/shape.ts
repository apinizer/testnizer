/**
 * Tolerant readers for the objects `@usebruno/filestore` returns and the
 * Bruno JSON export holds (issue #355). The two formats fill the same model
 * differently — a `.bru` folder without an auth block parses to `auth: {}`,
 * the YAML reader fills every key with `null` — so nothing is trusted: every
 * field is read through these.
 */
export type Rec = Record<string, unknown>

export const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)

export const rec = (v: unknown): Rec => (isRec(v) ? v : {})

export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

export const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/**
 * A variable value as text. Bruno 3 types variables (`@number`, `@boolean`,
 * `@object`): the parsers return the typed value; Testnizer variables are
 * text, so an object is written back as the JSON Bruno shows.
 */
export function valueText(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === null || v === undefined) return ''
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return ''
  }
}

/** `enabled` defaults to true (a `~` row is `enabled: false`). */
export const enabledOf = (v: Rec): boolean => v.enabled !== false

export function numberOr(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** A `{ name, value, enabled }` row of a Bruno list (headers, params, vars, form fields). */
export interface BrunoRow {
  name: string
  value: unknown
  enabled: boolean
  raw: Rec
}

export function rows(v: unknown): BrunoRow[] {
  const out: BrunoRow[] = []
  for (const r of arr(v)) {
    if (!isRec(r)) continue
    const name = str(r.name)
    if (!name) continue
    out.push({ name, value: r.value, enabled: enabledOf(r), raw: r })
  }
  return out
}

/** The shown list of names, capped (report lines). */
export function listOf(items: readonly string[], max = 25): string {
  const shown = items.slice(0, max).join(', ')
  return items.length > max ? `${shown} (+${items.length - max} more)` : shown
}
