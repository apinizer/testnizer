import { create } from 'zustand'
import type { Theme, Language } from '../types'
import type { CurlDialect } from '../../shared/curl/types'
import type { CodegenOptionValue, CodegenOptions } from '../../shared/codegen/types'

/** Generate Code selection (issue #280). */
export interface CodegenSelection {
  language: string
  variantByLanguage: Record<string, string>
  optionsByVariant: Record<string, CodegenOptions>
}
import { setLocale as setI18nLocale } from '../lib/i18n'

type Locale = Language
import type { SidebarPage } from '../lib/sidebar-pages'
export type RightPanelTab = 'variables' | 'code'

/** Settings sections that `openSettingsAt` can open with (see `settingsFocus`). */
export type SettingsFocus = 'appPasswordSet' | 'appPassword'

/** Project settings panes `openProjectSettingsAt` can open on (`projectSettingsFocus`). */
export type ProjectSettingsFocus = 'authorization'

// Preset font stacks offered as quick picks. The stored `fontFamily` is always
// a raw CSS font-family value — users may type any stack they like.
// `labelKey`: an ordinary word, translated where the preset renders; `label`
// is a font name shown as-is.
export const FONT_PRESETS: Array<{ id: string; label: string; labelKey?: string; stack: string }> =
  [
    {
      id: 'inter',
      label: 'Inter',
      stack: "Inter, -apple-system, 'Segoe UI', system-ui, sans-serif",
    },
    {
      id: 'system',
      label: 'System',
      labelKey: 'settings.fontSystem',
      stack: "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif",
    },
    { id: 'sfpro', label: 'SF Pro', stack: "'SF Pro Text', -apple-system, system-ui, sans-serif" },
    {
      id: 'roboto',
      label: 'Roboto',
      stack: "Roboto, 'Helvetica Neue', Helvetica, Arial, sans-serif",
    },
    {
      id: 'jetbrains',
      label: 'JetBrains Mono',
      stack: "'JetBrains Mono', 'SF Mono', Menlo, Monaco, Consolas, monospace",
    },
  ]
export const DEFAULT_FONT_FAMILY = FONT_PRESETS[0].stack

interface UIStore {
  theme: Theme
  locale: Locale
  fontSize: number
  fontFamily: string
  accentColor: string
  leftPanelWidth: number
  rightPanelWidth: number
  /** Response Headers table KEY-column width, as a percentage (issue #20). */
  responseHeaderKeyWidth: number
  /** Request Params/Headers table KEY-column width, as a percentage (issues #36/#37). */
  requestKeyColWidth: number
  splitPosition: number
  isLeftPanelCollapsed: boolean
  activeSidebarPage: SidebarPage
  showImportModal: boolean
  // When the import modal opens with a pre-selected format ID, ImportModal
  // skips step 1 (format picker) and lands the user directly on step 2
  // (file / URL source). Cleared on close.
  importModalInitialFormatId: string | null
  showEnvironmentModal: boolean
  showSettingsModal: boolean
  /**
   * A Settings section to open with. Consumed once by the section.
   * - 'appPasswordSet': the header menu's "Set a password…" → the inline Set form.
   * - 'appPassword': the header menu's "Manage password…" (issue #268) → scroll
   *   to the App password section without opening a form (Change / Turn off).
   */
  settingsFocus: SettingsFocus | null
  showCodeGenerator: boolean
  /**
   * The cURL snippet variant (issue #279) — shell + single / multi-line.
   * Shared by the Generate Code modal and the right panel's Code pane;
   * session-only (not persisted).
   */
  curlSnippet: { dialect: CurlDialect; multiLine: boolean }
  /**
   * Generate Code selection (issue #280): the language, the variant chosen per
   * language and the options changed per variant. The cURL language's variant
   * and its Multi-line option stay in `curlSnippet`. Shared by the modal and
   * the right panel; session-only (not persisted), like `curlSnippet`.
   */
  codegen: CodegenSelection
  showUpdateModal: boolean
  showSaveModal: boolean
  showNewProjectModal: boolean
  showEndpointSaveModal: boolean
  showProjectDetailModal: boolean
  /**
   * The pane Project settings opens on, read once when it opens; null =
   * Overview. Set by the APIs tree root's "Project settings" (issue #368).
   */
  projectSettingsFocus: ProjectSettingsFocus | null
  showHistoryPanel: boolean
  showConsolePanel: boolean
  consolePanelMaximized: boolean
  /**
   * Live height of the Console drawer, in px.
   *
   * The panel is positioned absolutely so it can slide over the footer, which
   * means it does NOT shrink the workbench on its own. AppShell reserves this
   * many pixels at the bottom of the body instead. Without that the content
   * area still measured full-height, so its `overflow-auto` never overflowed:
   * no scrollbar appeared and everything below the drawer was simply
   * unreachable — the Runner's "Run teardown script" box could not be scrolled
   * to or typed into while the Console was open (reported 5 Aug). It lives in
   * the store rather than in ConsolePanel because the reserving element is a
   * sibling, and it must track the drag handle live.
   */
  consolePanelHeight: number
  showProfileModal: boolean
  showAboutModal: boolean
  showEnterpriseModal: boolean
  showCommandPalette: boolean
  showShortcutCheatsheet: boolean
  gitLoading: string | null // null = idle, string = message to display
  /** Global transient status message (footer/header) with TTL auto-clear. */
  statusMessage: string | null
  addEndpointsSuiteId: string | null
  addEndpointsSuiteName: string | null
  /**
   * The USER's preference for the Variables/Code panel, persisted as
   * `ui.rightPanelCollapsed` (issue #257). Starts collapsed: a user with no
   * saved preference never sees the panel flash open and closed.
   */
  rightPanelCollapsed: boolean
  /**
   * Transient auto-collapse while the request editor is too narrow (issue
   * #251, `lib/use-narrow-layout.ts`). Never persisted. Read the panel's
   * visibility through `selectRightPanelCollapsed`, not either flag alone.
   */
  rightPanelNarrowCollapsed: boolean
  rightPanelTab: RightPanelTab

  setTheme: (theme: Theme) => void
  setLocale: (locale: Locale) => void
  setFontSize: (size: number) => void
  setFontFamily: (value: string) => void
  setAccentColor: (color: string) => void
  hydrateFromSettings: () => Promise<void>
  setLeftPanelWidth: (width: number) => void
  setRightPanelWidth: (width: number) => void
  /** Persist the current left/right panel widths (called once on drag end). */
  commitPanelWidths: () => void
  /** Live setter while dragging the response Headers KEY column (issue #20). */
  setResponseHeaderKeyWidth: (pct: number) => void
  /** Persist the response Headers KEY-column width (called once on drag end). */
  commitResponseHeaderKeyWidth: () => void
  /** Live setter while dragging the request Params/Headers KEY column (issues #36/#37). */
  setRequestKeyColWidth: (pct: number) => void
  /** Persist the request table KEY-column width (called once on drag end). */
  commitRequestKeyColWidth: () => void
  setSplitPosition: (position: number) => void
  toggleLeftPanel: () => void
  setLeftPanelCollapsed: (collapsed: boolean) => void
  setActiveSidebarPage: (page: SidebarPage) => void
  setShowImportModal: (show: boolean, initialFormatId?: string | null) => void
  setShowEnvironmentModal: (show: boolean) => void
  setShowSettingsModal: (show: boolean) => void
  /** Opens Settings at a section (`settingsFocus`). */
  openSettingsAt: (focus: SettingsFocus) => void
  setShowCodeGenerator: (show: boolean) => void
  setCurlSnippet: (patch: Partial<{ dialect: CurlDialect; multiLine: boolean }>) => void
  setCodegenLanguage: (language: string) => void
  setCodegenVariant: (language: string, variantId: string) => void
  setCodegenOption: (variantId: string, optionId: string, value: CodegenOptionValue) => void
  resetCodegenOptions: (variantId: string) => void
  setShowUpdateModal: (show: boolean) => void
  setShowSaveModal: (show: boolean) => void
  setShowNewProjectModal: (show: boolean) => void
  setShowEndpointSaveModal: (show: boolean) => void
  setShowProjectDetailModal: (show: boolean) => void
  /** Opens Project settings on a pane (`projectSettingsFocus`). */
  openProjectSettingsAt: (focus: ProjectSettingsFocus) => void
  setShowHistoryPanel: (show: boolean) => void
  setShowConsolePanel: (show: boolean) => void
  toggleConsolePanel: () => void
  toggleConsolePanelMaximized: () => void
  setConsolePanelHeight: (height: number) => void
  setShowProfileModal: (show: boolean) => void
  setShowAboutModal: (show: boolean) => void
  setShowEnterpriseModal: (show: boolean) => void
  setShowCommandPalette: (show: boolean) => void
  setShowShortcutCheatsheet: (show: boolean) => void
  setGitLoading: (msg: string | null) => void
  /**
   * Transient bottom-of-screen / header status message. Auto-clears after
   * `ttlMs` (default 6 s) so a previous import banner can never get stuck
   * on screen — v1.3.1 B18 ("Oracle Employee (imported)" persisted across
   * a subsequent Insomnia import).
   */
  setStatusMessage: (text: string | null, ttlMs?: number) => void
  setAddEndpointsSuite: (suiteId: string | null, suiteName?: string | null) => void
  setRightPanelCollapsed: (collapsed: boolean) => void
  /** Auto-collapse flag only — never touches the preference, never persists. */
  setRightPanelNarrowCollapsed: (collapsed: boolean) => void
  toggleRightPanel: () => void
  setRightPanelTab: (tab: RightPanelTab) => void
}

/**
 * Whether the right panel is collapsed as the user SEES it: their own
 * preference OR the narrow-editor auto-collapse (issue #251). Every reader of
 * the panel's visibility goes through this selector.
 */
export function selectRightPanelCollapsed(
  s: Pick<UIStore, 'rightPanelCollapsed' | 'rightPanelNarrowCollapsed'>,
): boolean {
  return s.rightPanelCollapsed || s.rightPanelNarrowCollapsed
}

function applyTheme(theme: Theme): void {
  const resolved =
    theme === 'system'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light'
      : theme
  document.documentElement.setAttribute('data-theme', resolved)
}

function applyFontFamily(value: string): void {
  const stack = value && value.trim().length > 0 ? value : DEFAULT_FONT_FAMILY
  document.documentElement.style.setProperty('--font-sans', stack)
}

function applyFontSize(size: number): void {
  const clamped = Math.max(10, Math.min(20, size))
  document.documentElement.style.setProperty('--font-size-base', `${clamped}px`)
  // Also set root font-size as a safety net so anything relying on rem inherits
  document.documentElement.style.fontSize = `${clamped}px`
}

function applyAccent(color: string): void {
  document.documentElement.style.setProperty('--accent', color)
  document.documentElement.style.setProperty('--accent-text', color)
  document.documentElement.style.setProperty('--send-bg', color)
}

// Safe settings bridge
function settingsApi() {
  return window.api?.settings ?? null
}
async function persistSetting(key: string, value: unknown): Promise<void> {
  try {
    await settingsApi()?.set?.(key, value)
  } catch {
    /* noop */
  }
}

export const useUIStore = create<UIStore>((set, get) => ({
  theme: 'light',
  locale: 'en' as Locale,
  fontSize: 13,
  fontFamily: DEFAULT_FONT_FAMILY,
  accentColor: '#2D5FA0',
  leftPanelWidth: 300,
  rightPanelWidth: 300,
  responseHeaderKeyWidth: 35,
  requestKeyColWidth: 30,
  splitPosition: 50,
  isLeftPanelCollapsed: false,
  activeSidebarPage: 'apis',
  showImportModal: false,
  importModalInitialFormatId: null,
  showEnvironmentModal: false,
  showSettingsModal: false,
  settingsFocus: null,
  showCodeGenerator: false,
  curlSnippet: { dialect: 'bash', multiLine: true },
  codegen: { language: 'curl', variantByLanguage: {}, optionsByVariant: {} },
  showUpdateModal: false,
  showSaveModal: false,
  showNewProjectModal: false,
  showEndpointSaveModal: false,
  showProjectDetailModal: false,
  projectSettingsFocus: null,
  showHistoryPanel: false,
  showConsolePanel: false,
  consolePanelMaximized: false,
  consolePanelHeight: 280,
  showProfileModal: false,
  showAboutModal: false,
  showEnterpriseModal: false,
  showCommandPalette: false,
  showShortcutCheatsheet: false,
  gitLoading: null,
  statusMessage: null,
  addEndpointsSuiteId: null,
  addEndpointsSuiteName: null,
  rightPanelCollapsed: true,
  rightPanelNarrowCollapsed: false,
  rightPanelTab: 'variables',

  setTheme: (theme) => {
    applyTheme(theme)
    set({ theme })
    void persistSetting('ui.theme', theme)
  },

  setLocale: (locale) => {
    setI18nLocale(locale)
    set({ locale })
    void persistSetting('ui.locale', locale)
  },

  setFontSize: (size) => {
    const clamped = Math.max(10, Math.min(20, size))
    applyFontSize(clamped)
    set({ fontSize: clamped })
    void persistSetting('ui.fontSize', clamped)
  },

  setFontFamily: (value) => {
    applyFontFamily(value)
    set({ fontFamily: value })
    void persistSetting('ui.fontFamily', value)
  },

  setAccentColor: (color) => {
    applyAccent(color)
    set({ accentColor: color })
    void persistSetting('ui.accentColor', color)
  },

  hydrateFromSettings: async () => {
    try {
      const api = settingsApi()
      if (!api?.get) return
      const keys = [
        'ui.theme',
        'ui.locale',
        'ui.fontSize',
        'ui.fontFamily',
        'ui.accentColor',
        'ui.leftPanelWidth',
        'ui.rightPanelWidth',
        'ui.responseHeaderKeyWidth',
        'ui.requestKeyColWidth',
        'ui.leftPanelCollapsed',
        'ui.rightPanelCollapsed',
      ] as const
      const results = await Promise.all(keys.map((k) => api.get!(k)))
      const [
        themeRes,
        localeRes,
        sizeRes,
        familyRes,
        accentRes,
        leftWRes,
        rightWRes,
        hdrKeyWRes,
        reqKeyWRes,
        leftCollapsedRes,
        rightCollapsedRes,
      ] = results
      const patch: Partial<UIStore> = {}
      const themeVal = themeRes?.data as Theme | undefined
      if (themeVal === 'light' || themeVal === 'dark' || themeVal === 'system') {
        applyTheme(themeVal)
        patch.theme = themeVal
      } else {
        applyTheme('light')
      }
      const localeVal = localeRes?.data as Locale | undefined
      if (localeVal === 'en' || localeVal === 'tr') {
        setI18nLocale(localeVal)
        patch.locale = localeVal
      }
      const sizeVal = sizeRes?.data
      if (typeof sizeVal === 'number' && sizeVal >= 10 && sizeVal <= 20) {
        applyFontSize(sizeVal)
        patch.fontSize = sizeVal
      } else {
        applyFontSize(13)
      }
      const familyVal = familyRes?.data
      if (typeof familyVal === 'string' && familyVal.trim().length > 0) {
        applyFontFamily(familyVal)
        patch.fontFamily = familyVal
      } else {
        applyFontFamily(DEFAULT_FONT_FAMILY)
      }
      const accentVal = accentRes?.data
      if (typeof accentVal === 'string' && /^#[0-9a-fA-F]{6}$/.test(accentVal)) {
        applyAccent(accentVal)
        patch.accentColor = accentVal
      }
      const leftW = leftWRes?.data
      if (typeof leftW === 'number' && leftW >= 200 && leftW <= 600) patch.leftPanelWidth = leftW
      const rightW = rightWRes?.data
      if (typeof rightW === 'number' && rightW >= 240 && rightW <= 600)
        patch.rightPanelWidth = rightW
      const hdrKeyW = hdrKeyWRes?.data
      if (typeof hdrKeyW === 'number' && hdrKeyW >= 15 && hdrKeyW <= 70)
        patch.responseHeaderKeyWidth = hdrKeyW
      const reqKeyW = reqKeyWRes?.data
      if (typeof reqKeyW === 'number' && reqKeyW >= 15 && reqKeyW <= 60)
        patch.requestKeyColWidth = reqKeyW
      const leftCollapsed = leftCollapsedRes?.data
      if (typeof leftCollapsed === 'boolean') patch.isLeftPanelCollapsed = leftCollapsed
      // Issue #257: nothing saved (or garbage) = collapsed, the new default.
      const rightCollapsed = rightCollapsedRes?.data
      patch.rightPanelCollapsed = typeof rightCollapsed === 'boolean' ? rightCollapsed : true
      set(patch)
    } catch {
      /* noop */
    }
  },

  // Live setters during a drag — set-only (no persist) so dragging stays
  // smooth. `commitPanelWidths` persists the final values once on mouse-up.
  setLeftPanelWidth: (width) => set({ leftPanelWidth: Math.max(200, Math.min(600, width)) }),

  setRightPanelWidth: (width) => set({ rightPanelWidth: Math.max(240, Math.min(600, width)) }),

  commitPanelWidths: () => {
    const { leftPanelWidth, rightPanelWidth } = get()
    void persistSetting('ui.leftPanelWidth', leftPanelWidth)
    void persistSetting('ui.rightPanelWidth', rightPanelWidth)
  },

  setResponseHeaderKeyWidth: (pct) =>
    set({ responseHeaderKeyWidth: Math.max(15, Math.min(70, pct)) }),

  commitResponseHeaderKeyWidth: () => {
    void persistSetting('ui.responseHeaderKeyWidth', get().responseHeaderKeyWidth)
  },

  setRequestKeyColWidth: (pct) => set({ requestKeyColWidth: Math.max(15, Math.min(60, pct)) }),

  commitRequestKeyColWidth: () => {
    void persistSetting('ui.requestKeyColWidth', get().requestKeyColWidth)
  },

  setSplitPosition: (position) => set({ splitPosition: Math.max(22, Math.min(78, position)) }),

  // Collapsed state survives a restart (issue #202), persisted like the width.
  toggleLeftPanel: () => get().setLeftPanelCollapsed(!get().isLeftPanelCollapsed),

  setLeftPanelCollapsed: (collapsed) => {
    set({ isLeftPanelCollapsed: collapsed })
    void persistSetting('ui.leftPanelCollapsed', collapsed)
  },

  setActiveSidebarPage: (page) => {
    // The sidebar page only swaps the LEFT panel (tree/tools). Open tabs and the
    // active tab are global (one strip shared across pages), so a page switch
    // must NOT touch the tabs store — that previously hid/deselected request
    // tabs and lost unsaved edits when you clicked e.g. Tools.
    set((state) => ({
      activeSidebarPage: page,
      // Tests-only overlays must not survive a workbench switch — otherwise
      // the Workbench keeps rendering the AddEndpoints view over the new page.
      addEndpointsSuiteId: page === 'tests' ? state.addEndpointsSuiteId : null,
      addEndpointsSuiteName: page === 'tests' ? state.addEndpointsSuiteName : null,
    }))
  },

  setShowImportModal: (show, initialFormatId) =>
    set({
      showImportModal: show,
      // Reset on close so a later "plain" open of the modal lands back on
      // step 1; preserve only when explicitly provided.
      importModalInitialFormatId: show ? (initialFormatId ?? null) : null,
    }),
  setShowEnvironmentModal: (show) => set({ showEnvironmentModal: show }),
  setShowSettingsModal: (show) =>
    set(show ? { showSettingsModal: true } : { showSettingsModal: false, settingsFocus: null }),
  openSettingsAt: (focus) => set({ showSettingsModal: true, settingsFocus: focus }),
  setShowCodeGenerator: (show) => set({ showCodeGenerator: show }),
  setCurlSnippet: (patch) => set((s) => ({ curlSnippet: { ...s.curlSnippet, ...patch } })),
  setCodegenLanguage: (language) => set((s) => ({ codegen: { ...s.codegen, language } })),
  setCodegenVariant: (language, variantId) =>
    set((s) => ({
      codegen: {
        ...s.codegen,
        variantByLanguage: { ...s.codegen.variantByLanguage, [language]: variantId },
      },
    })),
  setCodegenOption: (variantId, optionId, value) =>
    set((s) => ({
      codegen: {
        ...s.codegen,
        optionsByVariant: {
          ...s.codegen.optionsByVariant,
          [variantId]: { ...s.codegen.optionsByVariant[variantId], [optionId]: value },
        },
      },
    })),
  resetCodegenOptions: (variantId) =>
    set((s) => {
      const rest = { ...s.codegen.optionsByVariant }
      delete rest[variantId]
      return { codegen: { ...s.codegen, optionsByVariant: rest } }
    }),
  setShowUpdateModal: (show) => set({ showUpdateModal: show }),
  setShowSaveModal: (show) => set({ showSaveModal: show }),
  setShowNewProjectModal: (show) => set({ showNewProjectModal: show }),
  setShowEndpointSaveModal: (show) => set({ showEndpointSaveModal: show }),
  setShowProjectDetailModal: (show) =>
    set(
      show
        ? { showProjectDetailModal: true }
        : { showProjectDetailModal: false, projectSettingsFocus: null },
    ),
  openProjectSettingsAt: (focus) =>
    set({ showProjectDetailModal: true, projectSettingsFocus: focus }),
  setShowHistoryPanel: (show) => set({ showHistoryPanel: show }),
  setShowConsolePanel: (show) => set({ showConsolePanel: show }),
  toggleConsolePanel: () => set((s) => ({ showConsolePanel: !s.showConsolePanel })),
  setConsolePanelHeight: (height) => set({ consolePanelHeight: height }),
  toggleConsolePanelMaximized: () =>
    set((s) => ({ consolePanelMaximized: !s.consolePanelMaximized })),
  setShowProfileModal: (show) => set({ showProfileModal: show }),
  setShowAboutModal: (show) => set({ showAboutModal: show }),
  setShowEnterpriseModal: (show) => set({ showEnterpriseModal: show }),
  setShowCommandPalette: (show) => set({ showCommandPalette: show }),
  setShowShortcutCheatsheet: (show) => set({ showShortcutCheatsheet: show }),
  setGitLoading: (msg) => set({ gitLoading: msg }),
  setStatusMessage: (text, ttlMs = 6000) => {
    set({ statusMessage: text })
    if (text) {
      // Schedule an auto-clear so a stale banner can't outlive its
      // relevance. We compare against `text` at clear-time so two rapid
      // overlapping calls don't trample each other — only the most recent
      // text is actually cleared by its own timer.
      const target = text
      const timer = window.setTimeout(() => {
        if (useUIStore.getState().statusMessage === target) {
          useUIStore.setState({ statusMessage: null })
        }
      }, ttlMs)
      // Best-effort cleanup if the user navigates away — non-blocking.
      void timer
    }
  },
  setAddEndpointsSuite: (suiteId, suiteName) =>
    set({ addEndpointsSuiteId: suiteId, addEndpointsSuiteName: suiteName ?? null }),
  // The preference persists (issue #257). Opening by hand also clears the
  // narrow auto-collapse: the user wins over it (issue #251).
  setRightPanelCollapsed: (collapsed) => {
    set(
      collapsed
        ? { rightPanelCollapsed: true }
        : { rightPanelCollapsed: false, rightPanelNarrowCollapsed: false },
    )
    void persistSetting('ui.rightPanelCollapsed', collapsed)
  },
  setRightPanelNarrowCollapsed: (collapsed) => set({ rightPanelNarrowCollapsed: collapsed }),
  // Acts on what the user sees: an auto-collapsed panel opens.
  toggleRightPanel: () => get().setRightPanelCollapsed(!selectRightPanelCollapsed(get())),
  setRightPanelTab: (tab) => {
    set({ rightPanelTab: tab })
    get().setRightPanelCollapsed(false)
  },
}))

// Apply initial theme + font defaults. Real values are loaded via hydrateFromSettings()
// which the app bootstrap invokes once the settings bridge is available.
// Skipped without a DOM: every protocol store reaches this module through
// `lib/i18n`, and main-process tests import those stores' pure helpers in a
// node environment (`tests/main/grpc-engine.test.ts`).
if (typeof document !== 'undefined') {
  applyTheme('light')
  applyFontFamily(DEFAULT_FONT_FAMILY)
  applyFontSize(13)
}
