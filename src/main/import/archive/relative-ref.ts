/**
 * A path written inside a file of a picked source, relative to that file's
 * folder → a root-relative POSIX path — the ONE lexical rule for the Postman
 * v3 folder reader (`src:`, `examples:`, `messages:`) and the local WSDL
 * import (`location` / `schemaLocation`, issue #339).
 *
 * Refused: an empty value or a NUL (`invalid`), an absolute POSIX path or a
 * drive letter (`absolute`), and anything that climbs above the root with
 * `..` (`escape`). Backslashes are read as separators. Whether the target
 * exists, is a symbolic link or stays inside a sub-root is the reader's
 * question, not this one's.
 */
import path from 'path'

export type RelativeRef =
  | { ok: true; rel: string }
  | { ok: false; reason: 'invalid' | 'absolute' | 'escape' }

export function resolveRelativeRef(fromDirRel: string, ref: string): RelativeRef {
  if (typeof ref !== 'string' || !ref.trim() || ref.includes('\0')) {
    return { ok: false, reason: 'invalid' }
  }
  if (path.posix.isAbsolute(ref) || /^[a-zA-Z]:[\\/]/.test(ref)) {
    return { ok: false, reason: 'absolute' }
  }
  const joined = path.posix.normalize(path.posix.join(fromDirRel || '.', ref.replace(/\\/g, '/')))
  // Only a lone "." or a "./" prefix — never the dot of a ".resources" name
  // (a file at the picked folder's root has `fromDirRel` "").
  const trimmed = joined.replace(/\/+$/, '')
  const rel = trimmed === '.' ? '' : trimmed.replace(/^\.\//, '')
  if (rel === '..' || rel.startsWith('../')) return { ok: false, reason: 'escape' }
  return { ok: true, rel }
}
