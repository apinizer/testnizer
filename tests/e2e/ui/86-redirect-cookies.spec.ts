/**
 * Issue #333 — with "Follow redirects" on (the default), a cookie set by the
 * 3xx response was lost: it was not sent to the redirect target and was not
 * kept for later requests to the same host. Login flows (POST /login → 302 →
 * /home) ended up without a session.
 *
 * The issue's repro through the UI, against the local echo (httpbin's
 * `/cookies/set?name=value` answers 302 + `Set-Cookie: name=value; Path=/` →
 * `/cookies`, which echoes the cookies it received):
 *   1. GET `/cookies/set?<session>=abc123`, Settings → "Follow redirects" on →
 *      Send → the final response (from `/cookies`) shows the cookie;
 *   2. a second request GET `/cookies` → Send → still shows it (kept in the jar).
 * The cookie name is unique per run. The app has no "clear cookies" action, so
 * the spec takes it back the way a server would: GET `/cookies/delete?<name>`
 * (302 + an expired Set-Cookie) and checks `/cookies` no longer has it.
 *
 * Cleanup: the cookie (as above, with an IPC fallback in `finally`), the tabs.
 */
import { expect, type Page } from '@playwright/test'
import { uiTest } from './_setup'
import {
  closeAllTabs,
  dismissOverlays,
  ensureCanonicalProject,
  navigateSidebar,
  openHttpRequestTab,
} from '../helpers/ui/bootstrap'
import {
  clickRequestTab,
  clickSend,
  fillUrl,
  waitForResponseStatus,
} from '../helpers/ui/request-flow'
import { getActiveProjectId } from '../helpers/ui/assert-ipc'
import { sendRequest } from '../helpers/api'
import { localHttpBin } from '../helpers/test-servers'

const uid = (): string => `${Date.now()}`.slice(-7) + Math.random().toString(36).slice(2, 5)

/** The Pretty response body as the user reads it (Monaco renders spaces as NBSP). */
async function responseBodyText(page: Page): Promise<string> {
  const text = await page
    .getByTestId('res-body-content')
    .locator('.view-lines')
    .first()
    .innerText()
    .catch(() => '')
  return text.replace(/\u00a0/g, ' ')
}

/** New HTTP tab, GET `url`, Send; returns once the status is on screen. */
async function sendGet(page: Page, url: string): Promise<number> {
  await openHttpRequestTab(page)
  await fillUrl(page, url)
  await clickSend(page)
  const status = await waitForResponseStatus(page)
  await page.getByTestId('res-tab-body').click()
  return status
}

uiTest.describe('Issue #333 — cookies set by a redirect hop are kept', () => {
  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
  })

  uiTest(
    '302 + Set-Cookie → /cookies shows it; a later /cookies request still sends it',
    async ({ window }) => {
      const name = `session${uid()}`
      const cookie = `"${name}": "abc123"`
      const echo = localHttpBin()
      const projectId = await getActiveProjectId(window)
      let removed = false

      try {
        // 1. The redirecting request, Follow redirects on (the default).
        await openHttpRequestTab(window)
        await fillUrl(window, `${echo}/cookies/set?${name}=abc123`)
        await clickRequestTab(window, 'settings')
        await expect(window.getByTestId('settings-follow-redirects')).toBeChecked()
        await clickSend(window)
        expect(await waitForResponseStatus(window)).toBe(200)
        await window.getByTestId('res-tab-body').click()
        // The final hop is /cookies: the cookie rode on the redirected request.
        await expect.poll(() => responseBodyText(window), { timeout: 15_000 }).toContain(cookie)

        // 2. A later request to the same host sends it from the jar.
        expect(await sendGet(window, `${echo}/cookies`)).toBe(200)
        await expect.poll(() => responseBodyText(window), { timeout: 15_000 }).toContain(cookie)

        // Take it back: an expired Set-Cookie on a redirect hop removes it too.
        expect(await sendGet(window, `${echo}/cookies/delete?${name}`)).toBe(200)
        await expect
          .poll(() => responseBodyText(window), { timeout: 15_000 })
          .toContain('"cookies"')
        expect(await responseBodyText(window)).not.toContain(name)
        expect(await sendGet(window, `${echo}/cookies`)).toBe(200)
        await expect
          .poll(() => responseBodyText(window), { timeout: 15_000 })
          .toContain('"cookies"')
        expect(await responseBodyText(window)).not.toContain(name)
        removed = true
      } finally {
        await closeAllTabs(window).catch(() => {})
        if (!removed) {
          // The same request through the app's engine and this project's jar.
          await sendRequest(window, {
            method: 'GET',
            url: `${echo}/cookies/delete?${name}`,
            projectId,
          }).catch(() => {})
        }
      }
    },
  )
})
