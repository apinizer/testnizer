/**
 * URL ⇄ Params-tab sync (issue #22) — one implementation for every editor
 * with a Params tab: HTTP (`request.store`), WebSocket and Socket.IO
 * (issues #282 / #283). The URL bar and the Params rows stay in lockstep
 * without encoding (so `{{vars}}` survive intact, matching what the URL bar
 * renders), without losing disabled rows (they never appear in the URL) and
 * without losing a row's description or id when its pair is edited (#332).
 */
import type { KeyValuePair } from '../types'
import { makeId } from './utils'

function buildQueryString(params: KeyValuePair[]): string {
  return params
    .filter((p) => p.enabled && p.key.trim() !== '')
    .map((p) => (p.value !== '' ? `${p.key}=${p.value}` : p.key))
    .join('&')
}

/** Rewrite the URL's query string from the current params (enabled only). */
export function applyParamsToUrl(url: string, params: KeyValuePair[]): string {
  const base = url.split('?')[0]
  const qs = buildQueryString(params)
  return qs ? `${base}?${qs}` : base
}

interface QueryPair {
  key: string
  value: string
}

function parseQueryPairs(url: string): QueryPair[] {
  const qIdx = url.indexOf('?')
  if (qIdx === -1) return []
  const pairs: QueryPair[] = []
  for (const pair of url.slice(qIdx + 1).split('&')) {
    if (!pair) continue
    const eq = pair.indexOf('=')
    pairs.push(
      eq === -1 ? { key: pair, value: '' } : { key: pair.slice(0, eq), value: pair.slice(eq + 1) },
    )
  }
  return pairs
}

const samePair = (row: KeyValuePair, pair: QueryPair): boolean =>
  row.key === pair.key && row.value === pair.value

const hasKey = (row: KeyValuePair): boolean => row.key.trim() !== ''

/**
 * For each URL pair, the enabled row it continues (issue #332), or undefined
 * for a new pair. A keystroke changes one stretch of the query, so the
 * unchanged pairs at both ends are matched in place first (this keeps
 * duplicate keys on their own rows). Only rows the URL shows take part in
 * that: a row without a key (Add parameter) is not in the URL, and lining it
 * up against the last pair would push a duplicate key onto the wrong row. In
 * the changed stretch a pair takes the row with its key (n-th `page` → n-th
 * `page` row), and what is left pairs up by position, so an edited key keeps
 * its row. Rows without a key come last there.
 */
function matchRows(enabled: KeyValuePair[], pairs: QueryPair[]): (KeyValuePair | undefined)[] {
  const rows = enabled.filter(hasKey)
  const match: (KeyValuePair | undefined)[] = new Array(pairs.length)
  let start = 0
  while (start < rows.length && start < pairs.length && samePair(rows[start], pairs[start])) {
    match[start] = rows[start]
    start++
  }
  let rowEnd = rows.length
  let pairEnd = pairs.length
  while (rowEnd > start && pairEnd > start && samePair(rows[rowEnd - 1], pairs[pairEnd - 1])) {
    match[--pairEnd] = rows[--rowEnd]
  }
  const left = rows.slice(start, rowEnd)
  const byKey = new Map<string, KeyValuePair[]>()
  for (const row of left) byKey.set(row.key, [...(byKey.get(row.key) ?? []), row])
  const taken = new Set<KeyValuePair>()
  for (let i = start; i < pairEnd; i++) {
    const row = byKey.get(pairs[i].key)?.shift()
    if (row) taken.add((match[i] = row))
  }
  const byPosition = [
    ...left.filter((row) => !taken.has(row)),
    ...enabled.filter((row) => !hasKey(row)),
  ]
  for (let i = start; i < pairEnd; i++) {
    if (!match[i]) match[i] = byPosition.shift()
  }
  return match
}

/**
 * Derive params from the URL's query. A pair that continues an enabled row
 * keeps that row (id, description, every other field) and only takes the
 * pair's key and value (issue #332); new pairs get new rows, enabled rows
 * whose pair is gone are dropped. Disabled rows never appear in the URL:
 * each stays after the enabled row it followed, or at the top.
 */
export function mergeParamsFromUrl(url: string, existing: KeyValuePair[]): KeyValuePair[] {
  const pairs = parseQueryPairs(url)
  const match = matchRows(
    existing.filter((p) => p.enabled),
    pairs,
  )
  const kept = new Set(match)
  const disabledAfter = new Map<KeyValuePair | null, KeyValuePair[]>()
  let anchor: KeyValuePair | null = null
  for (const row of existing) {
    if (row.enabled) {
      if (kept.has(row)) anchor = row
    } else {
      disabledAfter.set(anchor, [...(disabledAfter.get(anchor) ?? []), row])
    }
  }
  const out: KeyValuePair[] = [...(disabledAfter.get(null) ?? [])]
  pairs.forEach(({ key, value }, i) => {
    const row = match[i]
    if (!row) {
      out.push({ id: makeId(), key, value, enabled: true })
      return
    }
    out.push(row.key === key && row.value === value ? row : { ...row, key, value })
    out.push(...(disabledAfter.get(row) ?? []))
  })
  return out
}
