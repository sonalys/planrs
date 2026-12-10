import {
  onDeviceDataClear,
  readJson,
  readOfflineDocumentIds,
  readWorkspaceCoreSnapshot,
  writeWorkspaceCoreSnapshot,
  unsyncedDocumentIds,
} from './offline'
import {
  accessObjectId,
  documentId,
  subjectId,
  tryUserId,
} from '@/lib/models/ids'
import type { DocumentId, FolderKey, SubjectId } from '@/lib/models/ids'
import type {
  AccessGrant,
  AccessRelation,
  DocumentSummary,
  Page,
} from '@/lib/models/types'
import { MEMBER_GROUP, sortGroups } from '@/lib/models/workspace/users'
import { WorkspaceCore, initWasm } from './wasm'

/**
 * Browser facade for the unified WASM workspace core.
 *
 * The core owns Yrs documents, the GlueSQL projection, the access model, and
 * the GraphQL executor. JavaScript only imports workspace metadata, sends
 * CRDT updates, runs GraphQL queries, and persists one opaque snapshot.
 */

interface LocalDocument {
  id: string
  createdAt: string
  updatedAt: string
  deletedAt: string | null
  deletedBy: string | null
  properties: string
}

interface LocalDocumentPage {
  items: LocalDocument[]
  nextCursor: string | null
}

interface LocalRelation {
  subjectId: string
  objectType: string
  objectId: string
  relation: string
}

let corePromise: Promise<WorkspaceCore> | null = null
let persistTimer: ReturnType<typeof setTimeout> | null = null
let seededSignature = ''
let seedPromise: Promise<void> | null = null

/**
 * Forget the in-memory core when the device data is cleared, so neither a
 * pending persist nor a later query brings back the previous member's
 * workspace.
 */
function resetWorkspaceCore(): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = null
  corePromise = null
  seededSignature = ''
}

async function loadCore(): Promise<WorkspaceCore> {
  if (!corePromise) {
    onDeviceDataClear(resetWorkspaceCore)
    corePromise = (async () => {
      await initWasm()
      const core = new WorkspaceCore()
      const snapshot = await readWorkspaceCoreSnapshot()
      if (snapshot && snapshot.length > 0) {
        core.restore(snapshot)
      }
      return core
    })()
  }
  return corePromise
}

function schedulePersist(core: WorkspaceCore): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    const snapshot = core.snapshot()
    if (snapshot.length > 0) {
      void writeWorkspaceCoreSnapshot(snapshot)
    }
  }, 250)
}

interface WorkspaceCoreResult<T> {
  data?: T
  errors?: Array<{ message: string }>
}

function throwIfErrors<T>(result: WorkspaceCoreResult<T>): void {
  if (result.errors && result.errors.length > 0) {
    throw new Error(result.errors.map((error) => error.message).join('; '))
  }
}

function fromLocalDocument(document: LocalDocument): DocumentSummary {
  let properties: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(document.properties)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      properties = parsed as Record<string, unknown>
    }
  } catch {
    // Keep an empty property map for a malformed local record.
  }
  return {
    id: documentId(document.id),
    created_at: document.createdAt,
    updated_at: document.updatedAt,
    deleted_at: document.deletedAt,
    deleted_by: document.deletedBy ? tryUserId(document.deletedBy) : null,
    properties,
  }
}

function relationKey(relation: AccessRelation): string {
  return `${relation.subject_id}|${relation.object_type}|${relation.object_id}|${relation.relation}`
}

function resolveCoreGroups(
  explicitGroups?: readonly string[] | null,
): string[] | null {
  if (explicitGroups !== undefined) {
    return explicitGroups === null ? null : sortGroups(explicitGroups)
  }
  const session = readJson<{ user_id?: string; groups?: string[] } | null>(
    'session',
    null,
  )
  if (!session) {
    // Public mode (including initial enterPublicMode and while prior device
    // data is on hold) must never inherit `['member']` or a previous user's
    // cached groups.
    return null
  }
  const offlineAccess = readJson<{
    userId?: string
    groups?: string[] | null
  } | null>('offlineAccess', null)
  if (
    offlineAccess &&
    Array.isArray(offlineAccess.groups) &&
    offlineAccess.groups.length > 0 &&
    (!session.user_id || offlineAccess.userId === session.user_id)
  ) {
    return sortGroups(offlineAccess.groups)
  }
  return Array.isArray(session.groups) && session.groups.length > 0
    ? sortGroups(session.groups)
    : [MEMBER_GROUP]
}

/**
 * Seed the core from the browser's cached workspace. The core applies the
 * offline document set itself, so the caller can pass the full cache.
 */
export async function seedWorkspaceCore(
  documents: DocumentSummary[],
  relations: AccessRelation[],
  force = false,
  explicitGroups?: readonly string[] | null,
): Promise<void> {
  const configuredOfflineSet = readOfflineDocumentIds()
  // Documents made on this device and not yet synced exist nowhere else, so
  // they are always part of the set (DR-0022).
  const storedOfflineSet =
    configuredOfflineSet === null
      ? null
      : [...new Set([...configuredOfflineSet, ...unsyncedDocumentIds()])]
  // The core treats an empty set as "no filter", so a configured empty set
  // needs an id that cannot belong to a real page.
  const offlineSet =
    storedOfflineSet === null
      ? []
      : storedOfflineSet.length > 0
        ? storedOfflineSet
        : ['00000000-0000-0000-0000-000000000000']
  const groups = resolveCoreGroups(explicitGroups)
  const groupsJson = JSON.stringify(groups)
  // The rotation and groups change the offline projection without touching
  // document state, so include both in the signature.
  const offlineSignature = offlineSet.toSorted().join(',')
  const signature = `${groupsJson}:${documents.length}:${documents.reduce(
    (max, document) => Math.max(max, Date.parse(document.updated_at) || 0),
    0,
  )}:${relations.map(relationKey).toSorted().join(',')}:${offlineSignature}`
  if (!force && signature === seededSignature) return
  if (seedPromise) await seedPromise
  if (!force && signature === seededSignature) return

  seedPromise = (async () => {
    const core = await loadCore()
    core.importWorkspace(
      JSON.stringify(documents),
      JSON.stringify(relations),
      groupsJson,
      JSON.stringify(offlineSet),
    )
    seededSignature = signature
    schedulePersist(core)
  })()
  try {
    await seedPromise
  } finally {
    seedPromise = null
  }
}

async function executeWorkspaceCore<T>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<WorkspaceCoreResult<T>> {
  const core = await loadCore()
  const result = JSON.parse(
    core.execute(query, JSON.stringify(variables)),
  ) as WorkspaceCoreResult<T>
  schedulePersist(core)
  return result
}

export async function applyWorkspaceCoreUpdate(
  documentId: DocumentId,
  update: Uint8Array,
): Promise<void> {
  const core = await loadCore()
  core.applyUpdate(documentId, update)
  schedulePersist(core)
}

export async function workspaceCoreDocuments(
  filter: Record<string, string>,
  before: DocumentId | null,
  limit: number,
  trashed = false,
): Promise<Page<DocumentSummary>> {
  const result = await executeWorkspaceCore<{
    documents: LocalDocumentPage
  }>(
    `query Documents(
      $filterJson: String
      $before: String
      $limit: Int
      $trashed: Boolean
    ) {
      documents(
        filterJson: $filterJson
        before: $before
        limit: $limit
        trashed: $trashed
      ) {
        items {
          id
          createdAt
          updatedAt
          deletedAt
          deletedBy
          properties
        }
        nextCursor
      }
    }`,
    { filterJson: JSON.stringify(filter), before, limit, trashed },
  )
  throwIfErrors(result)
  const page = result.data?.documents
  if (!page) throw new Error('The workspace core returned no document page.')
  return {
    items: page.items.map(fromLocalDocument),
    next_cursor: page.nextCursor,
  }
}

export async function workspaceCoreDocument(
  id: DocumentId,
): Promise<DocumentSummary | null> {
  const result = await executeWorkspaceCore<{ document: LocalDocument | null }>(
    `query Document($id: String!) {
      document(id: $id) {
        id
        createdAt
        updatedAt
        deletedAt
        deletedBy
        properties
      }
    }`,
    { id },
  )
  throwIfErrors(result)
  const document = result.data?.document
  return document ? fromLocalDocument(document) : null
}

export async function workspaceCoreRelations(
  subject?: SubjectId | null,
  objectType?: 'document' | 'folder' | null,
  object?: DocumentId | FolderKey | null,
): Promise<AccessRelation[]> {
  const result = await executeWorkspaceCore<{ relations: LocalRelation[] }>(
    `query Relations(
      $subjectId: String
      $objectType: String
      $objectId: String
    ) {
      relations(
        subjectId: $subjectId
        objectType: $objectType
        objectId: $objectId
      ) {
        subjectId
        objectType
        objectId
        relation
      }
    }`,
    {
      subjectId: subject ?? null,
      objectType: objectType ?? null,
      objectId: object ?? null,
    },
  )
  throwIfErrors(result)
  return (result.data?.relations ?? []).map(fromLocalRelation)
}

export async function workspaceCoreFolderRelations(
  keys: FolderKey[],
): Promise<AccessRelation[]> {
  if (keys.length === 0) return []
  const result = await executeWorkspaceCore<{ folderRelations: LocalRelation[] }>(
    `query FolderRelations($keys: [String!]!) {
      folderRelations(keys: $keys) {
        subjectId
        objectType
        objectId
        relation
      }
    }`,
    { keys },
  )
  throwIfErrors(result)
  return (result.data?.folderRelations ?? []).map(fromLocalRelation)
}

function fromLocalRelation(relation: LocalRelation): AccessRelation {
  if (relation.objectType === 'system') {
    return {
      subject_id: subjectId(relation.subjectId),
      object_type: 'system',
      object_id: relation.objectId,
      relation: 'admin',
    }
  }
  return {
    subject_id: subjectId(relation.subjectId),
    object_type: relation.objectType as 'document' | 'folder',
    object_id: accessObjectId(relation.objectId),
    relation: relation.relation as AccessGrant,
  }
}
