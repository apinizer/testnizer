import { useState } from 'react'
import { saveActiveTab } from '../../lib/save-active-tab'

export interface UrlBarSaveState {
  save: () => Promise<void>
  loading: boolean
  ok: boolean
  error: string | null
}

/**
 * The URL bar's Save action — ONE handler for the wide layout's `save-btn` and
 * the compact layout's overflow-menu item (issue #251), so the two can never
 * drift. The decision (unsaved / orphaned tab → Save dialog; saved → in place)
 * is Ctrl+S's own (`saveActiveTab`, issue #331); only the feedback differs:
 * an inline ✓ / ✗ chip instead of the chord's toasts.
 */
export function useUrlBarSave(): UrlBarSaveState {
  const [loading, setLoading] = useState(false)
  const [ok, setOk] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function showError(message: string | undefined): void {
    // Never swallow: the user would think the work was saved.
    setError(message || 'Save failed')
    setTimeout(() => setError(null), 4000)
  }

  async function save(): Promise<void> {
    try {
      await saveActiveTab({
        saving: () => {
          setLoading(true)
          setError(null)
        },
        saved: () => {
          setOk(true)
          setTimeout(() => setOk(false), 1500)
        },
        failed: showError,
      })
    } catch (e) {
      showError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }

  return { save, loading, ok, error }
}
