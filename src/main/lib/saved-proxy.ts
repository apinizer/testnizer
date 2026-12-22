import {
  resolveProxy,
  withProxyCredentials,
  type ProxySetting,
} from '../../shared/request-settings'
import { loadAppNetworkDefaults, loadProjectSettings } from './project-settings'
import { decryptSecret } from './secure-storage'

/**
 * The project's proxy, else the app's (`resolveProxy`), as Send receives it from
 * `settings:get`: every key kept (`bypass`, `proxyType` — tester report
 * 2026-11-11: a field-by-field rebuild dropped both, so Run proxied a bypassed
 * host and used a SOCKS proxy as HTTP), only the password decrypted, and the
 * login normalised again after decryption (a password this keychain cannot open
 * decrypts to `''`).
 */
export function savedProxy(
  project: ProxySetting | null | undefined,
  app: ProxySetting | null | undefined,
): ProxySetting | undefined {
  const proxy = resolveProxy(project, app)
  if (!proxy?.auth) return proxy
  return withProxyCredentials({
    ...proxy,
    auth: { ...proxy.auth, password: decryptSecret(proxy.auth.password) ?? '' },
  })
}

/** `savedProxy` for a project (absent: the app's), read from the settings. */
export async function loadSavedProxy(
  projectId: string | undefined,
): Promise<ProxySetting | undefined> {
  const [project, app] = await Promise.all([
    projectId ? loadProjectSettings(projectId) : undefined,
    loadAppNetworkDefaults(),
  ])
  return savedProxy(project?.proxy, app.proxy)
}
