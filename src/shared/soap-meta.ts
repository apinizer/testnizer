/**
 * The `metadata.soap` block of a saved SOAP row — ONE writer (issue #330).
 *
 * The SOAP editor restores a row from `request_schema.metadata.soap`
 * (`save-active-request.restoreProtocolFromMetadata`) and Ctrl+S writes it
 * back (`snapshotProtocol`). The WSDL and SoapUI importers wrote another block
 * in another place — a top-level `request_schema.soap` with
 * `serviceName/portName/operationName` and no `mode` — that no opener read:
 * the APIs tree opened those rows in the HTTP editor, a Ctrl+S there dropped
 * the block, and the next open landed on the Manual form with its sample
 * "Echo" operation. The editor and both importers now write through
 * `soapRowMeta`; rows written before (1.6.0) are read through
 * `legacySoapMetadata` (`protocolMetadataOf`) and take this shape on their
 * next save.
 */
import type { SoapVersion } from './soap-transport'
import { isWsdlLinkNote, type WsdlLinkNote } from './wsdl-source'

/** The fields of a WSDL operation a saved row keeps. */
export interface SoapOperationLike {
  name: string
  soapAction?: string
  /** Namespace of the operation's request element (the WSDL's target namespace). */
  namespace?: string
  inputSchema?: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  exampleRequest?: string
  exampleResponse?: string
}

export interface SoapRowMetaInput {
  mode: 'wsdl' | 'manual'
  wsdlUrl: string
  /**
   * A WSDL loaded from the local file system (issue #339): its path relative
   * to the project's Working directory, POSIX separators — never absolute,
   * so the link works on a teammate's machine with the same layout. The
   * editor reloads it through `wsdl:parseLink`.
   */
  wsdlFile?: string | null
  /** Why a WSDL loaded from a file has no `wsdlFile` (no / outside the Working directory, a .zip). */
  wsdlFileNote?: WsdlLinkNote | null
  selectedService: string | null
  selectedPort: string | null
  selectedOperation: string | null
  /**
   * The selected WSDL operation. WSDL mode stores its action (the Runner has
   * no WSDL to look it up in) and its schema + examples (the reopened editor
   * rebuilds the operation from them: Form fields, re-selecting it).
   */
  operation?: SoapOperationLike | null
  /** The WSDL document's SOAP version. */
  soapVersion?: SoapVersion
  bodyMode: 'form' | 'raw'
  endpointUrl: string
  rawXml: string
  manualSoapAction: string
  manualSoapVersion: SoapVersion
  manualOperationName: string
  manualOperationNamespace: string
  /** Already stripped of its write-only secrets by the caller. */
  wsSecurity?: unknown
}

/** The Manual form's sample operation — what a SOAP tab starts with. */
export const SOAP_MANUAL_SAMPLE = {
  operationName: 'Echo',
  operationNamespace: 'http://example.com/echo',
} as const

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/** The `metadata.soap` block for a SOAP row. */
export function soapRowMeta(input: SoapRowMetaInput): Record<string, unknown> {
  const op = input.mode === 'wsdl' ? input.operation : null
  const wsdlFile = typeof input.wsdlFile === 'string' && input.wsdlFile ? input.wsdlFile : null
  return {
    wsdlUrl: input.wsdlUrl,
    ...(wsdlFile ? { wsdlFile } : {}),
    ...(!wsdlFile && isWsdlLinkNote(input.wsdlFileNote)
      ? { wsdlFileNote: input.wsdlFileNote }
      : {}),
    selectedService: input.selectedService,
    selectedPort: input.selectedPort,
    selectedOperation: input.selectedOperation,
    bodyMode: input.bodyMode,
    // WSDL-mode transport (Send ≡ Run parity): the document's version and the
    // operation's action — `soapTransportFromMeta` / `soapTransportForRow` read
    // exactly these.
    soapVersion: input.soapVersion,
    soapAction: op?.soapAction,
    ...(op
      ? {
          inputSchema: op.inputSchema,
          outputSchema: op.outputSchema,
          exampleRequest: op.exampleRequest,
          exampleResponse: op.exampleResponse,
        }
      : {}),
    // The editor mode and the Manual form (issue #124).
    mode: input.mode,
    endpointUrl: input.endpointUrl,
    rawXml: input.rawXml,
    manualSoapAction: input.manualSoapAction,
    manualSoapVersion: input.manualSoapVersion,
    manualOperationName: input.manualOperationName,
    manualOperationNamespace: input.manualOperationNamespace,
    ...(input.wsSecurity !== undefined ? { wsSecurity: input.wsSecurity } : {}),
  }
}

/**
 * An imported WSDL operation as a saved row's block: WSDL mode, the
 * operation selected. The Manual form starts from the same operation, so
 * switching to Manual and "Generate Envelope" build its envelope, not the
 * sample "Echo" one. A block with no operation name (only an old, damaged
 * row) is a Manual request: there is nothing to select.
 */
export function importedSoapRowMeta(input: {
  wsdlUrl: string
  /** Local file imports (issue #339): the Working-directory link, or why there is none. */
  wsdlFile?: string | null
  wsdlFileNote?: WsdlLinkNote | null
  serviceName: string
  portName: string | null
  operation: SoapOperationLike
  soapVersion: SoapVersion
  endpointUrl: string
  rawXml: string
}): Record<string, unknown> {
  const { operation } = input
  const wsdl = operation.name !== ''
  return soapRowMeta({
    mode: wsdl ? 'wsdl' : 'manual',
    wsdlUrl: input.wsdlUrl,
    wsdlFile: input.wsdlFile,
    wsdlFileNote: input.wsdlFileNote,
    selectedService: wsdl ? input.serviceName : null,
    selectedPort: wsdl ? input.portName : null,
    selectedOperation: wsdl ? operation.name : null,
    operation,
    soapVersion: input.soapVersion,
    bodyMode: 'raw',
    endpointUrl: input.endpointUrl,
    rawXml: input.rawXml,
    manualSoapAction: operation.soapAction ?? '',
    manualSoapVersion: input.soapVersion,
    manualOperationName: operation.name || SOAP_MANUAL_SAMPLE.operationName,
    manualOperationNamespace:
      soapOperationNamespace(operation) || SOAP_MANUAL_SAMPLE.operationNamespace,
  })
}

/**
 * The namespace of an operation's request element: what the parser found;
 * for rows imported before it reported one (and SoapUI calls, which have no
 * WSDL here), the input descriptor's `targetNamespace` (node-soap
 * `describe()`), else the namespace of the element in the example envelope's
 * Body.
 */
export function soapOperationNamespace(op: {
  namespace?: unknown
  inputSchema?: unknown
  exampleRequest?: unknown
}): string {
  if (typeof op.namespace === 'string' && op.namespace) return op.namespace
  const tns = isRecord(op.inputSchema) ? op.inputSchema.targetNamespace : undefined
  if (typeof tns === 'string' && tns) return tns
  return typeof op.exampleRequest === 'string' ? bodyElementNamespace(op.exampleRequest) : ''
}

/**
 * Markup in document order: comments, CDATA, processing instructions and
 * declarations (group 2 empty — skipped), end tags (group 1 `/`), start tags
 * (name, attributes, group 4 `/` when self-closing).
 */
const XML_TOKEN =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[?!][\s\S]*?>|<(\/?)([\w.-]+(?::[\w.-]+)?)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g
const XML_ATTR = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

/** The `xmlns` / `xmlns:p` declarations of one start tag (`''` = the default namespace). */
function namespaceDeclarations(attrs: string): Map<string, string> {
  const decls = new Map<string, string>()
  for (const [, name, dq, sq] of attrs.matchAll(XML_ATTR)) {
    if (name === 'xmlns') decls.set('', dq ?? sq ?? '')
    else if (name.startsWith('xmlns:')) decls.set(name.slice(6), dq ?? sq ?? '')
  }
  return decls
}

/**
 * The namespace of the first element inside an envelope's Body, '' when it
 * has none. XML namespace scope (review of issue #330): its prefix — or the
 * default namespace when it has none — resolves to the nearest declaration on
 * the element or an ancestor (`<s:Envelope xmlns="urn:calc"><s:Body><Add/>`),
 * not to the first `xmlns:p` anywhere in the text.
 */
function bodyElementNamespace(xml: string): string {
  const scopes: Array<Map<string, string>> = []
  let inBody = false
  for (const [, close, qname, attrs = '', selfClosing] of xml.matchAll(XML_TOKEN)) {
    if (!qname) continue
    if (close) {
      // An end tag right after the Body opened: the Body is empty.
      if (inBody) return ''
      scopes.pop()
      continue
    }
    const decls = namespaceDeclarations(attrs)
    const colon = qname.indexOf(':')
    if (inBody) {
      const prefix = colon < 0 ? '' : qname.slice(0, colon)
      for (const scope of [decls, ...[...scopes].reverse()]) {
        const ns = scope.get(prefix)
        if (ns !== undefined) return ns
      }
      return ''
    }
    if (selfClosing) continue
    scopes.push(decls)
    if (qname.slice(colon + 1) === 'Body') inBody = true
  }
  return ''
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const version = (v: unknown): SoapVersion => (v === 'soap12' ? 'soap12' : 'soap11')

/**
 * A row imported before issue #330 — `request_schema.soap` at the top level
 * (WSDL: `serviceName/portName/operationName` + the operation's schema and
 * examples; SoapUI: no port, the envelope as `rawXml`) — as the
 * `{ soap }` metadata the editor and the Runner read.
 */
export function legacySoapMetadata(
  block: Record<string, unknown>,
  body: unknown,
): { soap: Record<string, unknown> } {
  const operationName = text(block.operationName)
  const rawXml =
    text((body as { content?: unknown } | null | undefined)?.content) ||
    text(block.rawXml) ||
    text(block.exampleRequest)
  const operation: SoapOperationLike = {
    name: operationName,
    soapAction: text(block.soapAction),
    ...(isRecord(block.inputSchema) ? { inputSchema: block.inputSchema } : {}),
    ...(isRecord(block.outputSchema) ? { outputSchema: block.outputSchema } : {}),
    exampleRequest: text(block.exampleRequest) || rawXml,
    exampleResponse: text(block.exampleResponse),
  }
  return {
    soap: importedSoapRowMeta({
      wsdlUrl: text(block.wsdlUrl),
      serviceName: text(block.serviceName),
      portName: text(block.portName) || null,
      operation,
      soapVersion: version(block.soapVersion),
      endpointUrl: text(block.endpointUrl),
      rawXml,
    }),
  }
}
