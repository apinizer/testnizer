/**
 * Every gRPC call names its project: main picks the CA and client certificates
 * of Project settings → Certificates by it.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useGrpcStore } from '../../src/renderer/stores/grpc.store'
import { useWorkspaceStore } from '../../src/renderer/stores/workspace.store'

const answer = vi.fn()
const grpcApi = {
  reflect: answer,
  execute: answer,
  serverStream: answer,
  bidiStream: answer,
  onStreamEvent: () => () => {},
  cancelStream: vi.fn(async () => ({ success: true })),
}

beforeEach(() => {
  answer.mockReset().mockResolvedValue({ success: false, error: 'stopped by the test' })
  ;(window as unknown as { api: unknown }).api = { grpc: grpcApi }
  useWorkspaceStore.setState({ activeProjectId: 'p1' })
  useGrpcStore.setState({ address: 'api.example:443', useTls: true })
})

afterEach(() => {
  ;(window as unknown as { api: unknown }).api = undefined
})

it('server reflection', async () => {
  await useGrpcStore.getState().loadFromReflection()
  expect(answer).toHaveBeenCalledWith('api.example:443', true, 'p1')
})

it.each(['unary', 'server_streaming', 'client_streaming', 'bidi_streaming'] as const)(
  'a %s call',
  async (type) => {
    useGrpcStore.setState({
      protoPath: '/protos/a.proto',
      services: [
        {
          name: 'a.Greeter',
          methods: [{ name: 'Hello', type, requestType: 'Req', responseType: 'Res' }],
        },
      ] as never,
      selectedService: 'a.Greeter',
      selectedMethod: 'Hello',
      activeStreamId: null,
    })
    await useGrpcStore.getState().execute()
    expect(answer).toHaveBeenCalledTimes(1)
    expect(answer.mock.calls[0][0]).toMatchObject({ _projectId: 'p1', useTls: true })
  },
)
