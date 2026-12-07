/**
 * Coded import warnings, main side (codes and English text:
 * `src/shared/import-warnings.ts`).
 *
 * An importer threads one `warnings: string[]` through many helpers. A coded
 * line is pushed onto that same array (so every existing consumer still sees
 * the English line) and remembered against the array; the result builder
 * returns them with `importWarningsOf(warnings)` as `importWarnings`. Keyed by
 * the array's identity: a copied array carries no coded entries, and the
 * panel then shows the English line, never nothing.
 */
import {
  importWarning,
  type ImportWarning,
  type ImportWarningCode,
  type ImportWarningParams,
} from '../../shared/import-warnings'

const codedByList = new WeakMap<string[], ImportWarning[]>()

/** Push the English line onto `warnings` and record its coded entry. */
export function pushImportWarning(
  warnings: string[],
  code: ImportWarningCode,
  params: ImportWarningParams,
): void {
  const entry = importWarning(code, params)
  warnings.push(entry.text)
  const list = codedByList.get(warnings)
  if (list) list.push(entry)
  else codedByList.set(warnings, [entry])
}

/** The coded entries pushed onto `warnings`, for the result's `importWarnings`. */
export function importWarningsOf(warnings: string[]): ImportWarning[] | undefined {
  const list = codedByList.get(warnings)
  return list && list.length > 0 ? list : undefined
}
