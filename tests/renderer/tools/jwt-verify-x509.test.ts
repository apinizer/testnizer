/**
 * JWT Debugger — verify with an X.509 certificate (issue #338).
 *
 * The verify box used to read every asymmetric key through `importSPKI`, so the
 * usual thing a user holds — the issuer's `-----BEGIN CERTIFICATE-----` — failed
 * with jose's raw "must be SPKI formatted string" and had to be converted first.
 * The box now reads the PEM label with the JWK tool's `detectPemKind` (one PEM
 * reader) and imports a certificate with `importX509`, an SPKI key with
 * `importSPKI`, and a public JWK with `importJWK`. Anything else is refused with
 * a message that names the label instead of a parser error.
 *
 * Fixtures are the committed test certificates (`tests/fixtures/certs`, see its
 * README): `client.crt` ⇄ `client.pkcs8.key` (RSA) and `ec-p256.crt` ⇄
 * `ec-p256.pkcs8.key` (P-256); `server.crt` is a different RSA key.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPublicKey } from 'node:crypto'
import { signJwt, verifyJwt, type JwtAlgorithm } from '../../../src/renderer/lib/tools/jwt'

const FIXTURES = resolve(__dirname, '../../fixtures/certs')
const fixture = (name: string): string => readFileSync(resolve(FIXTURES, name), 'utf8')

async function sign(alg: JwtAlgorithm, privateKeyFile: string): Promise<string> {
  const r = await signJwt({ sub: 'issue-338' }, fixture(privateKeyFile), alg)
  if (!r.ok) throw new Error(r.error)
  return r.token
}

const spkiOf = (certFile: string): string =>
  createPublicKey(fixture(certFile)).export({ type: 'spki', format: 'pem' }).toString()

afterEach(() => {
  vi.useRealTimers()
})

describe('verifyJwt — X.509 certificate (#338)', () => {
  it('RS256: the signer’s certificate verifies the token', async () => {
    const token = await sign('RS256', 'client.pkcs8.key')
    const r = await verifyJwt(token, fixture('client.crt'), 'RS256')
    expect(r).toMatchObject({ ok: true, valid: true })
  })

  it('ES256: the signer’s certificate verifies the token', async () => {
    const token = await sign('ES256', 'ec-p256.pkcs8.key')
    const r = await verifyJwt(token, fixture('ec-p256.crt'), 'ES256')
    expect(r).toMatchObject({ ok: true, valid: true })
  })

  it('a certificate for a different key does not verify', async () => {
    const token = await sign('RS256', 'client.pkcs8.key')
    const r = await verifyJwt(token, fixture('server.crt'), 'RS256')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.valid).toBe(false)
  })

  it('tolerates text around the block and a chain (leaf first)', async () => {
    const token = await sign('RS256', 'client.pkcs8.key')
    const pasted = `Bag Attributes\nsubject=CN=test-client\n${fixture('client.crt')}\n${fixture('ca.crt')}`
    const r = await verifyJwt(token, pasted, 'RS256')
    expect(r).toMatchObject({ ok: true, valid: true })
  })

  it('does not judge the certificate’s validity window (expired certificate still verifies)', async () => {
    const token = await sign('RS256', 'client.pkcs8.key')
    // client.crt is valid until 2036 — move the clock past that.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2040-01-01T00:00:00Z'))
    const r = await verifyJwt(token, fixture('client.crt'), 'RS256')
    expect(r).toMatchObject({ ok: true, valid: true })
  })
})

describe('verifyJwt — SPKI and JWK public keys', () => {
  it('RS256: an SPKI public key still verifies (regression)', async () => {
    const token = await sign('RS256', 'client.pkcs8.key')
    const r = await verifyJwt(token, spkiOf('client.crt'), 'RS256')
    expect(r).toMatchObject({ ok: true, valid: true })
  })

  it('ES256: an SPKI public key still verifies (regression)', async () => {
    const token = await sign('ES256', 'ec-p256.pkcs8.key')
    const r = await verifyJwt(token, spkiOf('ec-p256.crt'), 'ES256')
    expect(r).toMatchObject({ ok: true, valid: true })
  })

  it('a public JWK verifies', async () => {
    const token = await sign('ES256', 'ec-p256.pkcs8.key')
    const jwk = createPublicKey(fixture('ec-p256.crt')).export({ format: 'jwk' })
    const r = await verifyJwt(token, JSON.stringify(jwk, null, 2), 'ES256')
    expect(r).toMatchObject({ ok: true, valid: true })
  })
})

describe('verifyJwt — key the box cannot use', () => {
  it('a PKCS#1 "RSA PUBLIC KEY" block is refused with a message naming the label', async () => {
    const token = await sign('RS256', 'client.pkcs8.key')
    const pkcs1 = createPublicKey(fixture('client.crt'))
      .export({ type: 'pkcs1', format: 'pem' })
      .toString()
    expect(pkcs1).toContain('-----BEGIN RSA PUBLIC KEY-----')
    const r = await verifyJwt(token, pkcs1, 'RS256')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain('RSA PUBLIC KEY')
    expect(r.error).toMatch(/CERTIFICATE/)
    expect(r.error).toMatch(/PUBLIC KEY/)
    expect(r.keyProblem).toMatchObject({ kind: 'unsupported', label: 'RSA PUBLIC KEY' })
  })

  it('a private key is refused — verification needs the public half', async () => {
    const token = await sign('RS256', 'client.pkcs8.key')
    const r = await verifyJwt(token, fixture('client.pkcs8.key'), 'RS256')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.keyProblem).toMatchObject({ kind: 'privateKey' })
  })

  it('text that is neither a PEM block nor a JWK is refused', async () => {
    const token = await sign('RS256', 'client.pkcs8.key')
    const r = await verifyJwt(token, 'not a key', 'RS256')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.keyProblem).toMatchObject({ kind: 'unrecognised', label: '' })
  })
})
