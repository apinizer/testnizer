/**
 * Send≡Run `{{var}}` precedence fixtures (issue #334).
 *
 * Each case seeds the active environment and the project variables (globals),
 * runs ONE pre-request script, then resolves `url`. The SAME cases drive:
 *
 *   - tests/renderer/variable-precedence-parity.test.ts — HTTP Send
 *     (`request.store.sendRequest`, the URL handed to `request:send`) and MCP
 *     Send (`mcpSendVars` after `runMcpPreScripts`);
 *   - tests/main/handlers/variable-precedence-parity.test.ts — Run
 *     (`runner:execute`, the URL handed to the HTTP engine).
 *
 * Postman's order: local > (data) > environment > collection / globals. A
 * script WRITE does not change a variable's scope: `pm.globals.set('x')` stays
 * below an environment `x` the script never touched. Send used to fold every
 * write into one overlay on top of the environment, so the global write won
 * there and lost on Run.
 */
export interface PrecedenceCase {
  name: string
  /** Active environment variables (one environment is always selected). */
  seedEnv: Record<string, string>
  /** Project variables — `pm.globals` / `pm.collectionVariables`. */
  seedGlobals: Record<string, string>
  preScript: string
  /** Request URL as typed. */
  url: string
  /** The URL that must go out on Send AND on Run. */
  expectUrl: string
}

export const precedenceCases: PrecedenceCase[] = [
  {
    name: 'issue #334: pm.globals.set does not shadow the environment value',
    seedEnv: { myVar: 'from-env' },
    seedGlobals: {},
    preScript: "pm.globals.set('myVar', 'from-global')",
    url: 'http://api.test/get/{{myVar}}',
    expectUrl: 'http://api.test/get/from-env',
  },
  {
    name: 'pm.globals.set does not shadow the environment value when the global exists too',
    seedEnv: { myVar: 'from-env' },
    seedGlobals: { myVar: 'G0' },
    preScript: "pm.globals.set('myVar', 'from-global')",
    url: 'http://api.test/get/{{myVar}}',
    expectUrl: 'http://api.test/get/from-env',
  },
  {
    name: 'pm.collectionVariables.set is the globals scope — below the environment',
    seedEnv: { myVar: 'from-env' },
    seedGlobals: {},
    preScript: "pm.collectionVariables.set('myVar', 'from-collection')",
    url: 'http://api.test/get/{{myVar}}',
    expectUrl: 'http://api.test/get/from-env',
  },
  {
    name: 'a global write to a name only the globals have is used',
    seedEnv: { other: 'E' },
    seedGlobals: { onlyG: 'G0' },
    preScript: "pm.globals.set('onlyG', 'G1'); pm.globals.set('newG', 'N1')",
    url: 'http://api.test/{{onlyG}}/{{newG}}',
    expectUrl: 'http://api.test/G1/N1',
  },
  {
    name: 'pm.environment.set beats an existing global',
    seedEnv: { other: 'E' },
    seedGlobals: { shared: 'G' },
    preScript: "pm.environment.set('shared', 'E1')",
    url: 'http://api.test/{{shared}}',
    expectUrl: 'http://api.test/E1',
  },
  {
    name: 'pm.environment.set beats a global written in the same script',
    seedEnv: { shared: 'E0' },
    seedGlobals: { shared: 'G0' },
    preScript: "pm.environment.set('shared', 'E1'); pm.globals.set('shared', 'G1')",
    url: 'http://api.test/{{shared}}',
    expectUrl: 'http://api.test/E1',
  },
  {
    name: 'pm.variables.set beats both the environment and the globals',
    seedEnv: { myVar: 'E0' },
    seedGlobals: { myVar: 'G0' },
    preScript:
      "pm.variables.set('myVar', 'L'); pm.environment.set('myVar', 'E1'); pm.globals.set('myVar', 'G1')",
    url: 'http://api.test/{{myVar}}',
    expectUrl: 'http://api.test/L',
  },
]
