import type { Page } from '@playwright/test'
import { expect } from '@playwright/test'

export const E2E_PROJECT_NAME = 'E2E Test Project'

/**
 * Headline text the production ErrorBoundary renders when a child screen throws
 * on mount (src/renderer/components/shared/ErrorBoundary.tsx). This is the SAME
 * marker the RTL smoke harness (tests/renderer/screens/_mount.tsx) keys on — if
 * the boundary copy ever changes, update it in all three places together.
 */
export const ERROR_BOUNDARY_MARKER = 'Testnizer hit a render error'

/**
 * Assert the ErrorBoundary recovery panel is NOT showing — i.e. the current
 * screen mounted without throwing. Cheap: a plain text-count check against the
 * boundary's stable headline. Call after every navigation / editor / modal open
 * in the coverage sweeps.
 */
export async function expectNoErrorBoundary(page: Page): Promise<void> {
  await expect(page.getByText(ERROR_BOUNDARY_MARKER)).toHaveCount(0)
}

/** Wait until preload IPC bridge is ready. */
export async function waitForApiBridge(page: Page): Promise<void> {
  await page.waitForFunction(
    () => !!(window as unknown as Window & { api?: { eula?: unknown } }).api?.eula,
    {
      timeout: 30_000,
    },
  )
}

/** Accept EULA gate via UI (checkbox + Accept). */
export async function acceptEula(page: Page): Promise<void> {
  const gate = page.getByTestId('eula-gate')
  // optional: the EULA gate only exists on a first launch; the Accept steps below prove it when it is there
  const visible = await gate.isVisible().catch(() => false)
  if (!visible) return

  const checkbox = page.getByTestId('eula-accept-checkbox')
  // Yoğun paralel başlangıçta (4 worker × ilk açılış) stability penceresi
  // kaçabiliyor — koordinat tabanlı check() yerine dispatchEvent fallback'i.
  await checkbox.check({ timeout: 15_000 }).catch(async () => {
    await checkbox.dispatchEvent('click')
  })
  await expect(checkbox).toBeChecked({ timeout: 5_000 })
  await page.getByTestId('eula-accept-btn').click()
  await expect(gate).toBeHidden({ timeout: 15_000 })
}

/** First-launch welcome screen — continue without password. */
export async function loginAsGuest(page: Page): Promise<void> {
  const guestBtn = page.getByTestId('login-continue-anonymous')
  const quickTest = page.getByRole('button', { name: /Quick Test/i })

  // optional: the welcome screen is skipped when a session already exists, and older shells show Quick Test instead of the guest button; the wait below proves the app got past it either way
  if (await guestBtn.isVisible().catch(() => false)) {
    await guestBtn.click()
  } else if (await quickTest.isVisible().catch(() => false)) {
    await quickTest.click()
  }

  await page.waitForFunction(
    () => {
      const body = document.body.innerText
      return (
        body.includes('New Project') ||
        body.includes('Create New Project') ||
        body.includes('APIs') ||
        body.includes('Send')
      )
    },
    { timeout: 20_000 },
  )
}

/**
 * Create and open a local HTTP project from Project Home.
 *
 * Issue #326: a relaunch or a renderer reload on a used profile reopens the
 * last projects, so the app may come up on the workbench instead of Project
 * Home. The project already active → done; open in the header → switch to it;
 * otherwise go Home and continue from there.
 */
export async function createAndOpenProject(page: Page, name = E2E_PROJECT_NAME): Promise<void> {
  const workbench = page.getByTestId('workbench')
  await expect(page.getByTestId('project-home').or(workbench)).toBeVisible({ timeout: 20_000 })
  // optional: the workbench is only up when the startup restore reopened a project; Project Home otherwise
  if (await workbench.isVisible().catch(() => false)) {
    const tab = page.locator(`[data-testid="header-project-tab"][title="${name}"]`).first()
    if ((await tab.count()) > 0) {
      if ((await tab.getAttribute('data-active')) !== 'true') await tab.click()
      await expect(tab).toHaveAttribute('data-active', 'true', { timeout: 10_000 })
      await expect(page.getByTestId('nav-apis')).toBeVisible({ timeout: 15_000 })
      return
    }
    await page.getByTestId('header-home').click()
    await expect(page.getByTestId('project-home')).toBeVisible({ timeout: 10_000 })
  }

  const existing = page.getByTestId('project-card').filter({ hasText: name })
  if (
    // optional: reuse the project card when it exists, create it otherwise; nav-apis must be visible either way
    await existing
      .first()
      .isVisible()
      .catch(() => false)
  ) {
    await existing.first().click()
    await expect(page.getByTestId('nav-apis')).toBeVisible({ timeout: 15_000 })
    return
  }

  await page.getByTestId('home-new-project').click()
  await expect(page.getByTestId('new-project-modal')).toBeVisible()

  // Step 1 — source defaults to "Create New"
  await page.getByTestId('new-project-next').click()

  // Step 2 — names required
  await page.getByTestId('new-project-display-name').fill(name)
  await page.getByTestId('new-project-name').fill(name.replace(/\s+/g, '-').toLowerCase())
  await page.getByTestId('new-project-next').click()

  // Step 3 — create
  await page.getByTestId('new-project-create').click()
  await expect(page.getByTestId('new-project-modal')).toBeHidden({ timeout: 30_000 })
  await expect(page.getByTestId('nav-apis')).toBeVisible({ timeout: 15_000 })
}

/** Full cold-start bootstrap: EULA → guest → project workbench. */
export async function bootstrapWorkbench(page: Page): Promise<void> {
  await waitForApiBridge(page)
  await acceptEula(page)
  await loginAsGuest(page)
  await createAndOpenProject(page)
}

/**
 * Ensure the canonical E2E project is open AND active in the UI.
 * Worker-scoped app fixture means earlier tests may have switched/created
 * projects — without this, IPC writes (getActiveProjectId) and the visible
 * tree can point at different projects.
 */
export async function ensureCanonicalProject(page: Page): Promise<void> {
  const tab = page.locator(`[data-testid="header-project-tab"][title="${E2E_PROJECT_NAME}"]`)
  if ((await tab.count()) > 0) {
    if ((await tab.first().getAttribute('data-active')) !== 'true') {
      await tab.first().click()
      await page.waitForTimeout(300)
    }
  } else {
    // Tab was closed by a previous test — reopen from Project Home. When no
    // project is active the app is ALREADY on Project Home (no Header / no
    // header-home is rendered), so only click header-home when it exists.
    // optional: already on Project Home when no project is active; header-home is only clicked otherwise
    const onProjectHome = await page
      .getByTestId('project-home')
      .isVisible()
      .catch(() => false)
    if (!onProjectHome) {
      await page.getByTestId('header-home').click()
    }
    await createAndOpenProject(page)
  }
  await expect(tab.first()).toHaveAttribute('data-active', 'true', { timeout: 10_000 })
  // Stale tree filter from a previous test hides nodes — clear when present.
  const treeSearch = page.getByTestId('tree-search')
  // optional: clears a stale tree filter when the search box is on screen
  if (await treeSearch.isVisible().catch(() => false)) {
    await treeSearch.fill('')
  }
}

/** Dismiss stacked modals / palette. */
export async function dismissOverlays(page: Page): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(150)
  }
}

/**
 * Close every open workbench tab.
 *
 * These UI specs share ONE Electron instance, so tabs opened by an earlier test
 * stay on screen for the next one — and a tool that has its own search box then
 * makes `input[placeholder*="Search"]` ambiguous (Playwright strict mode) or
 * puts a second match in front of the one the test meant. Starting each
 * tool/panel test from an empty workbench removes that whole class.
 */
export async function closeAllTabs(page: Page): Promise<void> {
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  // Two ways this used to give up silently, both of which left tabs on screen
  // and made the CALLER fail with an unrelated-looking assertion (MST-179 hunted
  // a Tests HOME screen that open tabs were covering):
  //
  //   1. A fixed 40-iteration cap. Nothing closes 41 tabs, and by the tail of
  //      the ~736-case sweep far more than 40 have piled up.
  //   2. A DIRTY tab. Cmd+W on one opens the unsaved-changes dialog, and every
  //      subsequent Cmd+W then goes into the MODAL — so the loop burned every
  //      iteration pressing a shortcut at a dialog that only has buttons.
  //
  // Prefer the app's own bulk action: one right-click instead of hundreds of
  // Cmd+W round-trips (by the tail of the sweep the loop below took ~90s), and
  // "Force" is dirty-tab-proof by construction.
  const open = await page
    .getByTestId('endpoint-tab')
    .count()
    .catch(() => 0)
  if (open === 0) return
  try {
    await page.getByTestId('endpoint-tab').first().click({ button: 'right' })
    const force = page.getByRole('button', { name: /Force Close All Tabs/i })
    await force.waitFor({ state: 'visible', timeout: 2_000 })
    await force.click()
    await expect(page.getByTestId('endpoint-tab')).toHaveCount(0, { timeout: 5_000 })
    return
  } catch {
    // Menu unavailable (no tab bar on this screen, menu markup changed) — fall
    // through to the keyboard path below.
    await page.keyboard.press('Escape').catch(() => {})
  }

  for (let i = 0; i < open * 2 + 10; i++) {
    const tabs = await page
      .getByTestId('endpoint-tab')
      .count()
      .catch(() => 0)
    if (tabs === 0) return
    await page.keyboard.press(`${mod}+KeyW`)
    await page.waitForTimeout(80)

    const discard = page.getByTestId('unsaved-discard-btn')
    // optional: cleanup in closeAllTabs: the discard dialog only shows for dirty tabs
    if (await discard.isVisible().catch(() => false)) {
      await discard.click().catch(() => {})
      await page.waitForTimeout(80)
    }
  }
}

/** Open command palette (Cmd/Ctrl+K). */
export async function openCommandPalette(page: Page): Promise<void> {
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.press(`${mod}+KeyK`)
  await page.waitForTimeout(200)
  await expect(page.getByTestId('command-palette')).toBeVisible({ timeout: 5_000 })
}

/** Command palette search input — scoped to avoid matching tree-search. */
export function commandPaletteInput(page: Page) {
  return page.getByTestId('command-palette').locator('[cmdk-input]')
}

export async function fillCommandPalette(page: Page, query: string): Promise<void> {
  await commandPaletteInput(page).fill(query)
}

/** Navigate icon sidebar page. */
export async function navigateSidebar(
  page: Page,
  pageId: 'apis' | 'tests' | 'mocks' | 'history' | 'tools' | 'security' | 'settings',
): Promise<void> {
  await page.getByTestId(`nav-${pageId}`).click()
}

/** Open a new HTTP request tab from the (+) dropdown. */
export async function openHttpRequestTab(page: Page): Promise<void> {
  await page.getByTestId('new-dropdown-btn').click()
  await expect(page.getByTestId('new-dropdown-menu')).toBeVisible()
  await page
    .getByTestId('new-dropdown-menu')
    .getByRole('button', { name: /^HTTP$/i })
    .click()
}

/** Open New (+) dropdown and pick an item by visible label. */
export async function openNewDropdownItem(page: Page, label: RegExp | string): Promise<void> {
  await page.getByTestId('new-dropdown-btn').click()
  const menu = page.getByTestId('new-dropdown-menu')
  await expect(menu).toBeVisible()
  await menu.getByRole('button', { name: label }).click()
}
