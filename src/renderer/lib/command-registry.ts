// src/renderer/lib/command-registry.ts
// Action registry for the Cmd+K command palette.
//
// Actions are derived dynamically from stores (tools catalog, environments,
// etc) so the palette stays in sync without a manual list to maintain.

import { useMemo } from 'react'
import type { ComponentType } from 'react'
import {
  ArrowLeftRight,
  Boxes,
  FileDown,
  FilePlus2,
  FolderOpen,
  Globe,
  Keyboard,
  Languages,
  Layout,
  Moon,
  PlayCircle,
  Plus,
  Save,
  Send,
  Server,
  Settings as SettingsIcon,
  Sun,
  SunMoon,
  PanelsTopLeft as TabsIcon,
  Terminal,
  Wand2,
  X,
} from 'lucide-react'

import { TOOL_CATALOG } from './tools-catalog'
import { useTranslation } from './i18n'
import { useTabsStore } from '../stores/tabs.store'
import { useUIStore } from '../stores/ui.store'
import { openOrReuseRunnerTab } from './open-runner-tab'
import { runActiveRequest } from './run-active-request'
import { saveActiveTab } from './save-active-tab'
import { requestCloseTab } from './close-tab'
import { useEnvironmentStore } from '../stores/environment.store'
import {
  formatShortcut,
  NEXT_TAB_SHORTCUT,
  PREV_TAB_SHORTCUT,
  TOGGLE_CONSOLE_SHORTCUT,
} from './shortcut-format'
import { activateAdjacentTab } from './tab-cycle'
import { makeTabId } from './utils'
import { defaultRequestTabName } from './endpoint-name'
import type { ToolProtocol } from '../types'

export const GROUP_LABEL_KEY = {
  navigation: 'command.group.navigation',
  request: 'command.group.request',
  project: 'command.group.project',
  tools: 'command.group.tools',
  settings: 'command.group.settings',
  help: 'command.group.help',
} as const

export type CommandGroup = keyof typeof GROUP_LABEL_KEY

export interface CommandAction {
  id: string
  label: string
  shortcut?: string
  group: CommandGroup
  icon?: ComponentType<{ size?: number; className?: string }>
  /** Optional free-text keywords cmdk uses for fuzzy matching. */
  keywords?: string[]
  run: () => void | Promise<void>
}

/**
 * Shortcut hint shown in the palette and the cheatsheet ("⌘K" on macOS,
 * "Ctrl+K" elsewhere) — through the one formatter, like every other surface
 * (issue #257).
 */
export function shortcutLabel(key: string, opts?: { shift?: boolean }): string {
  return formatShortcut(['Mod', ...(opts?.shift ? ['Shift'] : []), key])
}

/**
 * Build the live action list for the palette. Computed inside a hook so
 * Zustand subscriptions keep dynamic groups (tools, environments) reactive.
 */
export function useCommandActions(): CommandAction[] {
  const { t } = useTranslation()
  const environments = useEnvironmentStore((s) => s.environments)

  return useMemo<CommandAction[]>(() => {
    const tabs = useTabsStore.getState()

    const actions: CommandAction[] = []

    // ── Navigation ───────────────────────────────────────────────────
    actions.push({
      id: 'nav.newTab',
      label: t('command.action.newTab'),
      shortcut: shortcutLabel('T'),
      group: 'navigation',
      icon: Plus,
      keywords: ['tab', 'new', 'create'],
      run: () => {
        tabs.openTab({
          id: makeTabId(),
          name: defaultRequestTabName(),
          protocol: 'http',
          method: 'GET',
          url: '',
        })
      },
    })
    actions.push({
      id: 'nav.closeTab',
      label: t('command.action.closeTab'),
      shortcut: shortcutLabel('W'),
      group: 'navigation',
      icon: X,
      keywords: ['close', 'tab'],
      // Same path as the tab's ×, Mod+W and File → Close Tab (issue #363): a
      // dirty tab asks Save / Discard / Cancel instead of losing its edits.
      run: () => {
        const id = useTabsStore.getState().activeTabId
        if (id) requestCloseTab(id)
      },
    })
    actions.push({
      id: 'nav.nextTab',
      label: t('command.action.nextTab'),
      shortcut: formatShortcut(NEXT_TAB_SHORTCUT),
      group: 'navigation',
      icon: TabsIcon,
      keywords: ['tab', 'next', 'switch'],
      run: () => activateAdjacentTab(1),
    })
    actions.push({
      id: 'nav.prevTab',
      label: t('command.action.prevTab'),
      shortcut: formatShortcut(PREV_TAB_SHORTCUT),
      group: 'navigation',
      icon: TabsIcon,
      keywords: ['tab', 'previous', 'switch'],
      run: () => activateAdjacentTab(-1),
    })
    actions.push({
      id: 'nav.toggleSidebar',
      label: t('command.action.toggleSidebar'),
      shortcut: shortcutLabel('B'),
      group: 'navigation',
      icon: Layout,
      keywords: ['sidebar', 'panel', 'toggle'],
      run: () => useUIStore.getState().toggleLeftPanel(),
    })
    actions.push({
      id: 'view.toggleConsole',
      label: t('command.action.toggleConsole'),
      shortcut: formatShortcut(TOGGLE_CONSOLE_SHORTCUT),
      group: 'navigation',
      icon: Terminal,
      keywords: ['console', 'log', 'toggle'],
      run: () => useUIStore.getState().toggleConsolePanel(),
    })

    // ── Request ──────────────────────────────────────────────────────
    actions.push({
      id: 'request.send',
      label: t('command.action.send'),
      shortcut: shortcutLabel('Enter'),
      group: 'request',
      icon: Send,
      keywords: ['send', 'execute', 'request'],
      // Same dispatch as Ctrl/Cmd+Enter — an MCP tab runs its tool (issue #165).
      run: () => runActiveRequest(),
    })
    actions.push({
      id: 'request.save',
      label: t('command.action.saveEndpoint'),
      shortcut: shortcutLabel('S'),
      group: 'request',
      icon: Save,
      keywords: ['save', 'endpoint', 'request'],
      // Same decision as Ctrl/Cmd+S (issue #331): a saved request or Test
      // Suite item saves in place; only an unsaved tab opens the Save dialog.
      run: () => saveActiveTab(),
    })
    actions.push({
      id: 'project.save',
      label: t('command.action.saveProject'),
      shortcut: shortcutLabel('S', { shift: true }),
      group: 'project',
      icon: Save,
      keywords: ['save', 'project', 'export'],
      run: () => useUIStore.getState().setShowSaveModal(true),
    })
    actions.push({
      id: 'request.formatBody',
      label: t('command.action.formatBody'),
      shortcut: shortcutLabel('F', { shift: true }),
      group: 'request',
      icon: Wand2,
      keywords: ['format', 'pretty', 'body'],
      run: () => {
        document.dispatchEvent(new CustomEvent('testnizer:format-body'))
      },
    })
    actions.push({
      id: 'request.import',
      label: t('command.action.import'),
      shortcut: shortcutLabel('O'),
      group: 'request',
      icon: FileDown,
      keywords: ['import', 'openapi', 'postman', 'curl'],
      run: () => useUIStore.getState().setShowImportModal(true),
    })

    // ── Settings ─────────────────────────────────────────────────────
    actions.push({
      id: 'settings.open',
      label: t('command.action.openSettings'),
      shortcut: shortcutLabel(','),
      group: 'settings',
      icon: SettingsIcon,
      keywords: ['settings', 'preferences'],
      run: () => useUIStore.getState().setShowSettingsModal(true),
    })
    actions.push({
      id: 'settings.theme.light',
      label: t('command.action.themeLight'),
      group: 'settings',
      icon: Sun,
      keywords: ['theme', 'light', 'appearance'],
      run: () => useUIStore.getState().setTheme('light'),
    })
    actions.push({
      id: 'settings.theme.dark',
      label: t('command.action.themeDark'),
      group: 'settings',
      icon: Moon,
      keywords: ['theme', 'dark', 'appearance'],
      run: () => useUIStore.getState().setTheme('dark'),
    })
    actions.push({
      id: 'settings.theme.system',
      label: t('command.action.themeSystem'),
      group: 'settings',
      icon: SunMoon,
      keywords: ['theme', 'system', 'auto'],
      run: () => useUIStore.getState().setTheme('system'),
    })
    actions.push({
      id: 'settings.locale.en',
      label: t('command.action.localeEn'),
      group: 'settings',
      icon: Languages,
      keywords: ['locale', 'language', 'english'],
      run: () => useUIStore.getState().setLocale('en'),
    })
    actions.push({
      id: 'settings.locale.tr',
      label: t('command.action.localeTr'),
      group: 'settings',
      icon: Languages,
      keywords: ['locale', 'language', 'turkish', 'türkçe'],
      run: () => useUIStore.getState().setLocale('tr'),
    })

    // ── Tools ────────────────────────────────────────────────────────
    for (const tool of TOOL_CATALOG) {
      const toolName = t(tool.labelKey)
      actions.push({
        id: `tool.${tool.protocol}`,
        label: t('command.action.openTool', { name: toolName }),
        group: 'tools',
        icon: tool.Icon,
        keywords: ['tool', toolName.toLowerCase()],
        run: () => {
          useTabsStore.getState().openToolTab(tool.protocol as ToolProtocol, toolName)
        },
      })
    }

    // ── Project ──────────────────────────────────────────────────────
    actions.push({
      id: 'project.home',
      label: t('command.action.openProjectHome'),
      group: 'project',
      icon: FolderOpen,
      keywords: ['project', 'home', 'apis'],
      run: () => useUIStore.getState().setActiveSidebarPage('apis'),
    })
    actions.push({
      id: 'project.environments',
      label: t('command.action.openEnvironments'),
      group: 'project',
      icon: Globe,
      keywords: ['environment', 'variables'],
      run: () => useUIStore.getState().setShowEnvironmentModal(true),
    })
    actions.push({
      id: 'project.mocks',
      label: t('command.action.openMocks'),
      group: 'project',
      icon: Server,
      keywords: ['mock', 'server'],
      run: () => useUIStore.getState().setActiveSidebarPage('mocks'),
    })
    actions.push({
      id: 'project.runner',
      label: t('command.action.openRunner'),
      group: 'project',
      icon: PlayCircle,
      keywords: ['runner', 'collection', 'tests'],
      // Opens the maintained runner TAB rather than the older modal. The modal
      // has no setup/teardown, hook-script or iteration-data UI, so a run
      // launched from here silently lost the run-lifecycle feature entirely.
      // Lands on the run config, not the Tests overview: this command names the
      // screen, and once any test suite exists the overview's "New Run" opens a
      // suite picker with no project-wide option.
      run: () => void openOrReuseRunnerTab(undefined, 'Runner', { view: 'config' }),
    })
    actions.push({
      id: 'project.newProject',
      label: t('command.action.newProject'),
      group: 'project',
      icon: FilePlus2,
      keywords: ['new', 'project'],
      run: () => useUIStore.getState().setShowNewProjectModal(true),
    })

    // Dynamic: switch active environment
    for (const env of environments) {
      actions.push({
        id: `project.env.${env.id}`,
        label: t('command.action.switchEnvironment', { name: env.name }),
        group: 'project',
        icon: ArrowLeftRight,
        keywords: ['environment', 'switch', env.name.toLowerCase()],
        run: () => {
          void useEnvironmentStore.getState().setActiveEnvironment(env.id)
        },
      })
    }

    // ── Help ─────────────────────────────────────────────────────────
    actions.push({
      id: 'help.shortcuts',
      label: t('command.action.showShortcuts'),
      shortcut: '?',
      group: 'help',
      icon: Keyboard,
      keywords: ['shortcut', 'keyboard', 'help', 'cheatsheet'],
      run: () => useUIStore.getState().setShowShortcutCheatsheet(true),
    })
    actions.push({
      id: 'help.about',
      label: t('command.action.about'),
      group: 'help',
      icon: Boxes,
      keywords: ['about', 'version'],
      run: () => useUIStore.getState().setShowAboutModal(true),
    })

    return actions
    // Re-derive when locale changes (t identity changes) or env list changes.
  }, [t, environments])
}

/** Static shortcut list for the cheatsheet modal — kept in sync with keyboard-shortcuts.ts. */
export interface ShortcutEntry {
  keys: string
  descriptionKey: string
}

export function getShortcutEntries(): ShortcutEntry[] {
  return [
    { keys: shortcutLabel('K'), descriptionKey: 'command.shortcut.palette' },
    { keys: '?', descriptionKey: 'command.shortcut.cheatsheet' },
    { keys: shortcutLabel('Enter'), descriptionKey: 'command.shortcut.send' },
    { keys: shortcutLabel('S'), descriptionKey: 'command.shortcut.saveEndpoint' },
    { keys: shortcutLabel('S', { shift: true }), descriptionKey: 'command.shortcut.saveProject' },
    { keys: shortcutLabel('T'), descriptionKey: 'command.shortcut.newTab' },
    { keys: shortcutLabel('W'), descriptionKey: 'command.shortcut.closeTab' },
    { keys: formatShortcut(NEXT_TAB_SHORTCUT), descriptionKey: 'command.shortcut.nextTab' },
    { keys: formatShortcut(PREV_TAB_SHORTCUT), descriptionKey: 'command.shortcut.prevTab' },
    { keys: shortcutLabel('L'), descriptionKey: 'command.shortcut.focusUrl' },
    { keys: shortcutLabel('N'), descriptionKey: 'command.shortcut.newItem' },
    { keys: shortcutLabel('O'), descriptionKey: 'command.shortcut.import' },
    { keys: shortcutLabel('I'), descriptionKey: 'command.shortcut.importCurl' },
    { keys: shortcutLabel('B'), descriptionKey: 'command.shortcut.toggleSidebar' },
    {
      keys: formatShortcut(TOGGLE_CONSOLE_SHORTCUT),
      descriptionKey: 'command.shortcut.toggleConsole',
    },
    { keys: shortcutLabel(','), descriptionKey: 'command.shortcut.settings' },
    { keys: shortcutLabel('F', { shift: true }), descriptionKey: 'command.shortcut.formatBody' },
  ]
}
