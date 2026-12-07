/**
 * Insomnia template text → Testnizer variables (issue #337).
 *
 * Insomnia renders request text with Nunjucks. An environment variable is
 * written `{{ _.name }}` (also `{{_.name}}`, the older `{{ name }}`, and
 * `{{ _['odd name'] }}` for a name that is not an identifier). Testnizer
 * resolves `{{name}}`, so an imported URL that kept `{{ _.baseUrl }}` was sent
 * as written and Send failed. Every string an Insomnia import stores that may
 * hold a template (URL, params, headers, body, auth, folder auth, environment
 * values) passes through `convertInsomniaText` / `convertInsomniaStrings`.
 *
 * Left as written, and collected so the import report can name them:
 *  - template tags `{% … %}` (`response`, `uuid`, `base64`, `now`, `faker`,
 *    plugins): Insomnia functions with no Testnizer equivalent;
 *  - expressions that are not a plain name: a nested `_.a.b` (Testnizer
 *    variables are flat; a nested Insomnia value is one variable holding
 *    JSON), filters (`| upper`), arithmetic.
 *
 * Scripts are not converted: they read `insomnia.environment`, which the
 * script runtime already provides.
 */

import { pushImportWarning } from './import-warnings'

/** `{% tag … %}` (tag name in group 1) or `{{ expression }}` (expression in group 2). */
const TEMPLATE = /\{%-?\s*([\w-]*)[\s\S]*?%\}|\{\{([\s\S]*?)\}\}/g
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/
const DOT_NAME = /^_\.([A-Za-z_$][\w$]*)$/
const BRACKET_NAME = /^_\[\s*(['"])([^'"{}]+)\1\s*\]$/
/** How much of an expression the report quotes. */
const NOTE_LIMIT = 60

/** The variable an expression names, or null when it is not a plain name. */
function variableName(expression: string): string | null {
  // `{{- x -}}`: Nunjucks whitespace control, not part of the expression.
  const e = expression.replace(/^-/, '').replace(/-$/, '').trim()
  const dot = DOT_NAME.exec(e)
  if (dot) return dot[1]
  const bracket = BRACKET_NAME.exec(e)
  if (bracket) return bracket[2]
  return IDENTIFIER.test(e) ? e : null
}

const clip = (s: string): string => (s.length > NOTE_LIMIT ? `${s.slice(0, NOTE_LIMIT)}…` : s)

/**
 * `text` with every Insomnia variable reference written as `{{name}}`. What
 * stays as written is added to `kept` (`{% tag %}`, `{{ expression }}`).
 */
export function convertInsomniaText(text: string, kept: Set<string>): string {
  if (!text.includes('{{') && !text.includes('{%')) return text
  return text.replace(
    TEMPLATE,
    (match, tag: string | undefined, expression: string | undefined) => {
      if (expression === undefined) {
        kept.add(tag ? `{% ${tag} %}` : clip(match))
        return match
      }
      const name = variableName(expression)
      if (name !== null) return `{{${name}}}`
      kept.add(clip(`{{ ${expression.trim()} }}`))
      return match
    },
  )
}

/** `convertInsomniaText` on every string inside `value` (rows, body, auth). */
export function convertInsomniaStrings<T>(value: T, kept: Set<string>): T {
  if (typeof value === 'string') return convertInsomniaText(value, kept) as T
  if (Array.isArray(value)) return value.map((v: unknown) => convertInsomniaStrings(v, kept)) as T
  if (value && typeof value === 'object') {
    // fromEntries defines own properties: a `__proto__` key stays a key.
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, convertInsomniaStrings(v, kept)]),
    ) as T
  }
  return value
}

/** Where the kept templates sit: a request or folder, a sub-environment, the base environment. */
export type InsomniaTemplateSource = 'request' | 'environment' | 'baseEnvironment'

const NOTE_CODE = {
  request: 'insomniaTemplatesKept',
  environment: 'insomniaEnvTemplatesKept',
  baseEnvironment: 'insomniaBaseEnvTemplatesKept',
} as const

/**
 * The report line for what `name` kept as written, pushed onto `warnings` as
 * a coded entry (worded in the UI language by the Import result panel); none
 * when nothing was kept.
 */
export function noteInsomniaTemplates(
  warnings: string[],
  source: InsomniaTemplateSource,
  name: string,
  kept: Set<string>,
): void {
  if (kept.size === 0) return
  pushImportWarning(warnings, NOTE_CODE[source], { name, templates: [...kept].join(', ') })
}
