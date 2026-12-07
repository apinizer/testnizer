/**
 * Issue #336 — rows the 1.6.0 OpenAPI importer wrote carry the auth type
 * `'apiKey'`; the app's type is `'api-key'`. Such a row opened with no auth
 * type selected and Send dropped the key. Now the Auth tab shows it as API Key
 * (key, value, Add to) and Send / Generate Code carry the key with the value
 * the user entered.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { useRequestStore } from '../../src/renderer/stores/request.store'
import { useResponseStore } from '../../src/renderer/stores/response.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import { useEnvironmentStore } from '../../src/renderer/stores/environment.store'
import { useGeneratedCode } from '../../src/renderer/components/shared/use-generated-code'
import AuthTab from '../../src/renderer/components/request/AuthTab'
import { saveActiveRequestInPlace } from '../../src/renderer/lib/save-active-request'
import type { AuthConfig, Tab } from '../../src/renderer/types'

void React
const ok = (data: unknown) => ({ success: true, data })
let sentAuth: unknown[] = []

const legacy = (value: string): AuthConfig =>
  ({
    type: 'apiKey',
    apiKey: { key: 'X-API-Key', value, in: 'header' },
  }) as unknown as AuthConfig

function openLegacyRow(value: string): void {
  useRequestStore.setState({ _tabStates: new Map(), _currentTabId: null })
  useRequestStore.getState().switchToTab('t1')
  useRequestStore.getState().loadFromEndpoint({
    method: 'GET',
    url: 'https://httpbin.org/headers',
    auth: legacy(value),
  })
}

beforeEach(() => {
  sentAuth = []
  ;(window as unknown as { api: unknown }).api = {
    request: {
      send: vi.fn(async (opts: { auth?: unknown }) => {
        sentAuth.push(opts.auth)
        return ok({
          requestId: 'r',
          protocol: 'http',
          status: 200,
          headers: {},
          body: '',
          timing: { total: 1 },
        })
      }),
      cancel: vi.fn(),
    },
    settings: { get: vi.fn(async () => ok({})) },
    endpoint: { get: vi.fn(async () => ok({ id: 'ep1', folder_id: null })) },
    folder: { list: vi.fn(async () => ok([])) },
  }
  useWorkspaceStore.setState({ activeProjectId: 'p1' })
  useEnvironmentStore.setState({
    ...useEnvironmentStore.getState(),
    environments: [],
    globalVariables: [],
    activeEnvironmentId: null,
  })
  useResponseStore.setState({ response: null, isLoading: false })
  useTabsStore.setState({
    tabs: [
      {
        id: 't1',
        name: 'Headers',
        protocol: 'http',
        method: 'GET',
        url: 'https://httpbin.org/headers',
        isDirty: false,
        endpointId: 'ep1',
      } as Tab,
    ],
    activeTabId: 't1',
  })
})

afterEach(() => cleanup())

describe("issue #336 — an old `'apiKey'` row opens and sends as API Key", () => {
  it('the Auth tab shows API Key with the imported key; typing a value stores `api-key`', async () => {
    openLegacyRow('')
    render(<AuthTab />)
    const key = (await screen.findByTestId('auth-apikey-key')) as HTMLInputElement
    expect(key.value).toBe('X-API-Key')
    fireEvent.change(screen.getByTestId('auth-apikey-value'), { target: { value: 'typed-key' } })
    expect(useRequestStore.getState().auth).toEqual({
      type: 'api-key',
      apiKey: { key: 'X-API-Key', value: 'typed-key', in: 'header' },
    })
  })

  it('Send carries the key with the entered value', async () => {
    openLegacyRow('user-entered-key')
    await useRequestStore.getState().sendRequest()
    expect(sentAuth[0]).toEqual({
      type: 'api-key',
      apiKey: { key: 'X-API-Key', value: 'user-entered-key', in: 'header' },
    })
  })

  it('Generate Code shows the key header', async () => {
    openLegacyRow('user-entered-key')
    const { result } = renderHook(() => useGeneratedCode('curl', true))
    await waitFor(() => expect(result.current.code).toContain('X-API-Key: user-entered-key'))
  })
})

describe("issue #336 — Ctrl+S on an old `'apiKey'` row writes `'api-key'`", () => {
  const stored: Array<Record<string, unknown>> = []

  beforeEach(() => {
    stored.length = 0
    const api = (window as unknown as { api: Record<string, unknown> }).api
    api.endpoint = {
      get: vi.fn(async () => ok({ id: 'ep1', folder_id: null })),
      update: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
        stored.push(patch)
        return ok(true)
      }),
    }
    api.savedRequest = {
      get: vi.fn(async () => ok({ id: 'sr1', folder_id: null })),
      update: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
        stored.push(patch)
        return ok(true)
      }),
    }
    useWorkspaceStore.setState({ refreshTree: async () => {} } as never)
  })

  it('endpoint: the auth is saved as API Key without being touched', async () => {
    openLegacyRow('')
    expect(await saveActiveRequestInPlace()).toMatchObject({ success: true })
    const schema = JSON.parse(String(stored[0].request_schema)) as { auth: unknown }
    expect(schema.auth).toEqual({
      type: 'api-key',
      apiKey: { key: 'X-API-Key', value: '', in: 'header' },
    })
  })

  it('saved request: the auth column is saved as API Key', async () => {
    useTabsStore.setState({
      tabs: [
        {
          id: 't1',
          name: 'Headers',
          protocol: 'http',
          method: 'GET',
          url: 'https://httpbin.org/headers',
          isDirty: false,
          savedRequestId: 'sr1',
        } as Tab,
      ],
      activeTabId: 't1',
    })
    openLegacyRow('')
    expect(await saveActiveRequestInPlace()).toMatchObject({ success: true })
    expect(JSON.parse(String(stored[0].auth))).toMatchObject({ type: 'api-key' })
  })
})
