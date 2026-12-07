/**
 * JWT Debugger — the verify key box says it takes an X.509 certificate (#338),
 * verifies with one, and explains a key it cannot use in the UI language.
 * The pure verify rules are pinned in `tests/renderer/tools/jwt-verify-x509.test.ts`.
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

import { mockWindowApi } from './screens/_mount'
import JwtTool from '../../src/renderer/components/tools/JwtTool'
import { signJwt } from '../../src/renderer/lib/tools/jwt'
import { useLocale } from './helpers/default-locale-shim'
;(globalThis as unknown as { React: typeof React }).React = React

const FIXTURES = resolve(__dirname, '../fixtures/certs')
const fixture = (name: string): string => readFileSync(resolve(FIXTURES, name), 'utf8')

async function rs256Token(): Promise<string> {
  const r = await signJwt({ sub: 'issue-338' }, fixture('client.pkcs8.key'), 'RS256')
  if (!r.ok) throw new Error(r.error)
  return r.token
}

/** Paste an RS256 token: the box switches to the asymmetric key field. */
async function renderWithRs256Token(): Promise<void> {
  render(<JwtTool />)
  fireEvent.change(screen.getAllByTestId('monaco')[0], { target: { value: await rs256Token() } })
  await waitFor(() => expect(screen.getByTestId('jwt-verify-key-hint')).toBeInTheDocument())
}

beforeEach(() => {
  mockWindowApi()
})
afterEach(() => {
  cleanup()
  useLocale('en')
})

describe('#338 — verify key field accepts an X.509 certificate', () => {
  it('labels and hints the field as public key or X.509 certificate (EN)', async () => {
    await renderWithRs256Token()
    expect(screen.getByTestId('jwt-verify-key-label')).toHaveTextContent(
      'Public Key or X.509 Certificate',
    )
    expect(screen.getByTestId('jwt-verify-key-hint')).toHaveTextContent(
      'an X.509 certificate (BEGIN CERTIFICATE)',
    )
    expect(screen.getByTestId('jwt-verify-key')).toHaveAttribute(
      'aria-describedby',
      screen.getByTestId('jwt-verify-key-hint').id,
    )
  })

  it('labels and hints the field in Turkish', async () => {
    useLocale('tr')
    await renderWithRs256Token()
    expect(screen.getByTestId('jwt-verify-key-label')).toHaveTextContent(
      'Açık Anahtar ya da X.509 Sertifikası',
    )
    expect(screen.getByTestId('jwt-verify-key-hint')).toHaveTextContent(
      'X.509 sertifikası (BEGIN CERTIFICATE)',
    )
  })

  it('the shared-secret field (HS256) shows no certificate hint', () => {
    render(<JwtTool />)
    expect(screen.getByTestId('jwt-verify-key-label')).toHaveTextContent('Secret')
    expect(screen.queryByTestId('jwt-verify-key-hint')).toBeNull()
  })

  it('verifies the token with the pasted certificate', async () => {
    await renderWithRs256Token()
    fireEvent.change(screen.getByTestId('jwt-verify-key'), {
      target: { value: fixture('client.crt') },
    })
    fireEvent.click(screen.getByRole('button', { name: /verify signature/i }))
    await waitFor(() => expect(screen.getAllByText('Signature verified').length).toBeGreaterThan(0))
  })

  it('explains a PKCS#1 "RSA PUBLIC KEY" block in Turkish, with the conversion command', async () => {
    useLocale('tr')
    await renderWithRs256Token()
    const pkcs1 = createPublicKey(fixture('client.crt'))
      .export({ type: 'pkcs1', format: 'pem' })
      .toString()
    fireEvent.change(screen.getByTestId('jwt-verify-key'), { target: { value: pkcs1 } })
    fireEvent.click(screen.getByRole('button', { name: 'İmzayı Doğrula' }))
    // Shown next to the Verify button and in the token footer.
    const unsupported = /"RSA PUBLIC KEY" burada desteklenmiyor\./
    await waitFor(() => expect(screen.getAllByText(unsupported).length).toBeGreaterThan(0))
    for (const message of screen.getAllByText(unsupported)) {
      expect(message).toHaveTextContent('X.509 sertifikası (BEGIN CERTIFICATE)')
      expect(message).toHaveTextContent('openssl rsa -RSAPublicKey_in -in key.pem -pubout')
    }
    expect(screen.queryByText(/must be SPKI|spki/i)).toBeNull()
  })
})
