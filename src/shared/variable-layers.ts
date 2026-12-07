/**
 * The merged view `{{var}}` resolution reads — ONE rule for Send and Run
 * (issue #334).
 *
 * Postman precedence, narrowest scope wins: local (`pm.variables.set`) >
 * iteration data > environment > collection / globals (one scope here:
 * project variables, issue #281). `pm.variables.get` in `src/shared/script/pm.ts`
 * follows the same order.
 *
 * A script write keeps its scope: `pm.globals.set('x')` lands in the globals
 * layer, so an environment `x` the script never touched still wins. Send used
 * to lay every write over the environment in one overlay, and sent the global
 * value where Run (and the URL Preview) used the environment's.
 *
 * Callers: Run (`runner.handler.ts` `mergedRunVars` / `stepVars`), HTTP and
 * MCP Send (`renderer/lib/script-scopes.ts` `sendResolutionVars`).
 */
export interface VariableLayers {
  /** Project variables — `pm.globals` / `pm.collectionVariables`. */
  globals: Readonly<Record<string, string>>
  environment: Readonly<Record<string, string>>
  /** The iteration's data row (Run only). */
  data?: Readonly<Record<string, string>>
  /** `pm.variables.set` values. */
  locals: Readonly<Record<string, string>>
}

export function mergeVariableLayers(layers: VariableLayers): Record<string, string> {
  return {
    ...layers.globals,
    ...layers.environment,
    ...(layers.data ?? {}),
    ...layers.locals,
  }
}
