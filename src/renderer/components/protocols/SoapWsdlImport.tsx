import { Download, FileUp, Loader2 } from 'lucide-react'
import { useTranslation } from '../../lib/i18n'
import { useSoapStore } from '../../stores/soap.store'
import { isModEnterChord } from '../../lib/shortcut-chords'
import WsdlRootChooser from '../shared/WsdlRootChooser'
import SoapWsdlLinkNote from './SoapWsdlLinkNote'
import { useSoapWsdlFilePick } from './use-soap-wsdl-file-pick'

export default function SoapWsdlImport() {
  const { t } = useTranslation()
  const wsdlUrl = useSoapStore((s) => s.wsdlUrl)
  const setWsdlUrl = useSoapStore((s) => s.setWsdlUrl)
  const parseWsdl = useSoapStore((s) => s.parseWsdl)
  const isLoading = useSoapStore((s) => s.isLoading)
  const parseError = useSoapStore((s) => s.parseError)
  // Load from file (issue #339): a WSDL file or .zip, its XSDs read with it.
  const file = useSoapWsdlFilePick()
  const busy = isLoading || file.picking

  return (
    <div className="space-y-2">
      <label className="font-medium uppercase tracking-widest text-[var(--muted)]">WSDL URL</label>
      <div className="flex gap-2">
        <input
          type="text"
          data-testid="soap-wsdl-url"
          value={wsdlUrl}
          onChange={(e) => setWsdlUrl(e.target.value)}
          placeholder="https://example.com/service?wsdl"
          className="flex-1 rounded-lg border border-[var(--border)] bg-[var(--white)] px-3 py-2 font-mono text-[var(--text)] outline-none transition-colors placeholder:text-[var(--placeholder)] focus:border-[var(--accent)]"
          onKeyDown={(e) => {
            // Mod+Enter is the global Send chord, not Parse.
            if (e.key === 'Enter' && !isModEnterChord(e)) parseWsdl()
          }}
        />
        <button
          type="button"
          onClick={parseWsdl}
          disabled={busy || !wsdlUrl.trim()}
          className="flex shrink-0 cursor-pointer items-center gap-2 rounded-lg px-4 py-2 font-medium text-white transition-opacity disabled:cursor-not-allowed disabled:opacity-50"
          style={{ background: 'var(--accent)', border: 'none' }}
        >
          {isLoading ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
          {isLoading ? t('soap.parsing') : t('soap.importWsdl')}
        </button>
        <button
          type="button"
          data-testid="soap-wsdl-file"
          onClick={() => void file.pick()}
          disabled={busy}
          title={t('soap.wsdlFile.loadHint')}
          className="flex shrink-0 cursor-pointer items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--white)] px-3 py-2 font-medium text-[var(--text)] transition-colors hover:bg-[var(--surface)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {file.picking ? (
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
          ) : (
            <FileUp size={14} aria-hidden="true" />
          )}
          {t('soap.wsdlFile.load')}
        </button>
      </div>
      <SoapWsdlLinkNote />
      {file.pending && (
        <div
          data-testid="soap-wsdl-root-panel"
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3"
        >
          <WsdlRootChooser
            sourceName={file.pending.name}
            roots={file.pending.roots}
            value={file.rootId}
            onChange={file.setRootId}
            testId="soap-wsdl-root"
          />
          <div className="mt-2 flex justify-end gap-2">
            <button
              type="button"
              onClick={file.cancel}
              className="cursor-pointer rounded-md border border-[var(--border)] bg-[var(--white)] px-3 py-1 text-[var(--sub)] transition-colors hover:bg-[var(--bg)]"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              data-testid="soap-wsdl-root-load"
              onClick={() => void file.confirm()}
              disabled={!file.rootId || busy}
              className="cursor-pointer rounded-md border-none bg-[var(--accent)] px-3 py-1 font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('soap.wsdlFile.loadRoot')}
            </button>
          </div>
        </div>
      )}
      {parseError && (
        <div
          role="alert"
          data-testid="soap-wsdl-error"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-600"
        >
          {parseError}
        </div>
      )}
    </div>
  )
}
