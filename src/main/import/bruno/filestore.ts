/**
 * `@usebruno/filestore` (MIT, pinned 0.15.0) — Bruno's own reader for both
 * collection formats (Bru lang through `@usebruno/lang`, OpenCollection YAML).
 * It turns every file into Bruno's internal item model, so ONE mapper
 * (`./map-request.ts`) serves a `.bru` folder, a `.yml` folder, a zip of
 * either and the single-file exports.
 *
 * Loaded LAZILY (~220 ms) on the first Bruno import, never at main startup.
 * Only the in-process parsers are used — never the `*ViaWorker` ones. They
 * return the parsed object synchronously, but on a parse error the folder,
 * collection and environment readers RETURN a rejected promise instead of
 * throwing (0.15.0), so every call is awaited. The
 * package's own `.d.ts` names types from a package it does not install, so it
 * is read through the local shape below and every value it returns is
 * treated as `unknown` (`./shape.ts` readers).
 */
export type BrunoFileFormat = 'bru' | 'yml'

interface Filestore {
  parseRequest(content: string, options: { format: BrunoFileFormat }): unknown
  parseFolder(content: string, options: { format: BrunoFileFormat }): unknown
  parseCollection(content: string, options: { format: BrunoFileFormat }): unknown
  parseEnvironment(content: string, options: { format: BrunoFileFormat }): unknown
}

let loaded: Filestore | null = null

function filestore(): Filestore {
  if (!loaded) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = require('@usebruno/filestore') as Filestore
  }
  return loaded
}

/** First line of a parser error (the grammar's message carries a source excerpt after it). */
function firstLine(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e)
  return text.split('\n')[0].trim() || 'not a Bruno file'
}

export class BrunoParseError extends Error {}

async function wrap(run: () => unknown): Promise<unknown> {
  try {
    return await run()
  } catch (e) {
    throw new BrunoParseError(firstLine(e))
  }
}

export const parseBrunoRequest = (text: string, format: BrunoFileFormat): Promise<unknown> =>
  wrap(() => filestore().parseRequest(text, { format }))

export const parseBrunoFolder = (text: string, format: BrunoFileFormat): Promise<unknown> =>
  wrap(() => filestore().parseFolder(text, { format }))

export const parseBrunoCollection = (text: string, format: BrunoFileFormat): Promise<unknown> =>
  wrap(() => filestore().parseCollection(text, { format }))

export const parseBrunoEnvironment = (text: string, format: BrunoFileFormat): Promise<unknown> =>
  wrap(() => filestore().parseEnvironment(text, { format }))
