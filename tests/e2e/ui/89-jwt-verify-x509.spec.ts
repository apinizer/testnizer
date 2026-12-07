/**
 * Issue #338 — the JWT Debugger verified an RS/ES/PS token only with an SPKI
 * public key (`BEGIN PUBLIC KEY`); users hold X.509 certificates and had to
 * convert them first. The verify box now takes an X.509 certificate too, and a
 * key it cannot use (a PKCS#1 `RSA PUBLIC KEY`) gets a clear message with the
 * openssl command that converts it.
 *
 * The issue's flow through the UI: Security → JWT Debugger → paste an RS256 JWT
 * signed here with node:crypto by the fixture key `tests/fixtures/certs/
 * client.key` → Algorithm RS256 → the box is labelled "Public Key or X.509
 * Certificate" → paste `client.crt` → Verify Signature → "Signature verified".
 * The same box with another certificate (`server.crt`) says "Signature
 * invalid" (the check is real), and the key as an `RSA PUBLIC KEY` block gives
 * the "not supported" message with `openssl rsa -RSAPublicKey_in …`.
 *
 * Nothing is stored; the tool tab is closed after.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { expect, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import { closeAllTabs, dismissOverlays, navigateSidebar } from '../helpers/ui/bootstrap'
import { openTool } from '../helpers/ui/tools-flow'

const CERTS = path.resolve(__dirname, '../../fixtures/certs')
const PRIVATE_KEY = fs.readFileSync(path.join(CERTS, 'client.key'), 'utf8')
const CERTIFICATE = fs.readFileSync(path.join(CERTS, 'client.crt'), 'utf8')
const OTHER_CERTIFICATE = fs.readFileSync(path.join(CERTS, 'server.crt'), 'utf8')

const b64url = (buf: Buffer): string => buf.toString('base64url')

/** An RS256 JWT signed with the fixture private key. */
function signRs256(payload: Record<string, unknown>): string {
  const header = b64url(Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))
  const body = b64url(Buffer.from(JSON.stringify(payload)))
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${body}`), PRIVATE_KEY)
  return `${header}.${body}.${b64url(signature)}`
}

/** Paste the token into the encoded-token editor (replacing the sample). */
async function pasteToken(page: Page, token: string): Promise<void> {
  const editor = page.getByTestId('workbench').locator('.monaco-editor').first()
  await editor.click()
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.press(`${mod}+KeyA`)
  await page.keyboard.insertText(token)
}

async function verifyWith(page: Page, keyText: string): Promise<void> {
  await page.getByTestId('jwt-verify-key').fill(keyText)
  await page.getByRole('button', { name: 'Verify Signature', exact: true }).click()
}

uiTest.describe('Issue #338 — the JWT Debugger verifies with an X.509 certificate', () => {
  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await closeAllTabs(window)
  })

  uiTest.afterEach(async ({ window }) => {
    await closeAllTabs(window).catch(() => {})
    await navigateSidebar(window, 'apis').catch(() => {})
  })

  uiTest(
    'RS256 + certificate → verified; another certificate → invalid; RSA PUBLIC KEY → openssl hint',
    async ({ window }) => {
      const now = Math.floor(Date.now() / 1000)
      const token = signRs256({ sub: 'e2e-338', iat: now, exp: now + 3600 })

      await openTool(window, 'JWT Debugger')
      await pasteToken(window, token)
      await expect(window.getByTestId('jwt-decoded-badge')).toBeVisible({ timeout: 10_000 })
      await expect(window.getByTestId('workbench').getByText('"e2e-338"').first()).toBeVisible()

      await window
        .getByTestId('workbench')
        .getByLabel('Algorithm', { exact: true })
        .selectOption('RS256')
      await expect(window.getByTestId('jwt-verify-key-label')).toHaveText(
        'Public Key or X.509 Certificate',
      )
      await expect(window.getByTestId('jwt-verify-key-hint')).toContainText(
        'an X.509 certificate (BEGIN CERTIFICATE)',
      )

      // The certificate itself, as the user has it.
      await verifyWith(window, CERTIFICATE)
      await expect(window.getByText('Signature verified').first()).toBeVisible({ timeout: 10_000 })
      await expect(window.getByTestId('jwt-signature-unverified')).toHaveCount(0)

      // A certificate for another key: a real check, so the signature does not match.
      await verifyWith(window, OTHER_CERTIFICATE)
      await expect(window.getByText(/^Signature invalid/).first()).toBeVisible({ timeout: 10_000 })
      await expect(window.getByText('Signature verified')).toHaveCount(0)

      // The same public key as a PKCS#1 block: not accepted, with the conversion command.
      const pkcs1 = crypto
        .createPublicKey(PRIVATE_KEY)
        .export({ type: 'pkcs1', format: 'pem' })
        .toString()
      expect(pkcs1).toContain('-----BEGIN RSA PUBLIC KEY-----')
      await verifyWith(window, pkcs1)
      const problem = window.getByText(/"RSA PUBLIC KEY" is not supported here\./).first()
      await expect(problem).toBeVisible({ timeout: 10_000 })
      await expect(problem).toContainText(
        'Convert it with: openssl rsa -RSAPublicKey_in -in key.pem -pubout',
      )
      await expect(window.getByText('Signature verified')).toHaveCount(0)
    },
  )
})
