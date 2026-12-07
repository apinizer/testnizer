/**
 * Stored auth, read the same way everywhere (issue #336).
 *
 * The API Key auth type is `'api-key'` (`AuthType`). The OpenAPI importer of
 * 1.6.0 wrote `'apiKey'` instead, so those rows opened with no auth type
 * selected and Send / Run dropped the key. Rows, files and git checkouts from
 * that build still carry it, so every reader of a stored auth passes it through
 * `normalizeAuthConfig`: Send's and Run's inheritance resolvers, the Auth tab,
 * the auto-generated headers, Generate Code and the collection exports.
 */

/** The auth with a legacy type name replaced by the current one; else unchanged. */
export function normalizeAuthConfig<T>(auth: T): T {
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return auth
  if ((auth as { type?: unknown }).type !== 'apiKey') return auth
  return { ...auth, type: 'api-key' }
}
