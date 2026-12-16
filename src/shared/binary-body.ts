/**
 * A file (binary) request body keeps its file path in `binaryPath`: the Body
 * tab writes it and the HTTP engine reads it (issue #357).
 *
 * Postman imports before issue #357 wrote the path into `content` instead.
 * Those rows had no file: Send and Run sent an empty body. Every reader of a
 * stored body runs it through `normalizeBinaryBody`: the engine
 * (Send / Run / Suite / Scheduler), the request store (Body tab, Generate
 * Code; Ctrl+S then writes the row back corrected) and the exporters. Same
 * pattern as the stored auth type of issue #336.
 */

interface BinaryBodyLike {
  type?: string
  content?: string
  binaryPath?: string
}

/**
 * The path a legacy row put in `content`: one non-empty line. The Body tab
 * never writes `content` for a binary body, so anything else is left alone.
 */
function legacyPath(content: unknown): string | null {
  if (typeof content !== 'string') return null
  const path = content.trim()
  if (!path || /[\r\n]/.test(path)) return null
  return path
}

/**
 * The body with a legacy `content` path moved to `binaryPath`. Returns the
 * same object when there is nothing to move (any non-binary body, a body that
 * already has `binaryPath`, an empty or multi-line `content`).
 */
export function normalizeBinaryBody<T extends BinaryBodyLike>(body: T): T
export function normalizeBinaryBody<T extends BinaryBodyLike>(body: T | undefined): T | undefined
export function normalizeBinaryBody<T extends BinaryBodyLike>(body: T | undefined): T | undefined {
  if (!body || body.type !== 'binary' || body.binaryPath) return body
  const path = legacyPath(body.content)
  if (!path) return body
  const { content: _legacy, ...rest } = body
  void _legacy
  return { ...rest, binaryPath: path } as T
}

/** The file a binary body sends: `binaryPath`, or a legacy row's `content` path. */
export function binaryBodyPath(body: BinaryBodyLike | undefined): string | undefined {
  if (!body || body.type !== 'binary') return undefined
  return normalizeBinaryBody(body)?.binaryPath || undefined
}
