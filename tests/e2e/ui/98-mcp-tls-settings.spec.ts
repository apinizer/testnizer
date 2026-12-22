/**
 * Issue #374 — an MCP server behind an untrusted certificate could not be
 * reached: Connect ignored Project settings → Certificates, although its own
 * error message sends the user there.
 *
 * The reporter's steps in the real app (Electron's own TLS library, not Node's):
 * Connect fails, "SSL certificate verification" off + Save, Connect works. Then
 * the other half of the message: verification on, CA imported, Connect works.
 *
 * The servers are TLS in front of the suite's MCP server: one self-signed for
 * another host name, one issued by the fixture CA.
 *
 * Cleanup: the project's settings, the CA row (it applies to the whole
 * project), the tabs, the servers.
 */
import http from 'node:http'
import path from 'node:path'
import { expect, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import {
  closeAllTabs,
  dismissOverlays,
  ensureCanonicalProject,
  navigateSidebar,
  openNewDropdownItem,
} from '../helpers/ui/bootstrap'
import { getActiveProjectId } from '../helpers/ui/assert-ipc'
import { addCertificateIpc, deleteCertificateIpc } from '../helpers/ui/db-flow'
import { restoreEnglishLocale } from '../helpers/ui/locale'
import { treeScrollToTop } from '../helpers/ui/tree'
import { startLocalHttps, type LocalHttpsServer } from '../helpers/local-https'
import { getTestServerUrls } from '../helpers/test-servers'

const CA = path.resolve(__dirname, '../../fixtures/certs/ca.crt')

type SettingsApi = {
  settings: {
    get: (k: string) => Promise<{ data?: Record<string, unknown> }>
    set: (k: string, v: unknown) => Promise<{ success: boolean }>
  }
}

async function ownSslVerification(page: Page, pid: string): Promise<boolean | null> {
  return page.evaluate(async (id) => {
    const { settings } = (window as unknown as { api: SettingsApi }).api
    const own = (await settings.get(`project.${id}.settings`)).data?.sslVerification
    return typeof own === 'boolean' ? own : null
  }, pid)
}

/** `null` = back to the app setting. */
async function setSslVerification(page: Page, pid: string, value: boolean | null): Promise<void> {
  await page.evaluate(
    async ({ id, v }) => {
      const { settings } = (window as unknown as { api: SettingsApi }).api
      const key = `project.${id}.settings`
      await settings.set(key, { ...((await settings.get(key)).data ?? {}), sslVerification: v })
    },
    { id: pid, v: value },
  )
}

async function startTlsMcp(
  selfSigned: boolean,
): Promise<{ url: string; server: LocalHttpsServer }> {
  const target = new URL(getTestServerUrls().mcp)
  const server = await startLocalHttps({
    selfSigned,
    handler: (req, res) => {
      const upstream = http.request(
        {
          host: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: target.host },
        },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers)
          r.pipe(res)
        },
      )
      upstream.on('error', () => res.destroy())
      res.on('close', () => upstream.destroy())
      req.pipe(upstream)
    },
  })
  return { url: `https://127.0.0.1:${server.port}${target.pathname}`, server }
}

async function openMcpTab(page: Page, url: string): Promise<void> {
  await openNewDropdownItem(page, /MCP/i)
  await page.getByTestId('mcp-transport').selectOption('http')
  await page.getByTestId('mcp-url').fill(url)
}

async function expectUntrusted(page: Page): Promise<void> {
  await page.getByTestId('mcp-connect').click()
  await expect(page.getByTestId('mcp-error')).toContainText('TLS certificate not trusted', {
    timeout: 15_000,
  })
}

async function expectConnects(page: Page): Promise<void> {
  await page.getByTestId('mcp-connect').click()
  await expect(page.getByTestId('mcp-connect')).toHaveText(/Disconnect/i, { timeout: 15_000 })
  await expect(page.getByTestId('mcp-tool-echo')).toBeVisible({ timeout: 10_000 })
  await page.getByTestId('mcp-connect').click()
  await expect(page.getByTestId('mcp-connect')).toHaveText(/^Connect/i, { timeout: 10_000 })
}

uiTest.describe('Issue #374 — MCP Connect follows Project settings → Certificates', () => {
  let pid = ''
  let before: boolean | null = null
  let server: LocalHttpsServer | null = null

  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await restoreEnglishLocale(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
    pid = await getActiveProjectId(window)
    before = await ownSslVerification(window, pid)
    await setSslVerification(window, pid, true)
  })

  uiTest.afterEach(async ({ window }) => {
    await setSslVerification(window, pid, before)
    await closeAllTabs(window)
    await server?.close()
    server = null
  })

  uiTest(
    'verification turned off in the dialog: the self-signed server connects',
    async ({ window }) => {
      const mcp = await startTlsMcp(true)
      server = mcp.server
      await openMcpTab(window, mcp.url)
      await expectUntrusted(window)

      await treeScrollToTop(window)
      await window.getByTestId('tree-node').first().click({ button: 'right' })
      await window.locator('[data-context-menu]').getByTestId('tree-project-settings').click()
      const modal = window.getByTestId('project-detail-modal')
      await expect(modal).toBeVisible({ timeout: 8_000 })
      await modal.getByTestId('project-detail-tab-certificates').click()
      const verify = modal.getByRole('checkbox', { name: /SSL certificate verification/i })
      await expect(verify).toBeChecked()
      await verify.uncheck()
      await modal.getByRole('button', { name: 'Save Changes', exact: true }).click()
      await expect.poll(() => ownSslVerification(window, pid), { timeout: 8_000 }).toBe(false)
      if (await modal.isVisible()) await window.keyboard.press('Escape')
      await expect(modal).toBeHidden({ timeout: 8_000 })

      await expectConnects(window)
    },
  )

  uiTest('verification on: a server issued by an imported CA connects', async ({ window }) => {
    const mcp = await startTlsMcp(false)
    server = mcp.server
    await openMcpTab(window, mcp.url)
    await expectUntrusted(window)

    const caId = await addCertificateIpc(window, { projectId: pid, kind: 'ca', crtPath: CA })
    try {
      await expectConnects(window)
    } finally {
      await deleteCertificateIpc(window, caId)
    }
  })
})
