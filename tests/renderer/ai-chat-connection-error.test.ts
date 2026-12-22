/**
 * AI Chat shows what failed when the provider cannot be reached, in the user's
 * language: `aichat:error` carries the classified `errorInfo` next to the
 * English text (main side: `tests/main/handlers/project-network-paths.test.ts`).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

type Listener = (event: unknown) => void
const listeners = vi.hoisted(() => ({ error: [] as Array<(event: unknown) => void> }))

vi.hoisted(() => {
  const g = globalThis as unknown as { window: { api?: unknown } }
  g.window.api = {
    aiChat: {
      send: async () => ({ success: true, data: { messageId: 'm1' } }),
      cancel: async () => ({ success: true, data: { cancelled: true } }),
      onChunk: () => () => {},
      onDone: () => () => {},
      onError: (listener: (event: unknown) => void) => {
        listeners.error.push(listener)
        return () => {}
      },
      onCancelled: () => () => {},
      onEvent: () => () => {},
      conversations: {
        list: async () => ({ success: true, data: [] }),
        create: async (input: { name: string }) => ({
          success: true,
          data: { id: 'conv-1', name: input.name, turns: [] },
        }),
        append: async () => ({
          success: true,
          data: { id: 'conv-1', updatedAt: 1, turnCount: 2 },
        }),
      },
    },
  }
})

import { useAiChatStore } from '../../src/renderer/stores/ai-chat.store'
import { setLocale, valuesInAllLocales } from '../../src/renderer/lib/i18n'

const INFO = {
  kind: 'tls-untrusted',
  target: 'llm.internal:443',
  message: 'TLS certificate not trusted — llm.internal:443',
}
const fail = async (event: Record<string, unknown>): Promise<string | null> => {
  await useAiChatStore.getState().sendPrompt('hi')
  for (const listener of listeners.error as Listener[]) listener({ messageId: 'm1', ...event })
  return useAiChatStore.getState().errorMessage
}

beforeEach(() => {
  useAiChatStore.setState({ apiKey: 'k', messages: [], streaming: false, errorMessage: null })
})
afterEach(() => setLocale('en'))

it('writes the failure in the active language', async () => {
  const [en, tr] = valuesInAllLocales('connError.tls-untrusted.what')
  expect(tr).not.toBe(en)
  setLocale('tr')
  const shown = await fail({ error: INFO.message, errorInfo: INFO })
  expect(shown).toContain(`${tr} — llm.internal:443`)
})

it("shows the provider's own error as it came", async () => {
  setLocale('tr')
  expect(await fail({ error: 'HTTP 401: bad key' })).toBe('HTTP 401: bad key')
})
