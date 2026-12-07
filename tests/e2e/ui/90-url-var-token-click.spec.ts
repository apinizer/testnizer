/**
 * A click on a `{{var}}` token in the URL bar edits the URL.
 *
 * The token is coloured by an overlay over the real <input>; its span took
 * pointer events (for the hover card) and swallowed the click: the input
 * stayed unfocused, typed keys went nowhere, and a click on the token while
 * editing blurred the input. Real mouse clicks at the token's box, on a
 * production build.
 *
 * Cleanup: the unsaved tab is closed.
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
import { fillUrl } from '../helpers/ui/request-flow'

const TOKEN = '{{tokenVar}}'
const URL = `http://127.0.0.1:9/a?v=${TOKEN}&w=1`
const TOKEN_START = URL.indexOf(TOKEN)
const TOKEN_END = TOKEN_START + TOKEN.length

const urlInput = (page: Page) => page.getByTestId('url-input')

async function caret(page: Page): Promise<{ focused: boolean; start: number; end: number }> {
  return urlInput(page).evaluate((el) => {
    const input = el as HTMLInputElement
    return {
      focused: document.activeElement === input,
      start: input.selectionStart ?? -1,
      end: input.selectionEnd ?? -1,
    }
  })
}

/**
 * The centre of the token's box: the overlay span next to the URL input (the
 * Params table colours the same token in its own field, so scope to the bar).
 */
async function tokenCentre(page: Page): Promise<{ x: number; y: number }> {
  const token = urlInput(page)
    .locator('xpath=..')
    .locator('span', { hasText: /^\{\{tokenVar\}\}$/ })
  await expect(token).toHaveCount(1)
  const box = (await token.boundingBox())!
  // Only the part of the token inside the field is on screen (a narrow window
  // can scroll it): aim at the middle of that part.
  const field = (await urlInput(page).boundingBox())!
  const left = Math.max(box.x, field.x + 2)
  const right = Math.min(box.x + box.width, field.x + field.width - 2)
  expect(right).toBeGreaterThan(left)
  return { x: (left + right) / 2, y: box.y + box.height / 2 }
}

uiTest.describe('URL bar — a click on a {{var}} token edits the URL', () => {
  uiTest.beforeEach(async ({ window }) => {
    await dismissOverlays(window)
    await ensureCanonicalProject(window)
    await navigateSidebar(window, 'apis')
    await closeAllTabs(window)
    await openHttpRequestTab(window)
    await fillUrl(window, URL)
    await expect(urlInput(window)).toHaveValue(URL)
  })
  uiTest.afterEach(async ({ window }) => {
    await closeAllTabs(window)
  })

  uiTest('click on the token: focus and caret inside it, the typed key lands there', async ({
    window,
  }) => {
    await urlInput(window).evaluate((el) => (el as HTMLInputElement).blur())
    const { x, y } = await tokenCentre(window)
    await window.mouse.click(x, y)

    const at = await caret(window)
    expect(at.focused).toBe(true)
    expect(at.start).toBeGreaterThan(TOKEN_START)
    expect(at.start).toBeLessThan(TOKEN_END)

    await window.keyboard.type('Z')
    await expect(urlInput(window)).toHaveValue(`${URL.slice(0, at.start)}Z${URL.slice(at.start)}`)
  })

  uiTest('click on the token while editing keeps the focus and moves the caret', async ({
    window,
  }) => {
    await urlInput(window).focus()
    await urlInput(window).press('End')
    expect((await caret(window)).start).toBe(URL.length)

    const { x, y } = await tokenCentre(window)
    await window.mouse.click(x, y)
    const at = await caret(window)
    expect(at.focused).toBe(true)
    expect(at.start).toBeGreaterThan(TOKEN_START)
    expect(at.start).toBeLessThan(TOKEN_END)
  })

  uiTest('double-click on the token selects inside it', async ({ window }) => {
    const { x, y } = await tokenCentre(window)
    await window.mouse.dblclick(x, y)
    const at = await caret(window)
    expect(at.focused).toBe(true)
    expect(at.end).toBeGreaterThan(at.start)
    expect(at.start).toBeGreaterThanOrEqual(TOKEN_START)
    expect(at.end).toBeLessThanOrEqual(TOKEN_END)
  })

  uiTest('the pointer over the token still shows its card; away from it, the card goes', async ({
    window,
  }) => {
    const { x, y } = await tokenCentre(window)
    await window.mouse.move(x, y)
    const card = window.getByTestId('var-hover-card')
    await expect(card).toBeVisible()
    await expect(card).toContainText('tokenVar')

    // Off the token, along the URL's plain text (away from the card below it).
    const box = (await urlInput(window).boundingBox())!
    await window.mouse.move(box.x + 12, box.y + box.height / 2)
    await expect(card).toBeHidden()
  })
})
