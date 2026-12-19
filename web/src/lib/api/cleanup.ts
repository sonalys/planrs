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
  return true
}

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
    cacheJson(key, { ...page, items: kept })
  }
}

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
  if (kept.length !== recent.length) cacheJson('offlineRecent', kept)
  const recentIds = kept
    .map((entry) => (entry as Record<string, unknown>).id)
    .filter((id): id is string => typeof id === 'string')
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
  for (const key of listJsonKeys('documentWriters:')) {
    const id = key.slice('documentWriters:'.length)
    if (!keepDocumentIds.has(id)) removeJson(key)
  }
  for (const key of listJsonKeys('profileDocument:')) {
    const userId = key.slice('profileDocument:'.length)
    if (deletedSubjects?.has(userId)) {
      removeJson(key)
      continue
    }
    const docId = documentIdOf(readJson<unknown>(key, null))
    if (docId === null || !keepDocumentIds.has(docId)) {
      removeJson(key)
    }
  }

  pruneRelationCaches({
    keepDocumentIds,
    folderKeys: options.folderKeys,
    deletedSubjects,
  })
}

export async function pruneWorkspaceCaches(
  options: PruneWorkspaceCachesOptions,
): Promise<void> {
  await pruneSyncedOfflineDocuments(options.keepDocumentIds)
  pruneRelationAndDocumentCaches(options)
  await workspaceCorePruneCaches({
    keepDocumentIds: options.keepDocumentIds,
    deletedUserIds: options.deletedSubjects,
  }).catch(() => undefined)
}

export function forgetUserLocalData(userId: string): void {
  removeJson(`profileActivity:${userId}`)
  removeJson(`profileDocuments:${userId}`)
  removeJson(`profileDocument:${userId}`)
  pruneRelationCaches({ deletedSubjects: new Set([userId]) })
  void workspaceCorePruneCaches({ deletedUserIds: [userId] }).catch(
    () => undefined,
  )
}
