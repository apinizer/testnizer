/**
 * MST-046 — Cookie jar set + resend
 */
import { expect } from '@playwright/test'
import { uiTest } from './_setup'
import { dismissOverlays } from '../../helpers/ui/bootstrap'
import { sendViaIpc } from '../../helpers/ui/assert-ipc'
import { localHttpBin } from '../../helpers/test-servers'

const http = () => localHttpBin()

uiTest.describe('Tur1 — HTTP cookies [MST-046]', () => {
  uiTest('MST-046 Set-Cookie from server is sent on follow-up request', async ({ window }) => {
    await dismissOverlays(window)
    const base = http()
    // A per-run value, so a cookie left in the jar by an earlier run cannot pass this.
    const value = `jar1-${Date.now().toString(36)}`
    // 302 + Set-Cookie: k=e2e, v=<value> → /cookies (the hop's cookies are kept, issue #333).
    const set = await sendViaIpc(window, {
      method: 'GET',
      url: `${base}/cookies/set?k=e2e&v=${value}`,
    })
    expect(set.status).toBe(200)

    // The follow-up request carries both cookies from the jar; /cookies echoes them.
    const jar = await sendViaIpc(window, { method: 'GET', url: `${base}/cookies` })
    expect(jar.status).toBe(200)
    const body = (typeof jar.body === 'string' ? JSON.parse(jar.body) : jar.body) as {
      cookies: Record<string, string>
    }
    expect(body.cookies).toMatchObject({ k: 'e2e', v: value })
  })
})
