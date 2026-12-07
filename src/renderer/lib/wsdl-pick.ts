import type { WsdlRootSummary, WsdlSourcePick } from '../../shared/wsdl-source'

/**
 * The renderer's view of a local WSDL pick (issue #339): main holds the
 * files behind a one-time handle, the UI only decides which root to import.
 */

/** The root to preselect: the only importable one, else none (the user chooses). */
export function initialWsdlRoot(roots: readonly WsdlRootSummary[]): string | null {
  const importable = roots.filter((r) => !r.error)
  return importable.length === 1 ? importable[0].id : null
}

/** A pick that holds several roots: the user picks one before going on. */
export function needsRootChoice(pick: Pick<WsdlSourcePick, 'roots'>): boolean {
  return pick.roots.length > 1
}
