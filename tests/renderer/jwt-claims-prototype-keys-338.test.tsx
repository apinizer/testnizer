/**
 * JWT Debugger claims table: a claim is described only if it is a registered
 * claim. The description used to be looked up on a plain object, so a token
 * whose payload has a `"__proto__"` claim got `Object.prototype` as its
 * description and React refused to render the table; `"constructor"` and
 * `"toString"` got functions. Same class as the JWK `kty` lookup (#338).
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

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
import { claimsToTable } from '../../src/renderer/lib/tools/jwt'
;(globalThis as unknown as { React: typeof React }).React = React

const PAYLOAD = '{"sub":"abc","__proto__":"p","constructor":"c","toString":"t"}'
const b64u = (text: string): string => Buffer.from(text, 'utf8').toString('base64url')
const TOKEN = `${b64u('{"alg":"HS256","typ":"JWT"}')}.${b64u(PAYLOAD)}.c2ln`

beforeEach(() => {
  mockWindowApi()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('claims whose names are Object.prototype members', () => {
  it('claimsToTable describes only registered claims', () => {
    // JSON.parse makes "__proto__" an own property, as a decoded payload has it.
    const rows = claimsToTable(JSON.parse(PAYLOAD) as Record<string, unknown>)
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]))
    expect(Object.keys(byKey)).toEqual(['sub', '__proto__', 'constructor', 'toString'])
    expect(byKey.sub.description).toBe('Subject — who/what the token is about')
    for (const key of ['__proto__', 'constructor', 'toString']) {
      expect(byKey[key].description, key).toBeUndefined()
    }
  })

  it('the table view renders them with no description', async () => {
    const consoleError = vi.spyOn(console, 'error')
    render(<JwtTool />)
    fireEvent.change(screen.getAllByTestId('monaco')[0], { target: { value: TOKEN } })
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Table' }).length).toBe(2))
    for (const toggle of screen.getAllByRole('button', { name: 'Table' })) fireEvent.click(toggle)

    for (const key of ['__proto__', 'constructor', 'toString']) {
      const row = screen.getByText(key, { selector: 'td' }).closest('tr')!
      expect(within(row).getByText('—')).toBeInTheDocument()
    }
    expect(screen.getByText('Subject — who/what the token is about')).toBeInTheDocument()
    // React reports a function child ("constructor") on console.error, not by throwing.
    expect(consoleError).not.toHaveBeenCalled()
  })
})
