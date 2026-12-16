/**
 * Issue #365 — Tests → right-click a suite → "Import endpoints from APIs…"
 * opens a picker that takes over the workspace. With a Tools tab in front
 * (XPath Evaluator in the tester's screenshot) only the picker's title strip
 * showed; the tool sat on top of the list and the Add / Cancel buttons, and the
 * tab strip was gone, so there was no way out but another sidebar page.
 *
 * Cause: tool tabs live in a persistent layer drawn OVER the workbench content
 * (they keep their typed input across tab switches), shown whenever the active
 * tab is a tool. The picker replaced the content underneath, but nothing told
 * the layer to step aside.
 *
 * The real Workbench is rendered with the picker open and each kind of tab in
 * front. "Covers the workspace" is checked as: everything visible in the
 * workbench is the picker or one of its ancestors — nothing else is painted.
 */
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { useTabsStore } from '../../src/renderer/stores/tabs.store'
import { useUIStore } from '../../src/renderer/stores/ui.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'
import type { Tab } from '../../src/renderer/types'

vi.mock('../../src/renderer/lib/activate-tab', () => ({
  activateTabStores: vi.fn(),
  switchActiveTab: vi.fn(),
  cloneTabStores: vi.fn(),
}))
vi.mock('../../src/renderer/components/shared/MonacoWrapperImpl', () => ({
  default: () => null,
}))

const anyApi: unknown = new Proxy(
  {},
  {
    get: (_t, ns) =>
      ns === 'then'
        ? undefined
        : new Proxy(
            {},
            {
              get: (_n, m) =>
                m === 'then'
                  ? undefined
                  : typeof m === 'string' && m.startsWith('on')
                    ? () => () => {}
                    : async () => ({ success: true, data: [] }),
            },
          ),
  },
)
;(window as unknown as { api: unknown }).api = anyApi

const Workbench = (await import('../../src/renderer/components/layout/Workbench')).default

function tab(id: string, protocol: string, extra: Partial<Tab> = {}): Tab {
  return {
    id,
    name: id,
    protocol,
    method: 'GET',
    url: 'https://example.test/items',
    isDirty: false,
    isLoading: false,
    ...extra,
  } as Tab
}

/** Hidden by itself or by an ancestor inside the workbench. */
function hidden(el: Element, root: Element): boolean {
  for (let n: Element | null = el; n && n !== root.parentElement; n = n.parentElement) {
    if (n instanceof HTMLElement && (n.hidden || n.style.display === 'none')) return true
  }
  return false
}

/** Visible elements in the workbench that are neither the picker nor around it. */
function paintedOutsidePicker(root: Element): string[] {
  const picker = screen.getByTestId('add-endpoints-view')
  const out: string[] = []
  for (const el of Array.from(root.querySelectorAll('*'))) {
    if (picker.contains(el) || el.contains(picker)) continue
    if (hidden(el, root)) continue
    // An empty box paints nothing the user could mistake for the picker; a
    // control or text does.
    const text = (el.textContent ?? '').trim()
    const interactive = /^(BUTTON|INPUT|TEXTAREA|SELECT|A)$/.test(el.tagName)
    if (!text && !interactive) continue
    out.push(`${el.tagName.toLowerCase()}: ${text.slice(0, 40)}`)
  }
  return out
}

beforeEach(() => {
  if (!('ResizeObserver' in globalThis)) {
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  useWorkspaceStore.setState({ activeProjectId: 'p-1', treeData: [] } as never)
  useUIStore.setState({ addEndpointsSuiteId: null, addEndpointsSuiteName: null })
})
afterEach(() => {
  cleanup()
  useUIStore.setState({ addEndpointsSuiteId: null, addEndpointsSuiteName: null })
})

// One row per kind of tab the Workbench draws; `tools.*` covers Tools and the
// Security page (its tools are tool tabs too).
const KINDS: Array<[string, Tab]> = [
  ['Tools: XPath Evaluator', tab('t-xpath', 'tools.xpath')],
  ['Tools: UUID Generator', tab('t-uuid', 'tools.uuid')],
  ['Security: JWT Debugger', tab('t-jwt', 'tools.jwt')],
  ['Security: Keystore Studio', tab('t-ks', 'tools.keystore')],
  ['Runner', tab('t-run', 'runner')],
  ['HTTP mock server', tab('t-mock', 'mockServer', { mockServerId: 'm-1' })],
  ['MCP mock server', tab('t-mmcp', 'mockMcpServer', { mockMcpServerId: 'mm-1' })],
  ['AI Chat', tab('t-ai', 'ai')],
  ['Saved example', tab('t-ex', 'example', { savedResponseId: 'sr-1' })],
  ['HTTP request', tab('t-http', 'http')],
  ['MCP request', tab('t-mcp', 'mcp')],
  ['SOAP request', tab('t-soap', 'soap')],
  ['WebSocket', tab('t-ws', 'websocket')],
]

describe('the Import-endpoints picker covers the workspace for every active tab (issue #365)', () => {
  for (const [name, active] of KINDS) {
    it(`${name} in front: only the picker shows, its Cancel is reachable`, () => {
      // A tool tab is always open too, so its persistent layer exists.
      const background = tab('t-bg-xpath', 'tools.xpath')
      const tabs = active.id === background.id ? [active] : [background, active]
      useTabsStore.setState({ tabs, activeTabId: active.id })
      useUIStore.setState({ addEndpointsSuiteId: 'suite-1', addEndpointsSuiteName: 'Smoke' })

      const { container } = render(<Workbench />)

      expect(screen.getByTestId('add-endpoints-view')).toBeVisible()
      expect(screen.getByTestId('add-endpoints-cancel')).toBeVisible()
      expect(paintedOutsidePicker(container)).toEqual([])
    })
  }
})

describe('what must keep working', () => {
  it('with the picker closed the active tool tab is shown', () => {
    useTabsStore.setState({ tabs: [tab('t-xpath', 'tools.xpath')], activeTabId: 't-xpath' })
    const { container } = render(<Workbench />)
    expect(screen.queryByTestId('add-endpoints-view')).toBeNull()
    expect(hidden(screen.getByTestId('tool-tabs-layer'), container)).toBe(false)
  })

  it('closing the picker brings the same tool back, input intact (it stayed mounted)', () => {
    useTabsStore.setState({ tabs: [tab('t-xpath', 'tools.xpath')], activeTabId: 't-xpath' })
    useUIStore.setState({ addEndpointsSuiteId: 'suite-1', addEndpointsSuiteName: 'Smoke' })
    const { container, rerender } = render(<Workbench />)
    // The tool stays mounted under the picker: its typed input must survive.
    const layer = screen.getByTestId('tool-tabs-layer')
    const tool = layer.firstElementChild?.firstElementChild
    expect(tool, 'the tool stays mounted under the picker').toBeTruthy()

    useUIStore.setState({ addEndpointsSuiteId: null, addEndpointsSuiteName: null })
    rerender(<Workbench />)
    expect(screen.queryByTestId('add-endpoints-view')).toBeNull()
    expect(screen.getByTestId('tool-tabs-layer').firstElementChild?.firstElementChild).toBe(tool)
    expect(hidden(tool as Element, container)).toBe(false)
  })
})
