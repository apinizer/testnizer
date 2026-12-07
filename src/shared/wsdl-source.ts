/**
 * A WSDL imported from the local file system (issue #339): a file, a folder
 * or a .zip, with its `wsdl:import` / `xsd:import` / `xsd:include` /
 * `xsd:redefine` references resolved inside the picked source.
 *
 * Main reports failures, warnings and link notes as stable codes + params;
 * the renderer words them in the UI language (key `wsdlSource.<CODE>`) and
 * falls back to the English `text` main sends. The same shape as the git
 * errors (`git-errors.ts`): main never matches on its own sentences.
 *
 * The SOAP editor's link to the WSDL is stored relative to the project's
 * Working directory (`metadata.soap.wsdlFile`, POSIX separators); when none
 * could be stored, `metadata.soap.wsdlFileNote` says why.
 */
import { fillTemplate } from './fill-template'
import { scrubConnectionText } from './connection-error'

export const WSDL_SOURCE_TEXT = {
  // ── The pick / parse fails ──────────────────────────────────────────
  WSDL_NOT_XML: '“{name}” is not an XML file, so it is not a WSDL.',
  WSDL_ROOT_ELEMENT:
    '“{name}” is not a WSDL: its root element is <{root}>, not a WSDL 1.1 <definitions>.',
  WSDL_ROOT_NAMESPACE:
    '“{name}” is not a WSDL: its root element <{root}> is in the namespace “{namespace}”, not in the WSDL 1.1 namespace.',
  WSDL_20_UNSUPPORTED:
    '“{name}” is a WSDL 2.0 document (<{root}>). Only WSDL 1.1 (<definitions>) can be imported.',
  WSDL_NONE_FOUND:
    'No WSDL was found in “{name}”. A WSDL is an XML file whose root element is <wsdl:definitions>; its file extension does not matter.',
  WSDL_PICKED_FOLDER: '“{name}” is a folder, not a file. Choose the folder with “Choose folder”.',
  WSDL_PICKED_SYMLINK: '“{name}” is a symbolic link. Pick the file or folder it points to.',
  WSDL_PICKED_NOT_FILE: '“{name}” is not a regular file.',
  WSDL_UNREADABLE: '“{name}” could not be read: {detail}',
  WSDL_TOO_MANY_ENTRIES:
    'The folder holds more than {limit} files and folders. Pick the folder that holds the WSDL and its schemas.',
  WSDL_TOO_DEEP: 'The folder is nested deeper than {limit} levels (“{path}”).',
  WSDL_TOO_MANY_FILES: 'The source holds more than {limit} XML files.',
  WSDL_TOO_MANY_BYTES: 'The XML files add up to more than {limitMb} MB.',
  WSDL_FILE_TOO_LARGE: '“{path}” is larger than {limitMb} MB.',
  // ── An unsafe or unreadable .zip (`archive/zip.ts`, one code per rule) ──
  WSDL_ZIP_TOO_LARGE: 'The .zip archive was refused: the file is larger than {limitMb} MB.',
  WSDL_ZIP_NOT_ZIP: 'The file is not a .zip archive.',
  WSDL_ZIP_DAMAGED: 'The file is not a readable .zip archive (it is damaged or incomplete).',
  /** `{detail}`: the .zip library's own message (English). */
  WSDL_ZIP_UNREADABLE: 'The .zip archive could not be read ({detail}).',
  WSDL_ZIP_TOO_MANY_ENTRIES: 'The .zip archive was refused: it holds more than {limit} entries.',
  WSDL_ZIP_TOO_MANY_BYTES:
    'The .zip archive was refused: its entries add up to more than {limitMb} MB uncompressed.',
  WSDL_ZIP_ENTRY_NUL: 'The .zip archive was refused: the entry “{entry}” contains a NUL character.',
  WSDL_ZIP_ENTRY_BACKSLASH:
    'The .zip archive was refused: the entry “{entry}” contains a backslash.',
  WSDL_ZIP_ENTRY_ABSOLUTE: 'The .zip archive was refused: the entry “{entry}” is an absolute path.',
  WSDL_ZIP_ENTRY_ESCAPES:
    'The .zip archive was refused: the entry “{entry}” climbs out of the archive with “..”.',
  WSDL_ZIP_ENTRY_EMPTY_SEGMENT:
    'The .zip archive was refused: the entry “{entry}” has an empty or “.” path segment.',
  WSDL_ZIP_ENTRY_DUPLICATE: 'The .zip archive was refused: the entry “{entry}” appears twice.',
  WSDL_ZIP_ENTRY_SYMLINK: 'The .zip archive was refused: the entry “{entry}” is a symbolic link.',
  WSDL_ZIP_ENTRY_ENCRYPTED:
    'The .zip archive was refused: the entry “{entry}” is encrypted (password-protected archives are not supported).',
  WSDL_ZIP_ENTRY_TOO_LARGE:
    'The .zip archive was refused: the entry “{entry}” is larger than {limitMb} MB uncompressed.',
  WSDL_ZIP_ENTRY_BOMB:
    'The .zip archive was refused: the entry “{entry}” expands more than {ratio} times (a zip bomb?).',
  WSDL_ZIP_ENTRY_INFLATES:
    'The .zip archive was refused: the entry “{entry}” inflates past its declared size.',
  WSDL_ZIP_COMPRESSION:
    'The .zip archive was refused: an entry uses an unsupported compression method.',
  WSDL_ZIP_SIZE_MISMATCH:
    "The .zip archive was refused: an entry's size does not match the archive's directory (damaged or crafted archive).",
  /** `{detail}`: the SOAP library's parse error (English). */
  WSDL_PARSE_FAILED: '“{path}” could not be parsed: {detail}',
  WSDL_NO_SERVICES: '“{path}” defines no service, so there is nothing to import.',
  WSDL_PICK_EXPIRED: 'The picked WSDL expired. Pick it again.',
  WSDL_UNKNOWN_ROOT: 'The chosen WSDL is not part of this pick. Pick it again.',
  WSDL_ROOT_REQUIRED: 'This source holds several WSDL files. Choose the one to import.',
  // ── Reloading through a stored link (SOAP editor) ───────────────────
  WSDL_LINK_NO_WORKING_DIRECTORY:
    'This request links to the WSDL “{link}” in the Working directory, but Project Settings → Working directory is not set.',
  WSDL_LINK_INVALID_WORKING_DIRECTORY:
    'Project Settings → Working directory must be an absolute folder path (it is “{dir}”).',
  WSDL_LINK_INVALID: 'The WSDL link “{link}” is not a relative path inside the Working directory.',
  WSDL_LINK_OUTSIDE:
    'The WSDL link “{link}” resolves outside Project Settings → Working directory (“{dir}”).',
  WSDL_LINK_MISSING:
    'The WSDL file “{link}” was not found in Project Settings → Working directory (“{dir}”).',
  // ── Warnings: the import goes on without the referenced file ────────
  WSDL_REF_ESCAPES:
    '“{from}” refers to “{ref}”, which climbs out of the picked folder or archive with “..”. It was not read: types defined there are missing from the example requests.',
  WSDL_REF_ABSOLUTE:
    '“{from}” refers to “{ref}”, an absolute path. Only paths relative to the WSDL are read: types defined there are missing from the example requests.',
  WSDL_REF_MISSING:
    '“{from}” refers to “{ref}”, which is not in the picked folder or archive. Types defined there are missing from the example requests.',
  WSDL_REF_SYMLINK:
    '“{from}” refers to “{ref}”, which goes through a symbolic link. Links are not followed: types defined there are missing from the example requests.',
  WSDL_REF_NOT_FILE:
    '“{from}” refers to “{ref}”, which is a folder or a special file. Types defined there are missing from the example requests.',
  WSDL_REF_TOO_LARGE:
    '“{from}” refers to “{ref}”, which is larger than {limitMb} MB. It was not read: types defined there are missing from the example requests.',
  WSDL_REF_NOT_XML:
    '“{from}” refers to “{ref}”, which is not well-formed XML ({detail}). It was not read: types defined there are missing from the example requests.',
  WSDL_REF_NOT_SCHEMA:
    '“{from}” refers to “{ref}”, whose root element <{root}> is neither an XML schema nor a WSDL. It was not read.',
  WSDL_REF_REMOTE:
    '“{from}” refers to the remote address “{ref}”. Remote references in a local WSDL are not followed; import the WSDL from its URL to follow them.',
  WSDL_REF_REDEFINE:
    '“{from}” redefines “{ref}” (xsd:redefine). The SOAP parser does not read redefined schemas: types defined there are missing from the example requests.',
  WSDL_STANDARD_SCHEMA_UNREACHABLE:
    'The standard schema “{ref}” could not be downloaded; the WSDL was read without it.',
  WSDL_SYMLINK_SKIPPED: '“{path}” is a symbolic link and was not followed.',
  WSDL_FILE_SKIPPED_TOO_LARGE:
    '“{path}” looks like a WSDL but is larger than {limitMb} MB. It was not read.',
  // ── Why an imported request has no WSDL link (`wsdlFileNote`) ───────
  WSDL_LINK_NOTE_NO_WORKING_DIRECTORY:
    'No link to the WSDL file was stored: Project Settings → Working directory is not set. Set it to a folder that holds the WSDL and import again to keep a link that works on every machine.',
  WSDL_LINK_NOTE_INVALID_WORKING_DIRECTORY:
    'No link to the WSDL file was stored: Project Settings → Working directory is not an absolute folder path.',
  WSDL_LINK_NOTE_OUTSIDE_WORKING_DIRECTORY:
    'No link to the WSDL file was stored: the WSDL is outside Project Settings → Working directory.',
  WSDL_LINK_NOTE_ZIP_SOURCE:
    'No link to the WSDL file was stored: it came from a .zip archive. Extract the archive into the Working directory and import from there to keep a link.',
} as const

export type WsdlSourceCode = keyof typeof WSDL_SOURCE_TEXT

export type WsdlSourceParams = Readonly<Record<string, string>>

/** One coded message: a warning in a report, or the failure of a pick / parse. */
export interface WsdlSourceIssue {
  code: WsdlSourceCode
  params: WsdlSourceParams
  /** The English sentence (fallback when the renderer has no translation). */
  text: string
}

/** The fields a failed WSDL source result carries next to `success: false`. */
export interface WsdlSourceFailure {
  error: string
  errorCode?: WsdlSourceCode
  errorParams?: WsdlSourceParams
}

/** Why an imported / loaded SOAP request has no link to its WSDL file. */
export type WsdlLinkNote =
  | 'noWorkingDirectory'
  | 'invalidWorkingDirectory'
  | 'outsideWorkingDirectory'
  | 'zipSource'

export const WSDL_LINK_NOTE_CODE: Readonly<Record<WsdlLinkNote, WsdlSourceCode>> = {
  noWorkingDirectory: 'WSDL_LINK_NOTE_NO_WORKING_DIRECTORY',
  invalidWorkingDirectory: 'WSDL_LINK_NOTE_INVALID_WORKING_DIRECTORY',
  outsideWorkingDirectory: 'WSDL_LINK_NOTE_OUTSIDE_WORKING_DIRECTORY',
  zipSource: 'WSDL_LINK_NOTE_ZIP_SOURCE',
}

export function isWsdlLinkNote(v: unknown): v is WsdlLinkNote {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(WSDL_LINK_NOTE_CODE, v)
}

/** A picked source as the Import modal and the SOAP editor show it (`import:wsdl:pick`). */
export interface WsdlSourcePick {
  /** One-time handle: `import:wsdl:inspect` peeks, `import:wsdl` / `wsdl:parseFile` take it. */
  handle: string
  source: 'file' | 'folder' | 'zip'
  /** Name of the picked file, folder or archive. */
  name: string
  /** The WSDLs no other WSDL in the source imports. More than one → the user chooses. */
  roots: WsdlRootSummary[]
  /** Found while scanning the source (symbolic links, files too large). */
  warnings: WsdlSourceIssue[]
}

export interface WsdlRootSummary {
  /** Opaque within the pick. */
  id: string
  /** POSIX path relative to the picked folder / archive (the file name for a single file). */
  path: string
  services: number
  operations: number
  /** Set when this WSDL could not be parsed (the other roots still can). */
  error?: WsdlSourceIssue
}

/** One root in detail, for the Import modal's last step (`import:wsdl:inspect`). */
export interface WsdlRootDetail {
  rootId: string
  path: string
  soapVersion: 'soap11' | 'soap12'
  services: Array<{
    name: string
    ports: Array<{ name: string; endpointUrl: string; operations: string[] }>
  }>
  /** Files read besides the WSDL itself (imported WSDLs + schemas). */
  referencedFiles: number
  /** The source's scan warnings + this WSDL's refused / remote references. */
  warnings: WsdlSourceIssue[]
  /** What the imported requests will store (needs `projectId`): the link, or null + why not. */
  link: string | null
  linkNote?: WsdlLinkNote
}

/**
 * Params as they may leave main (review of issue #339): a value is a path, a
 * file name, a parser sentence — or a reference URL out of the WSDL, which can
 * carry `user:pass@` and `?api_key=…`, with or without a scheme
 * (`//user:pass@host/x.xsd`). Every value goes through the shared credential
 * scrub (`scrubConnectionText`: URL userinfo and query dropped, literal
 * credentials of the URL removed) before it reaches a warning, an error
 * envelope or the English fallback sentence.
 */
export function safeWsdlParams(params: WsdlSourceParams): WsdlSourceParams {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(params)) out[key] = scrubConnectionText(value, value)
  return out
}

/** The English sentence for a code (credentials scrubbed from the params). */
export function wsdlSourceText(code: WsdlSourceCode, params: WsdlSourceParams = {}): string {
  return fillTemplate(WSDL_SOURCE_TEXT[code], safeWsdlParams(params))
}

export function wsdlSourceIssue(
  code: WsdlSourceCode,
  params: WsdlSourceParams = {},
): WsdlSourceIssue {
  const safe = safeWsdlParams(params)
  return { code, params: safe, text: fillTemplate(WSDL_SOURCE_TEXT[code], safe) }
}
