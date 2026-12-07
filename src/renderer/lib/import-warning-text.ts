import type { TemplateValues } from '../../shared/fill-template'
import { isImportWarningCode, type ImportWarning } from '../../shared/import-warnings'

type Translate = (key: string, values?: TemplateValues) => string

/**
 * The import report lines in the UI language (issues #336, #337). Each line of
 * `warnings` that a coded entry stands for (same English `text`, each entry
 * used once — two requests with the same name give two equal lines) is worded
 * with `importWarning.<code>`; an unknown code, and every plain line from
 * the other importers, is shown as main wrote it. Params are user text: they
 * go in through `t`'s filler, never `.replace`.
 */
export function importWarningLines(
  warnings: readonly string[],
  coded: readonly ImportWarning[] | undefined,
  t: Translate,
): string[] {
  const unused = [...(coded ?? [])]
  return warnings.map((line) => {
    const i = unused.findIndex((c) => c.text === line)
    if (i < 0) return line
    const [entry] = unused.splice(i, 1)
    if (!isImportWarningCode(entry.code)) return line
    return t(`importWarning.${entry.code}`, entry.params)
  })
}
