/**
 * What main read from a picked folder / file / .zip, held behind an opaque
 * handle — the renderer gets the handle and a summary, never a path it could
 * swap nor the bytes. ONE rule for every pick (Postman folders and zips,
 * issue #276; local WSDL sources, issue #339): a handle expires after 30
 * minutes, only a few are kept (oldest dropped first), and `take` removes it
 * (one import per pick).
 */
import { randomUUID } from 'crypto'

export interface HandleStore<T> {
  remember(value: T): string
  /** The value for `handle`, left in place (a preview); null when unknown / expired. */
  peek(handle: unknown): T | null
  /** The value for `handle`, removed (the import); null when unknown / expired. */
  take(handle: unknown): T | null
}

export const PICK_TTL_MS = 30 * 60 * 1000
export const PICKS_KEPT = 8

export function createHandleStore<T>(ttlMs = PICK_TTL_MS, maxKept = PICKS_KEPT): HandleStore<T> {
  const held = new Map<string, { value: T; at: number }>()
  const prune = (now: number): void => {
    for (const [k, v] of held) if (now - v.at > ttlMs) held.delete(k)
    while (held.size > maxKept) {
      const oldest = held.keys().next().value
      if (oldest === undefined) break
      held.delete(oldest)
    }
  }
  const live = (handle: unknown): { value: T; at: number } | null => {
    if (typeof handle !== 'string') return null
    const p = held.get(handle)
    if (!p) return null
    if (Date.now() - p.at > ttlMs) {
      held.delete(handle)
      return null
    }
    return p
  }
  return {
    remember(value) {
      const now = Date.now()
      const handle = randomUUID()
      held.set(handle, { value, at: now })
      prune(now)
      return handle
    },
    peek(handle) {
      return live(handle)?.value ?? null
    },
    take(handle) {
      const p = live(handle)
      if (!p) return null
      held.delete(handle as string)
      return p.value
    },
  }
}
