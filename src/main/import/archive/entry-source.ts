/**
 * Where a picked tree comes from: a folder on disk (`folderSource`) or the
 * entries of a .zip read in memory (`./zip.ts` `zipSource`). Moved here from
 * the Postman v3 folder reader (issue #276) so the local WSDL import (issue
 * #339) reads the same two sources with the same rules.
 *
 * A source only lists entries and returns bytes; the reader that walks it
 * (`postman/v3/folder-reader.ts` `Reader`, `wsdl/entries.ts`) owns the entry
 * map, the checks on paths written inside files and every count / size /
 * depth limit (`./limits.ts`).
 *
 * `walk` reports every entry, a folder before its contents; the callback
 * returns false for a folder that must not be descended. `read` returns one
 * scanned regular file's bytes; `readHead` its first bytes only (a reader
 * that decides by content sniffs before it reads a whole file).
 */
import fs from 'fs'
import path from 'path'
import { InputDocumentError } from '../../../shared/bounded-document'

/** One file or folder an entry source reports; `rel` is a POSIX path relative to the root. */
export interface SourceEntry {
  rel: string
  kind: 'dir' | 'file' | 'symlink' | 'other'
  /** Bytes of a file (0 for anything else). */
  size: number
}

export interface EntrySource {
  walk(report: (e: SourceEntry) => boolean): void
  read(rel: string): Buffer
  /** Up to `bytes` leading bytes of a scanned regular file. */
  readHead?(rel: string, bytes: number): Buffer
}

/** A picked folder on disk. Symbolic links are reported, never followed; a read must stay inside the folder. */
export function folderSource(root: string): EntrySource {
  let st: fs.Stats
  try {
    st = fs.lstatSync(root)
  } catch (e) {
    throw new InputDocumentError(`Cannot open the folder: ${(e as Error).message}`)
  }
  if (st.isSymbolicLink()) throw new InputDocumentError('The picked folder is a symbolic link.')
  if (!st.isDirectory()) throw new InputDocumentError('The picked path is not a folder.')
  const realRoot = fs.realpathSync(root)
  const insideReal = (rel: string): string => {
    const real = fs.realpathSync(path.join(root, ...rel.split('/')))
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new InputDocumentError(`"${rel}" resolves outside the picked folder.`)
    }
    return real
  }
  return {
    walk(report) {
      const walkDir = (absDir: string, relDir: string): void => {
        for (const d of fs.readdirSync(absDir, { withFileTypes: true })) {
          const rel = relDir ? `${relDir}/${d.name}` : d.name
          const abs = path.join(absDir, d.name)
          const ls = fs.lstatSync(abs)
          const kind: SourceEntry['kind'] = ls.isSymbolicLink()
            ? 'symlink'
            : ls.isDirectory()
              ? 'dir'
              : ls.isFile()
                ? 'file'
                : 'other'
          const descend = report({ rel, kind, size: kind === 'file' ? ls.size : 0 })
          if (kind === 'dir' && descend) walkDir(abs, rel)
        }
      }
      walkDir(root, '')
    },
    read(rel) {
      return fs.readFileSync(insideReal(rel))
    },
    readHead(rel, bytes) {
      return readFileHead(insideReal(rel), bytes)
    },
  }
}

/** Up to `bytes` leading bytes of a file (one open, one bounded read). */
export function readFileHead(absPath: string, bytes: number): Buffer {
  const fd = fs.openSync(absPath, 'r')
  try {
    const buf = Buffer.alloc(bytes)
    const n = fs.readSync(fd, buf, 0, bytes, 0)
    return buf.subarray(0, n)
  } finally {
    fs.closeSync(fd)
  }
}
