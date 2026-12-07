/**
 * A WSDL from the local file system (issue #339): what the IPC handlers call.
 *
 *  - `readPickedWsdl(path, kind)`: a file the user picked (a WSDL — any
 *    extension — or a .zip, by its bytes) or a folder;
 *  - `readLinkedWsdl(projectId, link)`: the SOAP editor's stored link,
 *    resolved in the project's CURRENT Working directory (the folder is the
 *    root its references may reach);
 *  - a pick is held behind a one-time handle (`../archive/handle-store.ts`):
 *    the renderer gets the handle and a summary, never a path or the bytes;
 *  - `wsdlLinkOf`: the link an imported request stores — relative to the
 *    Working directory (`../../lib/working-directory.ts`), or null + why not.
 */
import fs from 'fs'
import path from 'path'
import {
  type WsdlLinkNote,
  type WsdlRootDetail,
  type WsdlSourceCode,
  type WsdlSourcePick,
} from '../../../shared/wsdl-source'
import { assertNotFolder } from '../../lib/open-dialog'
import { resolveWorkingDirectoryLink, workingDirectoryLink } from '../../lib/working-directory'
import { isZipMagic } from '../../../shared/postman-detect'
import { InputDocumentError } from '../../../shared/bounded-document'
import { createHandleStore } from '../archive/handle-store'
import { folderSource, readFileHead } from '../archive/entry-source'
import { SOURCE_LIMITS, type SourceLimits } from '../archive/limits'
import {
  checkArchiveSize,
  readZipEntries,
  unwrapSingleTopFolder,
  ZipArchiveError,
  zipSource,
  type ZipFailureKind,
} from '../archive/zip'
import { WsdlSourceError } from './errors'
import { lazyEntries, listedEntries } from './entries'
import {
  resolveWsdlSource,
  rootCounts,
  type ResolvedRoot,
  type ResolvedWsdlSource,
} from './resolver'

export { WsdlSourceError, wsdlFailure } from './errors'
export type { ResolvedRoot, ResolvedWsdlSource } from './resolver'

/**
 * The "Pick WSDL file" dialog's filters — this card and the SOAP editor's
 * "load WSDL from file" only (the shared "API Specs" list stays for the
 * other cards). WSDL files first, so it is the default; All Files second, so
 * a WSDL saved under any other extension can still be picked.
 */
export const WSDL_FILE_FILTERS = [
  { name: 'WSDL files', extensions: ['wsdl', 'xml', 'txt', 'zip'] },
  { name: 'All Files', extensions: ['*'] },
]

/** The .zip reader's refusal → the code the UI words. */
const ZIP_FAILURE_CODE: Readonly<Record<ZipFailureKind, WsdlSourceCode>> = {
  archiveTooLarge: 'WSDL_ZIP_TOO_LARGE',
  notZip: 'WSDL_ZIP_NOT_ZIP',
  damaged: 'WSDL_ZIP_DAMAGED',
  unreadable: 'WSDL_ZIP_UNREADABLE',
  tooManyEntries: 'WSDL_ZIP_TOO_MANY_ENTRIES',
  tooManyBytes: 'WSDL_ZIP_TOO_MANY_BYTES',
  entryNul: 'WSDL_ZIP_ENTRY_NUL',
  entryBackslash: 'WSDL_ZIP_ENTRY_BACKSLASH',
  entryAbsolute: 'WSDL_ZIP_ENTRY_ABSOLUTE',
  entryEscapes: 'WSDL_ZIP_ENTRY_ESCAPES',
  entryEmptySegment: 'WSDL_ZIP_ENTRY_EMPTY_SEGMENT',
  entryDuplicate: 'WSDL_ZIP_ENTRY_DUPLICATE',
  entrySymlink: 'WSDL_ZIP_ENTRY_SYMLINK',
  entryEncrypted: 'WSDL_ZIP_ENTRY_ENCRYPTED',
  entryTooLarge: 'WSDL_ZIP_ENTRY_TOO_LARGE',
  entryBomb: 'WSDL_ZIP_ENTRY_BOMB',
  entryInflates: 'WSDL_ZIP_ENTRY_INFLATES',
  compression: 'WSDL_ZIP_COMPRESSION',
  sizeMismatch: 'WSDL_ZIP_SIZE_MISMATCH',
}

/** A picked file (a WSDL or a .zip) or folder → its root WSDLs, parsed. */
export async function readPickedWsdl(
  pickedPath: string,
  kind: 'file' | 'folder',
  limits: SourceLimits = SOURCE_LIMITS,
): Promise<ResolvedWsdlSource> {
  const name = path.basename(pickedPath)
  let st: fs.Stats
  try {
    st = fs.lstatSync(pickedPath)
  } catch (e) {
    throw new WsdlSourceError('WSDL_UNREADABLE', { name, detail: (e as Error).message })
  }
  if (st.isSymbolicLink()) throw new WsdlSourceError('WSDL_PICKED_SYMLINK', { name })

  if (kind === 'folder') {
    if (!st.isDirectory()) throw new WsdlSourceError('WSDL_PICKED_NOT_FILE', { name })
    return resolveWsdlSource(
      listedEntries(folderSource(pickedPath), 'folder', name, pickedPath, limits),
      limits,
    )
  }

  try {
    assertNotFolder(pickedPath)
  } catch {
    throw new WsdlSourceError('WSDL_PICKED_FOLDER', { name })
  }
  // Before anything opens it: opening a FIFO blocks until a writer comes.
  if (!st.isFile()) throw new WsdlSourceError('WSDL_PICKED_NOT_FILE', { name })

  if (isZipMagic(readFileHead(pickedPath, 4))) {
    let files: Awaited<ReturnType<typeof readZipEntries>>
    try {
      checkArchiveSize(st.size)
      files = unwrapSingleTopFolder(await readZipEntries(fs.readFileSync(pickedPath)))
    } catch (e) {
      // One code per refusal, worded in the UI language (review of issue #339).
      if (e instanceof ZipArchiveError) {
        throw new WsdlSourceError(ZIP_FAILURE_CODE[e.kind], e.params)
      }
      if (e instanceof InputDocumentError) {
        throw new WsdlSourceError('WSDL_ZIP_UNREADABLE', { detail: e.message })
      }
      throw e
    }
    return resolveWsdlSource(listedEntries(zipSource(files), 'zip', name, null, limits), limits)
  }

  return resolveWsdlSource(lazyEntries(path.dirname(pickedPath), name, limits), limits, name)
}

/**
 * The SOAP editor's stored link (`metadata.soap.wsdlFile`) → the WSDL it
 * names in the project's current Working directory, parsed. The Working
 * directory is the root: references may reach anywhere inside it, never out.
 */
export async function readLinkedWsdl(
  projectId: string,
  link: unknown,
  limits: SourceLimits = SOURCE_LIMITS,
): Promise<ResolvedWsdlSource & { link: string }> {
  const shown = typeof link === 'string' ? link : ''
  const target = await resolveWorkingDirectoryLink(projectId, link)
  if (!target.ok) {
    if (target.reason === 'noWorkingDirectory') {
      throw new WsdlSourceError('WSDL_LINK_NO_WORKING_DIRECTORY', { link: shown })
    }
    if (target.reason === 'invalidWorkingDirectory') {
      throw new WsdlSourceError('WSDL_LINK_INVALID_WORKING_DIRECTORY', { dir: target.dir ?? '' })
    }
    if (target.reason === 'outsideWorkingDirectory') {
      throw new WsdlSourceError('WSDL_LINK_OUTSIDE', { link: shown, dir: target.dir ?? '' })
    }
    throw new WsdlSourceError('WSDL_LINK_INVALID', { link: shown })
  }
  const rel = path.relative(target.dir, target.path).split(path.sep).join('/')
  const entries = lazyEntries(target.dir, path.basename(target.path), limits)
  const lk = entries.lookup(rel)
  if (lk.kind === 'missing') {
    throw new WsdlSourceError('WSDL_LINK_MISSING', { link: shown, dir: target.dir })
  }
  if (lk.kind !== 'file') throw new WsdlSourceError('WSDL_LINK_INVALID', { link: shown })
  return { ...(await resolveWsdlSource(entries, limits, rel)), link: shown }
}

// ─── One-time handles ──────────────────────────────────────────────────

const picks = createHandleStore<ResolvedWsdlSource>()

export function rememberWsdlSource(source: ResolvedWsdlSource): string {
  return picks.remember(source)
}

/** The pick, left in place (`import:wsdl:inspect`); null when unknown / expired. */
export function peekWsdlSource(handle: unknown): ResolvedWsdlSource | null {
  return picks.peek(handle)
}

/** The pick for a handle, or the coded "pick again". */
export function requireWsdlSource(source: ResolvedWsdlSource | null): ResolvedWsdlSource {
  if (!source) throw new WsdlSourceError('WSDL_PICK_EXPIRED')
  return source
}

/**
 * The chosen root of a pick, for an import (`import:wsdl`, `wsdl:parseFile`):
 * the handle is consumed once the root is known to be importable — a
 * missing or wrong `rootId` leaves it for the next try.
 */
export function takeWsdlRoot(
  handle: unknown,
  rootId: unknown,
): { source: ResolvedWsdlSource; root: ResolvedRoot } {
  const source = requireWsdlSource(picks.peek(handle))
  const root = chooseWsdlRoot(source, rootId)
  picks.take(handle)
  return { source, root }
}

/** The chosen root WSDL; the only one when none is named. Throws when it cannot be imported. */
export function chooseWsdlRoot(source: ResolvedWsdlSource, rootId: unknown): ResolvedRoot {
  let root: ResolvedRoot | undefined
  if (typeof rootId === 'string' && rootId) root = source.roots.find((r) => r.id === rootId)
  else if (source.roots.length === 1) root = source.roots[0]
  else throw new WsdlSourceError('WSDL_ROOT_REQUIRED')
  if (!root) throw new WsdlSourceError('WSDL_UNKNOWN_ROOT')
  if (root.error) throw new WsdlSourceError(root.error.code, root.error.params)
  return root
}

export function wsdlSourcePick(handle: string, source: ResolvedWsdlSource): WsdlSourcePick {
  return {
    handle,
    source: source.source,
    name: source.name,
    roots: source.roots.map((r) => ({
      id: r.id,
      path: r.rel,
      ...rootCounts(r),
      ...(r.error ? { error: r.error } : {}),
    })),
    warnings: source.warnings,
  }
}

/** The link the imported requests store: relative to the Working directory, or null + why not. */
export async function wsdlLinkOf(
  source: ResolvedWsdlSource,
  root: ResolvedRoot,
  projectId: string | null | undefined,
): Promise<{ link: string | null; linkNote?: WsdlLinkNote }> {
  if (source.source === 'zip' || !root.absPath) return { link: null, linkNote: 'zipSource' }
  const r = await workingDirectoryLink(projectId, root.absPath)
  return r.link !== null ? { link: r.link } : { link: null, linkNote: r.note }
}

export async function wsdlRootDetail(
  source: ResolvedWsdlSource,
  root: ResolvedRoot,
  projectId: string | null | undefined,
): Promise<WsdlRootDetail> {
  const parsed = root.parsed
  if (!parsed) {
    throw root.error
      ? new WsdlSourceError(root.error.code, root.error.params)
      : new WsdlSourceError('WSDL_NO_SERVICES', { path: root.rel })
  }
  return {
    rootId: root.id,
    path: root.rel,
    soapVersion: parsed.soapVersion,
    services: parsed.services.map((s) => ({
      name: s.name,
      ports: s.ports.map((p) => ({
        name: p.name,
        endpointUrl: p.endpointUrl,
        operations: p.operations.map((o) => o.name),
      })),
    })),
    referencedFiles: root.referencedFiles,
    warnings: [...source.warnings, ...root.issues],
    ...(await wsdlLinkOf(source, root, projectId)),
  }
}
