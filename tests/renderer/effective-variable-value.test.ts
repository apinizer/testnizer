/**
 * Current Value falls back to Initial Value on every renderer read (issue #4).
 *
 * Imported collections often carry a value only in `initial_value`. Run reads
 * it through main's `effectiveValue` (env-vars.ts); the renderer had two
 * copies of the same rule — `getActiveVariables` (URL Preview, the protocol
 * stores' Send) and `script-scopes.ts` (HTTP / MCP Send). The 1.6.1 fault
 * drill planted a bug in the first copy and no test noticed (F04): HTTP Send
 * had moved to the second copy. Both now read `effectiveVariableValue`.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  effectiveVariableValue,
  useEnvironmentStore,
} from '../../src/renderer/stores/environment.store'
import { emptyScriptWrites, sendResolutionVars } from '../../src/renderer/lib/script-scopes'

type EnvState = ReturnType<typeof useEnvironmentStore.getState>
type EnvRow = EnvState['environments'][number]
type VarRow = EnvRow['variables'][number]
type GlobalRow = EnvState['globalVariables'][number]

function variable(key: string, value: string, initialValue: string): VarRow {
  return { id: `v-${key}`, key, value, initialValue, enabled: true, secret: false } as VarRow
}

function globalVar(key: string, value: string, initialValue: string): GlobalRow {
  return { id: `g-${key}`, key, value, initialValue, enabled: true, secret: false } as GlobalRow
}

describe('effectiveVariableValue', () => {
  it('uses the current value when it is set', () => {
    expect(effectiveVariableValue({ value: 'cur', initialValue: 'init' })).toBe('cur')
  })

  it('falls back to the initial value when the current one is empty', () => {
    expect(effectiveVariableValue({ value: '', initialValue: 'init' })).toBe('init')
    expect(effectiveVariableValue({ initialValue: 'init' })).toBe('init')
  })

  it('is empty when neither is set', () => {
    expect(effectiveVariableValue({})).toBe('')
  })
})

describe('initial-value-only variables resolve on every renderer path', () => {
  beforeEach(() => {
    useEnvironmentStore.setState({
      environments: [
        {
          id: 'env1',
          name: 'Imported',
          variables: [
            variable('baseUrl', '', 'http://init.example'),
            variable('token', 'current-token', 'initial-token'),
          ],
        } as EnvRow,
      ],
      activeEnvironmentId: 'env1',
      globalVariables: [globalVar('tenant', '', 'acme')],
    })
  })

  it('getActiveVariables (URL Preview, protocol stores)', () => {
    expect(useEnvironmentStore.getState().getActiveVariables()).toMatchObject({
      baseUrl: 'http://init.example',
      token: 'current-token',
      tenant: 'acme',
    })
  })

  it('sendResolutionVars (HTTP and MCP Send)', () => {
    expect(sendResolutionVars(emptyScriptWrites())).toMatchObject({
      baseUrl: 'http://init.example',
      token: 'current-token',
      tenant: 'acme',
    })
  })
})
