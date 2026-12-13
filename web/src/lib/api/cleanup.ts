import {
  cacheJson,
  listJsonKeys,
  notifyUnsentChange,
  pruneSyncedOfflineDocuments,
  readJson,
  readOfflinePagePolicies,
  removeJson,
  writeOfflineDocumentIds,
  writeOfflinePagePolicies,
} from './offline'
import { isDocumentId } from '@/lib/models/ids'
import { workspaceCorePruneCaches } from './workspaceCore'
import { pruneRelationCaches } from './workspaceQueue'

/**
 * Local cache cleanup for data that is gone on the server.
 *
 * The server is authoritative about which documents and users still exist;
 * these helpers only drop caches that can no longer be restored. Trashed
 * documents are kept by callers: they are still readable and restorable, so a
 * document is only pruned when it is absent from both the active and trashed
 * lists.
 */

export interface PruneWorkspaceCachesOptions {
  keepDocumentIds: ReadonlySet<string>
  folderKeys: ReadonlySet<string>
  deletedSubjects?: ReadonlySet<string>
}

function relationIsValid(
  relation: unknown,
  { keepDocumentIds, folderKeys, deletedSubjects }: PruneWorkspaceCachesOptions,
): boolean {
  if (!relation || typeof relation !== 'object') return false
  const record = relation as Record<string, unknown>
  if (
    typeof record.subject_id === 'string' &&
    deletedSubjects?.has(record.subject_id)
  ) {
    return false
  }
  if (typeof record.object_id !== 'string') return false
  if (record.object_type === 'document') {
    return keepDocumentIds.has(record.object_id)
  }
  if (record.object_type === 'folder') {
    return folderKeys.has(record.object_id)
  }
  // FR-ACCESS-016: a relation to neither (the member's role in the
  // workspace) names nothing a page or a folder going away makes stale.
  return true
}

/**
 * Prune an array-valued cache key, removing the key when nothing remains.
 * Whether anything was removed.
 */
function pruneList(key: string, isKept: (value: unknown) => boolean): boolean {
  const value = readJson<unknown>(key, null)
  if (value === null) return false
  if (!Array.isArray(value)) {
    removeJson(key)
    return true
  }
  const kept = value.filter(isKept)
  if (kept.length === 0) {
    removeJson(key)
    return value.length > 0
  }
  if (kept.length === value.length) return false
  cacheJson(key, kept)
  return true
}

/** Prune an object-valued cache keyed by id, removing the key when empty. */
function pruneRecord(key: string, isKept: (id: string) => boolean): void {
  const value = readJson<unknown>(key, null)
  if (value === null) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    removeJson(key)
    return
  }
  const record = value as Record<string, unknown>
  const kept = Object.entries(record).filter(([id]) => isKept(id))
  if (kept.length === 0) removeJson(key)
  else if (kept.length !== Object.keys(record).length) {
    cacheJson(key, Object.fromEntries(kept))
  }
}

function documentIdOf(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const id = (value as Record<string, unknown>).id
  return typeof id === 'string' ? id : null
}

function pruneOfflineAccess(options: PruneWorkspaceCachesOptions): void {
  const value = readJson<unknown>('offlineAccess', null)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const snapshot = value as Record<string, unknown>
  let changed = false

  if (Array.isArray(snapshot.relations)) {
    const kept = snapshot.relations.filter((relation) =>
      relationIsValid(relation, options),
    )
    if (kept.length !== snapshot.relations.length) {
      snapshot.relations = kept
      changed = true
    }
  } else if (snapshot.relations !== undefined) {
    snapshot.relations = []
    changed = true
  }

  if (Array.isArray(snapshot.documents)) {
    const kept = snapshot.documents.filter((document) => {
      const id = documentIdOf(document)
      return id !== null && options.keepDocumentIds.has(id)
    })
    if (kept.length !== snapshot.documents.length) {
      snapshot.documents = kept
      changed = true
    }
  } else if (snapshot.documents !== undefined) {
    snapshot.documents = []
    changed = true
  }

  if (changed) cacheJson('offlineAccess', snapshot)
}

function pruneProfilePages(
  key: string,
  prefix: string,
  options: PruneWorkspaceCachesOptions,
  activity: boolean,
): void {
  const userId = key.slice(prefix.length)
  if (options.deletedSubjects?.has(userId)) {
    removeJson(key)
    return
  }
  const value = readJson<unknown>(key, null)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (value !== null) removeJson(key)
    return
  }
  const page = value as Record<string, unknown>
  if (!Array.isArray(page.items)) {
    removeJson(key)
    return
  }
  const kept = page.items.filter((item) => {
    if (!item || typeof item !== 'object') return false
    const id = activity
      ? documentIdOf((item as Record<string, unknown>).document)
      : documentIdOf(item)
    return id !== null && options.keepDocumentIds.has(id)
  })
  if (kept.length !== page.items.length) {
    // Keep next_cursor: the cleaned first page may still be followed.
    cacheJson(key, { ...page, items: kept })
  }
}

/**
 * Prune the rotation and rewrite the id-only `offlineDocuments` mirror from
 * it plus the pages that are always kept, so the app and the local workspace
 * always filter the same page set. Legacy caches without a rotation prune the
 * id list directly.
 */
function pruneOfflineRotation(options: PruneWorkspaceCachesOptions): void {
  const policies = readOfflinePagePolicies()
  const keptPolicies = Object.fromEntries(
    Object.entries(policies).filter(([id]) => options.keepDocumentIds.has(id)),
  )
  if (Object.keys(keptPolicies).length !== Object.keys(policies).length) {
    writeOfflinePagePolicies(keptPolicies)
  }
  const pinned = Object.entries(keptPolicies)
    .filter(([, policy]) => policy === 'pinned')
    .map(([id]) => id)
  const excluded = new Set(
    Object.entries(keptPolicies)
      .filter(([, policy]) => policy === 'excluded')
      .map(([id]) => id),
  )

  const recent = readJson<unknown>('offlineRecent', null)
  if (!Array.isArray(recent)) {
    const legacy = readJson<unknown>('offlineDocuments', null)
    const legacyIds = Array.isArray(legacy)
      ? legacy.filter(
          (id): id is string =>
            isDocumentId(id) &&
            options.keepDocumentIds.has(id) &&
            !excluded.has(id),
        )
      : []
    const ids = [...new Set([...legacyIds, ...pinned])]
    if (ids.length === 0) removeJson('offlineDocuments')
    else writeOfflineDocumentIds(ids)
    return
  }
  const kept = recent.filter((entry) => {
    const id =
      entry && typeof entry === 'object'
        ? (entry as Record<string, unknown>).id
        : null
    return (
      typeof id === 'string' &&
      options.keepDocumentIds.has(id) &&
      !excluded.has(id)
    )
  })
  // Keep the key even when empty: its presence marks the cache as configured
  // so callers do not fall back to every cached page.
  if (kept.length !== recent.length) cacheJson('offlineRecent', kept)
  const recentIds = kept
    .map((entry) => (entry as Record<string, unknown>).id)
    .filter((id): id is string => typeof id === 'string')
  // Keep the configured-empty distinction: an empty mirror means "nothing is
  // offline", not "fall back to every cached page".
  writeOfflineDocumentIds([...new Set([...recentIds, ...pinned])])
}

function pruneRelationAndDocumentCaches(
  options: PruneWorkspaceCachesOptions,
): void {
  const { keepDocumentIds, deletedSubjects } = options

  pruneList('documents', (document) => {
    const id = documentIdOf(document)
    return id !== null && keepDocumentIds.has(id)
  })
  pruneRecord('pageTitles', (id) => keepDocumentIds.has(id))
  pruneRecord('pageAccess', (id) => keepDocumentIds.has(id))
  const patchesPruned = pruneList('propertyPatches', (patch) => {
    const id = documentIdOf(patch)
    return id !== null && keepDocumentIds.has(id)
  })
  // FR-SIDEBAR-073: the sync indicator counts the queue again.
  if (patchesPruned) notifyUnsentChange()
  pruneOfflineRotation(options)
  pruneList('offlineDependencies', (id) => {
    return typeof id === 'string' && keepDocumentIds.has(id)
  })
  pruneList('accessRelations', (relation) => relationIsValid(relation, options))
  pruneOfflineAccess(options)

  for (const key of listJsonKeys('profileActivity:')) {
    pruneProfilePages(key, 'profileActivity:', options, true)
  }
  for (const key of listJsonKeys('profileDocuments:')) {
    pruneProfilePages(key, 'profileDocuments:', options, false)
  }

  pruneRelationCaches({
    keepDocumentIds,
    folderKeys: options.folderKeys,
    deletedSubjects,
  })
}

/**
 * Drop every local cache entry that references a document, folder, or user
 * that no longer exists. Soft-deleted documents must be included in
 * `keepDocumentIds` by the caller.
 */
export async function pruneWorkspaceCaches(
  options: PruneWorkspaceCachesOptions,
): Promise<void> {
  // FR-SESSION-011: a document with edits still to send keeps them.
  await pruneSyncedOfflineDocuments(options.keepDocumentIds)
  pruneRelationAndDocumentCaches(options)
  await workspaceCorePruneCaches({
    keepDocumentIds: options.keepDocumentIds,
    deletedUserIds: options.deletedSubjects,
  }).catch(() => undefined)
}

/** Remove all locally cached data tied to a deleted user. */
export function forgetUserLocalData(userId: string): void {
  removeJson(`profileActivity:${userId}`)
  removeJson(`profileDocuments:${userId}`)
  pruneRelationCaches({ deletedSubjects: new Set([userId]) })
  void workspaceCorePruneCaches({ deletedUserIds: [userId] }).catch(
    () => undefined,
  )
}
