/**
 * Issue #355 — the scripts the Bruno importer writes, pinned to the constants
 * the Send ≡ Run parity cases run (`tests/fixtures/script-parity.ts`), and the
 * list of `bru.*` functions the importer reports as missing pinned to the
 * runtime's own `bru` object.
 *
 * If the importer's output changes, the parity cases no longer run what the
 * importer writes: this file fails first.
 */
import { describe, expect, it } from 'vitest'
import { buildBruno } from '../../src/shared/script/aliases'
import { makeFakePm } from './shared/helpers'
import {
  BRU_FUNCTIONS,
  compiles,
  composeScripts,
  postVarsBlock,
  preVarsBlock,
  scriptFindings,
} from '../../src/main/import/bruno/scripts'
import { mapBrunoAssertions } from '../../src/main/import/bruno/assertions'
import { rows } from '../../src/main/import/bruno/shape'
import {
  BRUNO_POST_VARS_BLOCK,
  BRUNO_PRE_VARS_BLOCK,
  BRUNO_VARIABLE_OPERAND_BLOCK,
} from '../fixtures/script-parity'

describe('generated blocks ≡ the parity fixtures', () => {
  it('pre-request variables: text stays text, a typed value keeps its type', () => {
    const block = preVarsBlock(
      rows([
        { name: 'page', value: '1', enabled: true },
        { name: 'limit', value: 5, enabled: true },
      ]),
    )
    expect(block).toBe(BRUNO_PRE_VARS_BLOCK)
    expect(compiles(block)).toBe(true)
  })

  it('post-response variables: each expression in its own try', () => {
    const block = postVarsBlock(rows([{ name: 'firstId', value: 'res.body[0].id', enabled: true }]))
    expect(block).toBe(BRUNO_POST_VARS_BLOCK)
    expect(compiles(block)).toBe(true)
  })

  it('an operand holding {{var}} is read at run time', () => {
    const mapped = mapBrunoAssertions([
      { name: 'res.status', value: 'eq {{expected}}', enabled: true },
    ])
    expect(mapped.rows).toEqual([])
    expect(mapped.scripted).toBe(1)
    expect(mapped.script).toBe(BRUNO_VARIABLE_OPERAND_BLOCK)
  })

  it('disabled variables and an expression that does not compile stay as comments', () => {
    const pre = preVarsBlock(rows([{ name: 'off', value: 'x', enabled: false }]))
    expect(pre).toContain('// pm.variables.set("off", "x");')
    const post = postVarsBlock(rows([{ name: 'bad', value: 'res.body[', enabled: true }]))
    expect(post).not.toMatch(/^try \{ pm\.variables\.set\("bad"/m)
    expect(post).toContain('res.body[')
    expect(compiles(post)).toBe(true)
  })

  it('post-response order: variables, script, assertions, tests', () => {
    const composed = composeScripts(
      {
        vars: { res: [{ name: 'v', value: 'res.status', enabled: true }] },
        script: { res: '// own script' },
        tests: '// own tests',
      },
      '// assertion block',
    )
    const at = (s: string): number => composed.postScript.indexOf(s)
    expect(at('pm.variables.set("v"')).toBeLessThan(at('// own script'))
    expect(at('// own script')).toBeLessThan(at('// assertion block'))
    expect(at('// assertion block')).toBeLessThan(at('// own tests'))
    expect(composed.postVarNames).toEqual(['v'])
  })
})

describe('reported bru.* gaps ≡ the runtime', () => {
  it('BRU_FUNCTIONS is exactly the bru object both paths bind', () => {
    const { ctx } = makeFakePm()
    const { bru } = buildBruno(ctx)
    expect([...BRU_FUNCTIONS].sort()).toEqual(Object.keys(bru).sort())
  })

  it('names what the runtime lacks and what loads collection files', () => {
    const findings = scriptFindings(
      [
        "const util = require('./lib/util.js')",
        "const crypto = require('crypto')",
        'bru.setVar("a", bru.getRequestVar("a"))',
        'await bru.runRequest("users/get-user")',
        'bru.cookies.jar()',
      ].join('\n'),
    )
    expect(findings.unsupported.sort()).toEqual(['bru.cookies', 'bru.runRequest'])
    expect(findings.localModules).toEqual(['./lib/util.js'])
  })
})
