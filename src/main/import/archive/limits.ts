/**
 * Limits for one picked folder or .zip — the ONE owner for every reader of a
 * picked source: the Postman v3 folder / zip import (issue #276, as
 * `V3_LIMITS`) and the local WSDL import (issue #339). A source is untrusted
 * input and main has the disk: the caps bound how much is scanned and read
 * before anything is parsed.
 */
import { DOCUMENT_LIMITS } from '../../../shared/bounded-document'

export const SOURCE_LIMITS = {
  /** Files read from a folder (YAML + referenced scripts; WSDL / XML files). */
  maxFiles: 5000,
  /** Directory entries looked at while scanning (files + folders). */
  maxEntries: 20_000,
  /** Bytes of one file. */
  maxFileBytes: 5 * 1024 * 1024,
  /** Bytes read in total. */
  maxTotalBytes: 50 * 1024 * 1024,
  /** Folder nesting below the picked folder. */
  maxDirDepth: 32,
  /** Nesting of one parsed document. */
  maxNodeDepth: DOCUMENT_LIMITS.maxNodeDepth,
  /** Values visited in one document (aliases counted per use). */
  maxNodesPerDocument: DOCUMENT_LIMITS.maxNodesPerDocument,
  // ── A .zip (`./zip.ts`): checked while the archive is read in memory,
  // before any entry reaches a reader. `maxEntries` above caps the entry
  // count of an archive too; the caps above still apply to the files a
  // reader takes from a zipped folder.
  /** Bytes of the .zip file itself. */
  maxArchiveBytes: 100 * 1024 * 1024,
  /** Uncompressed bytes of one entry (a JSON data dump can be large). */
  maxArchiveEntryBytes: 50 * 1024 * 1024,
  /** Uncompressed bytes of all entries together. */
  maxArchiveTotalBytes: 100 * 1024 * 1024,
  /** Uncompressed : compressed ratio of one entry (zip bomb), checked above `ratioCheckFromBytes`. */
  maxCompressionRatio: 100,
  /** Entries smaller than this are not ratio-checked (a small, repetitive file compresses well). */
  ratioCheckFromBytes: 1024 * 1024,
} as const

export type SourceLimits = typeof SOURCE_LIMITS
