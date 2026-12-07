/**
 * The little XML reading the local WSDL import needs before node-soap sees a
 * file (issue #339): decode the bytes, name the document element (a file's
 * type is decided by its content, never its extension) and list the
 * references node-soap would follow.
 *
 * References are read where node-soap reads them (`lib/wsdl/elements.js`):
 * an `import` child of `definitions`, and an `import` / `include` child of a
 * `schema` (inside `definitions/types`, or a schema document's root), with a
 * `schemaLocation` or `location` attribute — `schemaLocation` first, as the
 * library does. `redefine` is listed too: node-soap does not read it (not an
 * allowed schema child), and the report says so. Comments are not elements,
 * so a commented-out import is not a reference.
 */
import { XMLParser, XMLValidator } from 'fast-xml-parser'

export const WSDL11_NS = 'http://schemas.xmlsoap.org/wsdl/'
export const WSDL20_NS = 'http://www.w3.org/ns/wsdl'
export const XSD_NS = 'http://www.w3.org/2001/XMLSchema'

export interface RootElement {
  /** As written: `wsdl:definitions`, `project`. */
  qname: string
  local: string
  /** '' when the element has no namespace. */
  namespace: string
}

/** What a document is, by its root element. */
export type XmlKind = 'wsdl11' | 'wsdl20' | 'schema' | 'other' | 'notXml'

export interface WsdlReference {
  element: 'wsdl:import' | 'xsd:import' | 'xsd:include' | 'xsd:redefine'
  /** The `schemaLocation` / `location` value, entities decoded. */
  location: string
}

const UTF8_BOM = [0xef, 0xbb, 0xbf]

function startsWithBytes(buf: Buffer, bytes: number[]): boolean {
  return bytes.every((b, i) => buf[i] === b)
}

function decodeWith(label: string, buf: Buffer): string | null {
  try {
    return new TextDecoder(label).decode(buf)
  } catch {
    return null
  }
}

/**
 * Bytes → text: a BOM (UTF-8 / UTF-16), UTF-16 without one (`<` + NUL), the
 * encoding the XML declaration names, else UTF-8. The BOM and any blank
 * before the first `<` are dropped (an XML declaration must come first).
 */
export function decodeXml(buf: Buffer): string {
  let text: string
  if (startsWithBytes(buf, UTF8_BOM)) text = buf.subarray(3).toString('utf8')
  else if (startsWithBytes(buf, [0xff, 0xfe])) text = buf.subarray(2).toString('utf16le')
  else if (startsWithBytes(buf, [0xfe, 0xff]))
    text = decodeWith('utf-16be', buf.subarray(2)) ?? buf.toString('utf8')
  else if (buf[0] === 0x3c && buf[1] === 0x00) text = buf.toString('utf16le')
  else if (buf[0] === 0x00 && buf[1] === 0x3c) text = decodeWith('utf-16be', buf) ?? ''
  else {
    const declared = /^\s*<\?xml[^>]*?\bencoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(
      buf.subarray(0, 200).toString('latin1'),
    )?.[1]
    const label = declared?.toLowerCase()
    text =
      label && label !== 'utf-8' && label !== 'utf8'
        ? (decodeWith(label, buf) ?? buf.toString('utf8'))
        : buf.toString('utf8')
  }
  return text.replace(/^\uFEFF/, '').replace(/^\s+/, '')
}

/** Do these leading bytes look like the start of an XML document? */
export function looksLikeXml(head: Buffer): boolean {
  return decodeXml(head).startsWith('<')
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** The five predefined entities and character references (a DOCTYPE's own entities are not expanded). */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, e: string) => {
    if (e[0] !== '#') return ENTITIES[e] ?? m
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
    try {
      return String.fromCodePoint(code)
    } catch {
      return m
    }
  })
}

const NAME = '[A-Za-z_][\\w.\\-]*'
const START_TAG = new RegExp(
  `<(${NAME}(?::${NAME})?)((?:\\s+[^\\s=/>]+\\s*=\\s*(?:"[^"]*"|'[^']*'))*)\\s*/?>`,
  'y',
)
const ATTRIBUTE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
const DOCTYPE = /<!DOCTYPE[^[>]*(?:\[[\s\S]*?\])?\s*>/y

/**
 * The document element (prolog — declaration, processing instructions,
 * comments, DOCTYPE — skipped), with its namespace from the `xmlns`
 * attributes on it. Null when the text has no element at its start: not XML.
 */
export function rootElementOf(text: string): RootElement | null {
  let i = 0
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2)
      if (end < 0) return null
      i = end + 2
    } else if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4)
      if (end < 0) return null
      i = end + 3
    } else if (text.startsWith('<!DOCTYPE', i)) {
      DOCTYPE.lastIndex = i
      if (!DOCTYPE.test(text)) return null
      i = DOCTYPE.lastIndex
    } else break
  }
  START_TAG.lastIndex = i
  const m = START_TAG.exec(text)
  if (!m) return null
  const qname = m[1]
  const colon = qname.indexOf(':')
  const prefix = colon < 0 ? '' : qname.slice(0, colon)
  const local = colon < 0 ? qname : qname.slice(colon + 1)
  const wanted = prefix ? `xmlns:${prefix}` : 'xmlns'
  let namespace = ''
  for (const a of m[2].matchAll(ATTRIBUTE)) {
    if (a[1] === wanted) namespace = decodeEntities(a[2] ?? a[3] ?? '')
  }
  return { qname, local, namespace }
}

export function kindOf(root: RootElement | null): XmlKind {
  if (!root) return 'notXml'
  if (root.local === 'definitions' && root.namespace === WSDL11_NS) return 'wsdl11'
  if (root.local === 'description' && root.namespace === WSDL20_NS) return 'wsdl20'
  if (root.local === 'schema' && root.namespace === XSD_NS) return 'schema'
  return 'other'
}

/** Null when the text is well-formed XML, else the validator's message. */
export function wellFormedProblem(text: string): string | null {
  let r: true | { err: { msg: string; line: number; col: number } }
  try {
    r = XMLValidator.validate(text) as true | { err: { msg: string; line: number; col: number } }
  } catch (e) {
    return (e as Error).message
  }
  return r === true ? null : `line ${r.err.line}, column ${r.err.col}: ${r.err.msg}`
}

// fast-xml-parser, order-preserving: `[{ "ns:tag": [children], ":@": { "@_attr": v } }]`.
type OrderedNode = Record<string, unknown>

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: false,
  // A DOCTYPE's entities are never expanded; the five predefined ones are
  // decoded by hand where a value is used.
  processEntities: false,
  parseTagValue: false,
  parseAttributeValue: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  preserveOrder: true,
})

const localOf = (qname: string): string => qname.slice(qname.indexOf(':') + 1)

function tagOf(node: OrderedNode): string | null {
  for (const key of Object.keys(node)) if (key !== ':@' && !key.startsWith('#')) return key
  return null
}

function childrenOf(node: OrderedNode): OrderedNode[] {
  const tag = tagOf(node)
  const kids = tag ? node[tag] : undefined
  return Array.isArray(kids)
    ? kids.filter((k): k is OrderedNode => !!k && typeof k === 'object')
    : []
}

function attr(node: OrderedNode, name: string): string | undefined {
  const attrs = node[':@']
  if (!attrs || typeof attrs !== 'object') return undefined
  const v = (attrs as Record<string, unknown>)[`@_${name}`]
  return typeof v === 'string' ? v : undefined
}

function schemaReferences(schema: OrderedNode, out: WsdlReference[]): void {
  for (const child of childrenOf(schema)) {
    const local = localOf(tagOf(child) ?? '')
    if (local !== 'import' && local !== 'include' && local !== 'redefine') continue
    const location = attr(child, 'schemaLocation') || attr(child, 'location')
    if (location) out.push({ element: `xsd:${local}`, location: decodeEntities(location) })
  }
}

/**
 * The references a WSDL or schema document makes, in document order. A text
 * the parser cannot read gives none (node-soap reports the parse error).
 */
export function referencesOf(text: string): WsdlReference[] {
  let doc: unknown
  try {
    doc = parser.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(doc)) return []
  const root = doc.find(
    (n): n is OrderedNode => !!n && typeof n === 'object' && tagOf(n as OrderedNode) !== null,
  )
  if (!root) return []
  const out: WsdlReference[] = []
  const rootLocal = localOf(tagOf(root) ?? '')
  if (rootLocal === 'schema') {
    schemaReferences(root, out)
  } else if (rootLocal === 'definitions') {
    for (const child of childrenOf(root)) {
      const local = localOf(tagOf(child) ?? '')
      if (local === 'import') {
        const location = attr(child, 'schemaLocation') || attr(child, 'location')
        if (location) out.push({ element: 'wsdl:import', location: decodeEntities(location) })
      } else if (local === 'types') {
        for (const schema of childrenOf(child)) {
          if (localOf(tagOf(schema) ?? '') === 'schema') schemaReferences(schema, out)
        }
      }
    }
  }
  return out
}
