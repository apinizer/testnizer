import type { KeyboardEvent } from 'react'
import { useTranslation } from '../../lib/i18n'
import { formatCount } from '../../lib/plural'
import { radioKeyTarget, radioTabIndex } from '../../lib/radio-group-keys'
import { wsdlIssueText } from '../../lib/wsdl-source-text'
import type { WsdlRootSummary } from '../../../shared/wsdl-source'

/**
 * The main-WSDL choice of a picked folder or .zip that holds several root
 * WSDLs (issue #339): one radio per root, its path and what it defines. A
 * root main could not parse is shown disabled with the reason. The Import
 * modal and the SOAP editor's "Load from file" share it; `testId` names the
 * list (`<testId>-list`) and each row (`<testId>-<index>`).
 */
export default function WsdlRootChooser({
  sourceName,
  roots,
  value,
  onChange,
  testId = 'import-wsdl-root',
}: {
  sourceName: string
  roots: WsdlRootSummary[]
  value: string | null
  onChange: (rootId: string) => void
  testId?: string
}) {
  const { t } = useTranslation()
  const enabled = roots.filter((r) => !r.error)
  const checkedIndex = enabled.findIndex((r) => r.id === value)

  // Arrow keys move among the roots that can be imported (issue #226 model).
  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const target = radioKeyTarget(e.key, index, enabled.length)
    if (target === null) return
    e.preventDefault()
    const id = enabled[target].id
    onChange(id)
    const group = e.currentTarget.closest('[role="radiogroup"]')
    const radios = group?.querySelectorAll<HTMLElement>('[data-root-id]') ?? []
    for (const r of radios) if (r.dataset.rootId === id) r.focus()
  }

  return (
    <div>
      <div className="mb-1 font-medium text-[var(--text)]">{t('import.wsdlRoot.title')}</div>
      <div className="mb-2 text-[var(--muted)]">
        {t('import.wsdlRoot.hint', { name: sourceName })}
      </div>
      <div
        role="radiogroup"
        aria-label={t('import.wsdlRoot.title')}
        data-testid={`${testId}-list`}
        className="flex max-h-[220px] flex-col gap-1.5 overflow-y-auto"
      >
        {roots.map((root, i) => {
          const active = root.id === value
          const enabledIndex = enabled.indexOf(root)
          const disabled = !!root.error
          return (
            <button
              key={root.id}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={disabled}
              tabIndex={disabled ? -1 : radioTabIndex(enabledIndex, checkedIndex)}
              data-root-id={root.id}
              data-testid={`${testId}-${i}`}
              onClick={() => onChange(root.id)}
              onKeyDown={(e) => onKeyDown(e, enabledIndex)}
              className={`flex w-full cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed ${
                active
                  ? 'border-[var(--accent)] bg-[var(--accent-light)]'
                  : 'border-[var(--border)] bg-transparent enabled:hover:bg-[var(--surface)]'
              }`}
            >
              <span
                aria-hidden="true"
                className={`mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border ${
                  active ? 'border-[var(--accent)]' : 'border-[var(--border2)]'
                }`}
              >
                {active && <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />}
              </span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span
                  title={root.path}
                  className={`truncate font-mono ${
                    disabled
                      ? 'text-[var(--muted)]'
                      : active
                        ? 'text-[var(--accent-text)]'
                        : 'text-[var(--text)]'
                  }`}
                >
                  {root.path}
                </span>
                {root.error ? (
                  <span className="text-[11px] leading-snug text-[var(--red)]">
                    {wsdlIssueText(root.error)}
                  </span>
                ) : (
                  <span className="text-[11px] tabular-nums text-[var(--muted)]">
                    {formatCount(
                      root.services,
                      t('import.wsdlRoot.serviceCountOne'),
                      t('import.wsdlRoot.serviceCount'),
                    )}
                    {' · '}
                    {formatCount(
                      root.operations,
                      t('import.operationCountOne'),
                      t('import.operationCount'),
                    )}
                  </span>
                )}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
