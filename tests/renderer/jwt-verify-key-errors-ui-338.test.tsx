/**
 * JWT Debugger verify (#338): a key the box cannot use always ends the
 * "Verifying…" state with a message in the UI language — a malformed JWK such
 * as `{"kty":"__proto__"}` used to reject the promise and leave the button
 * stuck; a pasted JWK Set and a broken certificate were explained in English.
 * The pure rules are in `tests/renderer/tools/jwt-verify-key-errors-338.test.ts`.
 */
import * as React from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createPublicKey } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('../../src/renderer/components/shared/MonacoWrapper', () => ({
  default: ({ value, onChange }: { value?: string; onChange?: (v: string) => void }) => (
    <textarea
      data-testid="monaco"
      value={value ?? ''}
      onChange={(e) => onChange?.(e.target.value)}
    />
  ),
}))

const verifyRejects = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/renderer/lib/tools/jwt', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/renderer/lib/tools/jwt')>()
  return {
    ...real,
    verifyJwt: (...args: Parameters<typeof real.verifyJwt>) =>
      verifyRejects.on ? Promise.reject(new Error('worker gone')) : real.verifyJwt(...args),
  }
})

import { mockWindowApi } from './screens/_mount'
import JwtTool from '../../src/renderer/components/tools/JwtTool'
import { signJwt } from '../../src/renderer/lib/tools/jwt'
import { useLocale } from './helpers/default-locale-shim'
;(globalThis as unknown as { React: typeof React }).React = React

const FIXTURES = resolve(__dirname, '../fixtures/certs')
const fixture = (name: string): string => readFileSync(resolve(FIXTURES, name), 'utf8')

async function renderWithRs256Token(): Promise<void> {
  const r = await signJwt({ sub: 'issue-338' }, fixture('client.pkcs8.key'), 'RS256')
  if (!r.ok) throw new Error(r.error)
  render(<JwtTool />)
  fireEvent.change(screen.getAllByTestId('monaco')[0], { target: { value: r.token } })
  await waitFor(() => expect(screen.getByTestId('jwt-verify-key-hint')).toBeInTheDocument())
}

async function verifyWith(key: string): Promise<void> {
  fireEvent.change(screen.getByTestId('jwt-verify-key'), { target: { value: key } })
  fireEvent.click(screen.getByRole('button', { name: 'İmzayı Doğrula' }))
}

async function expectMessage(text: RegExp): Promise<void> {
  await waitFor(() => expect(screen.getAllByText(text).length).toBeGreaterThan(0))
  expect(screen.queryByText('Doğrulanıyor…')).toBeNull()
}

beforeEach(() => {
  mockWindowApi()
  useLocale('tr')
})
afterEach(() => {
  cleanup()
  useLocale('en')
  verifyRejects.on = false
})

describe('#338 — verify key errors end "Verifying…" in the UI language', () => {
  it('{"kty":"__proto__"}: a Turkish error, not a stuck "Doğrulanıyor…"', async () => {
    await renderWithRs256Token()
    await verifyWith('{"kty":"__proto__"}')
    await expectMessage(/Bu JWK kullanılamıyor: .*__proto__/)
  })

  it('a pasted JWK Set points to the JWKS check, in Turkish', async () => {
    await renderWithRs256Token()
    const jwk = createPublicKey(fixture('client.crt')).export({ format: 'jwk' })
    await verifyWith(JSON.stringify({ keys: [jwk] }))
    await expectMessage(/Bu bir JWK Set\. .*"JWKS ile doğrula"/)
    expect(screen.queryByText(/This is a JWK Set/)).toBeNull()
  })

  it('a malformed certificate: a Turkish sentence, jose’s reason as its detail', async () => {
    await renderWithRs256Token()
    await verifyWith('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----')
    await expectMessage(/Sertifika RS256 için kullanılamadı: /)
    expect(screen.queryByText(/Could not use the certificate/)).toBeNull()
  })

  it('verify rejecting for any other reason still ends "Doğrulanıyor…"', async () => {
    verifyRejects.on = true
    await renderWithRs256Token()
    await verifyWith(fixture('client.crt'))
    await expectMessage(/Doğrulama yapılamadı: worker gone/)
  })
})
