import { useEffect } from 'react'
import { Toaster } from 'sonner'
import AppShell from './components/layout/AppShell'
import AboutModal from './components/modals/AboutModal'
import EulaConsentGate from './components/eula/EulaConsentGate'
import { useUIStore } from './stores/ui.store'
import { useWorkspaceStore } from './stores/workspace.store'
import { initUpdaterListeners } from './stores/updater.store'
import { initConsoleListeners } from './stores/console.store'
import { useAutoUpdater } from './lib/use-auto-updater'
import { TOAST_LAYER_CLASS } from './lib/toast-layer'

function App(): React.JSX.Element {
  const hydrateFromSettings = useUIStore((s) => s.hydrateFromSettings)
  const setShowAboutModal = useUIStore((s) => s.setShowAboutModal)
  // Drive the "Automatically check / download updates" toggles from the active
  // project's settings (previously inert — nothing read them).
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId)
  useAutoUpdater(activeProjectId)
  useEffect(() => {
    void hydrateFromSettings()
    const cleanupUpdater = initUpdaterListeners()
    const cleanupConsole = initConsoleListeners()
    // Native "About Testnizer" menu → in-app AboutModal. Registered at the
    // root (not in AppShell) so it also fires on the login / welcome screen,
    // where AppShell isn't mounted (user-reported: About did nothing pre-login).
    const cleanupAbout = window.api?.app?.onOpenAbout?.(() => {
      setShowAboutModal(true)
    })
    return () => {
      cleanupUpdater?.()
      cleanupConsole()
      cleanupAbout?.()
    }
  }, [hydrateFromSettings, setShowAboutModal])
  return (
    <EulaConsentGate>
      <AppShell />
      {/* Mounted at the root (outside AppShell) so the native "About
          Testnizer" menu works on the login / welcome screen too. */}
      <AboutModal />
      {/* Toaster mounted at top level so toasts can layer above any modal.
          Sonner's own container rule already sits at z-index 999999999,
          above every modal (~9999). Never set zIndex via toastOptions.style:
          it overrides sonner's per-toast `--z-index` stacking, so an older
          toast fading out would paint over a newer one.
          TOAST_LAYER_CLASS: an open dialog turns pointer events off on
          <body>; the toasts must stay clickable above it (issue #366). */}
      <Toaster richColors position="bottom-right" closeButton className={TOAST_LAYER_CLASS} />
    </EulaConsentGate>
  )
}

export default App
