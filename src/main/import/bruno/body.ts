/**
 * Bruno request body → the editor's `RequestBody` (issue #355).
 *
 * Bruno keeps every mode's content and sends the one `mode` names. Modes:
 * json / xml / text → the same raw types; formUrlEncoded → urlencoded;
 * multipartForm → form-data (a part with several files → one row per file,
 * the same field name — what multipart sends); file → binary (the selected
 * file); sparql → a text body plus the Content-Type Bruno would send;
 * graphql in an HTTP request → its JSON payload.
 *
 * Bruno reads body files relative to the COLLECTION folder; Testnizer reads a
 * relative path against Project Settings → Working directory
 * (`src/main/lib/working-directory.ts`). Paths are stored relative (normalised
 * with the shared rule, `../archive/relative-ref.ts`) and the report tells the
 * user to point the Working directory at the collection folder. A path that
 * climbs out of the collection is kept as written and reported; an absolute
 * one gets the shared absolute-path line.
 */
import { absoluteFileWarnings } from '../../lib/body-file-paths'
import { resolveRelativeRef } from '../archive/relative-ref'
import { genKvId } from '../postman/normalize'
import type { UiBody } from '../postman/body'
import { pushImportWarning } from '../import-warnings'
import { arr, isRec, listOf, rec, rows, str, valueText } from './shape'

/** The editor body; `binaryPath` is the binary body's file (`RequestBody`). */
export type BrunoUiBody = UiBody & { binaryPath?: string }

export interface MappedBody {
  body: BrunoUiBody
  /** Headers the body implies (Bruno sets them when sending), added unless the request has one. */
  impliedHeaders: Array<{ key: string; value: string }>
}

/** A collection-relative file path → what the row stores (+ the report lines it needs). */
function filePath(raw: string, outside: string[]): string {
  const ref = resolveRelativeRef('', raw)
  if (ref.ok) return ref.rel
  if (ref.reason === 'escape') outside.push(raw)
  return raw
}

export function mapBrunoBody(body: unknown, label: string, warnings: string[]): MappedBody {
  const b = rec(body)
  const mode = str(b.mode)
  const outside: string[] = []
  const relative: string[] = []
  const impliedHeaders: Array<{ key: string; value: string }> = []
  let mapped: BrunoUiBody

  const noteFile = (stored: string): void => {
    if (
      stored &&
      !stored.startsWith('/') &&
      !/^[a-zA-Z]:[\\/]/.test(stored) &&
      !outside.includes(stored)
    ) {
      relative.push(stored)
    }
  }

  switch (mode) {
    case '':
    case 'none':
      mapped = { type: 'none' }
      break
    case 'json':
    case 'xml':
    case 'text':
      mapped = { type: mode, content: str(b[mode]) }
      break
    case 'sparql':
      mapped = { type: 'text', content: str(b.sparql) }
      impliedHeaders.push({ key: 'Content-Type', value: 'application/sparql-query' })
      pushImportWarning(warnings, 'brunoSparql', { name: label })
      break
    case 'formUrlEncoded':
      mapped = {
        type: 'urlencoded',
        urlEncoded: rows(b.formUrlEncoded).map((r) => ({
          id: genKvId(),
          key: r.name,
          value: valueText(r.value),
          enabled: r.enabled,
        })),
      }
      break
    case 'multipartForm': {
      const formData: NonNullable<UiBody['formData']> = []
      const typedParts: string[] = []
      for (const part of rows(b.multipartForm)) {
        if (str(part.raw.contentType).trim()) typedParts.push(part.name)
        if (part.raw.type === 'file') {
          const files = Array.isArray(part.value) ? part.value : [part.value]
          for (const f of files) {
            const raw = str(f)
            if (!raw) continue
            const stored = filePath(raw, outside)
            noteFile(stored)
            formData.push({
              id: genKvId(),
              key: part.name,
              value: stored.slice(stored.lastIndexOf('/') + 1),
              enabled: part.enabled,
              type: 'file',
              filePath: stored,
            })
          }
          continue
        }
        formData.push({
          id: genKvId(),
          key: part.name,
          value: valueText(part.value),
          enabled: part.enabled,
          type: 'text',
        })
      }
      if (typedParts.length > 0) {
        pushImportWarning(warnings, 'brunoPartContentType', {
          name: label,
          fields: listOf(typedParts),
        })
      }
      mapped = { type: 'form-data', formData }
      break
    }
    case 'file': {
      const files = arr(b.file).filter(isRec)
      const chosen =
        files.find((f) => f.selected === true) ?? (files.length === 1 ? files[0] : undefined)
      if (!chosen || !str(chosen.filePath)) {
        mapped = { type: 'none' }
        break
      }
      if (files.length > 1) {
        pushImportWarning(warnings, 'brunoFileBodyChoice', {
          name: label,
          count: String(files.length),
          file: str(chosen.filePath),
        })
      }
      const stored = filePath(str(chosen.filePath), outside)
      noteFile(stored)
      mapped = { type: 'binary', binaryPath: stored }
      const contentType = str(chosen.contentType).trim()
      if (contentType) impliedHeaders.push({ key: 'Content-Type', value: contentType })
      break
    }
    case 'graphql': {
      const g = rec(b.graphql)
      let variables: unknown = {}
      try {
        variables = str(g.variables).trim() ? JSON.parse(str(g.variables)) : {}
      } catch {
        variables = {}
      }
      mapped = {
        type: 'json',
        content: JSON.stringify({ query: str(g.query), variables }, null, 2),
      }
      break
    }
    default:
      pushImportWarning(warnings, 'brunoBodyMode', { name: label, mode })
      mapped = { type: 'none' }
  }

  for (const p of outside) pushImportWarning(warnings, 'brunoFileOutside', { name: label, path: p })
  if (relative.length > 0) {
    pushImportWarning(warnings, 'brunoBodyFiles', { name: label, files: listOf(relative) })
  }
  warnings.push(...absoluteFileWarnings(label, mapped))
  return { body: mapped, impliedHeaders }
}
