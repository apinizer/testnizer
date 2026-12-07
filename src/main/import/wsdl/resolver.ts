/**
 * ONE resolver for a WSDL read from the local file system (issue #339) — the
 * Import modal (`import:wsdl:pick` → `import:wsdl`) and the SOAP editor
 * (`wsdl:parseFile`, `wsdl:parseLink`) both go through it.
 *
 * 1. Documents are typed by content: a WSDL is an XML file whose root is a
 *    WSDL 1.1 `definitions` (a `.txt` counts, a BPMN `definitions` does not).
 *    In a folder or zip, "root" WSDLs are the ones no other WSDL references;
 *    several → the caller chooses.
 * 2. Every `wsdl:import` / `xsd:import` / `xsd:include` / `xsd:redefine`
 *    resolves relative to the file that writes it, inside the source
 *    (`../archive/relative-ref.ts`, the Postman v3 rule). Refused — `..`
 *    escape, absolute path, symbolic link, missing, too large, not a schema —
 *    and remote (an http(s) host other than the standard-schema hosts)
 *    references are never read and never fetched: each becomes a warning.
 * 3. node-soap parses from memory: its documented `overrideImportLocation`
 *    and `httpClient` hooks (`parseWsdlFromFeed`) receive only the documents
 *    validated here. A refused reference is read as an empty document, so
 *    the rest of the WSDL still imports.
 */
import path from 'path'
import {
  wsdlSourceIssue,
  type WsdlSourceCode,
  type WsdlSourceIssue,
} from '../../../shared/wsdl-source'
import {
  EMPTY_WSDL_DOCUMENT,
  isStandardSchemaUrl,
  parseWsdlFromFeed,
  type WsdlFeed,
  type WsdlParseResult,
} from '../../protocols/soap.engine'
import type { SourceLimits } from '../archive/limits'
import { resolveRelativeRef } from '../archive/relative-ref'
import { megabytes, WsdlSourceError } from './errors'
import type { WsdlEntries } from './entries'
import {
  decodeXml,
  kindOf,
  looksLikeXml,
  referencesOf,
  rootElementOf,
  wellFormedProblem,
  type RootElement,
  type WsdlReference,
  type XmlKind,
} from './xml'

interface LoadedDoc {
  rel: string
  text: string
  root: RootElement | null
  kind: XmlKind
  refs?: WsdlReference[]
  /** Memo of `wellFormedProblem`. */
  problem?: string | null
}

type RefDecision =
  | { kind: 'local'; rel: string }
  | { kind: 'standard'; url: string }
  | { kind: 'refused'; code: WsdlSourceCode; params?: Record<string, string> }

/** One WSDL of the source, parsed. */
export interface ResolvedRoot {
  id: string
  /** POSIX path relative to the source root. */
  rel: string
  /** On disk; null inside a .zip. */
  absPath: string | null
  parsed?: WsdlParseResult
  error?: WsdlSourceIssue
  /** Refused / remote / redefined references reachable from this WSDL. */
  issues: WsdlSourceIssue[]
  /** Files read besides the WSDL itself. */
  referencedFiles: number
}

export interface ResolvedWsdlSource {
  source: 'file' | 'folder' | 'zip'
  name: string
  roots: ResolvedRoot[]
  /** Found while scanning the source. */
  warnings: WsdlSourceIssue[]
}

// The documents node-soap reads live under a reserved, never-resolving origin
// (RFC 2606 `.invalid`); a refused reference reads the empty document.
const ORIGIN = 'http://wsdl-source.invalid/'
const REFUSED_URL = 'http://refused.wsdl-source.invalid/empty'
const urlOf = (rel: string): string => ORIGIN + rel.split('/').map(encodeURIComponent).join('/')
function relOfUrl(url: string): string | null {
  if (!url.startsWith(ORIGIN)) return null
  try {
    return url.slice(ORIGIN.length).split('/').map(decodeURIComponent).join('/')
  } catch {
    return null
  }
}

const dirOf = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')

/** Leading bytes read to decide whether a file is XML / what its root is. */
const SNIFF_BYTES = 1024
const SNIFF_ROOT_BYTES = 64 * 1024

class SourceReader {
  private readonly docs = new Map<string, LoadedDoc | RefDecision>()
  private readonly decisions = new Map<string, RefDecision>()
  private filesRead = 0
  private bytesRead = 0

  constructor(
    readonly entries: WsdlEntries,
    private readonly limits: SourceLimits,
  ) {}

  /** One file's text within the caps (read once); a per-file refusal, or a throw for the totals. */
  load(rel: string): LoadedDoc | Extract<RefDecision, { kind: 'refused' }> {
    const cached = this.docs.get(rel)
    if (cached) return cached as LoadedDoc | Extract<RefDecision, { kind: 'refused' }>
    const remember = <T extends LoadedDoc | Extract<RefDecision, { kind: 'refused' }>>(v: T): T => {
      this.docs.set(rel, v)
      return v
    }
    const lk = this.entries.lookup(rel)
    if (lk.kind === 'missing') return remember({ kind: 'refused', code: 'WSDL_REF_MISSING' })
    if (lk.kind === 'symlink') return remember({ kind: 'refused', code: 'WSDL_REF_SYMLINK' })
    if (lk.kind === 'notFile') return remember({ kind: 'refused', code: 'WSDL_REF_NOT_FILE' })
    const tooLarge = {
      kind: 'refused' as const,
      code: 'WSDL_REF_TOO_LARGE' as const,
      params: { limitMb: megabytes(this.limits.maxFileBytes) },
    }
    if (lk.size > this.limits.maxFileBytes) return remember(tooLarge)
    this.filesRead++
    if (this.filesRead > this.limits.maxFiles) {
      throw new WsdlSourceError('WSDL_TOO_MANY_FILES', { limit: String(this.limits.maxFiles) })
    }
    this.bytesRead += lk.size
    if (this.bytesRead > this.limits.maxTotalBytes) {
      throw new WsdlSourceError('WSDL_TOO_MANY_BYTES', {
        limitMb: megabytes(this.limits.maxTotalBytes),
      })
    }
    let buf: Buffer
    try {
      buf = this.entries.read(rel)
    } catch {
      return remember({ kind: 'refused', code: 'WSDL_REF_SYMLINK' })
    }
    if (buf.length > this.limits.maxFileBytes) return remember(tooLarge)
    const text = decodeXml(buf)
    const root = rootElementOf(text)
    return remember({ rel, text, root, kind: kindOf(root) })
  }

  /** Where a reference written in `fromRel` points, decided once. */
  decide(fromRel: string, location: string): RefDecision {
    const key = `${fromRel}\n${location}`
    const memo = this.decisions.get(key)
    if (memo) return memo
    const d = this.decideOnce(fromRel, location.trim())
    this.decisions.set(key, d)
    return d
  }

  private decideOnce(fromRel: string, location: string): RefDecision {
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(location)?.[1]?.toLowerCase()
    if (scheme && !/^[a-zA-Z]:[\\/]/.test(location)) {
      if (scheme === 'file') return { kind: 'refused', code: 'WSDL_REF_ABSOLUTE' }
      if ((scheme === 'http' || scheme === 'https') && isStandardSchemaUrl(location)) {
        return { kind: 'standard', url: location }
      }
      return { kind: 'refused', code: 'WSDL_REF_REMOTE' }
    }
    const resolved = resolveRelativeRef(dirOf(fromRel), location)
    if (!resolved.ok) {
      if (resolved.reason === 'absolute') return { kind: 'refused', code: 'WSDL_REF_ABSOLUTE' }
      if (resolved.reason === 'escape') return { kind: 'refused', code: 'WSDL_REF_ESCAPES' }
      return { kind: 'refused', code: 'WSDL_REF_MISSING' }
    }
    let rel = resolved.rel
    // A location is a URI reference: `my%20types.xsd` names `my types.xsd`.
    if (this.entries.lookup(rel).kind === 'missing' && location.includes('%')) {
      try {
        const decoded = resolveRelativeRef(dirOf(fromRel), decodeURIComponent(location))
        if (decoded.ok && this.entries.lookup(decoded.rel).kind !== 'missing') rel = decoded.rel
        else if (!decoded.ok && decoded.reason === 'escape') {
          return { kind: 'refused', code: 'WSDL_REF_ESCAPES' }
        }
      } catch {
        // Not valid percent-encoding: the literal name stands.
      }
    }
    const doc = this.load(rel)
    if ('code' in doc) return doc
    if (doc.kind === 'notXml') {
      return { kind: 'refused', code: 'WSDL_REF_NOT_XML', params: { detail: 'no XML element' } }
    }
    if (doc.kind !== 'wsdl11' && doc.kind !== 'schema') {
      return {
        kind: 'refused',
        code: 'WSDL_REF_NOT_SCHEMA',
        params: { root: doc.root?.qname ?? '' },
      }
    }
    if (doc.problem === undefined) doc.problem = wellFormedProblem(doc.text)
    if (doc.problem) {
      return { kind: 'refused', code: 'WSDL_REF_NOT_XML', params: { detail: doc.problem } }
    }
    return { kind: 'local', rel }
  }

  refsOf(doc: LoadedDoc): WsdlReference[] {
    if (!doc.refs) doc.refs = referencesOf(doc.text)
    return doc.refs
  }

  loaded(rel: string): LoadedDoc | null {
    const d = this.docs.get(rel)
    return d && 'text' in d ? d : null
  }

  /** The source's WSDLs by content (folder / zip): candidates + what was seen besides. */
  scan(): { wsdl: LoadedDoc[]; wsdl20: LoadedDoc[]; warnings: WsdlSourceIssue[] } {
    const wsdl: LoadedDoc[] = []
    const wsdl20: LoadedDoc[] = []
    const warnings: WsdlSourceIssue[] = []
    for (const rel of this.entries.files ?? []) {
      const lk = this.entries.lookup(rel)
      if (lk.kind !== 'file') continue
      let head: Buffer
      try {
        head = this.entries.readHead(rel, SNIFF_BYTES)
      } catch {
        continue
      }
      if (!looksLikeXml(head)) continue
      if (lk.size > this.limits.maxFileBytes) {
        let kind: XmlKind = 'notXml'
        try {
          kind = kindOf(rootElementOf(decodeXml(this.entries.readHead(rel, SNIFF_ROOT_BYTES))))
        } catch {
          // unreadable: not offered
        }
        if (kind === 'wsdl11') {
          warnings.push(
            wsdlSourceIssue('WSDL_FILE_SKIPPED_TOO_LARGE', {
              path: rel,
              limitMb: megabytes(this.limits.maxFileBytes),
            }),
          )
        }
        continue
      }
      const doc = this.load(rel)
      if ('code' in doc) continue
      if (doc.kind === 'wsdl11') wsdl.push(doc)
      else if (doc.kind === 'wsdl20') wsdl20.push(doc)
    }
    return { wsdl, wsdl20, warnings }
  }

  /** What a root WSDL reaches: the refused / remote / redefined references, and how many files it reads. */
  analyze(rootRel: string): { issues: WsdlSourceIssue[]; referencedFiles: number } {
    const issues: WsdlSourceIssue[] = []
    const seen = new Set<string>()
    const add = (code: WsdlSourceCode, params: Record<string, string>): void => {
      const key = `${code}\n${params.from ?? ''}\n${params.ref ?? ''}`
      if (seen.has(key)) return
      seen.add(key)
      issues.push(wsdlSourceIssue(code, params))
    }
    const visited = new Set([rootRel])
    const queue = [rootRel]
    while (queue.length > 0) {
      const rel = queue.shift() as string
      const doc = this.loaded(rel)
      if (!doc) continue
      for (const ref of this.refsOf(doc)) {
        const d = this.decide(rel, ref.location)
        if (d.kind === 'refused') {
          add(d.code, { ...(d.params ?? {}), from: rel, ref: ref.location })
          continue
        }
        if (ref.element === 'xsd:redefine') {
          add('WSDL_REF_REDEFINE', { from: rel, ref: ref.location })
          continue
        }
        if (d.kind === 'local' && !visited.has(d.rel)) {
          visited.add(d.rel)
          queue.push(d.rel)
        }
      }
    }
    return { issues, referencedFiles: visited.size - 1 }
  }

  /** node-soap's view of the source from `rootRel`; `late` collects what only the parse met. */
  feed(rootRel: string, late: WsdlSourceIssue[]): WsdlFeed {
    return {
      rootUrl: urlOf(rootRel),
      importLocation: (parentUrl, location, resolved) => {
        const parentRel = relOfUrl(parentUrl)
        if (parentRel === null) {
          // A document a standard-schema host served imports something.
          if (isStandardSchemaUrl(resolved)) return resolved
          late.push(wsdlSourceIssue('WSDL_REF_REMOTE', { from: parentUrl, ref: location }))
          return REFUSED_URL
        }
        const d = this.decide(parentRel, location)
        if (d.kind === 'local') return urlOf(d.rel)
        if (d.kind === 'standard') return d.url
        late.push(wsdlSourceIssue(d.code, { ...(d.params ?? {}), from: parentRel, ref: location }))
        return REFUSED_URL
      },
      text: (url) => {
        if (url === REFUSED_URL) return EMPTY_WSDL_DOCUMENT
        const rel = relOfUrl(url)
        return rel === null ? null : (this.loaded(rel)?.text ?? null)
      },
      unreachable: (url) => {
        late.push(wsdlSourceIssue('WSDL_STANDARD_SCHEMA_UNREACHABLE', { ref: url }))
      },
    }
  }
}

/** The root element as the error names it. */
function rootRefusal(name: string, doc: LoadedDoc): WsdlSourceError {
  if (doc.kind === 'notXml') return new WsdlSourceError('WSDL_NOT_XML', { name })
  const root = doc.root as RootElement
  if (doc.kind === 'wsdl20')
    return new WsdlSourceError('WSDL_20_UNSUPPORTED', { name, root: root.qname })
  if (root.local === 'definitions') {
    return new WsdlSourceError('WSDL_ROOT_NAMESPACE', {
      name,
      root: root.qname,
      namespace: root.namespace,
    })
  }
  return new WsdlSourceError('WSDL_ROOT_ELEMENT', { name, root: root.qname })
}

function countOperations(parsed: WsdlParseResult): number {
  return parsed.services.reduce(
    (n, s) => n + s.ports.reduce((m, p) => m + p.operations.length, 0),
    0,
  )
}

export function rootCounts(root: ResolvedRoot): { services: number; operations: number } {
  return root.parsed
    ? { services: root.parsed.services.length, operations: countOperations(root.parsed) }
    : { services: 0, operations: 0 }
}

async function parseRoot(reader: SourceReader, rel: string, id: string): Promise<ResolvedRoot> {
  const { issues, referencedFiles } = reader.analyze(rel)
  const late: WsdlSourceIssue[] = []
  const out: ResolvedRoot = {
    id,
    rel,
    absPath: reader.entries.absPath(rel),
    issues,
    referencedFiles,
  }
  try {
    const parsed = await parseWsdlFromFeed(reader.feed(rel, late))
    if (parsed.services.length === 0) {
      out.error = wsdlSourceIssue('WSDL_NO_SERVICES', { path: rel })
    } else {
      out.parsed = parsed
    }
  } catch (e) {
    out.error = wsdlSourceIssue('WSDL_PARSE_FAILED', {
      path: rel,
      detail: (e as Error).message ?? String(e),
    })
  }
  const known = new Set(issues.map((i) => i.text))
  for (const i of late) {
    if (!known.has(i.text)) {
      known.add(i.text)
      issues.push(i)
    }
  }
  return out
}

/**
 * Resolve a source into its root WSDLs, each parsed. `startRel` is the WSDL
 * of a single-file source (its folder, or the Working directory for a stored
 * link, is the root); a folder / zip is scanned. Throws a
 * {@link WsdlSourceError} when nothing in the source can be imported.
 */
export async function resolveWsdlSource(
  entries: WsdlEntries,
  limits: SourceLimits,
  startRel?: string,
): Promise<ResolvedWsdlSource> {
  const reader = new SourceReader(entries, limits)
  const warnings = [...entries.warnings]
  let rootRels: string[]

  if (startRel !== undefined) {
    const name = path.posix.basename(startRel)
    const doc = reader.load(startRel)
    if ('code' in doc) {
      if (doc.code === 'WSDL_REF_TOO_LARGE') {
        throw new WsdlSourceError('WSDL_FILE_TOO_LARGE', {
          path: name,
          limitMb: megabytes(limits.maxFileBytes),
        })
      }
      if (doc.code === 'WSDL_REF_SYMLINK')
        throw new WsdlSourceError('WSDL_PICKED_SYMLINK', { name })
      if (doc.code === 'WSDL_REF_MISSING') {
        throw new WsdlSourceError('WSDL_UNREADABLE', { name, detail: 'the file does not exist' })
      }
      throw new WsdlSourceError('WSDL_PICKED_NOT_FILE', { name })
    }
    if (doc.kind !== 'wsdl11') throw rootRefusal(name, doc)
    rootRels = [startRel]
  } else {
    const found = reader.scan()
    warnings.push(...found.warnings)
    if (found.wsdl.length === 0) {
      if (found.wsdl20.length > 0) throw rootRefusal(found.wsdl20[0].rel, found.wsdl20[0])
      throw new WsdlSourceError('WSDL_NONE_FOUND', { name: entries.name })
    }
    // A WSDL another WSDL of the source refers to is part of that one.
    const candidates = new Set(found.wsdl.map((d) => d.rel))
    const referenced = new Set<string>()
    for (const doc of found.wsdl) {
      for (const ref of reader.refsOf(doc)) {
        const d = reader.decide(doc.rel, ref.location)
        if (d.kind === 'local' && d.rel !== doc.rel && candidates.has(d.rel)) referenced.add(d.rel)
      }
    }
    rootRels = found.wsdl.map((d) => d.rel).filter((r) => !referenced.has(r))
    // Every WSDL is referenced by another (a cycle): offer them all.
    if (rootRels.length === 0) rootRels = found.wsdl.map((d) => d.rel)
  }

  const roots: ResolvedRoot[] = []
  for (const [i, rel] of rootRels.entries()) roots.push(await parseRoot(reader, rel, `r${i}`))
  const usable = roots.filter((r) => r.parsed)
  if (usable.length === 0) {
    const first = roots[0].error ?? wsdlSourceIssue('WSDL_NO_SERVICES', { path: roots[0].rel })
    throw new WsdlSourceError(first.code, first.params)
  }
  return { source: entries.source, name: entries.name, roots, warnings }
}
