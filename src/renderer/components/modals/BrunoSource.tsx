import { FileArchive, FileText, FolderOpen, Loader2 } from 'lucide-react'
import { useTranslation } from '../../lib/i18n'
import { formatCount } from '../../lib/plural'
import type { BrunoPick } from '../../../shared/bruno-import'

/**
 * Step 2 of the Import modal, Bruno card (issue #355): pick a Bruno
 * collection folder (Bru lang or OpenCollection YAML). Main shows the folder
 * dialog and reads the collection; the modal only ever holds the one-time
 * handle. Same anatomy as the Postman card's `PostmanFolderSource`.
 */
export function BrunoFolderSource({ loading, onPick }: { loading: boolean; onPick: () => void }) {
  const { t } = useTranslation()
  return (
    <div>
      <label className="mb-2 flex items-center gap-1.5 font-medium text-[var(--text)]">
        <FolderOpen size={15} aria-hidden="true" />
        {t('import.brunoFolder.label')}
      </label>
      <button
        type="button"
        data-testid="import-bruno-folder"
        onClick={onPick}
        disabled={loading}
        className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-dashed border-[var(--border2)] bg-transparent py-4 text-[var(--muted)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {loading ? (
          <Loader2 size={16} className="animate-spin" aria-hidden="true" />
        ) : (
          <FolderOpen size={16} aria-hidden="true" />
        )}
        {t('import.brunoFolder.button')}
      </button>
      <div className="mt-1.5 text-[var(--hint)]">{t('import.brunoFolder.hint')}</div>
    </div>
  )
}

/** The generic "Ready to import …" lines the local WSDL summary uses. */
const READY_KEY: Record<BrunoPick['source'], string> = {
  folder: 'import.wsdlSource.readyFolder',
  zip: 'import.wsdlSource.readyZip',
  file: 'import.wsdlSource.readyFile',
}

/** Step 3: what the picked collection holds. */
export function BrunoSourceSummary({ pick }: { pick: BrunoPick }) {
  const { t } = useTranslation()
  const Icon =
    pick.source === 'zip' ? FileArchive : pick.source === 'folder' ? FolderOpen : FileText
  const counts = [
    formatCount(
      pick.requestCount,
      t('import.bruno.requestCountOne'),
      t('import.bruno.requestCount'),
    ),
    formatCount(pick.folderCount, t('import.bruno.folderCountOne'), t('import.bruno.folderCount')),
    formatCount(
      pick.environmentCount,
      t('import.bruno.environmentCountOne'),
      t('import.bruno.environmentCount'),
    ),
  ].join(' · ')
  return (
    <div
      data-testid="import-bruno-summary"
      className="flex items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3"
    >
      <Icon size={16} className="mt-0.5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
      <div className="min-w-0 text-[var(--text)]">
        <div>
          {t(READY_KEY[pick.source])} <span className="font-semibold">{pick.name}</span>
        </div>
        <div className="text-[var(--sub)]">
          {t('import.bruno.collection', { name: pick.collectionName })} · {counts}
        </div>
      </div>
    </div>
  )
}
