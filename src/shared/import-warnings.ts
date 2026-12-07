/**
 * Import report lines the renderer words in the UI language (issues #336,
 * #337): the Insomnia templates an import kept as written and an OpenAPI API
 * key sent in a cookie.
 *
 * Main keeps the English line in the result's `warnings` (logs and every
 * other consumer) and also returns it as a coded entry in `importWarnings`.
 * The Import result panel (`lib/import-warning-text.ts`) words a known code
 * with `t('importWarning.<code>', params)`; an unknown code shows `text`. Every
 * other importer's warnings are plain English strings, shown as they are.
 *
 * Params carry user text (request, folder, environment and scheme names,
 * template snippets): they are filled with `fillTemplate`, never `.replace`.
 */
import { fillTemplate } from './fill-template'

const KEPT_TAIL =
  'kept as written, Testnizer cannot evaluate these Insomnia templates: {templates}. ' +
  'Replace them with a value or a pre-request script.'

export const IMPORT_WARNING_TEXT = {
  /** A request or folder (`{name}`) kept Insomnia templates as written. */
  insomniaTemplatesKept: `"{name}": ${KEPT_TAIL}`,
  /** An Insomnia sub-environment (`{name}`) kept templates as written. */
  insomniaEnvTemplatesKept: `Insomnia environment "{name}": ${KEPT_TAIL}`,
  /** An Insomnia base environment (`{name}`) kept templates as written. */
  insomniaBaseEnvTemplatesKept: `Insomnia base environment "{name}": ${KEPT_TAIL}`,
  /** OpenAPI security scheme `{scheme}` sends API key `{name}` in a cookie. */
  openApiCookieApiKey:
    'Security scheme "{scheme}": the API key "{name}" goes in a cookie, which API Key auth ' +
    'cannot send. Requests that use it were imported without auth; add the cookie as a ' +
    'Cookie header.',
} as const

export type ImportWarningCode = keyof typeof IMPORT_WARNING_TEXT

export type ImportWarningParams = Readonly<Record<string, string>>

/** One coded report line. `code` is a string: an entry from another build may carry a code this one does not know. */
export interface ImportWarning {
  code: string
  params: ImportWarningParams
  /** The English line, as it also appears in `warnings` — the fallback for an unknown code. */
  text: string
}

export function isImportWarningCode(code: unknown): code is ImportWarningCode {
  return typeof code === 'string' && Object.hasOwn(IMPORT_WARNING_TEXT, code)
}

/** A coded entry whose `text` is the English line. */
export function importWarning(code: ImportWarningCode, params: ImportWarningParams): ImportWarning {
  return { code, params, text: fillTemplate(IMPORT_WARNING_TEXT[code], params) }
}
