/**
 * A Bruno collection from a picked folder, a .zip of it, or a single export
 * file → one in-memory tree in Bruno's own item model (issue #355). Everything
 * is read and parsed HERE, when the user picks (errors show before the
 * destination step, and better-sqlite3 transactions are synchronous).
 *
 * The format is decided by the CONTENT, never by the Import card:
 *   - a folder (or a zip of one) with `opencollection.yml` at its top →
 *     OpenCollection YAML (`folder.yml`, `*.yml` requests,
 *     `environments/*.yml`); else with `bruno.json` → Bru lang
 *     (`collection.bru`, `folder.bru`, `*.bru`, `environments/*.bru`) — the
 *     order Bruno itself checks. Files in the other format are skipped and
 *     reported (one format per collection);
 *   - a single file: the JSON collection export or the OpenCollection single
 *     file (`src/shared/bruno-import.ts` `classifyBrunoDocument`). A single
 *     `.bru` / request / marker file is refused with a pointer to the folder.
 *
 * Untrusted input, the Postman v3 / WSDL rules (`../archive/`): the folder is
 * listed with lstat (symbolic links reported, never followed), every read
 * stays inside the picked folder by real path, a zip is read in memory with
 * `strictFileNames`, and `SOURCE_LIMITS` caps entries, depth, files read,
 * bytes per file and in total. YAML is parsed by our own bounded CORE-schema
 * reader first; filestore only ever sees the result as JSON (no anchors, no
 * tags). A `.env` file is never opened.
 */
import fs from 'fs'
import path from 'path'
import { importWarning, type ImportWarning } from '../../../shared/import-warnings'
import { classifyBrunoDocument, type BrunoSourceFormat } from '../../../shared/bruno-import'
import { InputDocumentError } from '../../../shared/bounded-document'
import { isZipMagic } from '../../../shared/postman-detect'
import { folderSource, readFileHead, type EntrySource } from '../archive/entry-source'
import { SOURCE_LIMITS, type SourceLimits } from '../archive/limits'
import { checkArchiveSize, readZipEntries, unwrapSingleTopFolder, zipSource } from '../archive/zip'
import { parseYamlSafe } from '../postman/v3/safe-parse'
import { compareByOrder } from '../postman/v3/folder-reader'
import { assertImportableFile, parseJsonFile } from '../safe-input'
import { assertNotFolder } from '../../lib/open-dialog'
import {
  BrunoParseError,
  parseBrunoCollection,
  parseBrunoEnvironment,
  parseBrunoFolder,
  parseBrunoRequest,
  type BrunoFileFormat,
} from './filestore'
import { arr, isRec, listOf, numberOr, rec, str, type Rec } from './shape'

export interface BrunoFolderNode {
  kind: 'folder'
  name: string
  seq: number | undefined
  /** Folder settings (`folder.bru` / `folder.yml`): request defaults + docs; null = none. */
  root: Rec | null
  items: BrunoNode[]
}

export interface BrunoRequestNode {
  kind: 'request'
  /** The parsed item (`type`, `name`, `seq`, `request`, `settings`, …). */
  item: Rec
}

export type BrunoNode = BrunoFolderNode | BrunoRequestNode

export interface BrunoEnvironment {
  name: string
  variables: unknown[]
}

export interface BrunoCollection {
  format: BrunoSourceFormat
  name: string
  /** `bruno.json` / the OpenCollection config (proxy, certificates, presets, scripts, ignore). */
  config: Rec
  /** Collection settings: `{ request: { headers, auth, script, vars, tests }, docs }`; null = none. */
  root: Rec | null
  items: BrunoNode[]
  environments: BrunoEnvironment[]
  /** Report lines found while reading (coded; the importer adds them to its report). */
  notes: ImportWarning[]
}

export const NOT_BRUNO_FOLDER_MESSAGE =
  'This folder is not a Bruno collection: it has no bruno.json or opencollection.yml at its top. Pick the collection folder itself.'
export const NOT_BRUNO_ZIP_MESSAGE =
  'This .zip archive holds no Bruno collection (no bruno.json or opencollection.yml at its top).'
export const NOT_BRUNO_FILE_MESSAGE =
  'This file is not a Bruno collection export. Pick a Bruno collection folder, a .zip of it, or a Bruno JSON / OpenCollection YAML export.'
export const BRUNO_PART_MESSAGE =
  'This is one file of a Bruno collection folder. Use "Import folder…" and pick the collection folder (the one holding bruno.json or opencollection.yml).'

/** Folders a scan never enters (the Postman v3 reader's list). */
const SKIP_DIRS = new Set(['.git', 'node_modules'])

const ext = (rel: string): string => path.posix.extname(rel).toLowerCase()
const base = (rel: string): string => rel.slice(rel.lastIndexOf('/') + 1)
const dirOf = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')
const stem = (rel: string): string => base(rel).replace(/\.[^.]+$/, '')

const isYamlFile = (rel: string): boolean => ext(rel) === '.yml' || ext(rel) === '.yaml'

/**
 * Parse YAML with our own bounded reader; hand filestore plain JSON (YAML ⊃
 * JSON). A file that is not valid YAML is a file that does not parse.
 */
function yamlAsJson(text: string, label: string): string {
  try {
    return JSON.stringify(parseYamlSafe(text, label) ?? {})
  } catch (e) {
    if (e instanceof InputDocumentError) throw new BrunoParseError(e.message)
    throw e
  }
}

interface Entry {
  rel: string
  dir: boolean
  size: number
}

/** One pass over a folder / zip: entries, the checks, the files read. */
class Scan {
  readonly entries = new Map<string, Entry>()
  readonly children = new Map<string, Entry[]>([['', []]])
  readonly notes: ImportWarning[] = []
  private filesRead = 0
  private bytesRead = 0

  constructor(
    private readonly source: EntrySource,
    private readonly limits: SourceLimits,
  ) {
    let count = 0
    source.walk((se) => {
      count++
      if (count > limits.maxEntries) {
        throw new InputDocumentError(
          `The folder holds more than ${limits.maxEntries} files and folders; pick a single Bruno collection folder.`,
        )
      }
      if (se.kind === 'symlink') {
        this.notes.push(importWarning('brunoSymlink', { path: se.rel }))
        return false
      }
      if (se.kind === 'other') return false
      const dir = se.kind === 'dir'
      if (dir) {
        if (SKIP_DIRS.has(base(se.rel))) return false
        if (se.rel.split('/').length > limits.maxDirDepth) {
          throw new InputDocumentError(
            `The folder is nested deeper than ${limits.maxDirDepth} levels (${se.rel}).`,
          )
        }
      }
      const siblings = this.children.get(dirOf(se.rel))
      if (!siblings || this.entries.has(se.rel)) return false
      const e: Entry = { rel: se.rel, dir, size: dir ? 0 : se.size }
      this.entries.set(se.rel, e)
      siblings.push(e)
      if (dir) this.children.set(se.rel, [])
      return true
    })
    for (const list of this.children.values()) list.sort((a, b) => a.rel.localeCompare(b.rel))
  }

  isFile(rel: string): boolean {
    const e = this.entries.get(rel)
    return !!e && !e.dir
  }

  list(relDir: string): Entry[] {
    return this.children.get(relDir) ?? []
  }

  /** One file's text within the caps. Over a cap: the whole pick is refused. */
  readText(rel: string): string {
    const e = this.entries.get(rel)
    if (!e || e.dir) throw new InputDocumentError(`"${rel}" is not a file in the picked folder.`)
    if (e.size > this.limits.maxFileBytes) {
      throw new InputDocumentError(
        `"${rel}" is larger than ${Math.round(this.limits.maxFileBytes / 1024 / 1024)} MB.`,
      )
    }
    this.filesRead++
    if (this.filesRead > this.limits.maxFiles) {
      throw new InputDocumentError(
        `The folder holds more than ${this.limits.maxFiles} Bruno files.`,
      )
    }
    this.bytesRead += e.size
    if (this.bytesRead > this.limits.maxTotalBytes) {
      throw new InputDocumentError(
        `The folder holds more than ${Math.round(this.limits.maxTotalBytes / 1024 / 1024)} MB of Bruno files.`,
      )
    }
    return this.source
      .read(rel)
      .toString('utf8')
      .replace(/^\uFEFF/, '')
  }
}

/** Sort a level the way Bruno lists it: `seq` first (none → last), then the name. */
function sortLevel(nodes: BrunoNode[]): BrunoNode[] {
  const key = (n: BrunoNode): { order: unknown; sortName: string } =>
    n.kind === 'folder'
      ? { order: n.seq, sortName: n.name }
      : { order: numberOr(n.item.seq), sortName: str(n.item.name) }
  return [...nodes].sort((a, b) => compareByOrder(key(a), key(b)))
}

/** Read a collection folder (on disk or zipped). */
export async function readBrunoTree(
  source: EntrySource,
  folderName: string,
  limits: SourceLimits = SOURCE_LIMITS,
  notFoundMessage = NOT_BRUNO_FOLDER_MESSAGE,
): Promise<BrunoCollection> {
  const scan = new Scan(source, limits)
  const ocMarker = ['opencollection.yml', 'opencollection.yaml'].find((f) => scan.isFile(f))
  const format: BrunoFileFormat | null = ocMarker ? 'yml' : scan.isFile('bruno.json') ? 'bru' : null
  if (!format) throw new InputDocumentError(notFoundMessage)

  const notes = scan.notes
  let config: Rec = {}
  let root: Rec | null = null
  if (format === 'yml') {
    const text = scan.readText(ocMarker!)
    const parsed = rec(
      await parseRoot(() => parseBrunoCollection(yamlAsJson(text, ocMarker!), 'yml')),
    )
    config = rec(parsed.brunoConfig)
    root = isRec(parsed.collectionRoot) ? parsed.collectionRoot : null
  } else {
    config = rec(parseJsonFile(scan.readText('bruno.json'), 'bruno.json file'))
    if (scan.isFile('collection.bru')) {
      const text = scan.readText('collection.bru')
      root = rec(await parseRoot(() => parseBrunoCollection(text, 'bru')))
    }
  }

  const ignore = new Set(arr(config.ignore).filter((v): v is string => typeof v === 'string'))
  const notImported: string[] = []
  const otherFormat: string[] = []
  const markers = new Set([
    'bruno.json',
    'collection.bru',
    'opencollection.yml',
    'opencollection.yaml',
  ])
  const ownExt = (rel: string): boolean =>
    format === 'bru' ? ext(rel) === '.bru' : isYamlFile(rel)
  const otherExt = (rel: string): boolean =>
    format === 'bru' ? isYamlFile(rel) : ext(rel) === '.bru'
  const folderFile = format === 'bru' ? 'folder.bru' : 'folder.yml'

  const readFile = (rel: string): string =>
    format === 'yml' ? yamlAsJson(scan.readText(rel), rel) : scan.readText(rel)

  /** A file that is not part of the collection model: reported, never opened. */
  const noteOther = (rel: string): void => {
    if (base(rel) === '.env' || base(rel).startsWith('.env.')) {
      notes.push(importWarning('brunoDotEnv', { path: rel }))
    } else if (otherExt(rel)) {
      otherFormat.push(rel)
    } else if (!base(rel).startsWith('.')) {
      notImported.push(rel)
    }
  }

  /** A file that does not parse is skipped and reported; a limit or I/O error refuses the pick. */
  const unreadable = (rel: string, err: unknown): void => {
    if (!(err instanceof BrunoParseError)) throw err
    notes.push(importWarning('brunoUnreadable', { path: rel, detail: err.message }))
  }

  // ── Environments: `environments/*.<ext>` at the top ──
  const environments: BrunoEnvironment[] = []
  for (const e of scan.list('environments')) {
    if (e.dir) {
      notImported.push(`${e.rel}/`)
      continue
    }
    if (!ownExt(e.rel)) {
      noteOther(e.rel)
      continue
    }
    try {
      const env = rec(await parseBrunoEnvironment(readFile(e.rel), format))
      environments.push({ name: str(env.name) || stem(e.rel), variables: arr(env.variables) })
    } catch (err) {
      unreadable(e.rel, err)
    }
  }

  // ── Folders and requests ──
  const walk = async (relDir: string): Promise<BrunoNode[]> => {
    const nodes: BrunoNode[] = []
    for (const e of scan.list(relDir)) {
      const name = base(e.rel)
      if (ignore.has(name) || ignore.has(e.rel)) continue
      if (e.dir) {
        if (relDir === '' && name === 'environments') continue
        const folder = await readFolder(e.rel)
        if (folder) nodes.push(folder)
        continue
      }
      if (relDir === '' && markers.has(name)) continue
      if (name === folderFile || !ownExt(e.rel)) {
        if (name !== folderFile) noteOther(e.rel)
        continue
      }
      try {
        const item = rec(await parseBrunoRequest(readFile(e.rel), format))
        if (!str(item.name)) item.name = stem(e.rel)
        nodes.push({ kind: 'request', item })
      } catch (err) {
        unreadable(e.rel, err)
      }
    }
    return sortLevel(nodes)
  }

  /**
   * A directory → a folder. One with no folder settings file and nothing
   * Bruno reads below it (`files/`, `lib/` beside the requests) is not a
   * folder of the collection: its files are listed as not imported.
   */
  const readFolder = async (relDir: string): Promise<BrunoFolderNode | null> => {
    const metaFile = `${relDir}/${folderFile}`
    let folderRoot: Rec | null = null
    if (scan.isFile(metaFile)) {
      try {
        folderRoot = rec(await parseBrunoFolder(readFile(metaFile), format))
      } catch (err) {
        unreadable(metaFile, err)
      }
    }
    const meta = rec(folderRoot?.meta)
    const items = await walk(relDir)
    if (!scan.isFile(metaFile) && items.length === 0) return null
    return {
      kind: 'folder',
      name: str(meta.name) || base(relDir),
      seq: numberOr(meta.seq),
      root: folderRoot,
      items,
    }
  }

  const items = await walk('')
  if (otherFormat.length > 0) {
    notes.push(
      importWarning('brunoOtherFormat', {
        format: format === 'bru' ? '.bru' : '.yml',
        marker: format === 'bru' ? 'bruno.json' : ocMarker!,
        files: listOf(otherFormat),
      }),
    )
  }
  if (notImported.length > 0) {
    notes.push(importWarning('brunoNotImported', { files: listOf(notImported) }))
  }
  return {
    format,
    name: str(config.name) || folderName,
    config,
    root,
    items,
    environments,
    notes,
  }
}

/** A collection marker that does not parse refuses the whole pick (nothing to import it into). */
async function parseRoot(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run()
  } catch (e) {
    if (e instanceof BrunoParseError) {
      throw new InputDocumentError(`The collection settings file could not be read: ${e.message}`)
    }
    throw e
  }
}

// ─── Single-file exports ──────────────────────────────────────────────

/** `http` → `http-request` (the export writes the short names, the folder readers the long ones). */
function normalizeType(t: unknown): string {
  const s = str(t)
  return s && !s.endsWith('-request') && ['http', 'graphql', 'grpc', 'ws'].includes(s)
    ? `${s}-request`
    : s
}

/** An entry of a single file's `items` that is neither a request nor a folder. */
const notAnEntry = (where: string, index: number): ImportWarning =>
  importWarning('brunoUnreadable', {
    path: `${where} item ${index + 1}`,
    detail: 'it is not a request or a folder.',
  })

/** Bruno's JSON collection export: items are already in the item model. */
function fromJsonExport(doc: Rec): BrunoCollection {
  const notes: ImportWarning[] = []
  const convert = (list: unknown, where: string): BrunoNode[] => {
    const nodes: BrunoNode[] = []
    for (const [index, raw] of arr(list).entries()) {
      if (!isRec(raw)) {
        notes.push(notAnEntry(where, index))
        continue
      }
      if (raw.type === 'folder') {
        nodes.push({
          kind: 'folder',
          name: str(raw.name) || 'Folder',
          seq: numberOr(raw.seq) ?? numberOr(rec(rec(raw.root).meta).seq),
          root: isRec(raw.root) ? raw.root : null,
          items: convert(raw.items, `"${str(raw.name) || 'Folder'}"`),
        })
      } else {
        nodes.push({ kind: 'request', item: { ...raw, type: normalizeType(raw.type) } })
      }
    }
    return sortLevel(nodes)
  }
  return {
    format: 'json',
    name: str(doc.name) || 'Bruno collection',
    config: rec(doc.brunoConfig),
    root: isRec(doc.root) ? doc.root : null,
    items: convert(doc.items, 'Collection'),
    environments: arr(doc.environments)
      .filter(isRec)
      .map((e) => ({ name: str(e.name) || 'Environment', variables: arr(e.variables) })),
    notes,
  }
}

/** The OpenCollection single file: each part goes through filestore's YAML reader as JSON. */
async function fromOpenCollection(doc: Rec): Promise<BrunoCollection> {
  const notes: ImportWarning[] = []
  const config = rec(doc.config)
  const { items: _items, ...rootDoc } = doc
  const { environments: envs, ...configRest } = config
  const parsedRoot = rec(
    await parseRoot(() =>
      parseBrunoCollection(JSON.stringify({ ...rootDoc, config: configRest }), 'yml'),
    ),
  )
  const label = (raw: Rec): string => str(rec(raw.info).name) || '(unnamed)'
  const convert = async (list: unknown, where: string): Promise<BrunoNode[]> => {
    const nodes: BrunoNode[] = []
    for (const [index, raw] of arr(list).entries()) {
      if (!isRec(raw)) {
        notes.push(notAnEntry(where, index))
        continue
      }
      const info = rec(raw.info)
      if (info.type === 'folder' || Array.isArray(raw.items)) {
        const { items, ...folderDoc } = raw
        let root: Rec | null = null
        try {
          root = rec(await parseBrunoFolder(JSON.stringify(folderDoc), 'yml'))
        } catch (err) {
          if (!(err instanceof BrunoParseError)) throw err
          notes.push(importWarning('brunoUnreadable', { path: label(raw), detail: err.message }))
        }
        nodes.push({
          kind: 'folder',
          name: str(info.name) || 'Folder',
          seq: numberOr(info.seq),
          root,
          items: await convert(items, `"${label(raw)}"`),
        })
        continue
      }
      try {
        nodes.push({
          kind: 'request',
          item: rec(await parseBrunoRequest(JSON.stringify(raw), 'yml')),
        })
      } catch (err) {
        if (!(err instanceof BrunoParseError)) throw err
        notes.push(importWarning('brunoUnreadable', { path: label(raw), detail: err.message }))
      }
    }
    return sortLevel(nodes)
  }
  const environments: BrunoEnvironment[] = []
  for (const raw of arr(envs)) {
    if (!isRec(raw)) continue
    try {
      const env = rec(await parseBrunoEnvironment(JSON.stringify(raw), 'yml'))
      environments.push({
        name: str(env.name) || str(raw.name) || 'Environment',
        variables: arr(env.variables),
      })
    } catch (err) {
      if (!(err instanceof BrunoParseError)) throw err
      notes.push(
        importWarning('brunoUnreadable', {
          path: str(raw.name) || 'environment',
          detail: err.message,
        }),
      )
    }
  }
  const brunoConfig = rec(parsedRoot.brunoConfig)
  return {
    format: 'yaml',
    name: str(brunoConfig.name) || str(rec(doc.info).name) || 'Bruno collection',
    config: brunoConfig,
    root: isRec(parsedRoot.collectionRoot) ? parsedRoot.collectionRoot : null,
    items: await convert(doc.items, 'Collection'),
    environments,
    notes,
  }
}

/** A parsed single file → a collection, or the reason it is not one. */
export async function brunoCollectionFromDocument(doc: unknown): Promise<BrunoCollection> {
  const kind = classifyBrunoDocument(doc)
  if (kind === 'bruno-json') return fromJsonExport(doc as Rec)
  if (kind === 'opencollection') {
    const d = doc as Rec
    // `opencollection.yml` of a folder (no items, not bundled) needs its folder.
    if (!Array.isArray(d.items) && d.bundled !== true)
      throw new InputDocumentError(BRUNO_PART_MESSAGE)
    return fromOpenCollection(d)
  }
  // One request / folder / environment file of a YAML collection.
  if (isRec(doc) && isRec(doc.info) && typeof rec(doc.info).type === 'string') {
    throw new InputDocumentError(BRUNO_PART_MESSAGE)
  }
  throw new InputDocumentError(NOT_BRUNO_FILE_MESSAGE)
}

/** Parse a single file's text: JSON first, then YAML (bounded, CORE schema). */
export async function brunoCollectionFromText(
  text: string,
  fileName: string,
): Promise<BrunoCollection> {
  const stripped = text.replace(/^\uFEFF/, '')
  if (ext(fileName) === '.bru' || /^\s*meta\s*\{/.test(stripped)) {
    throw new InputDocumentError(BRUNO_PART_MESSAGE)
  }
  let doc: unknown
  if (/^\s*[{[]/.test(stripped)) {
    doc = parseJsonFile(stripped, 'Bruno collection export')
  } else {
    try {
      doc = parseYamlSafe(stripped, fileName)
    } catch (err) {
      // Text that is no YAML at all is "not a Bruno file"; a YAML document
      // refused for its size (alias bomb) keeps its own reason.
      if (err instanceof InputDocumentError && !err.message.includes(': not valid YAML (')) {
        throw err
      }
      throw new InputDocumentError(NOT_BRUNO_FILE_MESSAGE)
    }
  }
  if (isRec(doc) && base(fileName) === 'bruno.json' && !Array.isArray(doc.items)) {
    throw new InputDocumentError(BRUNO_PART_MESSAGE)
  }
  return brunoCollectionFromDocument(doc)
}

/**
 * What the user picked → a collection. `kind` is the dialog that was shown:
 * a folder, or a file (a .zip is recognised by its bytes, any name).
 */
export async function readPickedBruno(
  pickedPath: string,
  kind: 'file' | 'folder',
  limits: SourceLimits = SOURCE_LIMITS,
): Promise<{ collection: BrunoCollection; source: 'folder' | 'zip' | 'file' }> {
  const name = path.basename(pickedPath)
  if (kind === 'folder') {
    return {
      collection: await readBrunoTree(folderSource(pickedPath), name, limits),
      source: 'folder',
    }
  }
  assertNotFolder(pickedPath)
  const st = fs.lstatSync(pickedPath)
  if (st.isSymbolicLink() || !st.isFile()) {
    // A file the user picked may be a link to one (`assertImportableFile` follows it).
    assertImportableFile(pickedPath, Number.POSITIVE_INFINITY)
  }
  if (isZipMagic(readFileHead(pickedPath, 4))) {
    checkArchiveSize(fs.statSync(pickedPath).size)
    const files = unwrapSingleTopFolder(await readZipEntries(fs.readFileSync(pickedPath)))
    const folderName = name.replace(/\.zip$/i, '')
    return {
      collection: await readBrunoTree(zipSource(files), folderName, limits, NOT_BRUNO_ZIP_MESSAGE),
      source: 'zip',
    }
  }
  assertImportableFile(pickedPath, limits.maxArchiveEntryBytes)
  return {
    collection: await brunoCollectionFromText(fs.readFileSync(pickedPath, 'utf-8'), name),
    source: 'file',
  }
}
