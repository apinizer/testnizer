/**
 * "Is a modal dialog open?" — the ONE rule every workspace shortcut asks
 * (issue #362).
 *
 * While a modal is open the workspace behind it is inert: a chord pressed
 * inside the dialog must not close, open, save, send or switch anything behind
 * it (the tester's Ctrl+W with Environments open closed the request tab behind
 * the dialog). The dialog keeps its own keys: Escape and Enter are handled by
 * the dialog itself, and copy / paste / cut / select-all in its fields are the
 * browser's and the Edit menu's — a gated listener simply returns without
 * `preventDefault`, so they go through untouched.
 *
 * Callers (a new window / document keydown listener or `menu:*` handler that
 * acts on the workspace must ask too):
 *   - `keyboard-shortcuts.ts` (every Mod chord, `?`)        → keyBlockedByModal
 *   - `Workbench.tsx` (Mod+T, Mod+W, Mod+Alt+W)             → keyBlockedByModal
 *   - `ConsolePanel.tsx` (Escape closes the Console)         → keyBlockedByModal
 *   - `DiffTool.tsx` (Mod+F opens its find bar)              → keyBlockedByModal
 *   - `AppShell.tsx` (native File-menu commands)             → isModalOpen
 *   - `MonacoWrapperImpl.tsx` (the editor's own Mod+Enter)   → isModalOpen
 *
 * How "open" is decided: by what the dialogs render, `aria-modal="true"`. The
 * shared `Modal` (Radix Dialog) sets it on its content; the few hand-rolled
 * dialogs (the key-material picker, Keystore Studio and TLS dialogs) and the
 * git busy overlay set it themselves. A backdrop overlay without it fails
 * `tests/renderer/modal-blocks-shortcuts-362.test.tsx`.
 */
export const OPEN_MODAL_SELECTOR = '[aria-modal="true"]:not([data-state="closed"])'

export function isModalOpen(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector(OPEN_MODAL_SELECTOR) !== null
}

/**
 * Key presses that began while a modal was open. A dialog can close itself on
 * the very key a window listener is about to see: Radix handles Escape in a
 * document capture listener, and the browser runs microtasks between
 * listeners, so React has removed the dialog before the window's bubble
 * listeners run. Asking the DOM there would say "no dialog" and the Console
 * behind it would close on the same Escape. The answer is taken once, in a
 * window capture listener — the first listener of every key press.
 */
const startedUnderModal = new WeakSet<Event>()

if (typeof window !== 'undefined') {
  window.addEventListener(
    'keydown',
    (e) => {
      if (isModalOpen()) startedUnderModal.add(e)
    },
    true,
  )
}

/** For keydown listeners: true when this key press belongs to an open dialog. */
export function keyBlockedByModal(e: Event): boolean {
  return startedUnderModal.has(e) || isModalOpen()
}
