/**
 * Issue #357 — a row an older build imported from Postman keeps the file path
 * in `body.content`. Opening it puts the path where the Body tab, Send and
 * Generate Code read it (`binaryPath`), so Ctrl+S writes the row back
 * corrected — the same pattern as the auth type of issue #336.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { useRequestStore } from '../../src/renderer/stores/request.store'
import type { RequestBody } from '../../src/renderer/types'

function open(body: unknown): RequestBody {
  useRequestStore.setState({ _tabStates: new Map(), _currentTabId: null })
  useRequestStore.getState().switchToTab('t357')
  useRequestStore.getState().loadFromEndpoint({
    method: 'POST',
    url: 'https://x.test/up',
    body: body as RequestBody,
  })
  return useRequestStore.getState().body
}

beforeEach(() => {
  useRequestStore.setState({ _tabStates: new Map(), _currentTabId: null })
})

describe('issue #357 — opening a binary row whose path is in content', () => {
  it('the path is read as binaryPath', () => {
    const body = open({ type: 'binary', content: 'data/upload.bin' })
    expect(body.type).toBe('binary')
    expect(body.binaryPath).toBe('data/upload.bin')
    expect(body.content).toBeUndefined()
  })

  it('a row with binaryPath and other body types open unchanged', () => {
    expect(open({ type: 'binary', binaryPath: 'new.bin' })).toEqual({
      type: 'binary',
      binaryPath: 'new.bin',
    })
    expect(open({ type: 'text', content: 'data/upload.bin' })).toEqual({
      type: 'text',
      content: 'data/upload.bin',
    })
  })
})
