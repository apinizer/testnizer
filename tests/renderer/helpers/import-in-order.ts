/**
 * A fresh module graph after `vi.resetModules()`, imported one module at a time.
 *
 * `await Promise.all([import(a), import(b), …])` evaluates the graphs at the
 * same time. When two of those chains wait on each other, vite-node hands one
 * of them a module that has not finished evaluating: e.g. `sse.store`'s top
 * level calls `bindConnectionsToProject`, whose `useWorkspaceStore` is still
 * undefined → "Cannot read properties of undefined (reading 'subscribe')",
 * about 1 run in 10 (credentials-no-persist, 2026-12). The app itself imports
 * in a fixed order, so only the tests race. Import in order instead.
 */
export async function importInOrder<const T extends readonly (() => Promise<unknown>)[]>(
  loaders: T,
): Promise<{ -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const out: unknown[] = []
  for (const load of loaders) out.push(await load())
  return out as { -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> }
}
