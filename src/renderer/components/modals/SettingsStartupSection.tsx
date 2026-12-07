import { useId } from 'react'
import { useTranslation } from '../../lib/i18n'
import { useWorkspaceStore } from '../../stores/workspace.store'
import type { StartupDraft, StartupMode } from '../../lib/startup-session'

const FIELD_CLS =
  'rounded-[7px] border border-[var(--border)] bg-[var(--white)] px-2.5 py-1.5 text-[var(--text)] outline-none'
const LABEL_CLS = 'mb-1.5 block font-medium text-[var(--muted)]'

/**
 * App settings → On startup (issue #326): reopen the last projects (default),
 * always open one project, or show the project list. Draft only; the dialog's
 * Save writes it as the `startup` key (`startupPreferenceOf`).
 */
export default function SettingsStartupSection({
  value,
  onChange,
}: {
  value: StartupDraft
  onChange: (patch: Partial<StartupDraft>) => void
}) {
  const { t } = useTranslation()
  const modeId = useId()
  const projectId = useId()
  const projects = useWorkspaceStore((s) => s.projects)
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId)
  // A stored project that is gone is not silently swapped for another one:
  // the placeholder stays selected until the user picks.
  const selected = projects.some((p) => p.id === value.startupProjectId)
    ? value.startupProjectId
    : ''

  const changeMode = (mode: StartupMode) => {
    if (mode !== 'project' || value.startupProjectId) {
      onChange({ startupMode: mode })
      return
    }
    // First time on "a specific project": start from the open one, else the first.
    const pick = projects.find((p) => p.id === activeProjectId)?.id ?? projects[0]?.id ?? ''
    onChange({ startupMode: mode, startupProjectId: pick })
  }

  return (
    <div>
      <label htmlFor={modeId} className={LABEL_CLS}>
        {t('settings.startup.title')}
      </label>
      <select
        id={modeId}
        data-testid="settings-startup-mode"
        value={value.startupMode}
        onChange={(e) => changeMode(e.target.value as StartupMode)}
        className={FIELD_CLS}
      >
        <option value="last">{t('settings.startup.modeLast')}</option>
        <option value="project">{t('settings.startup.modeProject')}</option>
        <option value="home">{t('settings.startup.modeHome')}</option>
      </select>
      {value.startupMode === 'project' && (
        <div className="mt-2">
          <label htmlFor={projectId} className={LABEL_CLS}>
            {t('settings.startup.project')}
          </label>
          <select
            id={projectId}
            data-testid="settings-startup-project"
            value={selected}
            onChange={(e) => onChange({ startupProjectId: e.target.value })}
            className={`max-w-full ${FIELD_CLS}`}
          >
            {projects.length === 0 ? (
              <option value="" disabled>
                {t('settings.startup.noProjects')}
              </option>
            ) : (
              selected === '' && (
                <option value="" disabled>
                  {t('settings.startup.chooseProject')}
                </option>
              )
            )}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.display_name || p.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <p data-testid="settings-startup-hint" className="m-0 mt-1 text-[var(--hint)]">
        {t('settings.startup.hint')}
      </p>
    </div>
  )
}
