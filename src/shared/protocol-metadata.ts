/**
 * The protocol metadata of a saved row, for a parsed `request_schema` — the
 * ONE reader every opener (APIs tree, Tests panel, Runner detail, the
 * withheld-credential reload) and the Runner use.
 *
 * Ctrl+S keeps a protocol editor's state in `request_schema.metadata.<protocol>`
 * (`snapshotProtocol`). Two importers wrote a top-level block that no opener
 * read, and their rows still exist; they are read here in the editor's shape
 * and take it on their next save:
 *   - `.proto`: `request_schema.grpc` (`importedGrpcMetadata`);
 *   - WSDL / SoapUI before issue #330: `request_schema.soap` (`legacySoapMetadata`).
 */
import { importedGrpcMetadata, type ImportedGrpcCall } from './grpc-import-meta'
import { legacySoapMetadata } from './soap-meta'

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

export function protocolMetadataOf(schema: {
  metadata?: unknown
  grpc?: unknown
  soap?: unknown
  body?: unknown
}): unknown {
  if (schema.metadata) return schema.metadata
  if (isRecord(schema.grpc)) {
    const content = (schema.body as { content?: unknown } | null | undefined)?.content
    return importedGrpcMetadata(
      schema.grpc as ImportedGrpcCall,
      typeof content === 'string' ? content : '',
    )
  }
  if (isRecord(schema.soap)) return legacySoapMetadata(schema.soap, schema.body)
  return schema.metadata
}
