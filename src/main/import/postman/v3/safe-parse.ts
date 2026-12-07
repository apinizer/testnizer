/**
 * Safe parsing of untrusted Postman v3 input (issue #276 part 2).
 *
 * YAML is loaded with js-yaml's CORE schema: plain JSON-like types only — no
 * custom tags, no JS types, unquoted dates stay strings and `<<` merge keys
 * are not applied. Every parsed document — YAML or JSON — goes through
 * `assertBounded` (`src/shared/bounded-document.ts`, the alias-bomb check every
 * importer shares).
 */
import { assertBounded, InputDocumentError } from '../../../../shared/bounded-document'
import { SOURCE_LIMITS } from '../../archive/limits'

export { assertBounded }

/**
 * Limits for one import (a whole folder or one file). The numbers live in
 * `../../archive/limits.ts` (`SOURCE_LIMITS`), shared with the local WSDL
 * import (issue #339); `V3_LIMITS` is the same object.
 */
export const V3_LIMITS = SOURCE_LIMITS

export const V3InputError = InputDocumentError
export type V3InputError = InputDocumentError

interface JsYaml {
  load: (s: string, o?: { schema?: unknown; filename?: string; json?: boolean }) => unknown
  CORE_SCHEMA: unknown
}

function jsYaml(): JsYaml {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('js-yaml') as JsYaml
}

/** Parse one YAML document (CORE schema) and bound it. */
export function parseYamlSafe(text: string, label: string): unknown {
  let doc: unknown
  try {
    doc = jsYaml().load(text.replace(/^\uFEFF/, ''), {
      schema: jsYaml().CORE_SCHEMA,
      filename: label,
    })
  } catch (e) {
    throw new V3InputError(`${label}: not valid YAML (${(e as Error).message.split('\n')[0]}).`)
  }
  assertBounded(doc, label)
  return doc
}
