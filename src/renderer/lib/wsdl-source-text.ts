import {
  WSDL_LINK_NOTE_CODE,
  WSDL_SOURCE_TEXT,
  isWsdlLinkNote,
  type WsdlLinkNote,
  type WsdlSourceCode,
  type WsdlSourceIssue,
  type WsdlSourceParams,
} from '../../shared/wsdl-source'
import { t } from './i18n'

/**
 * A local WSDL's coded messages (issue #339, `src/shared/wsdl-source.ts`) in
 * the UI language: key `wsdlSource.<CODE>`, the params main sent; the
 * English `text` main sent when the code is unknown (an older / newer main).
 * The same shape as `git-error-text.ts`.
 */
export function wsdlSourceKey(code: WsdlSourceCode): string {
  return `wsdlSource.${code}`
}

function isWsdlSourceCode(code: unknown): code is WsdlSourceCode {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(WSDL_SOURCE_TEXT, code)
}

/** One issue (a warning, a root that cannot be imported) in the UI language. */
export function wsdlIssueText(issue: Pick<WsdlSourceIssue, 'code' | 'params' | 'text'>): string {
  if (!isWsdlSourceCode(issue.code)) return issue.text
  return t(wsdlSourceKey(issue.code), issue.params ?? {})
}

interface WsdlFailureLike {
  error?: string
  errorCode?: string
  errorParams?: WsdlSourceParams
}

/** The text of a failed pick / inspect / import / parse result; '' when it carries none. */
export function wsdlFailureText(res: WsdlFailureLike | null | undefined): string {
  if (!res) return ''
  if (!isWsdlSourceCode(res.errorCode)) return res.error ?? ''
  return t(wsdlSourceKey(res.errorCode), res.errorParams ?? {})
}

/** A failed result as an issue the UI keeps (the SOAP editor's reload error). */
export function wsdlFailureIssue(res: WsdlFailureLike | null | undefined): WsdlSourceIssue | null {
  if (!res || !isWsdlSourceCode(res.errorCode)) return null
  return { code: res.errorCode, params: res.errorParams ?? {}, text: res.error ?? '' }
}

/** Why an imported / loaded request has no link to its WSDL file (after the fact). */
export function wsdlLinkNoteText(note: WsdlLinkNote): string {
  return t(wsdlSourceKey(WSDL_LINK_NOTE_CODE[note]))
}

/**
 * The Import modal's step 3 is a preview: it says what the import WILL store.
 * `wsdlLinkNoteText` (main's sentences) speaks after the import / load — the
 * result and the SOAP editor's note keep it.
 */
export const WSDL_LINK_NOTE_PREVIEW_KEY: Readonly<Record<WsdlLinkNote, string>> = {
  noWorkingDirectory: 'import.wsdlSource.notePreview.noWorkingDirectory',
  invalidWorkingDirectory: 'import.wsdlSource.notePreview.invalidWorkingDirectory',
  outsideWorkingDirectory: 'import.wsdlSource.notePreview.outsideWorkingDirectory',
  zipSource: 'import.wsdlSource.notePreview.zipSource',
}

/** Why the import will store no link to the WSDL file (step 3 preview). */
export function wsdlLinkNotePreviewText(note: WsdlLinkNote): string {
  return t(WSDL_LINK_NOTE_PREVIEW_KEY[note])
}

/** A note the user fixes in Project settings → Working directory (the rest: a .zip). */
export function linkNoteNeedsWorkingDirectory(note: unknown): boolean {
  return isWsdlLinkNote(note) && note !== 'zipSource'
}

/** Reload failures the user fixes in Project settings → Working directory. */
const WORKING_DIRECTORY_CODES: ReadonlySet<string> = new Set<WsdlSourceCode>([
  'WSDL_LINK_NO_WORKING_DIRECTORY',
  'WSDL_LINK_INVALID_WORKING_DIRECTORY',
  'WSDL_LINK_OUTSIDE',
  'WSDL_LINK_MISSING',
])

export function issueNeedsWorkingDirectory(issue: Pick<WsdlSourceIssue, 'code'>): boolean {
  return WORKING_DIRECTORY_CODES.has(issue.code)
}

/**
 * An importer's English warnings with the local WSDL's coded ones worded in
 * the UI language: main sends both (`warnings` = every issue's `text`, then
 * the parse's own), so a warning that is an issue's text is replaced by its
 * translation and the rest stay as main wrote them.
 */
export function translatedWsdlWarnings(
  warnings: readonly string[],
  issues: readonly WsdlSourceIssue[] | undefined,
): string[] {
  if (!issues || issues.length === 0) return [...warnings]
  return warnings.map((w) => {
    const issue = issues.find((i) => i.text === w)
    return issue ? wsdlIssueText(issue) : w
  })
}
