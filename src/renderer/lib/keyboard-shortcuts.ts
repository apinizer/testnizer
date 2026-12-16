// src/renderer/lib/keyboard-shortcuts.ts
// Global keyboard shortcuts for the application

import { useEffect } from 'react'
import { useTabsStore } from '../stores/tabs.store'
import { useUIStore } from '../stores/ui.store'
import { useWorkspaceStore } from '../stores/workspace.store'
import { isMac } from './platform'
import { makeTabId } from './utils'
import { defaultRequestTabName } from './endpoint-name'
import { saveActiveTab } from './save-active-tab'
import { runActiveRequest } from './run-active-request'
import { adjacentTabChord, isCommandPaletteChord, isToggleConsoleChord } from './shortcut-chords'
import { activateAdjacentTab } from './tab-cycle'
import { keyBlockedByModal } from './modal-open'

interface ShortcutHandler {
  key: string
  ctrl?: boolean
  shift?: boolean
  action: () => void
  description: string
}

function isModKey(e: KeyboardEvent): boolean {
  return isMac() ? e.metaKey : e.ctrlKey
}

function isTypingInEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  // Monaco's editor wraps a contenteditable textarea — closest('.monaco-editor') catches it.
  if (target.closest('.monaco-editor')) return true
  return false
}

export function useKeyboardShortcuts(): void {
  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      // A modal dialog is open: every chord below acts on the workspace behind
      // it, so none of them runs (issue #362). No preventDefault — the
      // dialog's own keys (Escape, Enter, copy / paste in its fields) go on.
      if (keyBlockedByModal(e)) return

      // Cmd/Ctrl+K — command palette. The palette closes itself on the same
      // chord (`CommandPalette.tsx`): while it is open it is the modal above.
      if (isCommandPaletteChord(e)) {
        e.preventDefault()
        useUIStore.getState().setShowCommandPalette(true)
        return
      }

      // "?" (Shift+/) — shortcut cheatsheet. Disabled when typing in an editable field.
      if (e.key === '?' && !isModKey(e) && !isTypingInEditableElement(e.target)) {
        e.preventDefault()
        useUIStore.getState().setShowShortcutCheatsheet(true)
        return
      }

      // Only process the rest when modifier key is held.
      if (!isModKey(e)) return

      // Mod+Alt+C — toggle the Console (TOGGLE_CONSOLE_SHORTCUT, the footer
      // button's tooltip). Its own branch: the table below ignores Alt.
      if (isToggleConsoleChord(e)) {
        e.preventDefault()
        useUIStore.getState().toggleConsolePanel()
        return
      }

      // Mod+Alt+Right / Left — next / previous tab (NEXT_TAB_SHORTCUT /
      // PREV_TAB_SHORTCUT). Fires in inputs and Monaco too, like the other Mod
      // chords: word jump (Option/Ctrl+Arrow) and line jump (Cmd+Arrow) never
      // hold Mod AND Alt, and Monaco binds neither Cmd+Option+Arrow nor
      // Ctrl+Alt+Arrow.
      const tabStep = adjacentTabChord(e)
      if (tabStep !== 0) {
        e.preventDefault()
        activateAdjacentTab(tabStep)
        return
      }

      const shortcuts: ShortcutHandler[] = [
        {
          key: 'Enter',
          ctrl: true,
          description: 'Send request',
          action: () => {
            // Dispatches by the active tab's protocol — an MCP tab runs its
            // tool / resource / prompt, never an HTTP send (issue #165).
            void runActiveRequest()
          },
        },
        {
          key: 's',
          ctrl: true,
          description: 'Save endpoint',
          action: () => {
            // One decision for the chord, the palette's "Save endpoint",
            // File → Save and the URL bar's Save button (issue #331).
            void saveActiveTab()
          },
        },
        {
          key: 's',
          ctrl: true,
          shift: true,
          description: 'Save project',
          action: () => {
            useUIStore.getState().setShowSaveModal(true)
          },
        },
        // Ctrl+T (New Tab) and Ctrl+W (Close Tab) live exclusively on
        // Workbench's own keydown listener — keeping the same chord wired
        // here too made every press fire BOTH listeners (this module is
        // mounted globally on AppShell, Workbench is mounted on the route
        // that shows tabs). That double-fire is why v1.4.4 users reported
        // Ctrl+T opening two tabs. The File menu items (now
        // accelerator-less, hint-only) drive the same actions for users
        // who prefer the menu — see `AppShell.tsx` menu:newTab/closeTab
        // handlers.
        {
          key: 'p',
          ctrl: true,
          description: 'Open Project Hub',
          action: () => {
            // v1.3.1 B1: project switching moved to the Project Hub on Home,
            // but there was no keyboard path to get there. Cmd/Ctrl+P now
            // unmounts the current project and renders the hub.
            useWorkspaceStore.getState().goHome()
          },
        },
        // Ctrl+W intentionally not bound here — Workbench owns it. See
        // the note above the `Ctrl+P` entry for the double-fire history.
        {
          key: 'l',
          ctrl: true,
          description: 'Focus URL input',
          action: () => {
            const urlInput = document.querySelector<HTMLInputElement>('input[placeholder*="URL"]')
            urlInput?.focus()
            urlInput?.select()
          },
        },
        {
          key: 'n',
          ctrl: true,
          description: 'New item',
          action: () => {
            const id = makeTabId()
            useTabsStore.getState().openTab({
              id,
              name: defaultRequestTabName(),
              protocol: 'http',
              method: 'GET',
              url: '',
            })
          },
        },
        {
          key: 'o',
          ctrl: true,
          description: 'Import',
          action: () => {
            useUIStore.getState().setShowImportModal(true)
          },
        },
        {
          key: 'i',
          ctrl: true,
          description: 'Import cURL',
          action: () => {
            useUIStore.getState().setShowImportModal(true)
          },
        },
        {
          key: 'b',
          ctrl: true,
          description: 'Toggle sidebar',
          action: () => {
            useUIStore.getState().toggleLeftPanel()
          },
        },
        {
          key: ',',
          ctrl: true,
          description: 'Settings',
          action: () => {
            useUIStore.getState().setShowSettingsModal(true)
          },
        },
      ]

      // Shift+F shortcut (format body)
      if (e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        // Trigger Monaco editor format — dispatches a custom event
        document.dispatchEvent(new CustomEvent('testnizer:format-body'))
        return
      }

      for (const shortcut of shortcuts) {
        const keyMatch =
          e.key.toLowerCase() === shortcut.key.toLowerCase() ||
          (shortcut.key === 'Enter' && e.key === 'Enter')

        const shiftMatch = shortcut.shift ? e.shiftKey : !e.shiftKey

        if (keyMatch && shiftMatch) {
          e.preventDefault()
          shortcut.action()
          return
        }
      }
    }

    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])
}
