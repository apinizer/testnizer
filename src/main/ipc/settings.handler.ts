import { ipcMain } from 'electron'
import { encryptSecret, decryptSecret } from '../lib/secure-storage'
import { keepUndecryptable } from '../lib/secret-at-rest'
import {
  mergeProjectSettings,
  migrateProjectSettingsToDb,
  projectIdOfSettingsKey,
  readSharedProjectSettings,
  splitProjectSettings,
  writeSharedProjectSettings,
} from '../lib/project-settings'
import {
  isProjectScriptBlocksKey,
  PROJECT_SCRIPT_BLOCKS_STORE_KEY,
} from '../lib/project-script-trust'

// Field names that must never be written in plaintext. When writing/reading
// structured settings values we transparently run safeStorage encryption
// on any field whose key matches this set.
const SENSITIVE_FIELDS = new Set(['token', 'password', 'passphrase', 'secret', 'apiKey', 'api_key'])

function transformSecrets(value: unknown, mode: 'encrypt' | 'decrypt'): unknown {
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) {
    return value.map((v) => transformSecrets(v, mode))
  }
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(source)) {
      if (SENSITIVE_FIELDS.has(k) && typeof v === 'string') {
        out[k] = mode === 'encrypt' ? encryptSecret(v) : decryptSecret(v)
      } else {
        out[k] = transformSecrets(v, mode)
      }
    }
    return out
  }
  return value
}

/**
 * The form receives empty for a value this machine cannot decrypt, and a Save sends
 * that back: the stored ciphertext stays, as for database secrets. Only inside an
 * object the save still sends: leaving one out (`Use app setting`) removes it.
 */
function keepUndecryptableFields(incoming: unknown, stored: unknown): unknown {
  if (!isPlainObject(incoming) || !isPlainObject(stored)) return incoming
  const out: Record<string, unknown> = { ...incoming }
  for (const [k, previous] of Object.entries(stored)) {
    if (SENSITIVE_FIELDS.has(k) && typeof previous === 'string') {
      const kept = keepUndecryptable(out[k] as string | null | undefined, previous)
      if (kept !== undefined) out[k] = kept
    } else if (k in out) {
      out[k] = keepUndecryptableFields(out[k], previous)
    }
  }
  return out
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface AppSettings {
  theme: string
  language: string
  fontSize: number
  defaultTimeout: number
  sslVerification: boolean
  followRedirects: boolean
  historyLimit: number
  proxy: {
    mode: string
    host?: string
    port?: number
    auth?: { username: string; password: string }
    ntlm?: { domain?: string }
  }
  autoUpdate: boolean
  /**
   * Crash + error reporting via Sentry. **Default off** — opt-in only.
   * When `true`, the main process initializes @sentry/electron at next
   * launch with the DSN configured at build time. No data leaves the user's
   * machine while this flag is false.
   */
  telemetryEnabled: boolean
}

const defaults: AppSettings = {
  theme: 'light',
  language: 'en',
  fontSize: 13,
  defaultTimeout: 30000,
  sslVerification: true,
  followRedirects: true,
  historyLimit: 500,
  proxy: {
    mode: 'system',
  },
  autoUpdate: true,
  telemetryEnabled: false,
}

interface StoreInstance {
  store: AppSettings
  get(key: string): unknown
  set(key: string, value: unknown): void
  clear(): void
}

/**
 * `project.<id>.settings` is one object to the renderer but two owners here:
 * the shared part lives in the project row (it travels with git / export),
 * the rest in this store (`lib/project-settings.ts`).
 */
function readSetting(store: StoreInstance, key: string): unknown {
  const value = transformSecrets(store.get(key), 'decrypt')
  const projectId = projectIdOfSettingsKey(key)
  return projectId ? mergeProjectSettings(value, readSharedProjectSettings(projectId)) : value
}

function writeSetting(store: StoreInstance, key: string, value: unknown): void {
  // Only main decides whether a project's scripts run (`lib/project-script-trust.ts`).
  if (isProjectScriptBlocksKey(key)) throw new Error(`Setting "${key}" cannot be written here`)
  const projectId = projectIdOfSettingsKey(key)
  if (!projectId) {
    store.set(key, transformSecrets(keepUndecryptableFields(value, store.get(key)), 'encrypt'))
    return
  }
  const { shared, local } = splitProjectSettings(value)
  if (shared) writeSharedProjectSettings(projectId, shared)
  const kept = keepUndecryptableFields(withoutNulls(local), store.get(key))
  store.set(key, transformSecrets(kept, 'encrypt'))
}

/**
 * The local part of a project settings save is stored whole, so a key the
 * save leaves out is already gone; `null` ("Use app setting" on the
 * machine-local proxy, issue #254) means the same and is never stored.
 */
function withoutNulls(local: unknown): unknown {
  if (!local || typeof local !== 'object' || Array.isArray(local)) return local
  return Object.fromEntries(Object.entries(local).filter(([, v]) => v !== null))
}

/** Startup: move pre-`shared_settings` project settings into the DB once. */
export async function migrateProjectSettings(): Promise<number> {
  return migrateProjectSettingsToDb(await getStore())
}

let storeInstance: StoreInstance | null = null

async function getStore(): Promise<StoreInstance> {
  if (storeInstance) return storeInstance
  const { default: Store } = await import('electron-store')
  storeInstance = new Store<AppSettings>({
    name: 'settings',
    defaults,
  }) as unknown as StoreInstance
  return storeInstance
}

/**
 * One stored value for a main-side reader, as stored (no secret decryption,
 * no project-settings merge). `undefined` when the key is absent or the store
 * cannot be read: electron-store throws on every access while `settings.json`
 * is unparseable, and a caller deciding the launch screen (issue #327) must
 * still get an answer.
 */
export async function readStoredSetting(key: string): Promise<unknown> {
  try {
    return (await getStore()).get(key)
  } catch {
    return undefined
  }
}

export function registerSettingsHandlers(): void {
  ipcMain.handle('settings:getAll', async () => {
    try {
      const store = await getStore()
      const data = transformSecrets(store.store, 'decrypt') as AppSettings
      return { success: true, data }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('settings:get', async (_event, key: string) => {
    try {
      const store = await getStore()
      return { success: true, data: readSetting(store, key) }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('settings:set', async (_event, key: string, value: unknown) => {
    try {
      const store = await getStore()
      writeSetting(store, key, value)
      return { success: true, data: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('settings:setAll', async (_event, settings: Partial<AppSettings>) => {
    try {
      const store = await getStore()
      for (const [key, value] of Object.entries(settings)) writeSetting(store, key, value)
      return { success: true, data: transformSecrets(store.store, 'decrypt') }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('settings:reset', async () => {
    try {
      const store = await getStore()
      // A reset of preferences is not an Allow for every blocked project.
      const blocks = store.get(PROJECT_SCRIPT_BLOCKS_STORE_KEY)
      store.clear()
      if (blocks !== undefined) store.set(PROJECT_SCRIPT_BLOCKS_STORE_KEY, blocks)
      return { success: true, data: store.store }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  })
}
