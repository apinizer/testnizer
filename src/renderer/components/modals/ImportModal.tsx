import { useEffect, useMemo, useState } from 'react'
import {
  X,
  Upload,
  FileText,
  Globe2,
  Loader2,
  FolderPlus,
  FolderOpen,
  ChevronRight,
  Check,
  ClipboardPaste,
} from 'lucide-react'
import { useUIStore } from '../../stores/ui.store'
import { useWorkspaceStore } from '../../stores/workspace.store'
import { useEnvironmentStore } from '../../stores/environment.store'
import { useTranslation } from '../../lib/i18n'
import { formatCount } from '../../lib/plural'
import { toast } from '../../lib/toast'
import { detectImportFormat, checkTypeMismatch } from '../../lib/import-format-detect'
import { startsWithCurl } from '../../../shared/curl'
import Modal from '../shared/Modal'
import {
  PostmanFolderSource,
  PostmanFolderSummary,
  type PostmanFolderPickInfo,
} from './PostmanFolderSource'
import ImportResultPanel, { type ImportReport } from './ImportResultPanel'
import { BrunoFolderSource, BrunoSourceSummary } from './BrunoSource'
import type { BrunoPick } from '../../../shared/bruno-import'
import { WsdlFolderSource, WsdlSourceSummary } from './WsdlLocalSource'
import { useWsdlLocalSource } from './use-wsdl-local-source'
import WsdlRootChooser from '../shared/WsdlRootChooser'
import { translatedWsdlWarnings, wsdlFailureText } from '../../lib/wsdl-source-text'
import type { WsdlSourceIssue } from '../../../shared/wsdl-source'
import {
  classifyPostmanText,
  isPostmanVariablesKind,
  isZipMagic,
  type PostmanArtifactKind,
} from '../../../shared/postman-detect'
import type { WsdlParseResult, TreeNode } from '../../types'
import type { ImportWarning } from '../../../shared/import-warnings'

interface ImportFormat {
  id: string
  name: string
  icon: string
  bg: string
  color: string
  mono?: boolean
  serif?: boolean
  badge?: boolean
}

const IMPORT_FORMATS: ImportFormat[] = [
  {
    id: 'native',
    name: 'Testnizer Native',
    icon: 'TZ',
    bg: '#eeecfe',
    color: '#5b52d4',
    mono: true,
  },
  // Apinizer test collections are Postman v2.1 + `x-apinizer` \u2014 the same
  // importer handles both (importPostman reads the extension when present).
  // A dedicated branded card surfaces the first-party interop path.
  {
    id: 'apinizer',
    name: 'Apinizer',
    icon: 'AP',
    bg: '#e6f7ee',
    color: '#1b9a59',
    mono: true,
  },
  { id: 'openapi', name: 'OpenAPI/Swagger', icon: '\uD83C\uDF3F', bg: '#e8f9f1', color: '#1a7a4a' },
  { id: 'postman', name: 'Postman', icon: '\uD83D\uDFE0', bg: '#fff0ec', color: '#f25c00' },
  { id: 'insomnia', name: 'Insomnia', icon: '\uD83D\uDFE3', bg: '#faf0ff', color: '#7c4dff' },
  // Bruno (issue #355): a collection folder, a .zip of it, or an export file —
  // main reads it (`import:bruno:pick`), the modal holds a one-time handle.
  { id: 'bruno', name: 'Bruno', icon: '\uD83D\uDC36', bg: '#fff6e5', color: '#b7791f' },
  { id: 'har', name: 'HAR', icon: 'HAR', bg: '#e8f4ff', color: '#1565c0', mono: true },
  { id: 'curl', name: 'cURL', icon: 'cURL', bg: '#e8f4ff', color: '#1565c0', mono: true },
  { id: 'raml', name: 'RAML', icon: 'RAML', bg: '#e3f2fd', color: '#1976d2', mono: true },
  { id: 'wsdl', name: 'WSDL', icon: 'WSDL', bg: '#e3f2fd', color: '#1565c0', mono: true },
  { id: 'proto', name: '.proto file', icon: '\u2B21', bg: '#e8f5e9', color: '#00897b' },
  { id: 'soapui', name: 'SoapUI', icon: '\u2600', bg: '#fff8e1', color: '#f9a825' },
]

const URL_IMPORTABLE = ['openapi', 'wsdl', 'raml']
const FILE_IMPORTABLE = [
  'native',
  'apinizer',
  'openapi',
  'postman',
  'insomnia',
  'bruno',
  'har',
  'curl',
  'raml',
  'wsdl',
  'proto',
  'soapui',
]
// Formats whose spec is plain text we can read straight from the clipboard and
// feed into the same string-based import pipeline (issue #28). cURL has its own
// paste textarea; proto/WSDL need a file path or a live URL, so both opt out.
const CLIPBOARD_IMPORTABLE = [
  'native',
  'apinizer',
  'openapi',
  'postman',
  'insomnia',
  'har',
  'raml',
  'soapui',
]

function FormatIcon({ fmt }: { fmt: ImportFormat }) {
  if (fmt.mono) {
    return (
      <div
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
        style={{ background: fmt.bg }}
      >
        <span
          className="font-mono font-extrabold"
          style={{
            fontSize: fmt.badge ? 12 : 14,
            color: fmt.badge ? 'white' : fmt.color,
            background: fmt.badge ? fmt.color : 'transparent',
            padding: fmt.badge ? '2px 4px' : 0,
            borderRadius: fmt.badge ? 3 : 0,
          }}
        >
          {fmt.icon}
        </span>
      </div>
    )
  }
  if (fmt.serif) {
    return (
      <div
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
        style={{ background: fmt.bg }}
      >
        <span
          className="text-[1.857rem] font-black"
          style={{ color: fmt.color, fontFamily: 'Georgia, serif' }}
        >
          {fmt.icon}
        </span>
      </div>
    )
  }
  return (
    <div
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-xl"
      style={{ background: fmt.bg }}
    >
      {fmt.icon}
    </div>
  )
}

/** Recursively collect all folders from tree for the folder picker.
 *  Recurses into module/folder nodes to find nested folders. */
function collectFolders(
  nodes: TreeNode[],
  depth: number = 0,
): Array<{ node: TreeNode; depth: number }> {
  const result: Array<{ node: TreeNode; depth: number }> = []
  for (const n of nodes) {
    if (n.type === 'folder') {
      result.push({ node: n, depth })
      if (n.children) {
        result.push(...collectFolders(n.children, depth + 1))
      }
    } else if (n.children) {
      // Recurse into module/root nodes to find folders inside them
      result.push(...collectFolders(n.children, depth))
    }
  }
  return result
}

export default function ImportModal() {
  const showImportModal = useUIStore((s) => s.showImportModal)
  const setShowImportModal = useUIStore((s) => s.setShowImportModal)
  const importModalInitialFormatId = useUIStore((s) => s.importModalInitialFormatId)
  const { t } = useTranslation()

  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId)
  const treeData = useWorkspaceStore((s) => s.treeData)
  const refreshTree = useWorkspaceStore((s) => s.refreshTree)

  const [selectedIdx, setSelectedIdx] = useState(0)
  const [step, setStep] = useState<1 | 2 | 3>(1)

  // When the modal is opened with a pre-selected format (e.g. via the
  // Import dropdown next to "+" on the APIs sidebar), seed both the format
  // index and the step so the user lands on the Source step right away.
  // The effect only fires on transitions of (modal-open, format-id), so
  // user navigation back to step 1 inside the modal still works.
  useEffect(() => {
    if (!showImportModal) return
    if (!importModalInitialFormatId) return
    const idx = IMPORT_FORMATS.findIndex((f) => f.id === importModalInitialFormatId)
    if (idx >= 0) {
      setSelectedIdx(idx)
      setStep(2)
    }
  }, [showImportModal, importModalInitialFormatId])
  const [importUrl, setImportUrl] = useState('')
  const [importLoading, setImportLoading] = useState(false)
  const [importError, setImportError] = useState('')

  // File content stored after selecting file in step 2 — used for import in step 3
  const [pendingFileContent, setPendingFileContent] = useState<string | null>(null)
  const [pendingFileName, setPendingFileName] = useState('')
  const [pendingFilePath, setPendingFilePath] = useState<string | null>(null)
  const [pendingSourceUrl, setPendingSourceUrl] = useState('')
  // A picked Postman v3 folder (issue #276 part 2) — main holds the folder,
  // the modal only the one-time handle.
  const [pendingFolder, setPendingFolder] = useState<PostmanFolderPickInfo | null>(null)
  // A picked Bruno collection (issue #355) — main holds it, the modal the handle.
  const [pendingBruno, setPendingBruno] = useState<BrunoPick | null>(null)

  // cURL paste buffer — separate from pendingFileContent so the textarea
  // remains controlled while the user edits it. Committed into
  // pendingFileContent only when "Continue" is pressed (v1.3.1 B19).
  const [curlPasteText, setCurlPasteText] = useState('')

  // Proto-specific (gRPC) — optional server address override
  const [protoServerAddress, setProtoServerAddress] = useState('')

  // Folder selection (step 3) — unified for ALL formats
  const [folderMode, setFolderMode] = useState<'new' | 'existing' | 'root'>('new')
  const [newFolderName, setNewFolderName] = useState('')
  const [targetFolderId, setTargetFolderId] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)

  // WSDL-specific
  const [wsdlParsed, setWsdlParsed] = useState<WsdlParseResult | null>(null)

  // Result step (issue #276): warnings an importer returned, shown before closing.
  const [importReport, setImportReport] = useState<ImportReport | null>(null)

  // A WSDL file / folder / .zip from disk (issue #339): main holds it behind a
  // one-time handle; the card keeps the handle, the chosen root and its detail.
  const wsdlLocal = useWsdlLocalSource({
    projectId: activeProjectId,
    setLoading: setImportLoading,
    setError: setImportError,
    onReady: (suggestedName) => {
      setWsdlParsed(null)
      goToFolderStep(suggestedName)
    },
  })

  // Which Postman artifact the pending file is — one classifier for the
  // modal and the importer. Environment / globals files never get a folder.
  const selectedFormatId = IMPORT_FORMATS[selectedIdx]?.id
  const postmanKind: PostmanArtifactKind | null = useMemo(() => {
    if (selectedFormatId !== 'postman' && selectedFormatId !== 'apinizer') return null
    if (!pendingFileContent) return null
    return classifyPostmanText(pendingFileContent)?.kind ?? null
  }, [selectedFormatId, pendingFileContent])
  const envOnlyImport =
    isPostmanVariablesKind(postmanKind) ||
    (pendingFolder !== null && pendingFolder.collections.length === 0)

  if (!showImportModal) return null

  const selectedFormat = IMPORT_FORMATS[selectedIdx]
  const canUrlImport = URL_IMPORTABLE.includes(selectedFormat.id)
  const canFileImport = FILE_IMPORTABLE.includes(selectedFormat.id)
  const canClipboardImport = CLIPBOARD_IMPORTABLE.includes(selectedFormat.id)
  const allFolders = collectFolders(treeData)

  /**
   * The user asking to close. An import in flight cannot be cancelled, and a
   * closed dialog would let a second import start on top of it.
   */
  function requestClose() {
    if (!importing) handleClose()
  }

  function handleClose() {
    setShowImportModal(false)
    setStep(1)
    setImportUrl('')
    setImportError('')
    setImportLoading(false)
    setPendingFileContent(null)
    setPendingFileName('')
    setPendingFilePath(null)
    setPendingFolder(null)
    setPendingBruno(null)
    setProtoServerAddress('')
    setFolderMode('new')
    setNewFolderName('')
    setTargetFolderId(null)
    setImporting(false)
    setWsdlParsed(null)
    wsdlLocal.reset()
    setCurlPasteText('')
    setImportReport(null)
  }

  /** Commit a pasted cURL string and advance to the folder step. */
  function handleCurlPasteContinue() {
    const text = curlPasteText.trim()
    if (!text) {
      setImportError('Paste a cURL command first.')
      return
    }
    // bash / CMD / PowerShell (`curl.exe`, `& curl.exe`, `PS> ` prompt) — issue #279.
    if (!startsWithCurl(text)) {
      setImportError('That does not look like a cURL command (must start with "curl").')
      return
    }
    setImportError('')
    setPendingFileContent(text)
    setPendingFileName('cURL')
    goToFolderStep('cURL Import')
  }

  /** Read the clipboard, validate it against the selected format, and advance. */
  async function handleImportClipboard() {
    setImportLoading(true)
    setImportError('')
    try {
      let content = ''
      try {
        content = await navigator.clipboard.readText()
      } catch {
        setImportError('Could not read the clipboard. Copy the spec and try again.')
        setImportLoading(false)
        return
      }
      if (!content.trim()) {
        setImportError('Clipboard is empty — copy an API spec first.')
        setImportLoading(false)
        return
      }
      // Same mismatch guard as file / URL imports so a Postman collection pasted
      // under the OpenAPI option fails fast instead of mid-import.
      const detected = detectImportFormat(content)
      const mismatch = checkTypeMismatch(selectedFormat.id, detected)
      if (mismatch) {
        setImportError(
          t('import.typeMismatch', { expected: mismatch.expected, detected: mismatch.detected }),
        )
        setImportLoading(false)
        return
      }
      setPendingFileContent(content)
      setPendingFileName(`${selectedFormat.name} (clipboard)`)
      goToFolderStep(selectedFormat.name)
    } catch (err) {
      setImportError((err as Error).message || 'Import failed')
    } finally {
      setImportLoading(false)
    }
  }

  function handleNext() {
    if (step === 1) {
      setStep(2)
      setImportUrl('')
      setImportError('')
      setPendingFileContent(null)
      setPendingFileName('')
    }
  }

  function handleBack() {
    if (step === 3) {
      setStep(2)
      setImportError('')
      wsdlLocal.backToSource()
    } else if (step === 2) {
      setStep(1)
      setImportError('')
      wsdlLocal.reset()
    }
  }

  /** Transition to step 3 (folder selection) */
  function goToFolderStep(suggestedName?: string) {
    setFolderMode('new')
    setNewFolderName(suggestedName || selectedFormat.name)
    setTargetFolderId(null)
    setStep(3)
  }

  /** Handle URL input — either parse (WSDL) or store for step 3 */
  async function handleImportUrl() {
    if (!importUrl.trim()) return
    setImportLoading(true)
    setImportError('')

    try {
      if (selectedFormat.id === 'wsdl') {
        const parseResult = await window.api?.importExport?.parseWsdlForImport(importUrl.trim())
        if (parseResult?.success && parseResult.data) {
          const parsed = parseResult.data as WsdlParseResult
          setWsdlParsed(parsed)
          wsdlLocal.reset()
          const suggestName = parsed.services.length > 0 ? parsed.services[0].name : 'WSDL Import'
          goToFolderStep(suggestName)
        } else {
          setImportError(parseResult?.error || 'Failed to parse WSDL')
        }
      } else {
        // For URL-importable formats, fetch content from URL
        const url = importUrl.trim()
        try {
          const fetchResult = (await window.api?.importExport?.fetchUrl?.(url)) as
            | { success: boolean; data?: unknown; error?: string }
            | undefined
          if (fetchResult?.success && fetchResult.data) {
            const content =
              typeof fetchResult.data === 'string'
                ? fetchResult.data
                : JSON.stringify(fetchResult.data, null, 2)
            // A .zip arrives here as mangled text; it is read from a file only.
            if (isZipMagic(content)) {
              setImportError(t('import.zipFromFileOnly'))
              setImportLoading(false)
              return
            }
            // Same mismatch guard as file uploads — catches the case
            // where a `?wsdl` URL is pasted under the OpenAPI option.
            const detected = detectImportFormat(content, url)
            const mismatch = checkTypeMismatch(selectedFormat.id, detected)
            if (mismatch) {
              setImportError(
                t('import.typeMismatch', {
                  expected: mismatch.expected,
                  detected: mismatch.detected,
                }),
              )
              setImportLoading(false)
              return
            }
            setPendingFileContent(content)
            setPendingSourceUrl(url)
          } else {
            setImportError(fetchResult?.error || 'Failed to fetch URL')
            setImportLoading(false)
            return
          }
        } catch (fetchErr) {
          setImportError((fetchErr as Error).message || 'Failed to fetch URL')
          setImportLoading(false)
          return
        }
        setPendingFileName('')
        goToFolderStep()
      }
    } catch (err) {
      setImportError((err as Error).message || 'Import failed')
    } finally {
      setImportLoading(false)
    }
  }

  /** Handle file selection — store content and go to step 3 */
  async function handleImportFile() {
    // WSDL: main reads the file (or .zip) and the schemas next to it (issue #339).
    if (selectedFormat.id === 'wsdl') return wsdlLocal.pickSource('file')
    // Bruno: main reads the .zip / export file and keeps it (issue #355).
    if (selectedFormat.id === 'bruno') return handlePickBruno('file')
    setImportLoading(true)
    setImportError('')

    try {
      const result = await window.api?.importExport?.openFile({ format: selectedFormat.id })
      if (!result?.success) {
        // Main refuses a .zip it cannot import (another card, an unsafe or
        // non-Postman archive) with a reason worth showing.
        if (result?.error) setImportError(result.error)
        setImportLoading(false)
        return
      }
      if (!result.data) {
        setImportLoading(false)
        return
      }

      const fileData = result.data as {
        content: string
        filePath: string
        archive?: PostmanFolderPickInfo
      }

      // A .zip (Postman card, issue #276 follow-up): main read it in memory
      // and holds it behind a one-time handle — the same path as a picked
      // Postman v3 folder.
      if (fileData.archive) {
        acceptPostmanPick(fileData.archive)
        return
      }

      // Detect the file's actual format and surface obvious mismatches
      // BEFORE the user spends time picking a destination folder.
      const detected = detectImportFormat(fileData.content, fileData.filePath)
      const mismatch = checkTypeMismatch(selectedFormat.id, detected)
      if (mismatch) {
        setImportError(
          t('import.typeMismatch', { expected: mismatch.expected, detected: mismatch.detected }),
        )
        setImportLoading(false)
        return
      }

      // Store file content + path and proceed to folder selection
      setPendingFileContent(fileData.content)
      setPendingFilePath(fileData.filePath)
      const fname = fileData.filePath.split('/').pop()?.split('\\').pop() || selectedFormat.name
      setPendingFileName(fname.replace(/\.[^.]+$/, ''))
      goToFolderStep(fname.replace(/\.[^.]+$/, ''))
    } catch (err) {
      setImportError((err as Error).message || 'Import failed')
    } finally {
      setImportLoading(false)
    }
  }

  /** A Postman v3 folder or a .zip main has read and holds behind a handle → the destination step. */
  function acceptPostmanPick(pick: PostmanFolderPickInfo) {
    setPendingFolder(pick)
    setPendingFileContent(null)
    setPendingFileName('')
    setPendingFilePath(null)
    // When main puts each collection in its own folder, the destination is
    // named after the folder / archive — naming it after the one collection
    // would nest "Shop/Shop/…".
    const wraps = pick.eachInFolder ?? pick.collections.length > 1
    const archiveName = pick.source === 'zip' ? pick.folderName.replace(/\.zip$/i, '') : ''
    goToFolderStep(
      !wraps && pick.collections.length === 1
        ? pick.collections[0]
        : archiveName || pick.folderName,
    )
  }

  /** Pick a Postman v3 collection / workspace folder (main shows the dialog and checks it). */
  async function handlePickPostmanFolder() {
    setImportLoading(true)
    setImportError('')
    try {
      const res = await window.api?.importExport?.pickPostmanFolder?.()
      if (!res?.success) {
        setImportError(res?.error || t('toast.importFailed'))
        return
      }
      if (!res.data) return // dialog dismissed
      acceptPostmanPick(res.data)
    } catch (err) {
      setImportError((err as Error).message || t('toast.importFailed'))
    } finally {
      setImportLoading(false)
    }
  }

  /** Pick a Bruno collection folder or file (main shows the dialog and reads it). */
  async function handlePickBruno(kind: 'file' | 'folder') {
    setImportLoading(true)
    setImportError('')
    try {
      const res = await window.api?.importExport?.pickBruno?.({ kind })
      if (!res?.success) {
        setImportError(res?.error || t('toast.importFailed'))
        return
      }
      if (!res.data) return // dialog dismissed
      setPendingBruno(res.data)
      setPendingFolder(null)
      setPendingFileContent(null)
      setPendingFileName('')
      setPendingFilePath(null)
      goToFolderStep(res.data.collectionName)
    } catch (err) {
      setImportError((err as Error).message || t('toast.importFailed'))
    } finally {
      setImportLoading(false)
    }
  }

  /** Final import with folder selection (step 3) */
  async function handleFinalImport() {
    if (!activeProjectId) return
    // WSDL: the URL's parse or the local pick's handle; a Postman folder: its
    // handle; the others: pendingFileContent.
    const wsdlPick = selectedFormat.id === 'wsdl' ? wsdlLocal.importPayload() : null
    if (!wsdlParsed && !wsdlPick && !pendingFileContent && !pendingFolder && !pendingBruno) return
    setImporting(true)
    setImportError('')

    const pid = activeProjectId

    // Create folder if needed. Native imports are skipped here: a native
    // *project* export becomes a brand-new project (no folder), and a native
    // *folder* export carries its own folder structure that importFolder
    // remaps under the chosen destination — so an extra placeholder folder
    // would just sit empty (issues #11, #32).
    let folderId: string | null = null
    // A folder this import created — removed again when the import fails, so a
    // failed import leaves no empty folder behind (the importer itself is
    // all-or-nothing).
    let createdFolderId: string | null = null
    if (
      selectedFormat.id !== 'native' &&
      !envOnlyImport &&
      folderMode === 'new' &&
      newFolderName.trim()
    ) {
      try {
        const folderResult = await window.api?.folder?.create({
          project_id: pid,
          parent_id: null,
          name: newFolderName.trim(),
        })
        if (folderResult?.success && folderResult.data) {
          folderId = (folderResult.data as { id: string }).id
          createdFolderId = folderId
        }
      } catch {
        /* continue without folder */
      }
    } else if (folderMode === 'existing' && targetFolderId && !envOnlyImport) {
      folderId = targetFolderId
    }

    let usedFolderHandle = false
    try {
      const fmtId = selectedFormat.id
      // The IPC wrapper returns `{ success: true, data: importerResult }` on
      // success; internal importer failures arrive as
      // `{ success: true, data: { success: false, error } }`. We must inspect
      // both layers so users don't see "Imported" for an empty result.
      let importResult:
        | {
            success: boolean
            data?: {
              success?: boolean
              error?: string
              errorCode?: string
              errorParams?: Record<string, string>
              wsdlIssues?: WsdlSourceIssue[]
              warnings?: string[]
              importWarnings?: ImportWarning[]
              endpointCount?: number
              folderCount?: number
              exampleCount?: number
              environmentName?: string
            }
            error?: string
          }
        | undefined

      if (fmtId === 'wsdl' && wsdlPick) {
        // A local WSDL (issue #339): main takes the handle — a failed import
        // needs the source picked again.
        usedFolderHandle = true
        importResult = (await window.api?.importExport?.importWsdl({
          projectId: pid,
          targetFolderId: folderId,
          createNewFolder: false, // folder already created above if needed
          handle: wsdlPick.handle,
          rootId: wsdlPick.rootId,
        })) as typeof importResult
      } else if (fmtId === 'wsdl') {
        importResult = (await window.api?.importExport?.importWsdl({
          projectId: pid,
          targetFolderId: folderId,
          createNewFolder: false, // folder already created above if needed
          wsdlUrl: importUrl.trim() || undefined,
          parsedWsdl: wsdlParsed!,
        })) as typeof importResult
      } else if (fmtId === 'openapi') {
        importResult = (await window.api?.importExport?.importOpenApi({
          projectId: pid,
          content: pendingFileContent || '',
          format: 'openapi',
          folderId,
          sourceUrl: pendingSourceUrl || undefined,
        })) as typeof importResult
      } else if ((fmtId === 'postman' || fmtId === 'apinizer') && pendingFolder) {
        // A Postman v3 folder: the handle is single-use — a failed import
        // needs the folder picked again.
        const handle = pendingFolder.handle
        usedFolderHandle = true
        setPendingFolder(null)
        importResult = (await window.api?.importExport?.importPostmanFolder?.({
          projectId: pid,
          handle,
          folderId,
        })) as typeof importResult
      } else if (fmtId === 'bruno' && pendingBruno) {
        // A Bruno pick: the handle is single-use — a failed import needs the
        // collection picked again.
        const handle = pendingBruno.handle
        usedFolderHandle = true
        setPendingBruno(null)
        importResult = (await window.api?.importExport?.importBruno?.({
          projectId: pid,
          handle,
          folderId,
        })) as typeof importResult
      } else if (fmtId === 'postman' || fmtId === 'apinizer') {
        // Apinizer collections are Postman v2.1 with an `x-apinizer` extension;
        // importPostman reads that extension when present, so a single code
        // path serves both cards — the separate card is UX/branding only.
        importResult = (await window.api?.importExport?.importPostman({
          projectId: pid,
          content: pendingFileContent || '',
          folderId,
        })) as typeof importResult
      } else if (fmtId === 'insomnia') {
        importResult = (await window.api?.importExport?.importInsomnia({
          projectId: pid,
          content: pendingFileContent || '',
          folderId,
        })) as typeof importResult
      } else if (fmtId === 'har') {
        importResult = (await window.api?.importExport?.importHar({
          projectId: pid,
          content: pendingFileContent || '',
          folderId,
        })) as typeof importResult
      } else if (fmtId === 'curl') {
        importResult = (await window.api?.importExport?.importCurl({
          projectId: pid,
          curlCommand: pendingFileContent || '',
          folderId,
        })) as typeof importResult
      } else if (fmtId === 'proto') {
        if (!pendingFilePath) {
          setImportError('Proto file path missing — please re-select the file')
          setImporting(false)
          return
        }
        importResult = (await window.api?.importExport?.importProto({
          projectId: pid,
          protoPath: pendingFilePath,
          folderId,
          serverAddress: protoServerAddress.trim() || undefined,
        })) as typeof importResult
      } else if (fmtId === 'raml') {
        importResult = (await window.api?.importExport?.importRaml({
          projectId: pid,
          content: pendingFileContent || '',
          folderId,
        })) as typeof importResult
      } else if (fmtId === 'soapui') {
        importResult = (await window.api?.importExport?.importSoapUi({
          projectId: pid,
          content: pendingFileContent || '',
          folderId,
        })) as typeof importResult
      } else if (fmtId === 'native') {
        // Testnizer native JSON comes in two shapes:
        //   kind: 'folder'  → a collection export; import its endpoints INTO
        //                      the current project (honors the destination
        //                      folder) so a folder export/import round-trips
        //                      losslessly (#32).
        //   kind: 'project' → a full project export; import as a NEW project
        //                      in the workspace and switch to it (#11).
        // Before, both went through importProjectFromContent + a placeholder
        // folder.create, so the current project showed an empty folder while
        // the real data either errored (folder export failed project
        // validation) or landed in an unnoticed new project.
        let parsed: { kind?: string }
        try {
          parsed = JSON.parse(pendingFileContent || '{}')
        } catch (e) {
          importResult = { success: false, error: 'Invalid JSON: ' + (e as Error).message }
          parsed = {}
        }
        if (parsed.kind === 'folder') {
          importResult = (await window.api?.save?.importFolder?.({
            projectId: pid,
            parentFolderId: folderMode === 'existing' ? targetFolderId : null,
            content: pendingFileContent || '',
          })) as typeof importResult
        } else if (parsed.kind === 'project' || parsed.kind === undefined) {
          const wsId = useWorkspaceStore.getState().activeWorkspaceId
          if (!wsId) {
            setImportError('No active workspace')
            setImporting(false)
            return
          }
          importResult = (await window.api?.save?.importProjectFromContent?.({
            workspaceId: wsId,
            content: pendingFileContent || '',
          })) as typeof importResult
          // Surface the imported project: refresh the workspace project list so
          // it shows on the Home grid without an app restart (#32 follow-up —
          // setActiveProject alone left `projects` stale, so the new project
          // only appeared after a reload), then switch to it.
          const newPid = (importResult?.data as { projectId?: string } | undefined)?.projectId
          if (importResult?.success && newPid) {
            await useWorkspaceStore.getState().fetchProjects(wsId)
            useWorkspaceStore.getState().setActiveProject(newPid)
          }
        } else {
          importResult = {
            success: false,
            error: `Unsupported native export kind: ${parsed.kind}`,
          }
        }
      } else {
        setImportError('Import not yet implemented for this format')
        setImporting(false)
        return
      }

      const ipcOk = importResult?.success === true
      const importerOk = importResult?.data?.success !== false
      if (ipcOk && importerOk) {
        await refreshTree()
        // Postman/Apinizer/Insomnia imports may create project environments
        // and — Postman collection variables and globals, issue #281 — project
        // variables (Globals). Refresh both so the selector shows the new env
        // and the next Send resolves the new variables without an app reload.
        if (
          fmtId === 'postman' ||
          fmtId === 'apinizer' ||
          fmtId === 'insomnia' ||
          fmtId === 'bruno'
        ) {
          const envStore = useEnvironmentStore.getState()
          await Promise.all([envStore.fetchEnvironments(), envStore.fetchGlobalVariables()])
        }
        toast.success(t('toast.imported'))
        if ((importResult?.data as { absoluteFiles?: boolean } | undefined)?.absoluteFiles) {
          toast.warning(t('toast.absoluteFiles'))
        }
        // Anything skipped or degraded is listed before the modal closes
        // (issue #276) — a toast cannot hold the list.
        // A local WSDL's coded warnings in the UI language (issue #339).
        const warnings = translatedWsdlWarnings(
          importResult?.data?.warnings ?? [],
          importResult?.data?.wsdlIssues,
        )
        if (warnings.length > 0) {
          setImportReport({
            endpointCount: importResult?.data?.endpointCount,
            folderCount: importResult?.data?.folderCount,
            exampleCount: importResult?.data?.exampleCount,
            environmentName: importResult?.data?.environmentName,
            warnings,
            importWarnings: importResult?.data?.importWarnings,
          })
        } else {
          handleClose()
        }
      } else {
        if (createdFolderId) {
          try {
            await window.api?.folder?.delete?.(createdFolderId)
            await refreshTree()
          } catch {
            /* best effort — the import itself already rolled back */
          }
        }
        // Final-step import failure: surface globally so it's visible even
        // after the modal closes on a successful retry. The parse-step
        // errors above stay in the modal because they relate to the
        // current input field.
        // A local WSDL's coded failure in the UI language; any other
        // importer's `error` as it wrote it (issue #339).
        const errMsg =
          wsdlFailureText(importResult?.data) || importResult?.error || t('toast.importFailed')
        toast.error(errMsg)
        setImportError(errMsg)
        // The folder handle is spent: back to the source step to pick again.
        if (usedFolderHandle) {
          wsdlLocal.reset()
          setStep(2)
        }
      }
    } catch (err) {
      if (usedFolderHandle) {
        wsdlLocal.reset()
        setStep(2)
      }
      toast.error((err as Error).message || t('toast.importFailed'))
      setImportError((err as Error).message || 'Import failed')
    } finally {
      setImporting(false)
    }
  }

  return (
    <Modal
      open={showImportModal}
      onOpenChange={(o) => !o && requestClose()}
      preventClose={importing}
      title={t('import.title')}
      testId="import-modal"
    >
      <div
        className="w-[720px] max-w-[95%] rounded-[14px] bg-[var(--white)] p-7 px-8"
        style={{ boxShadow: 'var(--shadow-modal)' }}
      >
        {/* Header */}
        <div className="mb-5 flex items-start justify-between">
          <div>
            <div className="mb-1 text-[1.57rem] font-bold text-[var(--text)]">
              {step === 1
                ? t('import.title')
                : step === 2
                  ? t('import.titleFormat', { format: selectedFormat.name })
                  : t('import.titleDestination')}
            </div>
            <div className="text-[var(--muted)]">
              {step === 1
                ? t('import.subtitle')
                : step === 2
                  ? selectedFormat.id === 'curl'
                    ? t('import.subtitleCurl')
                    : canUrlImport
                      ? t('import.subtitleUrlOrFile', { format: selectedFormat.name })
                      : t('import.subtitleFile', { format: selectedFormat.name })
                  : t('import.subtitleDestination')}
            </div>
          </div>
          <button
            type="button"
            aria-label={t('a11y.closeDialog')}
            onClick={requestClose}
            disabled={importing}
            className="cursor-pointer p-1 text-[1.57rem] leading-none text-[var(--hint)] hover:text-[var(--text)] disabled:cursor-not-allowed disabled:opacity-50"
            style={{ background: 'transparent', border: 'none' }}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {/* Step indicator */}
        <div className="mb-5 flex items-center gap-2">
          {[1, 2, 3].map((s) => (
            <div key={s} className="flex items-center gap-2">
              <div
                className="flex h-6 w-6 items-center justify-center rounded-full font-bold"
                style={{
                  background: step >= s ? 'var(--accent)' : 'var(--surface)',
                  color: step >= s ? 'white' : 'var(--hint)',
                  border: step >= s ? 'none' : '1px solid var(--border2)',
                }}
              >
                {step > s ? <Check size={12} /> : s}
              </div>
              <span
                style={{
                  color: step >= s ? 'var(--text)' : 'var(--hint)',
                  fontWeight: step === s ? 600 : 400,
                }}
              >
                {s === 1
                  ? t('import.stepFormat')
                  : s === 2
                    ? t('import.stepSource')
                    : t('import.stepDestination')}
              </span>
              {s < 3 && (
                <div
                  className="mx-1 h-px w-8"
                  style={{ background: step > s ? 'var(--accent)' : 'var(--border)' }}
                />
              )}
            </div>
          ))}
        </div>

        {/* Step 1: Format selection */}
        {step === 1 && (
          <>
            <div className="grid gap-2.5" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
              {IMPORT_FORMATS.map((fmt, i) => (
                <button
                  key={fmt.name}
                  type="button"
                  onClick={() => setSelectedIdx(i)}
                  className="flex cursor-pointer flex-col items-center gap-[7px] rounded-[10px] px-2 pb-3 pt-3.5 text-center transition-all"
                  style={{
                    border: `1.5px solid ${selectedIdx === i ? 'var(--accent)' : 'var(--border)'}`,
                    background: selectedIdx === i ? 'var(--accent-light)' : 'var(--white)',
                    color: selectedIdx === i ? 'var(--accent-text)' : 'var(--text)',
                  }}
                >
                  <FormatIcon fmt={fmt} />
                  <span>{fmt.name}</span>
                </button>
              ))}
            </div>

            <div className="mt-6 flex justify-end gap-2.5 border-t border-[var(--border)] pt-4">
              <button
                type="button"
                onClick={handleClose}
                className="cursor-pointer rounded-[7px] border-[1.5px] border-[var(--border2)] bg-[var(--white)] px-3 py-1.5 text-[var(--sub)] transition-colors hover:bg-[var(--bg)]"
              >
                {t('import.cancel')}
              </button>
              <button
                type="button"
                onClick={handleNext}
                className="cursor-pointer rounded-[7px] border-none bg-[var(--accent)] px-[18px] py-[7px] font-semibold text-white transition-colors hover:opacity-90"
              >
                {t('import.next')} {'\u2192'}
              </button>
            </div>
          </>
        )}

        {/* Step 2: URL / File input */}
        {step === 2 && (
          <>
            <div className="space-y-4">
              {selectedFormat.id === 'curl' && (
                <div>
                  <label className="mb-2 flex items-center gap-1.5 font-medium text-[var(--text)]">
                    <FileText size={15} aria-hidden="true" />
                    {t('import.curlLabel')}
                  </label>
                  <textarea
                    value={curlPasteText}
                    onChange={(e) => setCurlPasteText(e.target.value)}
                    placeholder={`curl -X POST 'https://api.example.com/v1/users' \\\n  -H 'Authorization: Bearer ...' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"name":"Alice"}'`}
                    rows={8}
                    spellCheck={false}
                    className="w-full resize-y rounded-lg border border-[var(--border2)] bg-[var(--bg)] px-3 py-2 font-mono text-sm text-[var(--text)] outline-none focus:border-[var(--accent)]"
                  />
                  <div className="mt-2 flex items-center justify-between">
                    <span className="text-[var(--hint)]" style={{ fontSize: 12 }}>
                      {t('import.curlFileHint')}
                    </span>
                    <button
                      type="button"
                      onClick={handleCurlPasteContinue}
                      disabled={!curlPasteText.trim() || importLoading}
                      className="flex cursor-pointer items-center gap-1.5 rounded-lg border-none bg-[var(--accent)] px-3 py-1.5 font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Upload size={14} aria-hidden="true" />
                      {t('import.continue')}
                    </button>
                  </div>
                </div>
              )}

              {selectedFormat.id === 'curl' && (
                <div className="flex items-center gap-3">
                  <div className="h-px flex-1 bg-[var(--border)]" />
                  <span className="text-[var(--hint)]">{t('import.or')}</span>
                  <div className="h-px flex-1 bg-[var(--border)]" />
                </div>
              )}

              {canUrlImport && (
                <div>
                  <label className="mb-2 flex items-center gap-1.5 font-medium text-[var(--text)]">
                    <Globe2 size={15} aria-hidden="true" />
                    {t('import.fromUrl')}
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      aria-label={t('import.urlAria')}
                      value={importUrl}
                      onChange={(e) => setImportUrl(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleImportUrl()
                      }}
                      placeholder={
                        selectedFormat.id === 'wsdl'
                          ? 'https://example.com/service?wsdl'
                          : 'https://example.com/api/openapi.json'
                      }
                      className="flex-1 rounded-lg border border-[var(--border2)] bg-[var(--bg)] px-3 py-1.5 font-mono text-[var(--text)] outline-none focus:border-[var(--accent)]"
                    />
                    <button
                      type="button"
                      onClick={handleImportUrl}
                      disabled={importLoading || !importUrl.trim()}
                      className="flex cursor-pointer items-center gap-1.5 rounded-lg border-none bg-[var(--accent)] px-3 py-1.5 font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {importLoading ? (
                        <Loader2 size={14} aria-hidden="true" className="animate-spin" />
                      ) : (
                        <Upload size={14} aria-hidden="true" />
                      )}
                      {t('import.next')}
                    </button>
                  </div>
                </div>
              )}

              {canUrlImport && canFileImport && (
                <div className="flex items-center gap-3">
                  <div className="h-px flex-1 bg-[var(--border)]" />
                  <span className="text-[var(--hint)]">{t('import.or')}</span>
                  <div className="h-px flex-1 bg-[var(--border)]" />
                </div>
              )}

              {canClipboardImport && (
                <div>
                  <label className="mb-2 flex items-center gap-1.5 font-medium text-[var(--text)]">
                    <ClipboardPaste size={15} aria-hidden="true" />
                    {t('import.fromClipboard')}
                  </label>
                  <button
                    type="button"
                    onClick={handleImportClipboard}
                    disabled={importLoading}
                    className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-dashed border-[var(--border2)] py-4 text-[var(--muted)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50"
                    style={{ background: 'transparent' }}
                  >
                    {importLoading ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <ClipboardPaste size={16} />
                    )}
                    {t('import.pasteSpec', { format: selectedFormat.name })}
                  </button>
                </div>
              )}

              {canClipboardImport && canFileImport && (
                <div className="flex items-center gap-3">
                  <div className="h-px flex-1 bg-[var(--border)]" />
                  <span className="text-[var(--hint)]">{t('import.or')}</span>
                  <div className="h-px flex-1 bg-[var(--border)]" />
                </div>
              )}

              {selectedFormat.id === 'bruno' && (
                <>
                  <BrunoFolderSource
                    loading={importLoading}
                    onPick={() => handlePickBruno('folder')}
                  />
                  <div className="flex items-center gap-3">
                    <div className="h-px flex-1 bg-[var(--border)]" />
                    <span className="text-[var(--hint)]">{t('import.or')}</span>
                    <div className="h-px flex-1 bg-[var(--border)]" />
                  </div>
                </>
              )}

              {selectedFormat.id === 'postman' && (
                <>
                  <PostmanFolderSource loading={importLoading} onPick={handlePickPostmanFolder} />
                  <div className="flex items-center gap-3">
                    <div className="h-px flex-1 bg-[var(--border)]" />
                    <span className="text-[var(--hint)]">{t('import.or')}</span>
                    <div className="h-px flex-1 bg-[var(--border)]" />
                  </div>
                </>
              )}

              {canFileImport && (
                <div>
                  <label className="mb-2 flex items-center gap-1.5 font-medium text-[var(--text)]">
                    <FileText size={15} aria-hidden="true" />
                    {t('import.fromFile')}
                  </label>
                  <button
                    type="button"
                    onClick={handleImportFile}
                    disabled={importLoading}
                    className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border-2 border-dashed border-[var(--border2)] py-4 text-[var(--muted)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50"
                    style={{ background: 'transparent' }}
                  >
                    {importLoading ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <Upload size={16} />
                    )}
                    {t('import.pickFile', { format: selectedFormat.name })}
                  </button>
                  {selectedFormat.id === 'postman' && (
                    <div className="mt-1.5 text-[var(--hint)]">{t('import.postmanFileHint')}</div>
                  )}
                  {selectedFormat.id === 'bruno' && (
                    <div className="mt-1.5 text-[var(--hint)]">{t('import.brunoFileHint')}</div>
                  )}
                  {selectedFormat.id === 'wsdl' && (
                    <div className="mt-1.5 text-[var(--hint)]">{t('import.wsdlFileHint')}</div>
                  )}
                </div>
              )}

              {selectedFormat.id === 'wsdl' && (
                <>
                  <div className="flex items-center gap-3">
                    <div className="h-px flex-1 bg-[var(--border)]" />
                    <span className="text-[var(--hint)]">{t('import.or')}</span>
                    <div className="h-px flex-1 bg-[var(--border)]" />
                  </div>
                  <WsdlFolderSource
                    loading={importLoading}
                    onPick={() => wsdlLocal.pickSource('folder')}
                  />
                </>
              )}

              {selectedFormat.id === 'wsdl' && wsdlLocal.choosing && wsdlLocal.pick && (
                <WsdlRootChooser
                  sourceName={wsdlLocal.pick.name}
                  roots={wsdlLocal.pick.roots}
                  value={wsdlLocal.rootId}
                  onChange={wsdlLocal.setRootId}
                />
              )}

              {importError && (
                <div
                  role="alert"
                  data-testid="import-error"
                  className="rounded-lg px-3 py-2"
                  style={{ background: '#fff0f0', color: '#cc2200', border: '1px solid #f5b3b3' }}
                >
                  {importError}
                </div>
              )}
            </div>

            <div className="mt-6 flex justify-between border-t border-[var(--border)] pt-4">
              <button
                type="button"
                onClick={handleBack}
                className="cursor-pointer rounded-[7px] border-[1.5px] border-[var(--border2)] bg-[var(--white)] px-3 py-1.5 text-[var(--sub)] transition-colors hover:bg-[var(--bg)]"
              >
                {'\u2190'} {t('import.back')}
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="cursor-pointer rounded-[7px] border-[1.5px] border-[var(--border2)] bg-[var(--white)] px-3 py-1.5 text-[var(--sub)] transition-colors hover:bg-[var(--bg)]"
                >
                  {t('import.cancel')}
                </button>
                {selectedFormat.id === 'wsdl' && wsdlLocal.choosing && (
                  <button
                    type="button"
                    data-testid="import-wsdl-root-next"
                    onClick={wsdlLocal.confirmRoot}
                    disabled={!wsdlLocal.rootId || importLoading}
                    className="flex cursor-pointer items-center gap-1.5 rounded-[7px] border-none bg-[var(--accent)] px-[18px] py-[7px] font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {importLoading && (
                      <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    )}
                    {t('import.next')} {'\u2192'}
                  </button>
                )}
              </div>
            </div>
          </>
        )}

        {importReport && <ImportResultPanel report={importReport} onDone={handleClose} />}

        {/* Step 3: Folder / Destination selection */}
        {step === 3 && !importReport && (
          <>
            <div className="space-y-4">
              {/* WSDL summary (if applicable) */}
              {wsdlParsed && (
                <div
                  className="rounded-lg p-4"
                  style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                >
                  <div className="mb-2 font-semibold text-[var(--text)]">
                    {t('import.wsdlParsed')}
                  </div>
                  <div className="space-y-1 text-[var(--muted)]">
                    {wsdlParsed.services.map((svc) => (
                      <div key={svc.name}>
                        <span className="font-medium text-[var(--text)]">{svc.name}</span>
                        {svc.ports.map((port) => (
                          <div key={port.name} className="ml-4">
                            {port.name} —{' '}
                            {formatCount(
                              port.operations.length,
                              t('import.operationCountOne'),
                              t('import.operationCount'),
                            )}
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* File info (non-WSDL) */}
              {!wsdlParsed && pendingFileName && (
                <div
                  className="flex items-center gap-2 rounded-lg p-3"
                  style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                >
                  <FileText size={16} className="text-[var(--accent)]" />
                  <span className="text-[var(--text)]">
                    {t('import.readyToImport')}{' '}
                    <span className="font-semibold">{pendingFileName}</span>
                  </span>
                </div>
              )}

              {pendingFolder && <PostmanFolderSummary pick={pendingFolder} />}

              {selectedFormat.id === 'bruno' && pendingBruno && (
                <BrunoSourceSummary pick={pendingBruno} />
              )}

              {selectedFormat.id === 'wsdl' && wsdlLocal.pick && wsdlLocal.detail && (
                <WsdlSourceSummary pick={wsdlLocal.pick} detail={wsdlLocal.detail} />
              )}

              {/* Postman environment / globals: no destination folder */}
              {envOnlyImport && (
                <div
                  data-testid="import-env-note"
                  className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 text-[var(--text)]"
                >
                  <div className="font-semibold">
                    {t('import.envNote.title', {
                      kind: t(
                        postmanKind === 'globals'
                          ? 'import.envNote.globals'
                          : 'import.envNote.environment',
                      ),
                    })}
                  </div>
                  <div className="text-[var(--sub)]">
                    {t(
                      postmanKind === 'globals'
                        ? 'import.envNote.bodyGlobals'
                        : 'import.envNote.body',
                    )}
                  </div>
                </div>
              )}

              {/* Folder Selection */}
              <div hidden={envOnlyImport}>
                <div className="mb-3 font-semibold text-[var(--text)]">
                  {t('import.titleDestination')}
                </div>

                {/* New folder */}
                <label
                  className="mb-2 flex cursor-pointer items-center gap-2 rounded-lg p-3 transition-colors"
                  style={{
                    border: `1.5px solid ${folderMode === 'new' ? 'var(--accent)' : 'var(--border)'}`,
                    background: folderMode === 'new' ? 'var(--accent-light)' : 'transparent',
                  }}
                >
                  <input
                    type="radio"
                    name="importFolder"
                    checked={folderMode === 'new'}
                    onChange={() => setFolderMode('new')}
                    className="accent-[var(--accent)]"
                  />
                  <FolderPlus size={16} className="text-[var(--accent)]" />
                  <span className="text-[var(--text)]">{t('import.createFolder')}</span>
                </label>
                {folderMode === 'new' && (
                  <div className="mb-2 ml-8">
                    <input
                      type="text"
                      value={newFolderName}
                      onChange={(e) => setNewFolderName(e.target.value)}
                      placeholder={t('import.folderNamePlaceholder')}
                      className="w-full rounded-lg border border-[var(--border2)] bg-[var(--bg)] px-3 py-2 text-[var(--text)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                )}

                {/* Existing folder */}
                <label
                  className="mb-2 flex cursor-pointer items-center gap-2 rounded-lg p-3 transition-colors"
                  style={{
                    border: `1.5px solid ${folderMode === 'existing' ? 'var(--accent)' : 'var(--border)'}`,
                    background: folderMode === 'existing' ? 'var(--accent-light)' : 'transparent',
                  }}
                >
                  <input
                    type="radio"
                    name="importFolder"
                    checked={folderMode === 'existing'}
                    onChange={() => setFolderMode('existing')}
                    className="accent-[var(--accent)]"
                  />
                  <FolderOpen size={16} className="text-[var(--accent)]" />
                  <span className="text-[var(--text)]">{t('import.existingFolder')}</span>
                </label>
                {folderMode === 'existing' && (
                  <div className="mb-2 ml-8 max-h-[160px] overflow-y-auto rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2">
                    {allFolders.map(({ node: folder, depth }) => (
                      <button
                        key={folder.id}
                        type="button"
                        onClick={() => setTargetFolderId(folder.id)}
                        className="flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left transition-colors hover:bg-[var(--accent-light)]"
                        style={{
                          paddingLeft: 8 + depth * 16,
                          background:
                            targetFolderId === folder.id ? 'var(--accent-light)' : 'transparent',
                          color:
                            targetFolderId === folder.id ? 'var(--accent-text)' : 'var(--text)',
                          border: 'none',
                        }}
                      >
                        <ChevronRight size={12} />
                        {folder.label}
                      </button>
                    ))}
                    {allFolders.length === 0 && (
                      <div className="py-2 text-center text-[var(--hint)]">
                        {t('import.noFolders')}
                      </div>
                    )}
                  </div>
                )}

                {/* Root level */}
                <label
                  className="flex cursor-pointer items-center gap-2 rounded-lg p-3 transition-colors"
                  style={{
                    border: `1.5px solid ${folderMode === 'root' ? 'var(--accent)' : 'var(--border)'}`,
                    background: folderMode === 'root' ? 'var(--accent-light)' : 'transparent',
                  }}
                >
                  <input
                    type="radio"
                    name="importFolder"
                    checked={folderMode === 'root'}
                    onChange={() => setFolderMode('root')}
                    className="accent-[var(--accent)]"
                  />
                  <span className="text-[var(--text)]">{t('import.projectRoot')}</span>
                </label>
              </div>

              {selectedFormat.id === 'proto' && (
                <div className="flex flex-col gap-1.5">
                  <label className="text-[12px] font-medium text-[var(--sub)]">
                    {t('import.grpcAddress')}
                  </label>
                  <input
                    type="text"
                    value={protoServerAddress}
                    onChange={(e) => setProtoServerAddress(e.target.value)}
                    placeholder="localhost:50051"
                    className="w-full rounded-lg border border-[var(--border2)] bg-[var(--white)] px-3 py-1.5 text-[var(--text)] outline-none focus:border-[var(--accent)]"
                  />
                  <span className="text-[11px] text-[var(--hint)]">
                    {t('import.grpcAddressHint')}
                  </span>
                </div>
              )}

              {importError && (
                <div
                  role="alert"
                  data-testid="import-error"
                  className="rounded-lg px-3 py-2"
                  style={{ background: '#fff0f0', color: '#cc2200', border: '1px solid #f5b3b3' }}
                >
                  {importError}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="mt-6 flex justify-between border-t border-[var(--border)] pt-4">
              <button
                type="button"
                onClick={handleBack}
                disabled={importing}
                className="cursor-pointer rounded-[7px] border-[1.5px] border-[var(--border2)] bg-[var(--white)] px-3 py-1.5 text-[var(--sub)] transition-colors hover:bg-[var(--bg)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {'\u2190'} {t('import.back')}
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={requestClose}
                  disabled={importing}
                  className="cursor-pointer rounded-[7px] border-[1.5px] border-[var(--border2)] bg-[var(--white)] px-3 py-1.5 text-[var(--sub)] transition-colors hover:bg-[var(--bg)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t('import.cancel')}
                </button>
                <button
                  type="button"
                  onClick={handleFinalImport}
                  disabled={
                    importing || (folderMode === 'existing' && !targetFolderId && !envOnlyImport)
                  }
                  className="flex cursor-pointer items-center gap-1.5 rounded-[7px] border-none bg-[var(--accent)] px-[18px] py-[7px] font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {importing ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Upload size={14} />
                  )}
                  {t('import.import')}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}
