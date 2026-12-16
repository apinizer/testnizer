import { useEffect, useMemo, useState } from 'react'
import { Download, File as FileIcon } from 'lucide-react'
import { useTranslation } from '../../lib/i18n'
import { responseDownload, saveResponseBody } from '../../lib/response-download'
import type { ApiResponse } from '../../types'
import MonacoWrapper from '../shared/MonacoWrapper'

function formatBytes(n?: number): string {
  if (n == null) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

/**
 * Preview / download panel for binary response bodies (issue #25). The body
 * arrives base64-encoded; we rebuild an in-memory Blob and an object URL so
 * images render inline, PDFs / audio / video play in a frame (CSP allows
 * `blob:` for frame-src / media-src), and anything else offers a Download.
 *
 * The bytes and the Download come from `lib/response-download.ts`, the same
 * helper "Send and Download" uses, so both save the same file (issue #367).
 */
export default function BinaryResponseView({
  response,
  contentType,
}: {
  response: ApiResponse
  /** The bare MIME type (`image/png`), already read from the headers. */
  contentType: string
}) {
  // Decode to a Blob in a memo (pure — a Blob needs no cleanup), but create and
  // revoke the object URL INSIDE the effect. React StrictMode (dev) mounts the
  // component, runs the cleanup once to surface effect bugs, then remounts. The
  // old code created the URL during render (useMemo) and revoked it in a
  // separate `[url]` effect, so the StrictMode cleanup revoked the URL while the
  // memo kept handing that now-dead URL to <img>/<a> — the preview showed a
  // broken image and Download saved nothing. Creating + revoking the URL in one
  // effect keeps a live URL across the remount (issue #25).
  const { t } = useTranslation()
  const base64 = response.body ?? ''
  const size = response.bodySize
  const blob = useMemo(() => responseDownload(response)?.blob ?? null, [response])
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!blob) {
      setUrl(null)
      return
    }
    const objectUrl = URL.createObjectURL(blob)
    setUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [blob])

  // Rendered preview vs. the raw base64 the body actually holds. Postman lets
  // you flip a binary response between its preview and raw bytes; offer the
  // same so an image isn't a dead-end with no way back to the source
  // (issue #25 follow-up).
  const [binView, setBinView] = useState<'preview' | 'raw'>('preview')

  const isImage = contentType.startsWith('image/')
  const isPdf = contentType === 'application/pdf'
  const isAudio = contentType.startsWith('audio/')
  const isVideo = contentType.startsWith('video/')

  return (
    <div className="flex h-full flex-col">
      {/* Meta + download bar */}
      <div
        className="flex shrink-0 items-center gap-3 px-3"
        style={{ height: 32, borderBottom: '1px solid var(--border)', background: 'var(--white)' }}
      >
        <span style={{ color: 'var(--muted)', fontSize: 13 }} data-testid="res-binary-type">
          {contentType || t('response.binary.type')}
        </span>
        {size != null && (
          <span style={{ color: 'var(--hint)', fontSize: 13 }}>{formatBytes(size)}</span>
        )}
        <div className="flex-1" />
        <div className="flex items-center gap-0.5">
          {(['preview', 'raw'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setBinView(m)}
              data-testid={`res-binary-view-${m}`}
              className="cursor-pointer rounded px-2 py-[3px] transition-colors"
              style={{
                background: binView === m ? 'var(--accent-light)' : 'transparent',
                border: 'none',
                color: binView === m ? 'var(--accent-text)' : 'var(--muted)',
                fontWeight: binView === m ? 600 : 400,
                fontSize: 13,
              }}
            >
              {m === 'preview' ? t('response.view.preview') : t('response.view.raw')}
            </button>
          ))}
        </div>
        {blob && (
          <button
            type="button"
            onClick={() => saveResponseBody(response)}
            data-testid="res-binary-download"
            className="flex cursor-pointer items-center gap-1 rounded px-2 py-[3px]"
            style={{
              color: 'var(--accent-text)',
              background: 'var(--accent-light)',
              border: 'none',
              fontSize: 13,
            }}
          >
            <Download size={13} aria-hidden="true" /> {t('response.binary.download')}
          </button>
        )}
      </div>

      {/* Content: rendered preview, or the raw base64 the body holds */}
      {binView === 'raw' ? (
        <div className="flex-1 overflow-hidden bg-[var(--white)]" data-testid="res-binary-raw">
          <MonacoWrapper
            value={base64}
            language="plaintext"
            readOnly
            lineNumbers="on"
            height="100%"
            wordWrap={true}
          />
        </div>
      ) : (
        <div
          className="flex flex-1 items-center justify-center overflow-auto p-4"
          style={{ background: 'var(--surface)' }}
          data-testid="res-binary-preview"
        >
          {!blob ? (
            <span style={{ color: 'var(--muted)' }}>{t('response.binary.decodeFailed')}</span>
          ) : !url ? null : isImage ? (
            <img
              src={url}
              alt={t('response.binary.imageAlt')}
              style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
            />
          ) : isPdf ? (
            // No `sandbox` attribute, on purpose (issue #294): Chromium's PDF
            // viewer refuses to load in a sandboxed frame (every token set ends
            // in chrome-error://), and PDFium already runs in Chromium's own
            // sandboxed processes. The app renderer itself is `sandbox: true`,
            // and the main-process permission policy denies anything this
            // frame asks for (it is a subframe, not the app document).
            <iframe
              src={url}
              title={t('response.binary.pdfTitle')}
              className="h-full w-full border-none"
            />
          ) : isAudio ? (
            <audio controls src={url} />
          ) : isVideo ? (
            <video controls src={url} style={{ maxWidth: '100%', maxHeight: '100%' }} />
          ) : (
            <div className="flex flex-col items-center gap-2 text-center">
              <FileIcon size={40} style={{ color: 'var(--muted)' }} />
              <div style={{ color: 'var(--text)' }}>{contentType || t('response.binary.file')}</div>
              <div style={{ color: 'var(--muted)', fontSize: 13 }}>{formatBytes(size)}</div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
