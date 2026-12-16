import { useRef, useEffect } from 'react'
import Editor, { loader, type Monaco } from '@monaco-editor/react'
import * as monaco from 'monaco-editor'
import type { editor } from 'monaco-editor'
import { useUIStore } from '../../stores/ui.store'
import { useEnvironmentStore } from '../../stores/environment.store'
import { useTranslation } from '../../lib/i18n'
import { DYNAMIC_VARIABLES } from '../../../shared/dynamic-variables'
import { runActiveRequest } from '../../lib/run-active-request'
import { isModalOpen } from '../../lib/modal-open'

/** CSS class name used by Monaco decorations to colorize {{variables}} */
const VARIABLE_DECO_CLASS = 'monaco-variable-highlight'

/** Make sure the CSS rule is injected exactly once */
let variableStyleInjected = false
function ensureVariableStyle(): void {
  if (variableStyleInjected) return
  variableStyleInjected = true
  const style = document.createElement('style')
  style.textContent = `
    .${VARIABLE_DECO_CLASS} {
      color: var(--variable-color, #0066cc) !important;
      font-weight: 500;
    }
  `
  document.head.appendChild(style)
}

/**
 * Scan the model and apply the `{{variable}}` highlight decorations.
 *
 * Uses a decorations COLLECTION rather than `deltaDecorations(prev, next)`.
 * The old call was made from inside `onDidChangeModelContent`, and Monaco
 * refuses a nested delta with "Invoking deltaDecorations recursively could
 * lead to leaking decorations" — which it logged on essentially every keystroke
 * in an editor containing variables. A collection owns its own ids, so there is
 * no prev/next handoff to re-enter.
 */
function applyVariableHighlights(
  ed: editor.IStandaloneCodeEditor,
  collectionRef: { current: editor.IEditorDecorationsCollection | null },
): void {
  const model = ed.getModel()
  if (!model) return
  const text = model.getValue()
  const re = /\{\{[^}]*?\}\}/g
  const decos: editor.IModelDeltaDecoration[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const start = model.getPositionAt(m.index)
    const end = model.getPositionAt(m.index + m[0].length)
    decos.push({
      range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column),
      options: { inlineClassName: VARIABLE_DECO_CLASS },
    })
  }
  if (collectionRef.current) collectionRef.current.set(decos)
  else collectionRef.current = ed.createDecorationsCollection(decos)
}

// Bundle Monaco locally — @monaco-editor/react defaults to loading from a
// jsdelivr CDN which is blocked by our strict Content-Security-Policy
// (connect-src 'self'). Passing the local module makes the editor load
// entirely from the app bundle.
loader.config({ monaco })

/** Built-in dynamic variables — the shared table Send, Run and Mock resolve (issue #281). */
const BUILTIN_DYNAMIC_VARS: readonly { name: string; description: string }[] = DYNAMIC_VARIABLES

interface MonacoWrapperProps {
  value: string
  onChange?: (value: string) => void
  language?: string
  readOnly?: boolean
  lineNumbers?: 'on' | 'off'
  height?: string | number
  className?: string
  wordWrap?: boolean
  /** Accessible name for the editor. Defaults to the translated "Editor content". */
  ariaLabel?: string
  /**
   * A request editor (body, scripts, GraphQL query, SOAP envelope, gRPC
   * message, realtime composer): Ctrl/Cmd+Enter runs the active request like
   * everywhere else in the app. Without it Monaco's own Ctrl/Cmd+Enter
   * (insert line below) takes the key and stops it, so the window chord never
   * fired with the cursor in an editor (tester finding 10). Off by default:
   * Tools, mock editors and modals keep Monaco's chord rather than running
   * the request behind them.
   */
  runsActiveRequest?: boolean
}

/** Track registered disposables so we don't register multiple providers */
let completionDisposable: { dispose: () => void } | null = null

function registerVariableCompletionProvider(monaco: Monaco) {
  // Only register once globally
  if (completionDisposable) return
  completionDisposable = monaco.languages.registerCompletionItemProvider('*', {
    triggerCharacters: ['{'],
    provideCompletionItems: (
      model: editor.ITextModel,
      position: { lineNumber: number; column: number },
    ) => {
      const textUntilPos = model.getValueInRange({
        startLineNumber: position.lineNumber,
        startColumn: 1,
        endLineNumber: position.lineNumber,
        endColumn: position.column,
      })

      // Check if we're inside {{ context
      const lastOpen = textUntilPos.lastIndexOf('{{')
      const lastClose = textUntilPos.lastIndexOf('}}')
      if (lastOpen === -1 || lastOpen < lastClose) {
        return { suggestions: [] }
      }

      const query = textUntilPos.slice(lastOpen + 2).toLowerCase()

      // Range to replace: from after {{ to current cursor position
      const replaceRange = {
        startLineNumber: position.lineNumber,
        startColumn: lastOpen + 3, // after {{
        endLineNumber: position.lineNumber,
        endColumn: position.column,
      }

      const envStore = useEnvironmentStore.getState()
      const suggestions: Array<{
        label: string
        kind: number
        detail: string
        insertText: string
        range: typeof replaceRange
        sortText: string
      }> = []

      // Environment variables
      const activeEnv = envStore.environments.find((e) => e.id === envStore.activeEnvironmentId)
      if (activeEnv) {
        activeEnv.variables
          .filter((v) => v.enabled && v.key.toLowerCase().includes(query))
          .forEach((v) => {
            suggestions.push({
              label: v.key,
              kind: monaco.languages.CompletionItemKind.Variable,
              detail: `[ENV] ${v.value || v.initialValue || ''}`,
              insertText: `${v.key}}}`,
              range: replaceRange,
              sortText: `0_${v.key}`,
            })
          })
      }

      // Global variables
      envStore.globalVariables
        .filter((v) => v.enabled && v.key.toLowerCase().includes(query))
        .forEach((v) => {
          suggestions.push({
            label: v.key,
            kind: monaco.languages.CompletionItemKind.Constant,
            detail: `[GLOBAL] ${v.value || v.initialValue || ''}`,
            insertText: `${v.key}}}`,
            range: replaceRange,
            sortText: `1_${v.key}`,
          })
        })

      // Built-in dynamic variables
      BUILTIN_DYNAMIC_VARS.filter((v) => v.name.toLowerCase().includes(query)).forEach((v) => {
        suggestions.push({
          label: v.name,
          kind: monaco.languages.CompletionItemKind.Function,
          detail: `[DYNAMIC] ${v.description}`,
          insertText: `${v.name}}}`,
          range: replaceRange,
          sortText: `2_${v.name}`,
        })
      })

      return { suggestions }
    },
  })
}

export default function MonacoWrapperImpl({
  value,
  onChange,
  language = 'json',
  readOnly = false,
  lineNumbers = 'on',
  height = '100%',
  className,
  wordWrap = true,
  ariaLabel,
  runsActiveRequest = false,
}: MonacoWrapperProps) {
  const { t } = useTranslation()
  const theme = useUIStore((s) => s.theme)
  const fontSize = useUIStore((s) => s.fontSize)
  const resolvedTheme =
    theme === 'system'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light'
      : theme
  const monacoRef = useRef<Monaco | null>(null)
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null)
  const decoCollectionRef = useRef<editor.IEditorDecorationsCollection | null>(null)

  const handleEditorMount = (ed: editor.IStandaloneCodeEditor, monaco: Monaco) => {
    monacoRef.current = monaco
    editorRef.current = ed
    // A remount brings a NEW editor: the previous collection belongs to a
    // disposed one, and calling `.set()` on it would throw (and take the whole
    // decoration path down with it). Drop it so the first apply below creates a
    // fresh collection against this editor.
    decoCollectionRef.current = null
    ensureVariableStyle()
    if (!readOnly) {
      registerVariableCompletionProvider(monaco)
    }
    if (runsActiveRequest) {
      // `addAction` binds on THIS editor only (`editorId` precondition);
      // `addCommand` would be global and run the last-mounted editor's handler.
      // KeyMod / KeyCode come from the mount argument, not the module import.
      ed.addAction({
        id: 'testnizer.runActiveRequest',
        label: t('command.action.send'),
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
        run: () => {
          // Never behind an open dialog (issue #362) — e.g. a hand-rolled one
          // that left the focus in this editor.
          if (isModalOpen()) return
          void runActiveRequest()
        },
      })
    }
    // Initial highlight + refresh on content change
    applyVariableHighlights(ed, decoCollectionRef)
    ed.onDidChangeModelContent(() => {
      // Leave the change-event stack before touching decorations: Monaco is
      // still mid-notification here, and re-entering it is what produced the
      // recursion warning.
      queueMicrotask(() => {
        if (editorRef.current === ed) applyVariableHighlights(ed, decoCollectionRef)
      })
    })
  }

  // Cleanup on unmount is not needed since we register globally once

  useEffect(() => {
    // If `value` prop changes from outside, refresh decorations too
    const ed = editorRef.current
    if (ed) {
      applyVariableHighlights(ed, decoCollectionRef)
    }
  }, [value])

  useEffect(() => {
    return () => {
      editorRef.current = null
    }
  }, [])

  return (
    // The right-click menu is popped from main (issue #113), and a read-only
    // editor must not be offered an enabled Paste — the exact "looks available,
    // does nothing" defect that issue is about. Monaco's read-only state is
    // internal, so it is declared here where it is already known.
    <div
      className={className}
      style={{ height }}
      data-monaco-readonly={readOnly ? 'true' : 'false'}
    >
      <Editor
        height="100%"
        language={language}
        value={value}
        onChange={(val) => onChange?.(val ?? '')}
        theme={resolvedTheme === 'dark' ? 'vs-dark' : 'vs'}
        onMount={handleEditorMount}
        options={{
          minimap: { enabled: false },
          // Monaco's built-in default is the English "Editor content"; screen
          // readers announce it, so it follows the UI language.
          ariaLabel: ariaLabel ?? t('editor.ariaLabel'),
          // Monaco's own menu offers a Paste that calls
          // `document.execCommand('paste')`, which Chromium refuses in a
          // renderer — it looked available and did nothing (issue #113). The
          // native menu popped from main replaces it and actually pastes.
          contextmenu: false,
          lineNumbers,
          lineNumbersMinChars: 3,
          folding: true,
          wordWrap: wordWrap ? 'on' : 'off',
          fontSize: fontSize - 2,
          fontWeight: '400',
          fontFamily: 'var(--font-mono)',
          fontLigatures: false,
          padding: { top: 6, bottom: 6 },
          scrollBeyondLastLine: false,
          automaticLayout: true,
          renderLineHighlight: readOnly ? 'none' : 'line',
          smoothScrolling: true,
          readOnly,
          domReadOnly: readOnly,
          glyphMargin: false,
          lineDecorationsWidth: 4,
          overviewRulerBorder: false,
          scrollbar: {
            verticalScrollbarSize: 8,
            horizontalScrollbarSize: 8,
          },
          quickSuggestions: {
            other: true,
            comments: false,
            strings: true,
          },
        }}
      />
    </div>
  )
}

export type { MonacoWrapperProps }
