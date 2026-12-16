/**
 * Issue #367 — the one helper both download paths use
 * (`src/renderer/lib/response-download.ts`): which bytes, which file name.
 *
 * Bytes: a binary body is stored base64 (`bodyEncoding: 'base64'`, issue #25)
 * and is saved DECODED; a text body is saved as its UTF-8 bytes.
 * Name: the server's Content-Disposition file name when it gives one (RFC 6266:
 * `filename*` wins over `filename`), reduced to a bare file name; otherwise
 * `response.<ext>` from the content type.
 */
import { describe, expect, it } from 'vitest'
import {
  extensionForContentType,
  filenameFromContentDisposition,
  responseDownload,
} from '../../src/renderer/lib/response-download'
import type { ApiResponse } from '../../src/renderer/types'

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_BYTES = Uint8Array.from(atob(PNG_BASE64), (c) => c.charCodeAt(0))

function blobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob)
  })
}

function res(patch: Partial<ApiResponse>): ApiResponse {
  return { requestId: 'r', protocol: 'http', status: 200, timing: { total: 1 }, ...patch }
}

describe('responseDownload — bytes', () => {
  it('decodes a base64 binary body (image/png) to its real bytes', async () => {
    const file = responseDownload(
      res({ headers: { 'content-type': 'image/png' }, body: PNG_BASE64, bodyEncoding: 'base64' }),
    )
    expect(file).not.toBeNull()
    expect(file?.filename).toBe('response.png')
    expect(file?.blob.type).toBe('image/png')
    expect(Array.from(await blobBytes(file!.blob))).toEqual(Array.from(PNG_BYTES))
  })

  it('saves a text body as its UTF-8 bytes (JSON keeps working)', async () => {
    const body = '{"name":"Çağrı","ok":true}'
    const file = responseDownload(
      res({ headers: { 'content-type': 'application/json; charset=utf-8' }, body }),
    )
    expect(file?.filename).toBe('response.json')
    expect(Array.from(await blobBytes(file!.blob))).toEqual(
      Array.from(new TextEncoder().encode(body)),
    )
  })

  it('reads the content type case-insensitively', () => {
    const file = responseDownload(
      res({
        headers: { 'Content-Type': 'application/pdf' },
        body: 'JVBERi0=',
        bodyEncoding: 'base64',
      }),
    )
    expect(file?.filename).toBe('response.pdf')
  })

  it('an empty body or an undecodable base64 body gives nothing to save', () => {
    expect(responseDownload(res({ headers: { 'content-type': 'image/png' }, body: '' }))).toBeNull()
    expect(
      responseDownload(
        res({ headers: { 'content-type': 'image/png' }, body: '***', bodyEncoding: 'base64' }),
      ),
    ).toBeNull()
  })
})

describe('responseDownload — file name', () => {
  it('uses the Content-Disposition file name when the server sends one', () => {
    const file = responseDownload(
      res({
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="invoice 2026.pdf"',
        },
        body: 'JVBERi0=',
        bodyEncoding: 'base64',
      }),
    )
    expect(file?.filename).toBe('invoice 2026.pdf')
  })

  it('a server-chosen name never picks the folder (path parts dropped)', () => {
    const file = responseDownload(
      res({
        headers: {
          'content-type': 'application/json',
          'Content-Disposition': 'attachment; filename="../../etc/passwd.json"',
        },
        body: '{}',
      }),
    )
    expect(file?.filename).toBe('passwd.json')
  })
})

describe('filenameFromContentDisposition (RFC 6266)', () => {
  it.each([
    ['attachment; filename="report.csv"', 'report.csv'],
    ['attachment; filename=report.csv', 'report.csv'],
    ['inline; filename="a \\"quoted\\" name.txt"', 'a _quoted_ name.txt'],
    ["attachment; filename*=UTF-8''na%C3%AFve%20file.txt", 'naïve file.txt'],
    // filename* wins over filename, whatever the order.
    [`attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf; filename="resume.pdf"`, 'résumé.pdf'],
    [`attachment; filename="resume.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`, 'résumé.pdf'],
    ["attachment; filename*=iso-8859-1'en'caf%E9.txt", 'café.txt'],
    ['attachment; filename="C:\\\\Users\\\\x\\\\evil.exe"', 'evil.exe'],
    ['attachment; filename="/tmp/../.."', null],
    ['attachment; filename=""', null],
    ['attachment; filename="bad\u0001name.txt"', 'bad_name.txt'],
    ['attachment', null],
    ['', null],
  ])('%s → %s', (value, expected) => {
    expect(filenameFromContentDisposition(value)).toBe(expected)
  })

  it('a broken filename* falls back to filename', () => {
    expect(
      filenameFromContentDisposition(`attachment; filename*=UTF-8''%E0%A4%A; filename="plain.txt"`),
    ).toBe('plain.txt')
  })

  it('caps a very long name and keeps its extension', () => {
    const name = filenameFromContentDisposition(`attachment; filename="${'a'.repeat(500)}.pdf"`)
    expect(name?.endsWith('.pdf')).toBe(true)
    expect(name!.length).toBeLessThanOrEqual(200)
  })
})

describe('extensionForContentType', () => {
  it.each([
    ['image/png', true, 'png'],
    ['image/jpeg', true, 'jpg'],
    ['application/pdf', true, 'pdf'],
    ['application/zip', true, 'zip'],
    ['application/octet-stream', true, 'bin'],
    ['application/x-unknown', true, 'bin'],
    ['', true, 'bin'],
    ['application/json', false, 'json'],
    ['application/problem+json', false, 'json'],
    ['application/xml', false, 'xml'],
    ['text/xml', false, 'xml'],
    ['text/html', false, 'html'],
    ['image/svg+xml', false, 'svg'],
    ['text/csv', false, 'csv'],
    ['text/plain', false, 'txt'],
    ['', false, 'txt'],
  ])('%s (binary=%s) → %s', (ct, binary, ext) => {
    expect(extensionForContentType(ct, binary)).toBe(ext)
  })
})
