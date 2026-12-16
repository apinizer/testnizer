/**
 * Security scan evidence — the protocol-neutral redaction of what a scan
 * records (issue #236): evidence URLs, body previews and the anonymous probe
 * header set. Header maps are redacted by name with `redactHeaders`
 * (`mcp-oauth.engine.ts`) and body text with `redactBodyText`; values the
 * scan saw on the wire are scrubbed afterwards by the engine.
 */

import { REDACTED, isCredentialHeaderName } from '../credential-headers'

/** Longest body preview kept in a piece of evidence. */
export const EVIDENCE_PREVIEW_CHARS = 4096

/** Query parameters whose values are credentials in an evidence URL. */
export const SECRET_QUERY = /token|secret|key|password|passwd|signature|^sig$|^code$/i

/** A body preview: at most `EVIDENCE_PREVIEW_CHARS`, marked when cut. */
export function bodyPreview(text: string): string {
  return text.length > EVIDENCE_PREVIEW_CHARS
    ? `${text.slice(0, EVIDENCE_PREVIEW_CHARS)}… (${text.length} chars, truncated)`
    : text
}

/** Evidence URL: secret-looking query values redacted. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw)
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_QUERY.test(key)) url.searchParams.set(key, REDACTED)
    }
    return url.href
  } catch {
    return raw
  }
}

/** The headers minus every credential header — what an unauthenticated probe sends. */
export function withoutCredentials(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) if (!isCredentialHeaderName(k)) out[k] = v
  return out
}
