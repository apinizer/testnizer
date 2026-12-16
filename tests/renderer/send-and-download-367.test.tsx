/**
 * Issue #367 — "Send and Download" saved an image / PDF / any binary response
 * as a broken `response.txt`: `UrlBar.tsx` `handleSendAndDownload` built a
 * Blob from `response.body` as TEXT (for a binary response that is the base64
 * string the engine stores, issue #25) and picked `.txt` for anything not
 * json / xml / html. The response pane's own Download decoded the base64.
 *
 * Both now go through `lib/response-download.ts`: same bytes, same file name,
 * same save path (an `<a download>` click, which Electron answers with its save
 * dialog). This file drives both through the real components and compares what
 * each hands to the browser.
 *
 * It also pins the tab rule (issue #76): Send and Download saves the response
 * of the tab it was started in, even when the user switched tabs meanwhile, and
 * saves nothing when the send produced no new response.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('../../src/renderer/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))
vi.mock('../../src/renderer/lib/platform', () => ({ isMac: () => false }))
vi.mock('../../src/renderer/components/shared/MonacoWrapper', () => ({
  default: ({ value }: { value: string }) => <div data-testid="monaco">{value}</div>,
}))

import UrlBar from '../../src/renderer/components/layout/UrlBar'
import ResponseBody from '../../src/renderer/components/response/ResponseBody'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useRequestStore } from '../../src/renderer/stores/request.store'
import { useResponseStore } from '../../src/renderer/stores/response.store'
import type { ApiResponse, Tab } from '../../src/renderer/types'

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_BYTES = Array.from(Uint8Array.from(atob(PNG_BASE64), (c) => c.charCodeAt(0)))

const PNG_RESPONSE: ApiResponse = {
  requestId: 'png',
  protocol: 'http',
  status: 200,
  headers: { 'content-type': 'image/png' },
  body: PNG_BASE64,
  bodyEncoding: 'base64',
  bodySize: PNG_BYTES.length,
  timing: { total: 1 },
}

const JSON_BODY = '{"id":7,"name":"Çağrı"}'
const JSON_RESPONSE: ApiResponse = {
  requestId: 'json',
  protocol: 'http',
  status: 200,
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON_BODY,
  timing: { total: 1 },
}

interface Saved {
  filename: string
  bytes: number[]
}

let blobs: Map<string, Blob>
let clicks: Array<{ href: string; download: string }>

function blobBytes(blob: Blob): Promise<number[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(Array.from(new Uint8Array(reader.result as ArrayBuffer)))
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob)
  })
}

/** What the last `<a download>` click handed the browser. */
async function lastSaved(): Promise<Saved> {
  const click = clicks[clicks.length - 1]
  const blob = blobs.get(click.href)
  expect(blob, `no blob behind ${click.href}`).toBeDefined()
  return { filename: click.download, bytes: await blobBytes(blob!) }
}

/**
 * Every `<a download>` click — a rendered link or one built and clicked by
 * code — is recorded and stopped here (jsdom cannot navigate). Mechanism-blind
 * on purpose: the test compares what reaches the browser, not how.
 */
function recordDownloadClick(e: MouseEvent): void {
  const a = (e.target as Element | null)?.closest?.('a[download]')
  if (!a) return
  e.preventDefault()
  clicks.push({ href: a.getAttribute('href') ?? '', download: a.getAttribute('download') ?? '' })
}

function tab(id: string): Tab {
  return { id, name: id, method: 'GET', url: '', protocol: 'http' } as Tab
}

beforeEach(() => {
  blobs = new Map()
  clicks = []
  let n = 0
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn((b: Blob) => {
      const u = `blob:mock/${++n}`
      blobs.set(u, b)
      return u
    }),
    revokeObjectURL: vi.fn(),
  })
  document.addEventListener('click', recordDownloadClick, true)
  useTabsStore.setState({ tabs: [tab('tab-1'), tab('tab-2')], activeTabId: 'tab-1' })
  useResponseStore.setState({ byTab: {}, activeTabId: 'tab-1', response: null, isLoading: false })
})

afterEach(() => {
  document.removeEventListener('click', recordDownloadClick, true)
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** Replace Send with `send`, then pick Send ▾ → Send and Download. */
async function sendAndDownload(send: () => Promise<void>): Promise<void> {
  useRequestStore.setState({ sendRequest: vi.fn(send) })
  render(<UrlBar />)
  const caret = screen.getByTestId('send-btn').nextElementSibling as HTMLElement
  fireEvent.click(caret)
  fireEvent.click(screen.getByText('Send and Download'))
  await waitFor(() => expect(useRequestStore.getState().sendRequest).toHaveBeenCalled())
}

describe('Send and Download saves the real file (issue #367)', () => {
  it('an image/png response is saved as response.png with the decoded bytes', async () => {
    await sendAndDownload(async () => {
      useResponseStore.getState().setResponse(PNG_RESPONSE, 'tab-1')
    })
    await waitFor(() => expect(clicks).toHaveLength(1))
    const saved = await lastSaved()
    expect(saved.filename).toBe('response.png')
    expect(saved.bytes).toEqual(PNG_BYTES)
  })

  it('uses the Content-Disposition file name, like the pane does', async () => {
    await sendAndDownload(async () => {
      useResponseStore.getState().setResponse(
        {
          ...PNG_RESPONSE,
          headers: {
            'content-type': 'application/pdf',
            'content-disposition': 'attachment; filename="invoice-7.pdf"',
          },
        },
        'tab-1',
      )
    })
    await waitFor(() => expect(clicks).toHaveLength(1))
    const saved = await lastSaved()
    expect(saved.filename).toBe('invoice-7.pdf')
    expect(saved.bytes).toEqual(PNG_BYTES)
  })

  it('a JSON response still saves as response.json with its text (keeps working)', async () => {
    await sendAndDownload(async () => {
      useResponseStore.getState().setResponse(JSON_RESPONSE, 'tab-1')
    })
    await waitFor(() => expect(clicks).toHaveLength(1))
    const saved = await lastSaved()
    expect(saved.filename).toBe('response.json')
    expect(saved.bytes).toEqual(Array.from(new TextEncoder().encode(JSON_BODY)))
  })

  it('saves the response of the tab it started in, not the tab the user moved to', async () => {
    useResponseStore.getState().setResponse(JSON_RESPONSE, 'tab-2')
    await sendAndDownload(async () => {
      // The user switches to tab-2 while tab-1's request is in flight.
      useTabsStore.setState({ activeTabId: 'tab-2' })
      useResponseStore.getState().setResponse(PNG_RESPONSE, 'tab-1')
    })
    await waitFor(() => expect(clicks).toHaveLength(1))
    const saved = await lastSaved()
    expect(saved.filename).toBe('response.png')
    expect(saved.bytes).toEqual(PNG_BYTES)
  })

  it('a send that produced no new response saves nothing (no stale file)', async () => {
    useResponseStore.getState().setResponse(JSON_RESPONSE, 'tab-1')
    await sendAndDownload(async () => {})
    // Let the click handler's continuation run.
    await new Promise((r) => setTimeout(r, 0))
    expect(clicks).toHaveLength(0)
  })
})

describe('the response pane Download saves the same file (issue #367)', () => {
  it('pane Download and Send and Download hand the browser identical name + bytes', async () => {
    await sendAndDownload(async () => {
      useResponseStore.getState().setResponse(PNG_RESPONSE, 'tab-1')
    })
    await waitFor(() => expect(clicks).toHaveLength(1))
    const fromSend = await lastSaved()
    cleanup()

    render(<ResponseBody />)
    fireEvent.click(await screen.findByTestId('res-binary-download'))
    await waitFor(() => expect(clicks).toHaveLength(2))
    const fromPane = await lastSaved()

    expect(fromPane).toEqual(fromSend)
    expect(fromPane.filename).toBe('response.png')
    expect(fromPane.bytes).toEqual(PNG_BYTES)
  })
})
