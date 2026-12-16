import type { ApiResponse } from '../types'

/**
 * Saving a response body as a file — the ONE path for "Send and Download" and
 * the response pane's Download button (issue #367).
 *
 * The two used to differ: Send and Download wrapped `response.body` in a text
 * Blob and named it `response.txt` unless the type was json / xml / html, so an
 * image or PDF — whose body the engine keeps as base64 (`bodyEncoding:
 * 'base64'`, issue #25) — was saved as its base64 letters. The pane decoded the
 * base64. Both now ask this module for the bytes and the name, and both save
 * through an `<a download>` click, which Electron answers with its save dialog.
 */

type DownloadableResponse = Pick<ApiResponse, 'body' | 'bodyEncoding' | 'headers'>

export interface ResponseFile {
  blob: Blob
  filename: string
}

/** Longest file name we hand the save dialog (file systems stop at 255 bytes). */
const MAX_FILENAME_LENGTH = 200

/** Header value by name, case-insensitively (engines differ in header case). */
function headerValue(headers: Record<string, string> | undefined, name: string): string {
  if (!headers) return ''
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value
  }
  return ''
}

/** The bare MIME type: parameters dropped, lower case (`image/png`). */
export function mimeTypeOf(contentType: string): string {
  return (contentType.split(';')[0] ?? '').trim().toLowerCase()
}

/** Decode base64 to bytes; null when the text is not valid base64. */
export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'application/x-gzip': 'gz',
  'application/x-tar': 'tar',
  'application/x-7z-compressed': '7z',
  'application/octet-stream': 'bin',
  'application/wasm': 'wasm',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'font/woff': 'woff',
  'font/woff2': 'woff2',
  'font/ttf': 'ttf',
  'font/otf': 'otf',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'text/css': 'css',
  'text/markdown': 'md',
  'text/javascript': 'js',
  'application/javascript': 'js',
  'application/yaml': 'yaml',
  'application/x-yaml': 'yaml',
  'text/yaml': 'yaml',
}

/**
 * File extension (no dot) for a content type. Known types map directly; then
 * any json / xml / html type (`application/problem+json`, `text/xml`); then
 * `bin` for a binary body and `txt` for text.
 */
export function extensionForContentType(contentType: string, binary: boolean): string {
  const mime = mimeTypeOf(contentType)
  const known = EXTENSION_BY_MIME[mime]
  if (known) return known
  if (mime.includes('json')) return 'json'
  if (mime.includes('xml')) return 'xml'
  if (mime.includes('html')) return 'html'
  return binary ? 'bin' : 'txt'
}

/**
 * The parameters of a Content-Disposition value, by lower-case name. Quoted
 * values are unquoted (`\"` → `"`); a `;` inside quotes does not split.
 */
function dispositionParams(value: string): Map<string, string> {
  const params = new Map<string, string>()
  const re = /;\s*([^\s=;]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g
  for (const m of value.matchAll(re)) {
    const name = m[1].toLowerCase()
    let raw = m[2].trim()
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
      raw = raw.slice(1, -1).replace(/\\(.)/g, '$1')
    }
    if (!params.has(name)) params.set(name, raw)
  }
  return params
}

/** RFC 5987 ext-value (`UTF-8''na%C3%AFve.txt`); null when it cannot be read. */
function decodeExtValue(value: string): string | null {
  const m = /^([^']*)'[^']*'(.*)$/.exec(value)
  if (!m) return null
  const charset = m[1].toLowerCase()
  const encoded = m[2]
  try {
    if (charset === 'utf-8') return decodeURIComponent(encoded)
    if (charset === 'iso-8859-1') {
      return encoded.replace(/%([0-9a-f]{2})/gi, (_s, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      )
    }
  } catch {
    return null
  }
  return null
}

/**
 * A server-chosen name made safe to offer: only its last path segment (the
 * server never picks the folder), no control or reserved characters, no
 * leading / trailing dots or spaces, capped in length with the extension kept.
 */
function safeFilename(name: string): string | null {
  const base = name.split(/[\\/]/).pop() ?? ''
  // eslint-disable-next-line no-control-regex
  let cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/^[\s.]+|[\s.]+$/g, '')
  if (!cleaned) return null
  if (cleaned.length > MAX_FILENAME_LENGTH) {
    const dot = cleaned.lastIndexOf('.')
    const ext = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : ''
    cleaned = cleaned.slice(0, MAX_FILENAME_LENGTH - ext.length) + ext
  }
  return cleaned
}

/**
 * The file name a Content-Disposition header gives (RFC 6266): `filename*`
 * wins over `filename`; null when there is none or nothing usable is left.
 */
export function filenameFromContentDisposition(value: string | undefined): string | null {
  if (!value) return null
  const params = dispositionParams(value)
  const extended = params.get('filename*')
  const fromExtended = extended ? decodeExtValue(extended) : null
  const name = fromExtended ?? params.get('filename') ?? ''
  return safeFilename(name)
}

/**
 * The file a response body is saved as: the decoded bytes for a binary body,
 * the UTF-8 bytes for text; the Content-Disposition name, else
 * `response.<ext>` from the content type. Null when there is nothing to save
 * (no body) or a binary body cannot be decoded.
 */
export function responseDownload(response: DownloadableResponse): ResponseFile | null {
  const body = response.body ?? ''
  if (!body) return null
  const contentType = headerValue(response.headers, 'content-type')
  const mime = mimeTypeOf(contentType) || 'application/octet-stream'
  const binary = response.bodyEncoding === 'base64'
  let blob: Blob
  if (binary) {
    const bytes = base64ToBytes(body)
    if (!bytes) return null
    blob = new Blob([bytes], { type: mime })
  } else {
    blob = new Blob([body], { type: mime })
  }
  const filename =
    filenameFromContentDisposition(headerValue(response.headers, 'content-disposition')) ??
    `response.${extensionForContentType(contentType, binary)}`
  return { blob, filename }
}

/**
 * How long the object URL outlives the click. Chromium resolves it when the
 * download starts; the delay only keeps a slow start from finding it gone.
 */
const REVOKE_DELAY_MS = 10_000

/**
 * Save a response body: build the file (`responseDownload`) and click an
 * `<a download>` for it. Returns false when there was nothing to save.
 */
export function saveResponseBody(response: DownloadableResponse): boolean {
  const file = responseDownload(response)
  if (!file) return false
  const url = URL.createObjectURL(file.blob)
  const a = document.createElement('a')
  a.href = url
  a.download = file.filename
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS)
  return true
}
