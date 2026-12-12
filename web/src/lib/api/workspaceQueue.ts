import {
  cacheJson,
  listJsonKeys,
  notifyUnsentChange,
  readJson,
  readJsonArray,
  removeJson,
} from './offline'
import type { DocumentId, FolderKey, SubjectId } from '@/lib/models/ids'
import type { AccessGrant, AccessRelation } from '@/lib/models/types'

/**
 * Offline outbox for access relation mutations.
 *
 * Each tuple has at most one pending entry: a newer set/delete replaces the
 * older one. That makes the queue a small last-writer-wins map, so relation
 * edits made offline merge cleanly and can be replayed in order. The server
 * still validates every mutation before projecting it into `access_relations`.
 */

export type RelationMutation =
  | {
      kind: 'set_relation'
      subject_id: SubjectId
      object_type: 'document' | 'folder'
      object_id: DocumentId | FolderKey
      relation: AccessGrant
    }
  | {
      kind: 'delete_relation'
      subject_id: SubjectId
      object_type: 'document' | 'folder'
      object_id: DocumentId | FolderKey
    }

export interface QueuedMutation {
  id: string
  key: string
  mutation: RelationMutation
  queuedAt: number
}

const QUEUE_KEY = 'workspaceMutations'

function relationKey(
  subjectId: SubjectId,
  objectType: string,
  objectId: DocumentId | FolderKey,
): string {
  return `${subjectId}|${objectType}|${objectId}`
}

export function readMutations(): QueuedMutation[] {
  return readJsonArray<QueuedMutation>(QUEUE_KEY)
}

export function pendingMutationCount(): number {
  return readMutations().length
}

export function enqueueMutation(mutation: RelationMutation): QueuedMutation {
  const key = relationKey(
    mutation.subject_id,
    mutation.object_type,
    mutation.object_id,
  )
  const queue = readMutations().filter((entry) => entry.key !== key)
  const entry: QueuedMutation = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    key,
    mutation,
    queuedAt: Date.now(),
  }
  queue.push(entry)
  cacheJson(QUEUE_KEY, queue)
  notifyUnsentChange()
  return entry
}

export function removeMutation(id: string): void {
  cacheJson(
    QUEUE_KEY,
    readMutations().filter((entry) => entry.id !== id),
  )
  notifyUnsentChange()
}

export function applyRelationMutation(
  relations: AccessRelation[],
  mutation: RelationMutation,
): AccessRelation[] {
  const matches = (relation: AccessRelation) =>
    relation.subject_id === mutation.subject_id &&
    relation.object_type === mutation.object_type &&
    relation.object_id === mutation.object_id
  const next = relations.filter((relation) => {
    if (matches(relation)) return false
    // A transfer replaces the unique owner for the same object.
    return !(
      mutation.kind === 'set_relation' &&
      mutation.relation === 'owner' &&
      relation.object_type === mutation.object_type &&
      relation.object_id === mutation.object_id &&
      relation.relation === 'owner'
    )
  })
  if (mutation.kind === 'set_relation') {
    next.push({
      subject_id: mutation.subject_id,
      object_type: mutation.object_type,
      object_id: mutation.object_id,
      relation: mutation.relation,
    })
  }
  return next
}

export function mergeQueuedMutations(
  relations: AccessRelation[],
): AccessRelation[] {
  return readMutations().reduce(
    (current, entry) => applyRelationMutation(current, entry.mutation),
    relations,
  )
}

export interface PruneRelationCachesOptions {
  /** Kept document ids. When omitted, document rows are not pruned. */
  keepDocumentIds?: ReadonlySet<string>
  /** Kept folder keys. When omitted, folder rows are not pruned. */
  folderKeys?: ReadonlySet<string>
  /** Subjects whose relations should be dropped, e.g. deleted users. */
  deletedSubjects?: ReadonlySet<string>
}

const SHARE_RELATIONS_PREFIX = 'shareRelations:'
const INHERITED_RELATIONS_PREFIX = 'inheritedRelations:'

function relationIsStale(
  relation: unknown,
  options: PruneRelationCachesOptions,
): boolean {
  if (!relation || typeof relation !== 'object') return true
  const record = relation as Record<string, unknown>
  if (
    typeof record.subject_id === 'string' &&
    options.deletedSubjects?.has(record.subject_id)
  ) {
    return true
  }
  if (typeof record.object_id !== 'string') return true
  if (record.object_type === 'document') {
    return (
      !!options.keepDocumentIds &&
      !options.keepDocumentIds.has(record.object_id)
    )
  }
  if (record.object_type === 'folder') {
    return !!options.folderKeys && !options.folderKeys.has(record.object_id)
  }
  return true
}

/**
 * Remove cached relation rows that point at documents, folders, or subjects
 * that no longer exist. `shareRelations:*` caches and the pending mutation
 * outbox are pruned together so a replay cannot recreate dangling grants.
 */
export function pruneRelationCaches(
  options: PruneRelationCachesOptions,
): void {
  for (const key of listJsonKeys(SHARE_RELATIONS_PREFIX)) {
    const relations = readJson<unknown>(key, [])
    if (!Array.isArray(relations)) {
      removeJson(key)
      continue
    }
    const kept = relations.filter(
      (relation) => !relationIsStale(relation, options),
    )
    if (kept.length === 0) removeJson(key)
    else if (kept.length !== relations.length) cacheJson(key, kept)
  }

  for (const key of listJsonKeys(INHERITED_RELATIONS_PREFIX)) {
    const rest = key.slice(INHERITED_RELATIONS_PREFIX.length)
    const split = rest.indexOf(':')
    const targetType = split >= 0 ? rest.slice(0, split) : ''
    const targetId = split >= 0 ? rest.slice(split + 1) : ''
    const targetStale =
      (targetType === 'document' &&
        !!options.keepDocumentIds &&
        !options.keepDocumentIds.has(targetId)) ||
      (targetType === 'folder' &&
        !!options.folderKeys &&
        !options.folderKeys.has(targetId))
    if (targetStale || (targetType !== 'document' && targetType !== 'folder')) {
      removeJson(key)
      continue
    }
    const relations = readJson<unknown>(key, [])
    if (!Array.isArray(relations)) {
      removeJson(key)
      continue
    }
    const kept = relations.filter(
      (relation) => !relationIsStale(relation, options),
    )
    if (kept.length === 0) removeJson(key)
    else if (kept.length !== relations.length) cacheJson(key, kept)
  }

  const queue = readMutations()
  if (!Array.isArray(queue)) {
    cacheJson(QUEUE_KEY, [])
    notifyUnsentChange()
    return
  }
  const kept = queue.filter(
    (entry) => entry && !relationIsStale(entry.mutation, options),
  )
  if (kept.length !== queue.length) {
    cacheJson(QUEUE_KEY, kept)
    notifyUnsentChange()
  }
}

function objectRelationsKey(
  objectType: string,
  objectId: DocumentId | FolderKey,
): string {
  return `shareRelations:${objectType}:${objectId}`
}

export function hasObjectRelationsCache(
  objectType: string,
  objectId: DocumentId | FolderKey,
): boolean {
  return readJson<unknown>(objectRelationsKey(objectType, objectId), null) !== null
}

export function readObjectRelationsCache(
  objectType: string,
  objectId: DocumentId | FolderKey,
): AccessRelation[] {
  return readJsonArray<AccessRelation>(
    objectRelationsKey(objectType, objectId),
  )
}

/** Persist the server snapshot so sharing state survives an offline reload. */
export function cacheObjectRelations(
  objectType: string,
  objectId: DocumentId | FolderKey,
  relations: AccessRelation[],
): void {
  cacheJson(objectRelationsKey(objectType, objectId), relations)
}

/** Drop the cached relation list for one object, e.g. a removed folder. */
export function forgetObjectRelationsCache(
  objectType: string,
  objectId: DocumentId | FolderKey,
): void {
  removeJson(objectRelationsKey(objectType, objectId))
}

function inheritedRelationsKey(
  objectType: string,
  objectId: DocumentId | FolderKey,
): string {
  return `${INHERITED_RELATIONS_PREFIX}${objectType}:${objectId}`
}

export function readInheritedRelationsCache(
  objectType: string,
  objectId: DocumentId | FolderKey,
): AccessRelation[] {
  return readJsonArray<AccessRelation>(
    inheritedRelationsKey(objectType, objectId),
  )
}

/** Persist the server's resolved inherited relations so sharing survives offline reloads. */
export function cacheInheritedRelations(
  objectType: string,
  objectId: DocumentId | FolderKey,
  relations: AccessRelation[],
): void {
  cacheJson(inheritedRelationsKey(objectType, objectId), relations)
}

/** Drop the cached inherited relation list for one object, e.g. a removed folder. */
export function forgetInheritedRelationsCache(
  objectType: string,
  objectId: DocumentId | FolderKey,
): void {
  removeJson(inheritedRelationsKey(objectType, objectId))
}

export function updateObjectRelationsCache(
  mutation: RelationMutation,
): void {
  const current = readObjectRelationsCache(
    mutation.object_type,
    mutation.object_id,
  )
  cacheObjectRelations(
    mutation.object_type,
    mutation.object_id,
    applyRelationMutation(current, mutation),
  )
}
