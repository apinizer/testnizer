/**
 * The three places a local WSDL comes from (issue #339), as one interface:
 *   - a picked FILE: its folder is the root, and only the files the WSDL
 *     references are looked at, one path segment at a time (the folder may be
 *     ~/Downloads: it is never listed);
 *   - a picked FOLDER: scanned like a Postman v3 folder
 *     (`../archive/entry-source.ts` `folderSource`);
 *   - a .ZIP: read in memory (`../archive/zip.ts`, `strictFileNames`, sizes
 *     checked before reading).
 *
 * The rules are the Postman v3 reader's: symbolic links are never followed
 * (lstat) and are reported; a read must stay inside the root by real path;
 * entry count, folder depth, files read, bytes per file and in total are
 * capped (`SOURCE_LIMITS`, `../archive/limits.ts`).
 */
import fs from 'fs'
import path from 'path'
import { wsdlSourceIssue, type WsdlSourceIssue } from '../../../shared/wsdl-source'
import { readFileHead, type EntrySource } from '../archive/entry-source'
import type { SourceLimits } from '../archive/limits'
import { WsdlSourceError } from './errors'

export type EntryLookup =
  | { kind: 'file'; size: number }
  | { kind: 'missing' }
  | { kind: 'symlink' }
  | { kind: 'notFile' }

export interface WsdlEntries {
  source: 'file' | 'folder' | 'zip'
  /** Name of the picked file, folder or archive. */
  name: string
  /** Every file to scan for WSDLs (folder / zip); null for a single file. */
  files: string[] | null
  lookup(rel: string): EntryLookup
  /** The bytes of a file `lookup` reported. */
  read(rel: string): Buffer
  readHead(rel: string, bytes: number): Buffer
  /** Where the file is on disk (for the Working-directory link); null inside a .zip. */
  absPath(rel: string): string | null
  /** Found while listing (symbolic links not followed). */
  warnings: WsdlSourceIssue[]
}

/** Folders a scan never enters (the Postman v3 reader's list). */
const SKIP_DIRS = new Set(['.git', 'node_modules'])

const parentsOf = (rel: string): string[] => {
  const segments = rel.split('/')
  return segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join('/'))
}

/** A folder on disk or the entries of a .zip: every entry listed up front. */
export function listedEntries(
  src: EntrySource,
  source: 'folder' | 'zip',
  name: string,
  rootAbs: string | null,
  limits: SourceLimits,
): WsdlEntries {
  const map = new Map<string, EntryLookup>()
  const files: string[] = []
  const warnings: WsdlSourceIssue[] = []
  let count = 0
  src.walk((e) => {
    count++
    if (count > limits.maxEntries) {
      throw new WsdlSourceError('WSDL_TOO_MANY_ENTRIES', { limit: String(limits.maxEntries) })
    }
    const parent = e.rel.includes('/') ? e.rel.slice(0, e.rel.lastIndexOf('/')) : ''
    if (parent && map.get(parent)?.kind !== 'notFile') return false // a skipped folder's content
    if (e.kind === 'symlink') {
      map.set(e.rel, { kind: 'symlink' })
      warnings.push(wsdlSourceIssue('WSDL_SYMLINK_SKIPPED', { path: e.rel }))
      return false
    }
    if (e.kind === 'other') {
      map.set(e.rel, { kind: 'notFile' })
      return false
    }
    if (e.kind === 'dir') {
      if (SKIP_DIRS.has(e.rel.slice(e.rel.lastIndexOf('/') + 1))) return false
      if (e.rel.split('/').length > limits.maxDirDepth) {
        throw new WsdlSourceError('WSDL_TOO_DEEP', {
          limit: String(limits.maxDirDepth),
          path: e.rel,
        })
      }
      map.set(e.rel, { kind: 'notFile' })
      return true
    }
    map.set(e.rel, { kind: 'file', size: e.size })
    files.push(e.rel)
    return true
  })
  files.sort((a, b) => a.localeCompare(b))
  return {
    source,
    name,
    files,
    lookup(rel) {
      const hit = map.get(rel)
      if (hit) return hit
      return parentsOf(rel).some((p) => map.get(p)?.kind === 'symlink')
        ? { kind: 'symlink' }
        : { kind: 'missing' }
    },
    read: (rel) => src.read(rel),
    readHead(rel, bytes) {
      return src.readHead ? src.readHead(rel, bytes) : src.read(rel).subarray(0, bytes)
    },
    absPath: (rel) => (rootAbs ? path.join(rootAbs, ...rel.split('/')) : null),
    warnings,
  }
}

/**
 * A folder on disk, NOT listed: a path is looked up only when a WSDL refers
 * to it — each segment `lstat`-ed (a symbolic link anywhere on the way is
 * refused), then the real path checked against the root's.
 */
export function lazyEntries(rootDir: string, name: string, limits: SourceLimits): WsdlEntries {
  const realRoot = fs.realpathSync(rootDir)
  const absOf = (rel: string): string => path.join(rootDir, ...rel.split('/'))
  const insideReal = (rel: string): string => {
    const real = fs.realpathSync(absOf(rel))
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new WsdlSourceError('WSDL_UNREADABLE', {
        name: rel,
        detail: 'it resolves outside the folder',
      })
    }
    return real
  }
  return {
    source: 'file',
    name,
    files: null,
    lookup(rel) {
      const segments = rel.split('/')
      if (!rel || segments.length - 1 > limits.maxDirDepth) return { kind: 'notFile' }
      let cur = rootDir
      for (let i = 0; i < segments.length; i++) {
        cur = path.join(cur, segments[i])
        let st: fs.Stats
        try {
          st = fs.lstatSync(cur)
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code
          return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'notFile' }
        }
        if (st.isSymbolicLink()) return { kind: 'symlink' }
        const last = i === segments.length - 1
        if (!last && !st.isDirectory()) return { kind: 'missing' }
        if (last) {
          if (!st.isFile()) return { kind: 'notFile' }
          try {
            insideReal(rel)
          } catch {
            return { kind: 'symlink' }
          }
          return { kind: 'file', size: st.size }
        }
      }
      return { kind: 'missing' }
    },
    read: (rel) => fs.readFileSync(insideReal(rel)),
    readHead: (rel, bytes) => readFileHead(insideReal(rel), bytes),
    absPath: absOf,
    warnings: [],
  }
}
