/**
 * Bruno import (issue #355) — the IPC-facing part. A pick (folder, .zip or
 * single export file) is read and parsed in main and kept behind a one-time
 * handle (`../archive/handle-store.ts`); the renderer gets the handle and a
 * summary, never a path nor the content. `import:bruno` takes the handle.
 */
import path from 'path'
import type { BrunoPick } from '../../../shared/bruno-import'
import { createHandleStore } from '../archive/handle-store'
import { readPickedBruno, type BrunoCollection, type BrunoNode } from './source'
import { importBrunoCollection, type BrunoImportResult } from './write'

export { importBrunoCollection, type BrunoImportResult }
export { readPickedBruno, brunoCollectionFromText } from './source'

const picks = createHandleStore<BrunoCollection>()

export const BRUNO_FILE_FILTERS = [
  { name: 'Bruno collection', extensions: ['zip', 'json', 'yml', 'yaml'] },
  { name: 'All Files', extensions: ['*'] },
]

export const BRUNO_FOLDER_DIALOG_TITLE = {
  en: 'Import Bruno collection folder',
  tr: 'Bruno koleksiyon klasörünü içe aktar',
} as const

export const BRUNO_PICK_EXPIRED = 'The picked Bruno collection expired; pick it again.'

function count(nodes: BrunoNode[]): { requests: number; folders: number } {
  let requests = 0
  let folders = 0
  for (const n of nodes) {
    if (n.kind === 'folder') {
      folders++
      const inner = count(n.items)
      requests += inner.requests
      folders += inner.folders
    } else {
      requests++
    }
  }
  return { requests, folders }
}

/** Read what the user picked, keep it, and describe it. */
export async function pickBruno(pickedPath: string, kind: 'file' | 'folder'): Promise<BrunoPick> {
  const { collection, source } = await readPickedBruno(pickedPath, kind)
  const { requests, folders } = count(collection.items)
  return {
    handle: picks.remember(collection),
    name: path.basename(pickedPath),
    source,
    format: collection.format,
    collectionName: collection.name,
    requestCount: requests,
    folderCount: folders,
    environmentCount: collection.environments.length,
  }
}

/** Import a kept pick (the handle is consumed). */
export function importPickedBruno(
  projectId: string,
  handle: unknown,
  folderId: string | null,
): BrunoImportResult {
  const collection = picks.take(handle)
  if (!collection) return { success: false, error: BRUNO_PICK_EXPIRED }
  return importBrunoCollection(projectId, collection, folderId)
}
