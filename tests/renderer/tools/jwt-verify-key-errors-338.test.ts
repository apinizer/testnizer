/**
 * JWT Debugger verify box (#338): every key it cannot use comes back as a
 * result with a `keyProblem` the UI translates — never a rejected promise, never
 * an English-only `error`.
 *
 * `{"kty":"__proto__"}` used to throw out of `verifyJwt`: the JWK validator
 * looked the key type up on a plain object, got `Object.prototype` and called
 * `.filter` on it. The JWK tool reads keys with the same validator.
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPublicKey } from 'node:crypto'

const jwkThrows = vi.hoisted(() => ({ on: false }))
vi.mock('../../../src/renderer/lib/tools/jwk', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/renderer/lib/tools/jwk')>()
  return {
    ...real,
    parseJwkText: (text: string) => {
      if (jwkThrows.on) throw new Error('unexpected failure')
      return real.parseJwkText(text)
    },
  }
})

const { signJwt, verifyJwt } = await import('../../../src/renderer/lib/tools/jwt')
const { validateJwk, parseJwkText } = await import('../../../src/renderer/lib/tools/jwk')

const FIXTURES = resolve(__dirname, '../../fixtures/certs')
const fixture = (name: string): string => readFileSync(resolve(FIXTURES, name), 'utf8')

async function rs256Token(): Promise<string> {
  const r = await signJwt({ sub: 'issue-338' }, fixture('client.pkcs8.key'), 'RS256')
  if (!r.ok) throw new Error(r.error)
  return r.token
}

describe('JWK validator — key types are looked up as own properties', () => {
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'kty "%s" is an unknown key type, not a crash',
    (kty) => {
      expect(validateJwk({ kty })).toEqual({
        ok: false,
        error: `JWK has an unknown key type "${kty}".`,
      })
      expect(parseJwkText(`{"kty":"${kty}"}`).ok).toBe(false)
    },
  )
})

describe('verifyJwt — a key it cannot use is a result, not a rejection', () => {
  it('{"kty":"__proto__"} is refused as a JWK it cannot read', async () => {
    const r = await verifyJwt(await rs256Token(), '{"kty":"__proto__"}', 'RS256')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.keyProblem).toEqual({
      kind: 'badJwk',
      reason: 'JWK has an unknown key type "__proto__".',
    })
  })

  it('a JWK Set is refused with a keyProblem', async () => {
    const jwk = createPublicKey(fixture('client.crt')).export({ format: 'jwk' })
    const r = await verifyJwt(await rs256Token(), JSON.stringify({ keys: [jwk] }), 'RS256')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.keyProblem).toEqual({ kind: 'jwkSet' })
  })

  it('a malformed certificate carries jose’s reason in a keyProblem', async () => {
    const broken = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'
    const r = await verifyJwt(await rs256Token(), broken, 'RS256')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.keyProblem).toMatchObject({ kind: 'importFailed', what: 'certificate' })
    if (r.keyProblem?.kind === 'importFailed') {
      expect(r.keyProblem.algorithm).toBe('RS256')
      expect(r.keyProblem.reason.length).toBeGreaterThan(0)
    }
  })

  it('an unexpected throw while reading the key is contained', async () => {
    jwkThrows.on = true
    try {
      const r = await verifyJwt(await rs256Token(), '{"kty":"RSA"}', 'RS256')
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.keyProblem).toEqual({ kind: 'failed', reason: 'unexpected failure' })
    } finally {
      jwkThrows.on = false
    }
  })
})
