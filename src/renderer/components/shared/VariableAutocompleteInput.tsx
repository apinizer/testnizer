import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { useEnvironmentStore } from '../../stores/environment.store'
import { useUIStore } from '../../stores/ui.store'
import { useTranslation } from '../../lib/i18n'
import { DYNAMIC_VARIABLES, isKnownDynamicVariable } from '../../../shared/dynamic-variables'
import { varTokenAt } from '../../lib/var-token-hit'

/** Built-in dynamic variables — the shared table Send, Run and Mock resolve (issue #281). */
const BUILTIN_DYNAMIC_VARS: readonly { name: string; description: string }[] = DYNAMIC_VARIABLES

type VariableCategory = 'environment' | 'global' | 'dynamic'

interface Suggestion {
  name: string
  value: string
  category: VariableCategory
  description?: string
}

const CATEGORY_CONFIG: Record<VariableCategory, { label: string; color: string; bg: string }> = {
  environment: { label: 'E', color: '#2D5FA0', bg: '#e8f0fa' },
  global: { label: 'G', color: '#1a7a4a', bg: '#e8f9f1' },
  dynamic: { label: 'D', color: '#b35a00', bg: '#fff4e0' },
}

interface VariableAutocompleteInputProps {
  value: string
  onChange: (value: string) => void
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void
  placeholder?: string
  style?: React.CSSProperties
  className?: string
  'data-testid'?: string
  /** Passed to the `<input>` — URL / command-line fields turn it off. */
  spellCheck?: boolean
  /** Passed to the `<input>` (`off` for URL fields). */
  autoComplete?: string
  /**
   * Passed to the `<input>`. Read the text from `e.clipboardData` — the input
   * strips newlines from its value — and `preventDefault()` to take it over
   * (the HTTP URL bar's cURL paste, issue #278).
   */
  onPaste?: (e: React.ClipboardEvent<HTMLInputElement>) => void
  /**
   * `password` keeps the field masked: suggestions still open on `{{`, but no
   * coloured overlay is drawn — it would show the text in clear.
   */
  type?: 'text' | 'password'
  /**
   * Minimum width of the OUTER flex item (the wrapper), in px. A `minWidth`
   * in `style` lands on the inner input only, and the wrapper — the element
   * the parent flex row actually shrinks — would still go below it and let
   * the input spill over its siblings. Default 0.
   */
  fieldMinWidth?: number
  'aria-label'?: string
  'aria-describedby'?: string
}

/**
 * An input that shows variable autocomplete when the user types `{{`.
 * Displays environment variables, global variables, and built-in dynamic vars.
 */
export default function VariableAutocompleteInput({
  value,
  onChange,
  onKeyDown: externalKeyDown,
  placeholder,
  style,
  className,
  'data-testid': testId,
  spellCheck,
  autoComplete,
  onPaste,
  type = 'text',
  fieldMinWidth = 0,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
}: VariableAutocompleteInputProps) {
  const masked = type === 'password'
  const { t } = useTranslation()
  const [suggestions, setSuggestions] = useState<Suggestion[]>([])
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [queryStart, setQueryStart] = useState(-1) // cursor position where {{ started
  const inputRef = useRef<HTMLInputElement>(null)
  const dropRef = useRef<HTMLDivElement>(null)
  const [dropPos, setDropPos] = useState({ top: 0, left: 0 })

  const environments = useEnvironmentStore((s) => s.environments)
  const activeEnvironmentId = useEnvironmentStore((s) => s.activeEnvironmentId)
  const globalVariables = useEnvironmentStore((s) => s.globalVariables)
  const setShowEnvironmentModal = useUIStore((s) => s.setShowEnvironmentModal)

  // Hover tooltip state — shown when cursor sits over a `{{var}}` segment.
  const [hoverInfo, setHoverInfo] = useState<{
    name: string
    value: string | null
    category: VariableCategory | 'unresolved'
    envName: string | null
    rect: DOMRect
  } | null>(null)
  // Debounce unmount when the cursor leaves the `{{var}}` span. The tooltip
  // sits a few px below the token; without this debounce the cursor crosses
  // the gap, the leave fires synchronously, the portal unmounts, and the
  // tooltip's own onMouseEnter never fires — making the Edit button
  // unreachable.
  const hoverCloseTimer = useRef<number | null>(null)
  const cancelHoverClose = useCallback(() => {
    if (hoverCloseTimer.current !== null) {
      window.clearTimeout(hoverCloseTimer.current)
      hoverCloseTimer.current = null
    }
  }, [])
  const scheduleHoverClose = useCallback(() => {
    cancelHoverClose()
    hoverCloseTimer.current = window.setTimeout(() => setHoverInfo(null), 120)
  }, [cancelHoverClose])
  useEffect(() => () => cancelHoverClose(), [cancelHoverClose])
  // The token the pointer is over (its segment index), so a move within the
  // same token, or over plain text, does not re-open the card or push its
  // close back on every mousemove.
  const hoverTokenRef = useRef<number | null>(null)

  const lookupVariable = useCallback(
    (
      name: string,
    ): {
      value: string | null
      category: VariableCategory | 'unresolved'
      envName: string | null
    } => {
      const trimmed = name.trim()

      // Dynamic ($randomInt, $timestamp, …) — resolved at request time. An
      // unknown `$name` is sent as written, so it is shown as unresolved.
      if (trimmed.startsWith('$') && isKnownDynamicVariable(trimmed)) {
        return { value: '(generated at send time)', category: 'dynamic', envName: null }
      }

      // Active environment first (matches resolveVariables precedence)
      const env = environments.find((e) => e.id === activeEnvironmentId)
      if (env) {
        const v = env.variables.find((ev) => ev.enabled && ev.key === trimmed)
        if (v) {
          return {
            value: v.value || v.initialValue || '',
            category: 'environment',
            envName: env.name,
          }
        }
      }
      // Globals
      const g = globalVariables.find((gv) => gv.enabled && gv.key === trimmed)
      if (g) {
        return {
          value: g.value || g.initialValue || '',
          category: 'global',
          envName: null,
        }
      }
      return { value: null, category: 'unresolved', envName: null }
    },
    [environments, activeEnvironmentId, globalVariables],
  )

  const getActiveEnvVars = useCallback((): Suggestion[] => {
    const env = environments.find((e) => e.id === activeEnvironmentId)
    if (!env) return []
    return env.variables
      .filter((v) => v.enabled)
      .map((v) => ({
        name: v.key,
        value: v.value || v.initialValue || '',
        category: 'environment' as VariableCategory,
      }))
  }, [environments, activeEnvironmentId])

  const getGlobalVars = useCallback((): Suggestion[] => {
    return globalVariables
      .filter((v) => v.enabled)
      .map((v) => ({
        name: v.key,
        value: v.value || v.initialValue || '',
        category: 'global' as VariableCategory,
      }))
  }, [globalVariables])

  const getDynamicVars = useCallback((): Suggestion[] => {
    return BUILTIN_DYNAMIC_VARS.map((v) => ({
      name: v.name,
      value: '',
      category: 'dynamic' as VariableCategory,
      description: v.description,
    }))
  }, [])

  const updateSuggestions = useCallback(
    (query: string) => {
      const all = [...getActiveEnvVars(), ...getGlobalVars(), ...getDynamicVars()]
      const q = query.toLowerCase()
      const filtered = q ? all.filter((s) => s.name.toLowerCase().includes(q)) : all
      setSuggestions(filtered)
      setSelectedIndex(0)
    },
    [getActiveEnvVars, getGlobalVars, getDynamicVars],
  )

  const updateDropdownPosition = useCallback(() => {
    if (!inputRef.current) return
    const rect = inputRef.current.getBoundingClientRect()
    // Position dropdown below the input
    setDropPos({
      top: rect.bottom + 2,
      left: rect.left,
    })
  }, [])

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const newVal = e.target.value
      const cursorPos = e.target.selectionStart || 0
      onChange(newVal)

      // Check if we're inside a {{ ... context
      const textBeforeCursor = newVal.slice(0, cursorPos)
      const lastOpen = textBeforeCursor.lastIndexOf('{{')
      const lastClose = textBeforeCursor.lastIndexOf('}}')

      if (lastOpen !== -1 && lastOpen > lastClose) {
        // We're inside {{ ... — extract the query after {{
        const query = textBeforeCursor.slice(lastOpen + 2)
        // Don't show if there's a space before any text (user likely not typing a variable)
        if (!query.includes('}}')) {
          setQueryStart(lastOpen)
          updateSuggestions(query)
          updateDropdownPosition()
          return
        }
      }

      // Not in a variable context
      setSuggestions([])
      setQueryStart(-1)
    },
    [onChange, updateSuggestions, updateDropdownPosition],
  )

  const selectSuggestion = useCallback(
    (suggestion: Suggestion) => {
      if (queryStart === -1 || !inputRef.current) return

      const cursorPos = inputRef.current.selectionStart || value.length
      const before = value.slice(0, queryStart)
      const after = value.slice(cursorPos)
      const varName = suggestion.name
      const newValue = `${before}{{${varName}}}${after}`
      onChange(newValue)

      setSuggestions([])
      setQueryStart(-1)

      // Set cursor position after the inserted variable
      requestAnimationFrame(() => {
        if (inputRef.current) {
          const newPos = before.length + varName.length + 4 // {{name}}
          inputRef.current.setSelectionRange(newPos, newPos)
          inputRef.current.focus()
        }
      })
    },
    [queryStart, value, onChange],
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (suggestions.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setSelectedIndex((i) => Math.min(i + 1, suggestions.length - 1))
          return
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          setSelectedIndex((i) => Math.max(i - 1, 0))
          return
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault()
          e.stopPropagation()
          selectSuggestion(suggestions[selectedIndex])
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          setSuggestions([])
          setQueryStart(-1)
          return
        }
      }
      externalKeyDown?.(e)
    },
    [suggestions, selectedIndex, selectSuggestion, externalKeyDown],
  )

  // Close on outside click
  useEffect(() => {
    if (suggestions.length === 0) return
    const handler = (e: MouseEvent) => {
      if (dropRef.current && !dropRef.current.contains(e.target as Node)) {
        setSuggestions([])
        setQueryStart(-1)
      }
    }
    window.addEventListener('mousedown', handler)
    return () => window.removeEventListener('mousedown', handler)
  }, [suggestions.length])

  // Scroll selected item into view
  useEffect(() => {
    if (!dropRef.current || suggestions.length === 0) return
    const items = dropRef.current.querySelectorAll('[data-suggestion-item]')
    items[selectedIndex]?.scrollIntoView({ block: 'nearest' })
  }, [selectedIndex, suggestions.length])

  const isOpen = suggestions.length > 0

  // Sync overlay scroll with input scroll; also copy computed padding/font
  // so the overlay aligns exactly even when styles come from classNames.
  const overlayRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const input = inputRef.current
    const overlay = overlayRef.current
    if (!input || !overlay) return
    const cs = window.getComputedStyle(input)
    overlay.style.paddingLeft = cs.paddingLeft
    overlay.style.paddingRight = cs.paddingRight
    overlay.style.paddingTop = cs.paddingTop
    overlay.style.paddingBottom = cs.paddingBottom
    overlay.style.fontFamily = cs.fontFamily
    overlay.style.fontSize = cs.fontSize
    overlay.style.fontWeight = cs.fontWeight
    overlay.style.lineHeight = cs.lineHeight
    overlay.style.letterSpacing = cs.letterSpacing
    const syncScroll = () => {
      overlay.scrollLeft = input.scrollLeft
    }
    input.addEventListener('scroll', syncScroll)
    return () => input.removeEventListener('scroll', syncScroll)
  }, [value, className, style])

  // Build highlighted segments: plain text between {{ }} + colored variable tokens
  const segments = useMemo(() => {
    const out: Array<{ text: string; isVar: boolean }> = []
    const re = /\{\{[^}]*?\}\}/g
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(value)) !== null) {
      if (m.index > last) out.push({ text: value.slice(last, m.index), isVar: false })
      out.push({ text: m[0], isVar: true })
      last = m.index + m[0].length
    }
    if (last < value.length) out.push({ text: value.slice(last), isVar: false })
    return out
  }, [value])

  // Extract font-related style props to sync overlay. We mirror padding and
  // font metrics so overlay glyphs align exactly with the input caret.
  const inputStyle = (style || {}) as React.CSSProperties
  const overlayStyle: React.CSSProperties = {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
    // Painted above the input (zIndex:1), whose own text is transparent.
    // Pass-through end to end: clicks on a `{{var}}` token reach the input.
    zIndex: 2,
    overflow: 'hidden',
    whiteSpace: 'pre',
    display: 'flex',
    alignItems: 'center',
    padding: inputStyle.padding,
    paddingLeft: inputStyle.paddingLeft,
    paddingRight: inputStyle.paddingRight,
    paddingTop: inputStyle.paddingTop,
    paddingBottom: inputStyle.paddingBottom,
    fontFamily: inputStyle.fontFamily,
    fontSize: inputStyle.fontSize,
    fontWeight: inputStyle.fontWeight,
    lineHeight: inputStyle.lineHeight,
    letterSpacing: inputStyle.letterSpacing,
    color: inputStyle.color || 'var(--text)',
    borderRadius: inputStyle.borderRadius,
    // Transparent border so overlay box matches input's content box
    border: '1px solid transparent',
    boxSizing: inputStyle.boxSizing || 'border-box',
  }

  // The hover card of the `{{var}}` token under the pointer (the overlay
  // takes no pointer events, so the input does the hit test).
  function onHoverMove(e: React.MouseEvent<HTMLInputElement>): void {
    const hit = masked ? null : varTokenAt(overlayRef.current, e.clientX, e.clientY)
    const index = hit?.index ?? null
    if (index === hoverTokenRef.current) return
    hoverTokenRef.current = index
    if (!hit) {
      scheduleHoverClose()
      return
    }
    cancelHoverClose()
    const info = lookupVariable(hit.name)
    setHoverInfo({
      name: hit.name,
      value: info.value,
      category: info.category,
      envName: info.envName,
      rect: hit.rect,
    })
  }
  function onHoverLeave(): void {
    if (hoverTokenRef.current === null) return
    hoverTokenRef.current = null
    scheduleHoverClose()
  }

  // Hide the real text in the input so only the overlay shows colored text,
  // but keep the caret visible.
  const inputOverlayHider: React.CSSProperties =
    value && !masked
      ? {
          color: 'transparent',
          caretColor: ((inputStyle as React.CSSProperties).color as string) || 'var(--text)',
        }
      : {}

  return (
    <>
      <span
        style={{
          position: 'relative',
          display: 'flex',
          flex: (inputStyle as React.CSSProperties).flex ?? undefined,
          width: className?.includes('w-full') ? '100%' : (inputStyle as React.CSSProperties).width,
          minWidth: fieldMinWidth,
        }}
      >
        <input
          ref={inputRef}
          data-testid={testId}
          type={type}
          aria-label={ariaLabel}
          aria-describedby={ariaDescribedBy}
          value={value}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onPaste={onPaste}
          onMouseMove={onHoverMove}
          onMouseLeave={onHoverLeave}
          placeholder={placeholder}
          spellCheck={spellCheck}
          autoComplete={autoComplete}
          style={{
            ...inputStyle,
            ...inputOverlayHider,
            flex: 1,
            width: '100%',
            position: 'relative',
            zIndex: 1,
            background: 'transparent',
          }}
          className={className}
        />
        <div ref={overlayRef} aria-hidden="true" style={overlayStyle}>
          {/*
            Everything renders inside ONE `white-space: pre` inline run so the
            overlay glyph advances mirror the real <input> exactly — the caret
            lives in the input, the colored text lives here, and the two only
            line up if their per-character widths are identical. Two things
            previously broke that alignment, and both only surfaced once a
            `{{var}}` split the string into several pieces:
              1. The token used `fontWeight: 500`; bolder glyphs are wider than
                 the input's 400, so every character after a variable drifted
                 right of the caret.
              2. Each segment was a separate flex item, so flexbox added
                 sub-pixel rounding between the pieces.
            Keeping a single inline flow (not flex children) and matching the
            input's font-weight fixes the "letters look scrambled after a
            variable" report. Variables are distinguished by color only.
          */}
          <span style={{ whiteSpace: 'pre' }}>
            {(masked ? [] : segments).map((seg, i) => {
              if (!seg.isVar) return <span key={i}>{seg.text}</span>
              // Strip the surrounding `{{` `}}` to extract the bare name.
              const varName = seg.text.slice(2, -2)
              const info = lookupVariable(varName)
              const unresolved = info.category === 'unresolved'
              return (
                <span
                  key={i}
                  data-var-token={varName}
                  data-var-index={i}
                  style={{
                    color: unresolved
                      ? 'var(--delete-color, #cc2200)'
                      : 'var(--variable-color, #0066cc)',
                    // Do NOT change font-weight here — a wider glyph would
                    // shift every following character out of sync with the
                    // input caret. Color alone marks the variable.
                    // No pointer events here: a click on the token belongs to
                    // the input (caret, selection). The input finds the token
                    // under the pointer itself (`onHoverMove`).
                    textDecoration: unresolved ? 'underline dotted' : undefined,
                    textUnderlineOffset: 2,
                  }}
                >
                  {seg.text}
                </span>
              )
            })}
          </span>
        </div>
      </span>
      {isOpen &&
        createPortal(
          <div
            ref={dropRef}
            data-testid="var-autocomplete"
            style={{
              position: 'fixed',
              top: dropPos.top,
              left: dropPos.left,
              zIndex: 999999,
              minWidth: 280,
              maxWidth: 420,
              maxHeight: 240,
              overflowY: 'auto',
              background: 'var(--white)',
              border: '1px solid var(--border)',
              borderRadius: 8,
              boxShadow: '0 6px 24px rgba(0,0,0,0.12)',
              padding: 4,
            }}
          >
            {suggestions.map((s, i) => {
              const cfg = CATEGORY_CONFIG[s.category]
              return (
                <div
                  key={`${s.category}-${s.name}`}
                  data-suggestion-item
                  onMouseDown={(e) => {
                    e.preventDefault()
                    selectSuggestion(s)
                  }}
                  onMouseEnter={() => setSelectedIndex(i)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '5px 8px',
                    borderRadius: 5,
                    cursor: 'pointer',
                    background: i === selectedIndex ? 'var(--accent-light)' : 'transparent',
                  }}
                >
                  {/* Category badge */}
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: 18,
                      height: 18,
                      borderRadius: 4,
                      fontSize: 13,
                      fontWeight: 700,
                      color: cfg.color,
                      background: cfg.bg,
                      flexShrink: 0,
                    }}
                  >
                    {cfg.label}
                  </span>
                  {/* Variable name */}
                  <span
                    style={{
                      flex: 1,
                      fontSize: 13,
                      fontWeight: 500,
                      color: 'var(--text)',
                      fontFamily: 'var(--font-mono)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {s.name}
                  </span>
                  {/* Value preview or description */}
                  <span
                    style={{
                      fontSize: 13,
                      color: 'var(--muted)',
                      fontStyle: 'italic',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      maxWidth: 140,
                      textAlign: 'right',
                    }}
                  >
                    {s.description || s.value}
                  </span>
                </div>
              )
            })}
            {suggestions.length === 0 && (
              <div style={{ padding: '8px 12px', fontSize: 13, color: 'var(--muted)' }}>
                {t('varHover.noVariables')}
              </div>
            )}
          </div>,
          document.body,
        )}
      {hoverInfo &&
        !isOpen &&
        createPortal(
          <div
            data-testid="var-hover-card"
            onMouseEnter={cancelHoverClose}
            onMouseLeave={scheduleHoverClose}
            style={{
              position: 'fixed',
              top: hoverInfo.rect.bottom + 6,
              left: hoverInfo.rect.left,
              zIndex: 999998,
              minWidth: 240,
              maxWidth: 360,
              background: 'var(--white)',
              border: '1px solid var(--border)',
              borderRadius: 8,
              boxShadow: '0 6px 24px rgba(0,0,0,0.12)',
              padding: '8px 10px',
              fontSize: 12,
              fontFamily: 'system-ui, -apple-system, sans-serif',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
              {hoverInfo.category === 'unresolved' ? (
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 16,
                    height: 16,
                    borderRadius: 4,
                    background: '#fff0f0',
                    color: '#cc2200',
                    fontSize: 11,
                    fontWeight: 700,
                  }}
                >
                  !
                </span>
              ) : (
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 16,
                    height: 16,
                    borderRadius: 4,
                    fontSize: 11,
                    fontWeight: 700,
                    color: CATEGORY_CONFIG[hoverInfo.category as VariableCategory].color,
                    background: CATEGORY_CONFIG[hoverInfo.category as VariableCategory].bg,
                  }}
                >
                  {CATEGORY_CONFIG[hoverInfo.category as VariableCategory].label}
                </span>
              )}
              <span
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontWeight: 600,
                  color: 'var(--text)',
                }}
              >
                {hoverInfo.name}
              </span>
            </div>

            {hoverInfo.category === 'unresolved' ? (
              <div style={{ color: '#cc2200', marginBottom: 8 }}>{t('varHover.undefined')}</div>
            ) : (
              <>
                <div style={{ color: 'var(--muted)', marginBottom: 2 }}>{t('varHover.value')}</div>
                <div
                  style={{
                    fontFamily: 'var(--font-mono)',
                    color: 'var(--text)',
                    background: 'var(--surface)',
                    padding: '4px 6px',
                    borderRadius: 4,
                    wordBreak: 'break-all',
                    marginBottom: 8,
                    maxHeight: 80,
                    overflow: 'auto',
                  }}
                >
                  {hoverInfo.value || (
                    <em style={{ color: 'var(--muted)' }}>{t('varHover.empty')}</em>
                  )}
                </div>
                {hoverInfo.envName && (
                  <div style={{ color: 'var(--muted)', marginBottom: 8 }}>
                    {t('varHover.environment')}{' '}
                    <strong style={{ color: 'var(--text)' }}>{hoverInfo.envName}</strong>
                  </div>
                )}
              </>
            )}

            <div
              style={{
                display: 'flex',
                justifyContent: 'flex-end',
                borderTop: '1px solid var(--border)',
                paddingTop: 6,
                marginTop: 4,
              }}
            >
              <button
                type="button"
                data-testid="var-hover-edit"
                onMouseDown={(e) => {
                  // mousedown rather than click so the input doesn't lose focus
                  // and re-trigger blur side-effects before the modal opens.
                  e.preventDefault()
                  setHoverInfo(null)
                  setShowEnvironmentModal(true)
                }}
                style={{
                  background: 'var(--accent)',
                  color: '#fff',
                  border: 'none',
                  borderRadius: 4,
                  padding: '4px 10px',
                  fontSize: 12,
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                {t('varHover.edit')}
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
