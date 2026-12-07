import { Download, Loader2 } from 'lucide-react'
import { useTranslation } from '../../lib/i18n'
import { useSoapStore } from '../../stores/soap.store'
import { isModEnterChord } from '../../lib/shortcut-chords'

export default function SoapWsdlImport() {
  const { t } = useTranslation()
  const wsdlUrl = useSoapStore((s) => s.wsdlUrl)
  const setWsdlUrl = useSoapStore((s) => s.setWsdlUrl)
  const parseWsdl = useSoapStore((s) => s.parseWsdl)
  const isLoading = useSoapStore((s) => s.isLoading)
  const parseError = useSoapStore((s) => s.parseError)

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
          disabled={isLoading || !wsdlUrl.trim()}
          className="flex shrink-0 cursor-pointer items-center gap-2 rounded-lg px-4 py-2 font-medium text-white transition-opacity disabled:cursor-not-allowed disabled:opacity-50"
          style={{ background: 'var(--accent)', border: 'none' }}
        >
          {isLoading ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
          {isLoading ? t('soap.parsing') : t('soap.importWsdl')}
        </button>
      </div>
      {parseError && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-600">
          {parseError}
        </div>
      )}
    </div>
  )
}
