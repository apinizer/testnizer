/**
 * Import report lines the renderer words in the UI language (issues #336,
 * #337): the Insomnia templates an import kept as written and an OpenAPI API
 * key sent in a cookie; every line of the Bruno import (issue #355).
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

  // ── Bruno import (issue #355). `{name}` is a request or folder path in the
  // collection ("Users / List users"), `{path}` a file path inside it. ──
  /** A gRPC / WebSocket / other Bruno item `{kind}` was skipped. */
  brunoRequestSkipped: '"{name}": {kind} requests are not imported.',
  brunoNotImported: 'Found in the collection and not imported: {files}.',
  brunoSymlink: '"{path}" is a symbolic link and was not followed.',
  brunoUnreadable: '"{path}" could not be read and was skipped: {detail}',
  brunoOtherFormat:
    'The collection is written in {format} files ({marker}); files in the other Bruno format were skipped: {files}.',
  brunoDotEnv:
    '"{path}" was not read: Testnizer does not import .env files. Define its values as environment or project variables.',
  brunoProcessEnv:
    'process.env references were kept as text: {names}. Define these values as environment or project variables.',
  brunoAuthUnsupported:
    '"{name}": {type} authentication is not supported by Testnizer; imported as "No auth". Set it up again in the Auth tab.',
  brunoAuthNotCarried:
    '"{name}": {type} settings Testnizer has no field for were not imported: {fields}.',
  brunoOauth2Browser:
    '"{name}": the OAuth 2.0 "{grant}" grant signs in through a browser; its settings were imported, paste an access token in the Auth tab to send.',
  brunoBodyFiles:
    '"{name}": the body reads files relative to the Bruno collection ({files}). Set Project Settings → Working directory to the collection folder so Send and Run find them.',
  brunoFileOutside: '"{name}": the body file "{path}" is outside the Bruno collection folder.',
  brunoFileBodyChoice:
    '"{name}": the file body lists {count} files; only the selected one ({file}) was imported.',
  brunoPartContentType:
    '"{name}": per-field content types of multipart fields were not imported ({fields}).',
  brunoSparql:
    '"{name}": the SPARQL body was imported as a text body with a "Content-Type: application/sparql-query" header.',
  brunoBodyMode: '"{name}": body mode "{mode}" is not supported; imported without a body.',
  brunoGraphqlMethod:
    '"{name}": the GraphQL request used {method}; Testnizer sends GraphQL requests as POST.',
  brunoSettingsNotCarried:
    '"{name}": request settings Testnizer does not have were not imported: {settings}.',
  brunoAssertionsScript:
    '"{name}": assertions with no Tests-tab equivalent ({count}) were added to the post-response script as test() checks.',
  brunoPreVars:
    '"{name}": pre-request variables ({names}) were added to the top of its pre-request script.',
  brunoPostVars:
    '"{name}": post-response variables ({names}) were added to its post-response script. They last for that Send and for the rest of a Run; use pm.environment.set to keep a value between Sends.',
  brunoCollectionHeaders:
    'Collection headers ({names}) were copied onto every request (Testnizer projects have no headers).',
  brunoFolderHeaders:
    '"{name}": folder headers ({names}) were copied onto every request in the folder (Testnizer folders have no headers).',
  brunoDocsNotImported:
    'Docs were not imported (Testnizer folders have no description field): {names}.',
  brunoCollectionDocsKept:
    'The collection docs were not imported: the project already has a description.',
  brunoProxy:
    "The collection's proxy settings were not imported; set the proxy in Project Settings.",
  brunoClientCerts:
    'Client certificates ({domains}) were not imported; add them in Settings → Certificates.',
  brunoConfigNotCarried: 'Collection settings Testnizer does not use were not imported: {keys}.',
  brunoScriptOrder:
    "Bruno runs folder and collection post-response scripts and tests after the request's own; Testnizer runs them before it (project → folder → request).",
  brunoScriptApi: '"{name}": the script calls Bruno functions Testnizer does not have: {calls}.',
  brunoGraphqlAuth:
    '"{name}": GraphQL requests send credentials as headers; its {type} authentication was not imported. Add it as a header.',
  brunoGraphqlAuthHeader:
    'GraphQL requests have no Auth tab; their auth was added as a header or query parameter: {names}.',
  brunoLocalRequire:
    '"{name}": the script loads files of the collection with require ({modules}); Testnizer scripts cannot load local files.',
  brunoExamples: '"{name}": saved examples were not imported ({count}).',
  brunoTags: 'Tags were not imported (Testnizer has no tags): {tags}.',
  brunoSecretsEmpty:
    'Environment "{name}": secret variables ({names}) were imported empty; Bruno keeps their values on the machine that set them. Enter them again.',
  brunoEnvNotActive:
    'Environment "{name}" was imported but "{active}" is the active environment; select "{name}" to use its variables.',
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
