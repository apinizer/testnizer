/**
 * Issue #335 — a binary request body goes on the wire as the file's bytes.
 *
 * The axios path sent `readFileSync(path).toString('base64')`: a 15-byte
 * "Hello Testnizer" file arrived as "SGVsbG8gVGVzdG5pemVy" with
 * Content-Length 20. The curl sidecar (TLS 1.0/1.1) always piped the raw
 * Buffer, so the two transports disagreed.
 *
 * Also checked: the sent-request record (`actualRequest.body`, read by the
 * Console, Run results and saved examples) is a short summary in the
 * multipart summary's style — never the bytes decoded as text, never base64.
 *
 * A local server captures the raw request bytes and the Content-Length /
 * Content-Type it received.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binaryBodySummary, executeHttpRequest } from '../../src/main/protocols/http.engine'
import { isCurlAvailable } from '../../src/main/protocols/curl-shim'

// The file-read gate has its own tests (`working-directory-outside.test.ts`);
// these are about the bytes. This project allows reading the temp files.
vi.mock('../../src/main/lib/project-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/lib/project-settings')>()),
  loadProjectSettings: async () => ({ readFilesOutsideWorkingDirectory: true }),
}))

interface Captured {
  bytes: Buffer
  contentLength?: string
  contentType?: string
  transferEncoding?: string
}

let server: Server
let base = ''
let captured: Captured | null = null

beforeAll(
  () =>
    new Promise<void>((resolve) => {
      server = createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          captured = {
            bytes: Buffer.concat(chunks),
            contentLength: req.headers['content-length'],
            contentType: req.headers['content-type'],
            transferEncoding: req.headers['transfer-encoding'],
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end('{"ok":true}')
        })
      })
      server.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        resolve()
      })
    }),
)
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))
beforeEach(() => {
  captured = null
})

const dir = mkdtempSync(join(tmpdir(), 'testnizer-335-'))
const HELLO = Buffer.from('Hello Testnizer', 'utf8')
const HELLO_PATH = join(dir, 'hello.txt')
writeFileSync(HELLO_PATH, HELLO)
// Not valid UTF-8 (0xff, 0x80) plus a NUL — what a text round-trip would mangle.
const RAW = Buffer.from([0x00, 0xff, 0x10, 0x80, 0x0a])
const RAW_PATH = join(dir, 'raw.bin')
writeFileSync(RAW_PATH, RAW)

function send(binaryPath: string, extra: Record<string, unknown> = {}) {
  return executeHttpRequest({
    projectId: 'p',
    method: 'POST',
    url: `${base}/post`,
    body: { type: 'binary', binaryPath },
    ...extra,
  } as never)
}

describe('http engine — binary request body (issue #335)', () => {
  it('sends "Hello Testnizer" as its 15 bytes, Content-Length 15 (not base64, 20)', async () => {
    const res = await send(HELLO_PATH)
    expect(res.error).toBeUndefined()
    expect(res.status).toBe(200)
    expect(captured?.bytes.equals(HELLO)).toBe(true)
    expect(captured?.bytes.toString('utf8')).not.toBe(HELLO.toString('base64'))
    expect(captured?.contentLength).toBe('15')
    expect(captured?.transferEncoding).toBeUndefined()
    expect(captured?.contentType).toBe('application/octet-stream')
  })

  it('sends non-UTF-8 bytes unchanged, Content-Length = file size', async () => {
    const res = await send(RAW_PATH)
    expect(res.status).toBe(200)
    expect(captured?.bytes.equals(RAW)).toBe(true)
    expect(captured?.contentLength).toBe(String(RAW.length))
  })

  it('a user Content-Type still wins (issue #204)', async () => {
    await send(RAW_PATH, {
      headers: [{ id: 'h', key: 'content-type', value: 'image/png', enabled: true }],
    })
    expect(captured?.bytes.equals(RAW)).toBe(true)
    expect(captured?.contentType).toBe('image/png')
  })

  it('the sent-request record is a summary — not base64, not the bytes as text', async () => {
    const res = await send(HELLO_PATH)
    expect(res.actualRequest?.body).toBe('<file hello.txt, 15 bytes>')
    expect(res.actualRequest?.body).toBe(binaryBodySummary(HELLO_PATH, HELLO.length))
    expect(res.actualRequest?.body).not.toContain(HELLO.toString('base64'))
    expect(res.actualRequest?.body).not.toContain('Hello Testnizer')
  })

  it('the curl sidecar (TLS 1.0/1.1) agrees: same bytes, same summary', async (ctx) => {
    if (!(await isCurlAvailable())) ctx.skip()
    const res = await send(RAW_PATH, { tls: { minVersion: 'TLSv1' } })
    expect(res.error).toBeUndefined()
    expect(captured?.bytes.equals(RAW)).toBe(true)
    expect(captured?.contentLength).toBe(String(RAW.length))
    expect(res.actualRequest?.body).toBe('<file raw.bin, 5 bytes>')
  })
})

/**
 * An unreadable binary file fails the request — on both transports, with the
 * same message, before anything reaches the server. The curl sidecar used to
 * swallow the read error and send the request with NO body.
 */
describe('http engine — unreadable binary body fails the request (issue #335)', () => {
  const MISSING = join(dir, 'missing.bin')
  // Coded (`body-file`, path as detail) so the panel can write it in the
  // active locale — `binary-body-read-error-i18n-335.test.tsx`.
  const cannotRead = (p: string): string => `Cannot read the body file: ${p}.`

  it('axios path: a missing file and a folder both fail; nothing is sent', async () => {
    const res = await send(MISSING)
    expect(res.status).toBeUndefined()
    expect(res.error).toContain(cannotRead(MISSING))
    expect(res.errorInfo).toMatchObject({ kind: 'body-file', detail: MISSING, code: 'ENOENT' })
    const folder = await send(dir)
    expect(folder.error).toContain(cannotRead(dir))
    expect(folder.errorInfo).toMatchObject({ kind: 'body-file', detail: dir, code: 'EISDIR' })
    expect(captured).toBeNull()
  })

  it('curl sidecar: the same error, never an empty body', async (ctx) => {
    if (!(await isCurlAvailable())) ctx.skip()
    const viaCurl = await send(MISSING, { tls: { minVersion: 'TLSv1' } })
    expect(viaCurl.status).toBeUndefined()
    expect(viaCurl.error).toContain(cannotRead(MISSING))
    expect(captured).toBeNull()
    // Same wording as the axios path, so Send / Run read the same.
    const viaAxios = await send(MISSING)
    expect(viaCurl.error).toBe(viaAxios.error)
    expect(viaCurl.errorInfo).toEqual(viaAxios.errorInfo)
    const folder = await send(dir, { tls: { minVersion: 'TLSv1' } })
    expect(folder.errorInfo).toMatchObject({ kind: 'body-file', detail: dir, code: 'EISDIR' })
    expect(captured).toBeNull()
  })
})
