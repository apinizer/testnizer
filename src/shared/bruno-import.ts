/**
 * Bruno import (issue #355) — what the renderer and main share: the summary of
 * a pick and the ONE classifier for a single Bruno file.
 *
 * Bruno keeps a collection as a folder (Bru lang: `bruno.json` + `*.bru`;
 * OpenCollection YAML: `opencollection.yml` + `*.yml`). It also writes two
 * single-file forms, verified against Bruno's own source
 * (usebruno/bruno, packages/bruno-app/src/utils):
 *   - the JSON collection export (`collections/export.js`, read back by
 *     `importers/bruno-collection.js`): `{ version: "1", name, items[],
 *     environments[], root, brunoConfig, exportedAt, exportedUsing }`, item
 *     types written as `http` / `graphql` / `grpc` / `ws`;
 *   - the OpenCollection single file (Share → "Single File (YAML)",
 *     `exporters/opencollection.js`): `{ opencollection: "1.0.0", info,
 *     config, items[], request, docs, bundled: true }`.
 * Bruno's own "is this a Bruno collection" test (`isBrunoCollection`) is:
 * `version` a non-empty string, `name` a non-empty string, `items` an array.
 *
 * Pure TS: no node / electron / DOM imports — compiled into both bundles.
 */

export type BrunoSingleFileKind = 'bruno-json' | 'opencollection'

/** Where a picked Bruno collection came from and in which format it was written. */
export type BrunoSourceFormat = 'bru' | 'yml' | 'json' | 'yaml'

/** What the Import modal shows about a pick (main holds the content behind `handle`). */
export interface BrunoPick {
  handle: string
  /** The picked file, folder or archive name. */
  name: string
  source: 'folder' | 'zip' | 'file'
  format: BrunoSourceFormat
  collectionName: string
  requestCount: number
  folderCount: number
  environmentCount: number
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim() !== ''

/**
 * A parsed JSON / YAML document → which single-file Bruno form it is, or null.
 * A Postman v1 dump (`version: 1`, a number) and a Testnizer export
 * (`version: "testnizer-…"`, a `kind`) are not Bruno.
 */
export function classifyBrunoDocument(doc: unknown): BrunoSingleFileKind | null {
  if (!isRecord(doc)) return null
  if (nonEmpty(doc.opencollection) && isRecord(doc.info)) return 'opencollection'
  if (
    nonEmpty(doc.version) &&
    !(doc.version as string).startsWith('testnizer-') &&
    nonEmpty(doc.name) &&
    Array.isArray(doc.items) &&
    doc.kind === undefined &&
    doc.info === undefined &&
    doc.$kind === undefined
  ) {
    return 'bruno-json'
  }
  return null
}
