import { cacheJson, readJson } from './offline'
import type { DocumentId, FolderKey, SubjectId } from './ids'
import type { AccessGrant, AccessRelation } from './types'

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
  return readJson<QueuedMutation[]>(QUEUE_KEY, [])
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
  return entry
}

export function removeMutation(id: string): void {
  cacheJson(
    QUEUE_KEY,
    readMutations().filter((entry) => entry.id !== id),
  )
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

function objectRelationsKey(
  objectType: string,
  objectId: DocumentId | FolderKey,
): string {
  return `shareRelations:${objectType}:${objectId}`
}

export function readObjectRelationsCache(
  objectType: string,
  objectId: DocumentId | FolderKey,
): AccessRelation[] {
  return readJson<AccessRelation[]>(
    objectRelationsKey(objectType, objectId),
    [],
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
