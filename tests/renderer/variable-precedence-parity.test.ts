/**
 * Issue #334 — Send half of the `{{var}}` precedence parity proof.
 *
 * Send folded every pre-request write into one overlay laid over
 * `getActiveVariables()`, so `pm.globals.set('myVar')` beat the active
 * environment's `myVar`: the URL Preview showed the environment value, the
 * request went out with the global one, and Run (which keeps the scopes
 * layered) sent the environment value. The same cases run through the Runner
 * in tests/main/handlers/variable-precedence-parity.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRequestStore } from '../../src/renderer/stores/request.store'
import { useResponseStore } from '../../src/renderer/stores/response.store'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useEnvironmentStore } from '../../src/renderer/stores/environment.store'
import { mcpSendVars, runMcpPreScripts } from '../../src/renderer/lib/mcp-send-scripts'
import { emptyScriptWrites } from '../../src/renderer/lib/script-scopes'
import { resolveVariables } from '../../src/renderer/lib/variable-resolver'
import type { Environment, EnvironmentVariable, GlobalVariable } from '../../src/renderer/types'
import { precedenceCases, type PrecedenceCase } from '../fixtures/variable-precedence-parity'

let send: ReturnType<typeof vi.fn>

function installMockApi(): void {
  send = vi.fn(async () => ({
    success: true,
    data: {
      requestId: 'r1',
      protocol: 'http',
      status: 200,
      statusText: 'OK',
      headers: {},
      body: '{}',
      bodySize: 2,
      timing: { total: 1 },
    },
  }))
  const api = {
    request: { send, cancel: vi.fn() },
    settings: { get: vi.fn(async () => ({ success: true, data: {} })) },
  }
  ;(globalThis as unknown as { window: { api: typeof api } }).window = { api }
}

function seed(c: PrecedenceCase): void {
  const envVars: EnvironmentVariable[] = Object.entries(c.seedEnv).map(([key, value], i) => ({
    id: `e${i}`,
    key,
    value,
    initialValue: value,
    enabled: true,
    secret: false,
  }))
  const env: Environment = {
    id: 'env1',
    workspace_id: 'ws1',
    name: 'E',
    is_active: true,
    variables: envVars,
    created_at: 0,
    updated_at: 0,
  }
  const globals: GlobalVariable[] = Object.entries(c.seedGlobals).map(([key, value], i) => ({
    id: `g${i}`,
    workspace_id: 'ws1',
    key,
    value,
    initialValue: value,
    enabled: true,
    secret: false,
  }))
  useEnvironmentStore.setState({
    ...useEnvironmentStore.getState(),
    environments: [env],
    globalVariables: globals,
    activeEnvironmentId: 'env1',
  })
}

describe('Send — {{var}} precedence after pre-request writes (issue #334)', () => {
  beforeEach(() => {
    installMockApi()
    useResponseStore.setState({ response: null, isLoading: false })
    useTabsStore.setState({ tabs: [], activeTabId: null })
  })

  for (const c of precedenceCases) {
    it(`HTTP Send: ${c.name}`, async () => {
      seed(c)
      // What the URL Preview shows before the send.
      const preview = resolveVariables(c.url, useEnvironmentStore.getState().getActiveVariables())
      useRequestStore.setState({
        ...useRequestStore.getState(),
        method: 'GET',
        url: c.url,
        params: [],
        headers: [],
        body: { type: 'none' },
        auth: { type: 'none' },
        preScript: c.preScript,
        postScript: '',
        assertions: [],
        pathVariables: [],
      })

      await useRequestStore.getState().sendRequest()

      expect(send).toHaveBeenCalledTimes(1)
      const sent = send.mock.calls[0][0] as { url: string }
      expect(sent.url).toBe(c.expectUrl)
      // A script write to a variable the environment already defines must not
      // make the request differ from the Preview (the reported symptom).
      if (c.name.startsWith('issue #334')) expect(sent.url).toBe(preview)
    })

    it(`MCP Send: ${c.name}`, async () => {
      seed(c)
      const ctx = {
        tabId: null,
        requestName: 'p',
        url: 'http://mcp.test',
        headers: [],
        preScripts: [c.preScript],
        postScripts: [],
        assertions: [],
        writes: emptyScriptWrites(),
        logs: [],
      }
      const pre = await runMcpPreScripts(ctx)
      expect(pre).toEqual({ ok: true })
      expect(resolveVariables(c.url, mcpSendVars(ctx))).toBe(c.expectUrl)
    })
  }
})
