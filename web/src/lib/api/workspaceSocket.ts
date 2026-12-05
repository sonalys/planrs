import {
  seedWorkspaceCore,
  workspaceCoreDocument,
  workspaceCoreDocuments,
  workspaceCoreFolderRelations,
  workspaceCoreRelations,
} from './workspaceCore'
import {
  drainBlobQueue,
  pendingBlobProperties,
  queueBlobReference,
  queueBlobUpload,
  type RejectedBlob,
} from './blobQueue'
import { graphqlRequest } from './graphql'
import {
  cacheDocumentInitial,
  cacheJson,
  hasQueuedCreations,
  isNetworkError,
  isUnsyncedDocument,
  queueDocumentMutation,
  queueTrashMutation,
  readCachedState,
  readDocumentMutations,
  readTrashMutations,
  removeTrashMutation,
  readJson,
  readJsonArray,
  readOfflineDocumentIds,
  readTaggingDocuments,
  removeDocumentMutation,
  type DocumentMutation,
} from './offline'
import { isSessionEndedError, reportSessionEnded } from './sessionEnd'
import {
  discardUpdatesRequiring,
  documentSynced,
  replayPendingContent,
  subscribeAccess as subscribeAccessTransport,
} from './socket'
import { loadedCopy } from './pageDeclaration'
import { initWasm, parseSnapshot, WasmCrdtDocument } from './wasm'
import {
  applyRelationMutation,
  cacheObjectRelations,
  enqueueMutation,
  mergeQueuedMutations,
  pendingMutationCount,
  readMutations,
  readObjectRelationsCache,
  removeMutation,
  updateObjectRelationsCache,
  type RelationMutation,
} from './workspaceQueue'
import {
  accessObjectId,
  documentId,
  isDocumentId,
  newDocumentId,
  subjectId,
  userId,
} from '@/lib/models/ids'
import type {
  DocumentId,
  FolderKey,
  SubjectId,
  UserId,
} from '@/lib/models/ids'
import type {
  AccessGrant,
  AccessRelation,
  DocumentActivity,
  DocumentSummary,
  HistoryEvent,
  Page,
  UserActivityEntry,
  UserMentionEntry,
} from '@/lib/models/types'

/**
 * Transport-neutral workspace operations.
 *
 * Feature code talks to this interface. A `RemoteWorkspaceSocket` executes the
 * same operations against `/api/graphql`, while `LocalWorkspaceSocket` answers from
 * IndexedDB/cached state through the unified WASM core.
 */

export interface DocumentFilter {
  [key: string]: string | undefined
}

class OfflineUnavailableError extends Error {
  readonly kind = 'offline'

  constructor(message = 'This data is not available offline.') {
    super(message)
    this.name = 'OfflineUnavailableError'
  }
}

export interface WorkspaceSocket {
  readonly kind: 'remote' | 'local'
  listDocuments(
    filter: DocumentFilter,
    before: DocumentId | null,
    limit: number,
    trashed?: boolean,
  ): Promise<Page<DocumentSummary>>
  getDocument(id: DocumentId): Promise<DocumentSummary | null>
  /**
   * `id` is chosen by the client so the same creation can be replayed after a
   * dropped connection, or made offline and synced later (DR-0022).
   */
  createDocument(
    properties: Record<string, unknown>,
    id?: DocumentId,
  ): Promise<DocumentSummary>
  /**
   * Copy a document's state while keeping the source author as the clone's
   * creator and mirroring the source's access grants.
   */
  cloneDocument(
    sourceId: DocumentId,
    properties: Record<string, unknown>,
    id?: DocumentId,
  ): Promise<DocumentSummary>
  /**
   * Clone several documents in one request, each with the same properties.
   * The result has one entry per source, in order; a source that could not be
   * cloned (gone, or not readable) is null.
   */
  cloneDocuments(
    sourceIds: readonly DocumentId[],
    properties: Record<string, unknown>,
    ids?: readonly DocumentId[],
  ): Promise<Array<DocumentSummary | null>>
  /**
   * Create and clone several documents as one all-or-nothing operation
   * (FR-SYNC-014). Resolves with one summary per operation, in order.
   */
  applyDocumentBatch(
    operations: readonly DocumentBatchOperation[],
  ): Promise<DocumentSummary[]>
  updateDocumentProperties(
    id: DocumentId,
    properties: Record<string, unknown>,
  ): Promise<DocumentSummary>
  deleteDocument(id: DocumentId): Promise<void>
  restoreDocument(id: DocumentId): Promise<DocumentSummary>
  documentActivity(id: DocumentId): Promise<DocumentActivity>
  documentEvents(
    id: DocumentId,
    before: string | null,
    limit: number,
  ): Promise<Page<HistoryEvent>>
  relations(): Promise<AccessRelation[]>
  objectRelations(
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<AccessRelation[]>
  folderRelations(keys: FolderKey[]): Promise<AccessRelation[]>
  setRelation(
    subjectId: SubjectId,
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
    relation: AccessGrant,
  ): Promise<void>
  deleteRelation(
    subjectId: SubjectId,
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<void>
  /** Applies several relation edits in one request where the transport allows it. */
  applyRelationChanges(changes: RelationMutation[]): Promise<void>
  userActivity(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserActivityEntry>>
  userDocuments(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<DocumentSummary>>
  /**
   * FR-PROFILE-005, FR-PROFILE-006: the documents that tag the member and
   * that the signed-in member may read, most recently tagged first.
   */
  userMentions(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserMentionEntry>>
}

function compactFilter(filter: DocumentFilter): Record<string, string> {
  return Object.fromEntries(
    Object.entries(filter).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && entry[1] !== '',
    ),
  )
}

function matchesFilter(
  document: DocumentSummary,
  filter: Record<string, string>,
): boolean {
  return Object.entries(filter).every(
    ([key, value]) => document.properties?.[key] === value,
  )
}

/** The trash list as last returned by the server; see `listDocuments`. */
const TRASH_CACHE_KEY = 'trashDocuments'

function cachedDocuments(): DocumentSummary[] {
  return readJsonArray<DocumentSummary>('documents')
}

/**
 * Record a document made on this device: list it with the cached documents
 * and queue its creation. `requested` is what the server is asked for when
 * that differs from the summary shown meanwhile (a clone's own properties).
 */
function rememberLocalDocument(
  local: Pick<
    DocumentMutation,
    'kind' | 'id' | 'sourceId' | 'batch' | 'update'
  > & {
    properties: Record<string, unknown>
    requested?: Record<string, unknown>
  },
): DocumentSummary {
  const now = new Date().toISOString()
  const summary: DocumentSummary = {
    id: local.id,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    properties: local.properties,
  }
  cacheJson('documents', [
    summary,
    ...cachedDocuments().filter((document) => document.id !== local.id),
  ])
  queueDocumentMutation({
    kind: local.kind,
    id: local.id,
    ...(local.sourceId ? { sourceId: local.sourceId } : {}),
    ...(local.batch ? { batch: local.batch } : {}),
    ...(local.update ? { update: local.update } : {}),
    properties: local.requested ?? local.properties,
  })
  return summary
}

/**
 * DR-0051: make a document on this device with its first content, through
 * the creation queue (DR-0022), online too. Synchronous: once it returns,
 * the document is unsynced and every content update is held behind it
 * (FR-SYNC-011). `state` is the document's state with `update` applied; it
 * gives the listing the properties the content sets, as the server does.
 * The caller stores `state` as the device's copy.
 */
export function queueLocalCreation(creation: {
  id: DocumentId
  properties: Record<string, unknown>
  update?: Uint8Array
  state?: Uint8Array
}): DocumentSummary {
  const update =
    creation.update && creation.update.length > 0 ? creation.update : null
  return rememberLocalDocument({
    kind: 'create',
    id: creation.id,
    // Replayed through the bulk operation, which carries the content.
    batch: newDocumentId(),
    ...(update ? { update: toBase64(update) } : {}),
    properties:
      update && creation.state
        ? withContentProperties(
            creation.id,
            creation.properties,
            creation.state,
          )
        : creation.properties,
    requested: creation.properties,
  })
}

/** Base64 of a content update, as a queued creation carries it. */
export function encodeCreationContent(update: Uint8Array): string {
  return toBase64(update)
}

/**
 * HTTP answers that say "not now" rather than "no": a timeout, too early,
 * or too many requests.
 */
const TRANSIENT_STATUSES = new Set([408, 425, 429])

/**
 * FR-SYNC-038: the server failed to store a request, or could not take it
 * now, rather than refusing it: an HTTP server error or transient status,
 * or a GraphQL error whose `extensions.code` says the server failed
 * (`INTERNAL`).
 */
function isServerFailure(error: unknown): boolean {
  if (error !== null && typeof error === 'object') {
    const { status, code } = error as { status?: unknown; code?: unknown }
    if (typeof status === 'number') {
      if (status >= 500 || TRANSIENT_STATUSES.has(status)) return true
    }
    if (code === 'INTERNAL') return true
  }
  return false
}

/** FR-SYNC-038: a creation the server failed to store is tried again. */
const CREATION_RETRY_BASE_MS = 2_000
const CREATION_RETRY_MAX_MS = 60_000
/** After this many failures in a row the member is told, once. */
const CREATION_FAILURES_TO_REPORT = 3

/**
 * Set or clear a cached document's trash state. `updated_at` moves with it:
 * the local core re-reads the cache only when that changes.
 */
function setLocalTrashState(
  id: DocumentId,
  deletedAt: string | null,
): DocumentSummary | null {
  let changed: DocumentSummary | null = null
  const documents = cachedDocuments().map((document) => {
    if (document.id !== id) return document
    changed = {
      ...document,
      deleted_at: deletedAt,
      updated_at: new Date().toISOString(),
    }
    return changed
  })
  if (changed) cacheJson('documents', documents)
  return changed
}

/**
 * One step of a bulk document operation (FR-SYNC-014): create an empty
 * document, or clone `sourceId`, under the chosen `id`, then apply `update`
 * to it. A later step may name an earlier one as its parent or its source.
 */
export interface DocumentBatchOperation {
  id: DocumentId
  sourceId?: DocumentId
  properties: Record<string, unknown>
  update?: Uint8Array
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

const STRUCTURAL_PROPERTIES = new Set(['content_type', 'folder', 'parent'])

/** As the server does: listing properties follow the document's content. */
function withContentProperties(
  id: string,
  properties: Record<string, unknown>,
  state: Uint8Array,
): Record<string, unknown> {
  try {
    // DR-0068 6a-3c: a page's listing is the projection, as the server's.
    const document = loadedCopy(state, id, properties.content_type)
    const merged = { ...properties }
    for (const [name, value] of Object.entries(
      parseSnapshot(document).properties,
    )) {
      if (!STRUCTURAL_PROPERTIES.has(name)) merged[name] = value
    }
    return merged
  } catch {
    return properties
  }
}

/**
 * Restrict cached pages to the user's offline set (plus ancestors needed to
 * resolve inheritance). A missing set preserves the pre-existing behavior of
 * making every cached page available; a configured empty set exposes none.
 */
function offlineDocuments(source: DocumentSummary[]): DocumentSummary[] {
  const selected = readOfflineDocumentIds()
  if (selected === null) return source
  const keep = new Set<DocumentId>(selected)
  // Documents made on this device and not yet synced exist nowhere else.
  for (const document of source) {
    if (isUnsyncedDocument(document.id)) keep.add(document.id)
  }
  for (const id of [...keep]) {
    let current = source.find((document) => document.id === id)
    let depth = 0
    while (current && depth < 16) {
      const parent =
        typeof current.properties.parent === 'string'
          ? current.properties.parent
          : ''
      const parentId = isDocumentId(parent) ? parent : null
      if (!parentId || keep.has(parentId)) break
      keep.add(parentId)
      current = source.find((document) => document.id === parentId)
      depth += 1
    }
  }
  return source.filter((document) => keep.has(document.id))
}

function cachedRelations(): AccessRelation[] {
  const session = readJson<{ user_id?: string } | null>('session', null)
  const snapshot = readJson<{
    userId?: string
    relations?: AccessRelation[]
  } | null>('offlineAccess', null)
  if (
    Array.isArray(snapshot?.relations) &&
    (!session ||
      snapshot.userId === session.user_id ||
      snapshot.userId === '*')
  ) {
    return snapshot.relations
  }
  return readJsonArray<AccessRelation>('accessRelations')
}

interface GraphqlDocument {
  id: string
  createdAt: string
  updatedAt: string
  deletedAt: string | null
  deletedBy: string | null
  properties: string
}

interface GraphqlDocumentPage {
  items: GraphqlDocument[]
  nextCursor: string | null
}

interface GraphqlRelation {
  subjectId: string
  objectType: 'document' | 'folder'
  objectId: string
  relation: AccessGrant
}

interface GraphqlUserActivityEntry {
  document: GraphqlDocument
  lastActivityAt: string
  activityCount: number
}

interface GraphqlUserMentionEntry {
  document: GraphqlDocument
  mentionedAt: string
}

const DOCUMENT_FIELDS = `
  id
  createdAt
  updatedAt
  deletedAt
  deletedBy
  properties
`

function fromGraphqlDocument(document: GraphqlDocument): DocumentSummary {
  let properties: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(document.properties)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      properties = parsed as Record<string, unknown>
    }
  } catch {
    // A malformed local record still has a stable id and timestamps.
  }
  return {
    id: documentId(document.id),
    created_at: document.createdAt,
    updated_at: document.updatedAt,
    deleted_at: document.deletedAt,
    deleted_by: document.deletedBy ? userId(document.deletedBy) : null,
    properties,
  }
}

function fromGraphqlPage(page: GraphqlDocumentPage): Page<DocumentSummary> {
  return {
    items: page.items.map(fromGraphqlDocument),
    next_cursor: page.nextCursor,
  }
}

function fromGraphqlRelation(relation: GraphqlRelation): AccessRelation {
  return {
    subject_id: subjectId(relation.subjectId),
    object_type: relation.objectType,
    object_id: accessObjectId(relation.objectId),
    relation: relation.relation,
  }
}

function parseActivityPerson(value: {
  id: string
  username: string | null
} | null): { id: UserId; username: string | null } | null {
  return value ? { id: userId(value.id), username: value.username } : null
}

class RemoteWorkspaceSocket implements WorkspaceSocket {
  readonly kind = 'remote' as const

  async listDocuments(
    filter: DocumentFilter,
    before: DocumentId | null,
    limit: number,
    trashed = false,
  ): Promise<Page<DocumentSummary>> {
    const data = await graphqlRequest<{ documents: GraphqlDocumentPage }>(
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
          items { ${DOCUMENT_FIELDS} }
          nextCursor
        }
      }`,
      {
        filterJson: JSON.stringify(compactFilter(filter)),
        before,
        limit,
        trashed,
      },
    )
    const page = fromGraphqlPage(data.documents)
    // Kept so the trash can be shown, and a page restored, without a
    // connection (DR-0022).
    if (trashed && before === null) cacheJson(TRASH_CACHE_KEY, page.items)
    return page
  }

  async getDocument(id: DocumentId): Promise<DocumentSummary | null> {
    const data = await graphqlRequest<{ document: GraphqlDocument | null }>(
      `query Document($id: String!) {
        document(id: $id) { ${DOCUMENT_FIELDS} }
      }`,
      { id },
    )
    return data.document ? fromGraphqlDocument(data.document) : null
  }

  async createDocument(
    properties: Record<string, unknown>,
    id?: DocumentId,
  ): Promise<DocumentSummary> {
    const data = await graphqlRequest<{ createDocument: GraphqlDocument }>(
      `mutation CreateDocument($propertiesJson: String!, $id: String) {
        createDocument(propertiesJson: $propertiesJson, id: $id) { ${DOCUMENT_FIELDS} }
      }`,
      { propertiesJson: JSON.stringify(properties), id: id ?? null },
    )
    return fromGraphqlDocument(data.createDocument)
  }

  async cloneDocument(
    sourceId: DocumentId,
    properties: Record<string, unknown>,
    id?: DocumentId,
  ): Promise<DocumentSummary> {
    const data = await graphqlRequest<{ cloneDocument: GraphqlDocument }>(
      `mutation CloneDocument($sourceId: String!, $propertiesJson: String!, $id: String) {
        cloneDocument(sourceId: $sourceId, propertiesJson: $propertiesJson, id: $id) {
          ${DOCUMENT_FIELDS}
        }
      }`,
      { sourceId, propertiesJson: JSON.stringify(properties), id: id ?? null },
    )
    return fromGraphqlDocument(data.cloneDocument)
  }

  async cloneDocuments(
    sourceIds: readonly DocumentId[],
    properties: Record<string, unknown>,
    ids?: readonly DocumentId[],
  ): Promise<Array<DocumentSummary | null>> {
    if (sourceIds.length === 0) return []
    // One aliased field per source: a single round trip however many entries
    // a pasted checklist has.
    const variables: Record<string, string | null> = {
      propertiesJson: JSON.stringify(properties),
    }
    const fields = sourceIds.map((sourceId, index) => {
      variables[`source${index}`] = sourceId
      variables[`id${index}`] = ids?.[index] ?? null
      return `clone${index}: cloneDocument(sourceId: $source${index}, propertiesJson: $propertiesJson, id: $id${index}) { ${DOCUMENT_FIELDS} }`
    })
    const declared = sourceIds
      .map((_, index) => `$source${index}: String!, $id${index}: String`)
      .join(', ')
    const data = await graphqlRequest<Record<string, GraphqlDocument | null>>(
      `mutation CloneDocuments($propertiesJson: String!, ${declared}) {
        ${fields.join('\n')}
      }`,
      variables,
    )
    return sourceIds.map((_, index) => {
      const clone = data[`clone${index}`]
      return clone ? fromGraphqlDocument(clone) : null
    })
  }

  async applyDocumentBatch(
    operations: readonly DocumentBatchOperation[],
  ): Promise<DocumentSummary[]> {
    if (operations.length === 0) return []
    const data = await graphqlRequest<{ applyDocumentBatch: GraphqlDocument[] }>(
      `mutation ApplyDocumentBatch($operations: [DocumentBatchOperation!]!) {
        applyDocumentBatch(operations: $operations) { ${DOCUMENT_FIELDS} }
      }`,
      {
        operations: operations.map((operation) => ({
          id: operation.id,
          sourceId: operation.sourceId ?? null,
          propertiesJson: JSON.stringify(operation.properties),
          updateBase64: operation.update ? toBase64(operation.update) : null,
        })),
      },
    )
    return data.applyDocumentBatch.map(fromGraphqlDocument)
  }

  async updateDocumentProperties(
    id: DocumentId,
    properties: Record<string, unknown>,
  ): Promise<DocumentSummary> {
    const data = await graphqlRequest<{
      updateDocumentProperties: GraphqlDocument
    }>(
      `mutation UpdateDocumentProperties(
        $id: String!
        $propertiesJson: String!
      ) {
        updateDocumentProperties(id: $id, propertiesJson: $propertiesJson) {
          ${DOCUMENT_FIELDS}
        }
      }`,
      { id, propertiesJson: JSON.stringify(properties) },
    )
    return fromGraphqlDocument(data.updateDocumentProperties)
  }

  async deleteDocument(id: DocumentId): Promise<void> {
    await graphqlRequest(
      `mutation DeleteDocument($id: String!) { deleteDocument(id: $id) }`,
      { id },
    )
  }

  async restoreDocument(id: DocumentId): Promise<DocumentSummary> {
    const data = await graphqlRequest<{ restoreDocument: GraphqlDocument }>(
      `mutation RestoreDocument($id: String!) {
        restoreDocument(id: $id) { ${DOCUMENT_FIELDS} }
      }`,
      { id },
    )
    return fromGraphqlDocument(data.restoreDocument)
  }

  async documentActivity(id: DocumentId): Promise<DocumentActivity> {
    const data = await graphqlRequest<{
      documentActivity: {
        author: { id: string; username: string | null } | null
        authorAt: string | null
        lastEditor: { id: string; username: string | null } | null
        lastEditorAt: string | null
        deletedBy: { id: string; username: string | null } | null
        deletedAt: string | null
      }
    }>(
      `query DocumentActivity($id: String!) {
        documentActivity(id: $id) {
          author { id username }
          authorAt
          lastEditor { id username }
          lastEditorAt
          deletedBy { id username }
          deletedAt
        }
      }`,
      { id },
    )
    return {
      author: parseActivityPerson(data.documentActivity.author),
      author_at: data.documentActivity.authorAt,
      last_editor: parseActivityPerson(data.documentActivity.lastEditor),
      last_editor_at: data.documentActivity.lastEditorAt,
      deleted_by: parseActivityPerson(data.documentActivity.deletedBy),
      deleted_at: data.documentActivity.deletedAt,
    }
  }

  async documentEvents(
    id: DocumentId,
    before: string | null,
    limit: number,
  ): Promise<Page<HistoryEvent>> {
    const data = await graphqlRequest<{
      documentEvents: {
        items: Array<{
          id: string
          actorId: string
          createdAt: string
          updateBase64: string
        }>
        nextCursor: string | null
      }
    }>(
      `query DocumentEvents($id: String!, $before: String, $limit: Int) {
        documentEvents(id: $id, before: $before, limit: $limit) {
          items { id actorId createdAt updateBase64 }
          nextCursor
        }
      }`,
      { id, before, limit },
    )
    return {
      items: data.documentEvents.items.map((event) => ({
        id: Number(event.id),
        actor_id: userId(event.actorId),
        created_at: event.createdAt,
        update_base64: event.updateBase64,
      })),
      next_cursor: data.documentEvents.nextCursor,
    }
  }

  async relations(): Promise<AccessRelation[]> {
    const data = await graphqlRequest<{ relations: GraphqlRelation[] }>(
      `query Relations {
        relations { subjectId objectType objectId relation }
      }`,
    )
    return data.relations.map(fromGraphqlRelation)
  }

  async objectRelations(
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<AccessRelation[]> {
    const data = await graphqlRequest<{
      objectRelations: GraphqlRelation[]
    }>(
      `query ObjectRelations($objectType: String!, $objectId: String!) {
        objectRelations(objectType: $objectType, objectId: $objectId) {
          subjectId objectType objectId relation
        }
      }`,
      { objectType, objectId },
    )
    const relations = data.objectRelations.map(fromGraphqlRelation)
    cacheObjectRelations(objectType, objectId, relations)
    return relations
  }

  async folderRelations(keys: FolderKey[]): Promise<AccessRelation[]> {
    if (keys.length === 0) return []
    const data = await graphqlRequest<{
      folderRelations: GraphqlRelation[]
    }>(
      `query FolderRelations($keys: [String!]!) {
        folderRelations(keys: $keys) {
          subjectId objectType objectId relation
        }
      }`,
      { keys },
    )
    const relations = data.folderRelations.map(fromGraphqlRelation)
    for (const key of keys) {
      cacheObjectRelations(
        'folder',
        key,
        relations.filter((relation) => relation.object_id === key),
      )
    }
    return relations
  }

  async setRelation(
    subjectId: SubjectId,
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
    relation: AccessGrant,
  ): Promise<void> {
    await graphqlRequest(
      `mutation SetRelation(
        $subjectId: String!
        $objectType: String!
        $objectId: String!
        $relation: String!
      ) {
        setRelation(
          subjectId: $subjectId
          objectType: $objectType
          objectId: $objectId
          relation: $relation
        )
      }`,
      { subjectId, objectType, objectId, relation },
    )
  }

  async deleteRelation(
    subjectId: SubjectId,
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<void> {
    await graphqlRequest(
      `mutation DeleteRelation(
        $subjectId: String!
        $objectType: String!
        $objectId: String!
      ) {
        deleteRelation(
          subjectId: $subjectId
          objectType: $objectType
          objectId: $objectId
        )
      }`,
      { subjectId, objectType, objectId },
    )
  }

  async applyRelationChanges(changes: RelationMutation[]): Promise<void> {
    if (changes.length === 0) return
    await graphqlRequest(
      `mutation ApplyRelationChanges($changes: [RelationChangeInput!]!) {
        applyRelationChanges(changes: $changes)
      }`,
      {
        changes: changes.map((change) => ({
          subjectId: change.subject_id,
          objectType: change.object_type,
          objectId: change.object_id,
          relation:
            change.kind === 'set_relation' ? change.relation : null,
        })),
      },
    )
  }

  async userActivity(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserActivityEntry>> {
    const data = await graphqlRequest<{
      userActivity: {
        items: GraphqlUserActivityEntry[]
        nextCursor: string | null
      }
    }>(
      `query UserActivity($userId: String!, $before: String, $limit: Int) {
        userActivity(userId: $userId, before: $before, limit: $limit) {
          items {
            document { ${DOCUMENT_FIELDS} }
            lastActivityAt
            activityCount
          }
          nextCursor
        }
      }`,
      { userId, before, limit },
    )
    const page: Page<UserActivityEntry> = {
      items: data.userActivity.items.map((entry) => ({
        document: fromGraphqlDocument(entry.document),
        last_activity_at: entry.lastActivityAt,
        activity_count: entry.activityCount,
      })),
      next_cursor: data.userActivity.nextCursor,
    }
    if (before === null) cacheJson(`profileActivity:${userId}`, page)
    return page
  }

  async userDocuments(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<DocumentSummary>> {
    const data = await graphqlRequest<{
      userDocuments: GraphqlDocumentPage
    }>(
      `query UserDocuments($userId: String!, $before: String, $limit: Int) {
        userDocuments(userId: $userId, before: $before, limit: $limit) {
          items { ${DOCUMENT_FIELDS} }
          nextCursor
        }
      }`,
      { userId, before, limit },
    )
    const page = fromGraphqlPage(data.userDocuments)
    if (before === null) cacheJson(`profileDocuments:${userId}`, page)
    return page
  }

  /**
   * FR-PROFILE-005: the server's list. Not cached: offline, the device's
   * own projection answers (FR-PROFILE-006).
   */
  async userMentions(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserMentionEntry>> {
    const data = await graphqlRequest<{
      userMentions: {
        items: GraphqlUserMentionEntry[]
        nextCursor: string | null
      }
    }>(
      `query UserMentions($userId: String!, $before: String, $limit: Int) {
        userMentions(userId: $userId, before: $before, limit: $limit) {
          items {
            document { ${DOCUMENT_FIELDS} }
            mentionedAt
          }
          nextCursor
        }
      }`,
      { userId, before, limit },
    )
    return {
      items: data.userMentions.items.map((entry) => ({
        document: fromGraphqlDocument(entry.document),
        mentioned_at: entry.mentionedAt,
      })),
      next_cursor: data.userMentions.nextCursor,
    }
  }
}

class LocalWorkspaceSocket implements WorkspaceSocket {
  readonly kind = 'local' as const

  async listDocuments(
    filter: DocumentFilter,
    before: DocumentId | null,
    limit: number,
    trashed = false,
  ): Promise<Page<DocumentSummary>> {
    const allDocuments = cachedDocuments()
    const cached = offlineDocuments(allDocuments)
    if (trashed) {
      // The trash as this device knows it: what was there when it was last
      // listed online, plus pages trashed here, minus pages restored here.
      const properties = compactFilter(filter)
      const local = new Map(allDocuments.map((document) => [document.id, document]))
      const items = [
        ...allDocuments.filter((document) => document.deleted_at != null),
        ...readJsonArray<DocumentSummary>(TRASH_CACHE_KEY).filter(
          (document) => !local.has(document.id),
        ),
      ]
        .filter((document) => matchesFilter(document, properties))
        .sort((left, right) =>
          (right.deleted_at ?? '').localeCompare(left.deleted_at ?? ''),
        )
        .slice(0, limit)
      return { items, next_cursor: null }
    }
    try {
      await seedWorkspaceCore(allDocuments, cachedRelations())
      return await workspaceCoreDocuments(
        compactFilter(filter),
        before,
        limit,
        trashed,
      )
    } catch {
      // Keep the pre-WASM fallback for browsers without WebAssembly or when
      // the local module fails to initialize.
      const properties = compactFilter(filter)
      let documents = cached.filter(
        (document) =>
          (document.deleted_at != null) === trashed &&
          matchesFilter(document, properties),
      )
      documents.sort((left, right) =>
        left.id < right.id ? 1 : left.id > right.id ? -1 : 0,
      )
      if (before) {
        documents = documents.filter((document) => document.id < before)
      }
      const items = documents.slice(0, limit)
      return {
        items,
        next_cursor:
          documents.length > limit ? (items.at(-1)?.id ?? null) : null,
      }
    }
  }

  async getDocument(id: DocumentId): Promise<DocumentSummary | null> {
    const documents = cachedDocuments()
    try {
      await seedWorkspaceCore(documents, cachedRelations())
      const document = await workspaceCoreDocument(id)
      // The core filters its list to the offline set, but references, views,
      // and checklist items still need metadata for cached linked documents.
      return document ?? documents.find((entry) => entry.id === id) ?? null
    } catch {
      return documents.find((document) => document.id === id) ?? null
    }
  }

  /**
   * DR-0022: make the document on this device. It gets an empty CRDT state
   * and a summary in the cached list, and its creation is queued for the
   * server under the same id.
   */
  async createDocument(
    properties: Record<string, unknown>,
    id: DocumentId,
  ): Promise<DocumentSummary> {
    await initWasm()
    await cacheDocumentInitial(id, new WasmCrdtDocument().encodeState())
    return rememberLocalDocument({ kind: 'create', id, properties })
  }

  /**
   * DR-0022: copy a document this device holds. The copy starts from the
   * cached state of the source, and the server later makes the real clone
   * under the same id, so authorship and access follow the clone rule.
   */
  async cloneDocument(
    sourceId: DocumentId,
    properties: Record<string, unknown>,
    id: DocumentId,
  ): Promise<DocumentSummary> {
    const state = await readCachedState(sourceId)
    if (!state) {
      throw new OfflineUnavailableError(
        'This item is not saved on this device, so it cannot be copied offline.',
      )
    }
    await cacheDocumentInitial(id, state)
    // As on the server: listing fields come from the source, and a requested
    // placement replaces the source's.
    const source =
      cachedDocuments().find((document) => document.id === sourceId)
        ?.properties ?? {}
    const merged: Record<string, unknown> = { ...source }
    if ('folder' in properties || 'parent' in properties) {
      delete merged.folder
      delete merged.parent
    }
    return rememberLocalDocument({
      kind: 'clone',
      id,
      sourceId,
      properties: { ...merged, ...properties },
      requested: properties,
    })
  }

  async cloneDocuments(
    sourceIds: readonly DocumentId[],
    properties: Record<string, unknown>,
    ids: readonly DocumentId[],
  ): Promise<Array<DocumentSummary | null>> {
    const clones: Array<DocumentSummary | null> = []
    for (const [index, sourceId] of sourceIds.entries()) {
      const id = ids[index]
      clones.push(
        id
          ? await this.cloneDocument(sourceId, properties, id).catch(() => null)
          : null,
      )
    }
    return clones
  }

  /**
   * DR-0022: the bulk operation made on this device. Every step is checked
   * before any is stored, so a source that is not cached leaves nothing
   * behind, and the steps are queued as one batch for the server.
   */
  async applyDocumentBatch(
    operations: readonly DocumentBatchOperation[],
  ): Promise<DocumentSummary[]> {
    if (operations.length === 0) return []
    await initWasm()
    const batch = newDocumentId()
    const known = cachedDocuments()
    const planned = new Map<
      DocumentId,
      { state: Uint8Array; properties: Record<string, unknown> }
    >()
    for (const operation of operations) {
      let state: Uint8Array
      let properties = operation.properties
      if (operation.sourceId) {
        const earlier = planned.get(operation.sourceId)
        const cached = earlier?.state ?? (await readCachedState(operation.sourceId))
        if (!cached) {
          throw new OfflineUnavailableError(
            'Part of this is not saved on this device, so it cannot be copied offline.',
          )
        }
        state = cached
        const source =
          earlier?.properties ??
          known.find((document) => document.id === operation.sourceId)
            ?.properties ??
          {}
        const merged: Record<string, unknown> = { ...source }
        if ('folder' in properties || 'parent' in properties) {
          delete merged.folder
          delete merged.parent
        }
        properties = { ...merged, ...properties }
      } else {
        state = new WasmCrdtDocument().encodeState()
      }
      if (operation.update && operation.update.length > 0) {
        const document = new WasmCrdtDocument()
        document.loadSnapshot(state)
        document.applyUpdate(operation.update)
        state = document.encodeState()
        properties = withContentProperties(operation.id, properties, state)
      }
      planned.set(operation.id, { state, properties })
    }
    const summaries: DocumentSummary[] = []
    for (const operation of operations) {
      const result = planned.get(operation.id)
      if (!result) continue
      await cacheDocumentInitial(operation.id, result.state)
      summaries.push(
        rememberLocalDocument({
          kind: operation.sourceId ? 'clone' : 'create',
          id: operation.id,
          ...(operation.sourceId ? { sourceId: operation.sourceId } : {}),
          batch,
          ...(operation.update && operation.update.length > 0
            ? { update: toBase64(operation.update) }
            : {}),
          properties: result.properties,
          requested: operation.properties,
        }),
      )
    }
    return summaries
  }

  async updateDocumentProperties(): Promise<DocumentSummary> {
    throw new OfflineUnavailableError(
      'Changing structural properties requires a connection.',
    )
  }

  /**
   * DR-0022: move a cached document to the trash on this device. The cached
   * list is what offline reads are served from, so the change shows at once.
   */
  async deleteDocument(id: DocumentId): Promise<void> {
    setLocalTrashState(id, new Date().toISOString())
    queueTrashMutation(id, 'delete')
  }

  async restoreDocument(id: DocumentId): Promise<DocumentSummary> {
    let restored = setLocalTrashState(id, null)
    if (!restored) {
      // Trashed before this device went offline: bring its summary back from
      // the cached trash list.
      const trashed = readJsonArray<DocumentSummary>(TRASH_CACHE_KEY).find(
        (document) => document.id === id,
      )
      if (trashed) {
        restored = {
          ...trashed,
          deleted_at: null,
          updated_at: new Date().toISOString(),
        }
        cacheJson('documents', [restored, ...cachedDocuments()])
      }
    }
    if (!restored) {
      throw new OfflineUnavailableError(
        'This page is not saved on this device, so it cannot be restored offline.',
      )
    }
    queueTrashMutation(id, 'restore')
    return restored
  }

  async documentActivity(_id: DocumentId): Promise<DocumentActivity> {
    throw new OfflineUnavailableError(
      'Document activity is not cached offline.',
    )
  }

  async documentEvents(
    _id: DocumentId,
    _before: string | null,
    _limit: number,
  ): Promise<Page<HistoryEvent>> {
    throw new OfflineUnavailableError(
      'Document history is not cached offline.',
    )
  }

  async relations(): Promise<AccessRelation[]> {
    const relations = cachedRelations()
    try {
      await seedWorkspaceCore(cachedDocuments(), relations)
      return await workspaceCoreRelations()
    } catch {
      return relations
    }
  }

  async objectRelations(
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<AccessRelation[]> {
    const cached = readObjectRelationsCache(objectType, objectId)
    try {
      // Seed from the full cached relation list too: an object-specific
      // snapshot may be missing on a client that has never opened this share
      // dialog, while the workspace cache already knows the grants.
      await seedWorkspaceCore(cachedDocuments(), [
        ...cachedRelations(),
        ...cached,
      ])
      const relations = await workspaceCoreRelations(
        null,
        objectType,
        objectId,
      )
      return relations.length > 0 ? relations : cached
    } catch {
      return cached
    }
  }

  async folderRelations(keys: FolderKey[]): Promise<AccessRelation[]> {
    if (keys.length === 0) return []
    const cached = keys.flatMap((key) =>
      readObjectRelationsCache('folder', key),
    )
    try {
      await seedWorkspaceCore(cachedDocuments(), [
        ...cachedRelations(),
        ...cached,
      ])
      const relations = await workspaceCoreFolderRelations(keys)
      return relations.length > 0 ? relations : cached
    } catch {
      return cached
    }
  }

  async setRelation(
    subjectId: SubjectId,
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
    relation: AccessGrant,
  ): Promise<void> {
    updateObjectRelationsCache({
      kind: 'set_relation',
      subject_id: subjectId,
      object_type: objectType,
      object_id: objectId,
      relation,
    })
  }

  async deleteRelation(
    subjectId: SubjectId,
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<void> {
    updateObjectRelationsCache({
      kind: 'delete_relation',
      subject_id: subjectId,
      object_type: objectType,
      object_id: objectId,
    })
  }

  async applyRelationChanges(changes: RelationMutation[]): Promise<void> {
    for (const change of changes) updateObjectRelationsCache(change)
  }

  async userActivity(
    userId: UserId,
    before: string | null,
    _limit: number,
  ): Promise<Page<UserActivityEntry>> {
    if (before !== null) {
      throw new OfflineUnavailableError(
        'Older activity pages are not cached offline.',
      )
    }
    const cached = readJson<Page<UserActivityEntry> | null>(
      `profileActivity:${userId}`,
      null,
    )
    if (!cached) {
      throw new OfflineUnavailableError('This profile is not cached offline.')
    }
    return cached
  }

  async userDocuments(
    userId: UserId,
    before: string | null,
    _limit: number,
  ): Promise<Page<DocumentSummary>> {
    if (before !== null) {
      throw new OfflineUnavailableError(
        'Older created-page lists are not cached offline.',
      )
    }
    const cached = readJson<Page<DocumentSummary> | null>(
      `profileDocuments:${userId}`,
      null,
    )
    if (!cached) {
      throw new OfflineUnavailableError('This profile is not cached offline.')
    }
    return cached
  }

  /**
   * FR-PROFILE-006, DR-0061: the documents this device holds that tag the
   * member, among the summaries the server listed for the signed-in member
   * (what they may read), leaving out the trash, most recently tagged first
   * as the device saw it. Never unavailable: none is an empty page. The
   * cursor is `<since>|<document id>`.
   */
  async userMentions(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserMentionEntry>> {
    const tagging = await readTaggingDocuments(userId)
    if (tagging.length === 0) return { items: [], next_cursor: null }
    const summaries = new Map(
      cachedDocuments().map((document) => [document.id, document]),
    )
    const entries: UserMentionEntry[] = []
    for (const { id, since } of tagging) {
      const document = summaries.get(id)
      if (!document || document.deleted_at) continue
      entries.push({ document, mentioned_at: since })
    }
    const cursor = mentionCursorParts(before)
    const remaining = cursor
      ? entries.filter((entry) => mentionAfterCursor(entry, cursor))
      : entries
    const size = Math.max(1, Math.floor(limit))
    const items = remaining.slice(0, size)
    const last = items.at(-1)
    return {
      items,
      next_cursor:
        remaining.length > items.length && last
          ? `${last.mentioned_at}|${last.document.id}`
          : null,
    }
  }
}

/** The time and document of a `userMentions` cursor, `<time>|<id>`. */
function mentionCursorParts(
  cursor: string | null,
): { at: string; id: string } | null {
  if (cursor === null) return null
  const split = cursor.lastIndexOf('|')
  if (split < 0) return null
  return { at: cursor.slice(0, split), id: cursor.slice(split + 1) }
}

/** Whether an entry comes after the cursor, newest first then by id. */
function mentionAfterCursor(
  entry: UserMentionEntry,
  cursor: { at: string; id: string },
): boolean {
  const at = entry.mentioned_at.localeCompare(cursor.at)
  return at < 0 || (at === 0 && entry.document.id.localeCompare(cursor.id) < 0)
}

export interface WorkspaceClientOptions {
  isOnline: () => boolean
  /**
   * FR-SESSION-020: whether the queued changes may be sent now. They belong
   * to the device owner and wait until that account is confirmed.
   */
  canReplay?: () => boolean
  onOffline?: () => void
  onMutationRejected?: (error: unknown) => void
  /** The server accepted a document that was made on this device. */
  onDocumentSynced?: (id: DocumentId) => void
  /** The server did not apply a trash change that was made offline. */
  onTrashRejected?: (
    id: DocumentId,
    action: 'delete' | 'restore',
    error: unknown,
  ) => void
  /**
   * The server refused one; the local copy cannot be kept. `refusedKeys`
   * are this tab's updates refused with it (FR-SYNC-038): its own, and the
   * writes that named it. This is the one place the member is told.
   */
  onDocumentRejected?: (
    id: DocumentId,
    error: unknown,
    refusedKeys: readonly string[],
  ) => void
  /**
   * FR-SYNC-038: the server kept failing to store a queued creation, so
   * every change made on this device waits behind it. Told once per run of
   * failures; the creation is still tried again.
   */
  onCreationsStuck?: (error: unknown) => void
  /**
   * The device owner's user id, stamped on queued images and references;
   * one queued by another account is never sent (FR-IMAGE-034).
   */
  deviceOwner?: () => string | null
  /** Queued images and references the server refused and that were dropped. */
  onBlobsRejected?: (rejected: RejectedBlob[]) => void
}

/**
 * Chooses the remote or local adapter and falls back when a request discovers
 * the network is gone. Callers never branch on connectivity themselves.
 */
export class WorkspaceClient implements WorkspaceSocket {
  private readonly remote = new RemoteWorkspaceSocket()
  private readonly local = new LocalWorkspaceSocket()
  private flushing = false
  private documentFlush: Promise<boolean> | null = null
  /** A flush was asked for while one ran: its queue may have grown since. */
  private documentFlushAgain = false
  /** The last flush stopped on a failure, not on an empty queue. */
  private documentFlushStopped = false
  private creationRetryTimer: ReturnType<typeof setTimeout> | null = null
  private creationRetryDelay = CREATION_RETRY_BASE_MS
  /** Server failures in a row of the creation at the head of the queue. */
  private creationFailures = 0
  /**
   * Documents the server took while other creations were still queued: what
   * was written to them is sent once none is (FR-SYNC-011).
   */
  private readonly syncedAwaitingContent: DocumentId[] = []

  constructor(private readonly options: WorkspaceClientOptions) {}

  get kind(): 'remote' | 'local' {
    return this.options.isOnline() ? 'remote' : 'local'
  }

  /** Online, and the queued changes' owner is confirmed (FR-SESSION-020). */
  private canReplay(): boolean {
    return this.options.isOnline() && (this.options.canReplay?.() ?? true)
  }

  /**
   * Authoritative relation snapshots are transport-level, but exposing them
   * here keeps feature code on the workspace abstraction.
   */
  subscribeAccess(
    handler: (relations: AccessRelation[]) => void,
  ): () => void {
    return subscribeAccessTransport(handler)
  }

  private async call<T>(
    remote: () => Promise<T>,
    local: () => Promise<T>,
  ): Promise<T> {
    return (await this.callFrom(remote, local)).value
  }

  /**
   * As `call`, and whether the server gave the answer. A fallback to the
   * device's copy reads it after the request failed, and the connection may
   * be back by the time it answers, so the caller cannot tell from the
   * connection state alone (FR-ACCESS-011).
   */
  private async callFrom<T>(
    remote: () => Promise<T>,
    local: () => Promise<T>,
  ): Promise<{ value: T; fromServer: boolean }> {
    if (!this.options.isOnline()) {
      return { value: await local(), fromServer: false }
    }
    try {
      return { value: await remote(), fromServer: true }
    } catch (error) {
      if (!isNetworkError(error)) throw error
      this.options.onOffline?.()
      return { value: await local(), fromServer: false }
    }
  }

  listDocuments(
    filter: DocumentFilter,
    before: DocumentId | null,
    limit: number,
    trashed = false,
  ): Promise<Page<DocumentSummary>> {
    return this.call(
      () => this.remote.listDocuments(filter, before, limit, trashed),
      () => this.local.listDocuments(filter, before, limit, trashed),
    )
  }

  getDocument(id: DocumentId): Promise<DocumentSummary | null> {
    return this.call(
      () => this.remote.getDocument(id),
      () => this.local.getDocument(id),
    )
  }

  /**
   * FR-ACCESS-011: a document's summary, and whether the server gave it. A
   * null from the server means missing or unreadable; a null from the
   * device's copy only means the device knows nothing of it.
   */
  lookupDocument(
    id: DocumentId,
  ): Promise<{ document: DocumentSummary | null; fromServer: boolean }> {
    return this.callFrom(
      () => this.remote.getDocument(id),
      () => this.local.getDocument(id),
    ).then(({ value, fromServer }) => ({ document: value, fromServer }))
  }

  /**
   * A document whose parent, source, or referrer (a pending blob document's
   * page, FR-BLOB-019) exists only on this device cannot be made on the
   * server yet: it joins the queue behind it.
   */
  private dependsOnUnsynced(
    properties: Record<string, unknown>,
    sourceId?: DocumentId,
  ): boolean {
    const parent = properties.parent
    const referrers = Array.isArray(properties.referrers)
      ? properties.referrers
      : []
    return (
      (typeof parent === 'string' && isUnsyncedDocument(parent)) ||
      (sourceId !== undefined && isUnsyncedDocument(sourceId)) ||
      referrers.some(
        (referrer) =>
          typeof referrer === 'string' && isUnsyncedDocument(referrer),
      )
    )
  }

  createDocument(
    properties: Record<string, unknown>,
    id: DocumentId = newDocumentId(),
  ): Promise<DocumentSummary> {
    const local = () => this.local.createDocument(properties, id)
    if (this.dependsOnUnsynced(properties)) return local()
    return this.call(() => this.remote.createDocument(properties, id), local)
  }

  cloneDocument(
    sourceId: DocumentId,
    properties: Record<string, unknown>,
    id: DocumentId = newDocumentId(),
  ): Promise<DocumentSummary> {
    const local = () => this.local.cloneDocument(sourceId, properties, id)
    if (this.dependsOnUnsynced(properties, sourceId)) return local()
    return this.call(
      () => this.remote.cloneDocument(sourceId, properties, id),
      local,
    )
  }

  cloneDocuments(
    sourceIds: readonly DocumentId[],
    properties: Record<string, unknown>,
    ids: readonly DocumentId[] = sourceIds.map(() => newDocumentId()),
  ): Promise<Array<DocumentSummary | null>> {
    const local = () => this.local.cloneDocuments(sourceIds, properties, ids)
    if (
      this.dependsOnUnsynced(properties) ||
      sourceIds.some((sourceId) => isUnsyncedDocument(sourceId))
    ) {
      return local()
    }
    return this.call(
      () => this.remote.cloneDocuments(sourceIds, properties, ids),
      local,
    )
  }

  applyDocumentBatch(
    operations: readonly DocumentBatchOperation[],
  ): Promise<DocumentSummary[]> {
    const local = () => this.local.applyDocumentBatch(operations)
    const inBatch = new Set<string>(operations.map((operation) => operation.id))
    const waitsOnQueue = operations.some((operation) => {
      const parent = operation.properties.parent
      return [parent, operation.sourceId].some(
        (id) =>
          typeof id === 'string' && !inBatch.has(id) && isUnsyncedDocument(id),
      )
    })
    if (waitsOnQueue) return local()
    return this.call(() => this.remote.applyDocumentBatch(operations), local)
  }

  /** Documents made on this device that the server has not been told about. */
  pendingDocuments(): number {
    return readDocumentMutations().length + readTrashMutations().length
  }

  /**
   * DR-0022: tell the server about the documents made on this device, oldest
   * first so a parent exists before its children. A creation the server
   * refuses is dropped and reported; a network failure or an ended session
   * keeps it and the rest queued.
   */
  flushDocumentMutations(): Promise<boolean> {
    // A second caller waits for the flush under way: what it does next (list
    // the workspace, send content) must come after the creations too. What
    // it queued after that flush read the queue is sent by one more.
    if (this.documentFlush) {
      this.documentFlushAgain = true
      return this.documentFlush
    }
    if (!this.canReplay()) return Promise.resolve(false)
    this.documentFlushStopped = false
    this.documentFlush = this.replayDocumentMutations().finally(() => {
      this.documentFlush = null
      if (this.documentFlushAgain) {
        this.documentFlushAgain = false
        if (!this.documentFlushStopped && hasQueuedCreations()) {
          void this.flushDocumentMutations()
          return
        }
      }
      // FR-SYNC-011: content was held while any creation was queued; with
      // none left it goes now. A flush cut short keeps holding it.
      const content = hasQueuedCreations()
        ? Promise.resolve()
        : this.releaseHeldContent()
      // FR-IMAGE-032: queued images follow the documents made before them,
      // and the content held for them. Not awaited: an upload may be large,
      // and nothing else waits on it.
      void content.then(() => this.flushBlobQueue())
    })
    return this.documentFlush
  }

  /** FR-SYNC-011: send the content held while creations were queued. */
  private releaseHeldContent(): Promise<void> {
    for (const id of this.syncedAwaitingContent.splice(0)) {
      this.options.onDocumentSynced?.(id)
    }
    return replayPendingContent()
  }

  /**
   * FR-IMAGE-030, FR-IMAGE-035: keep an image on this device under a new id
   * and make its pending blob document for `page` (FR-BLOB-019), through the
   * document queue (DR-0022) so the server has it before the page change
   * that shows the block. Rejects, keeping nothing, when the device cannot
   * store the image or the document is refused.
   */
  async queueBlobUpload(
    file: Blob & { name?: string },
    page: DocumentId,
  ): Promise<DocumentId> {
    const blob = newDocumentId()
    await queueBlobUpload(file, {
      blob,
      page,
      owner: this.options.deviceOwner?.() ?? null,
      create: () => this.createDocument(pendingBlobProperties(file, page), blob),
    })
    return blob
  }

  /** FR-IMAGE-033: send the reference of `blob` by `document` later. */
  queueBlobReference(blob: DocumentId, document: DocumentId): Promise<void> {
    return queueBlobReference({
      blob,
      document,
      owner: this.options.deviceOwner?.() ?? null,
    })
  }

  /**
   * FR-IMAGE-032–FR-IMAGE-034: send the queued images and references once
   * the owner is confirmed and every document made on this device before
   * them is on the server.
   */
  flushBlobQueue(): Promise<void> {
    if (!this.canReplay() || hasQueuedCreations()) {
      return Promise.resolve()
    }
    return drainBlobQueue({
      owner: this.options.deviceOwner?.() ?? null,
      onOffline: () => this.options.onOffline?.(),
      onRejected: (rejected) => this.options.onBlobsRejected?.(rejected),
      // After a server error, or another tab's drain: through these checks
      // again, so nothing goes while offline, signed out, or behind a
      // queued creation.
      retry: () => {
        void this.flushBlobQueue()
      },
    })
  }

  /** FR-SYNC-038: flush the creation queue again after a wait that doubles. */
  private scheduleCreationRetry(): void {
    if (this.creationRetryTimer) return
    const delay = this.creationRetryDelay
    this.creationRetryDelay = Math.min(delay * 2, CREATION_RETRY_MAX_MS)
    this.creationRetryTimer = setTimeout(() => {
      this.creationRetryTimer = null
      void this.flushDocumentMutations()
    }, delay)
  }

  /** Resolves true when the server took at least one queued change. */
  private async replayDocumentMutations(): Promise<boolean> {
    let applied = false
    {
      // Entries of one bulk operation are replayed as one request.
      const groups: DocumentMutation[][] = []
      for (const entry of readDocumentMutations()) {
        const last = groups.at(-1)
        if (entry.batch && last?.[0]?.batch === entry.batch) last.push(entry)
        else groups.push([entry])
      }
      for (const group of groups) {
        const [first] = group
        if (!first) continue
        try {
          if (first.batch) {
            await this.remote.applyDocumentBatch(
              group.map((entry) => ({
                id: entry.id,
                ...(entry.sourceId ? { sourceId: entry.sourceId } : {}),
                properties: entry.properties,
                ...(entry.update ? { update: fromBase64(entry.update) } : {}),
              })),
            )
          } else if (first.kind === 'clone' && first.sourceId) {
            await this.remote.cloneDocument(
              first.sourceId,
              first.properties,
              first.id,
            )
          } else {
            await this.remote.createDocument(first.properties, first.id)
          }
        } catch (error) {
          if (isNetworkError(error)) {
            this.documentFlushStopped = true
            this.options.onOffline?.()
            return applied
          }
          // FR-SESSION-011: an ended session refuses every entry. Keep this
          // one and the rest until the member signs in again.
          if (isSessionEndedError(error)) {
            this.documentFlushStopped = true
            reportSessionEnded()
            return applied
          }
          // FR-SYNC-038: the server could not store it, which says nothing
          // about the creation. Kept, with the rest, and tried again later.
          if (isServerFailure(error)) {
            this.documentFlushStopped = true
            this.creationFailures += 1
            // Everything made on this device waits behind it: say so once.
            if (this.creationFailures === CREATION_FAILURES_TO_REPORT) {
              this.options.onCreationsStuck?.(error)
            }
            this.scheduleCreationRetry()
            return applied
          }
          this.creationFailures = 0
          const message = error instanceof Error ? error.message : String(error)
          // FR-SYNC-038: what this device wrote naming a refused document is
          // refused with it. Discarded while the creation is still queued,
          // so nothing holding it back (FR-SYNC-011) lets it go first.
          const refusedKeys = new Map<DocumentId, string[]>()
          for (const entry of group) {
            try {
              refusedKeys.set(
                entry.id,
                await discardUpdatesRequiring(entry.id, message),
              )
            } catch {
              // Offline storage failed: the records stay, and the server
              // decides on them.
            }
          }
          for (const entry of group) {
            removeDocumentMutation(entry.id)
            this.options.onDocumentRejected?.(
              entry.id,
              error,
              refusedKeys.get(entry.id) ?? [],
            )
          }
          continue
        }
        for (const entry of group) {
          removeDocumentMutation(entry.id)
          documentSynced(entry.id)
          // Its content waits for the rest of the queue (FR-SYNC-011).
          this.syncedAwaitingContent.push(entry.id)
        }
        this.creationRetryDelay = CREATION_RETRY_BASE_MS
        this.creationFailures = 0
        applied = true
      }
      // Trash changes made offline, in order, once every document exists.
      for (const entry of readTrashMutations()) {
        try {
          if (entry.action === 'delete') {
            await this.remote.deleteDocument(entry.id)
          } else {
            await this.remote.restoreDocument(entry.id)
          }
        } catch (error) {
          if (isNetworkError(error)) {
            this.options.onOffline?.()
            return applied
          }
          if (isSessionEndedError(error)) {
            reportSessionEnded()
            return applied
          }
          // Already in that state, gone, or no longer permitted: either way
          // the server has the final say and the queue must move on.
          removeTrashMutation(entry)
          this.options.onTrashRejected?.(entry.id, entry.action, error)
          continue
        }
        removeTrashMutation(entry)
        applied = true
      }
    }
    return applied
  }

  updateDocumentProperties(
    id: DocumentId,
    properties: Record<string, unknown>,
  ): Promise<DocumentSummary> {
    return this.call(
      () => this.remote.updateDocumentProperties(id, properties),
      () => this.local.updateDocumentProperties(),
    )
  }

  deleteDocument(id: DocumentId): Promise<void> {
    return this.call(
      () => this.remote.deleteDocument(id),
      () => this.local.deleteDocument(id),
    )
  }

  restoreDocument(id: DocumentId): Promise<DocumentSummary> {
    return this.call(
      () => this.remote.restoreDocument(id),
      () => this.local.restoreDocument(id),
    )
  }

  documentActivity(id: DocumentId): Promise<DocumentActivity> {
    return this.call(
      () => this.remote.documentActivity(id),
      () => this.local.documentActivity(id),
    )
  }

  documentEvents(
    id: DocumentId,
    before: string | null,
    limit: number,
  ): Promise<Page<HistoryEvent>> {
    return this.call(
      () => this.remote.documentEvents(id, before, limit),
      () => this.local.documentEvents(id, before, limit),
    )
  }

  async relations(): Promise<AccessRelation[]> {
    const relations = await this.call(
      () => this.remote.relations(),
      () => this.local.relations(),
    )
    // Pending offline grants/revokes stay visible until the server accepts
    // them and pushes an authoritative snapshot.
    return mergeQueuedMutations(relations)
  }

  async objectRelations(
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<AccessRelation[]> {
    const relations = await this.call(
      () => this.remote.objectRelations(objectType, objectId),
      () => this.local.objectRelations(objectType, objectId),
    )
    return readMutations()
      .filter(
        (entry) =>
          entry.mutation.object_type === objectType &&
          entry.mutation.object_id === objectId,
      )
      .reduce(
        (current, entry) =>
          applyRelationMutation(current, entry.mutation),
        relations,
      )
  }

  async folderRelations(keys: FolderKey[]): Promise<AccessRelation[]> {
    const relations = await this.call(
      () => this.remote.folderRelations(keys),
      () => this.local.folderRelations(keys),
    )
    return readMutations()
      .filter(
        (entry) =>
          entry.mutation.object_type === 'folder' &&
          keys.some((key) => key === entry.mutation.object_id),
      )
      .reduce(
        (current, entry) =>
          applyRelationMutation(current, entry.mutation),
        relations,
      )
  }

  async setRelation(
    subjectId: SubjectId,
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
    relation: AccessGrant,
  ): Promise<void> {
    await this.enqueueOrSend({
      kind: 'set_relation',
      subject_id: subjectId,
      object_type: objectType,
      object_id: objectId,
      relation,
    })
  }

  async deleteRelation(
    subjectId: SubjectId,
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<void> {
    await this.enqueueOrSend({
      kind: 'delete_relation',
      subject_id: subjectId,
      object_type: objectType,
      object_id: objectId,
    })
  }

  async applyRelationChanges(changes: RelationMutation[]): Promise<void> {
    if (changes.length === 0) return
    const queueLocally = () => {
      for (const change of changes) {
        enqueueMutation(change)
        updateObjectRelationsCache(change)
      }
    }
    if (!this.options.isOnline()) {
      queueLocally()
      return
    }
    try {
      await this.remote.applyRelationChanges(changes)
      for (const change of changes) updateObjectRelationsCache(change)
    } catch (error) {
      // FR-REL-034, FR-SESSION-011: a refusal because the session ended is
      // not the server's verdict on the edits; queue them for the next
      // sign-in.
      if (isSessionEndedError(error)) {
        queueLocally()
        reportSessionEnded()
        return
      }
      if (!isNetworkError(error)) throw error
      this.options.onOffline?.()
      queueLocally()
    }
  }

  pendingMutations(): number {
    return pendingMutationCount()
  }

  /** Replay queued relation edits in order; the server validates each one. */
  async flushMutations(): Promise<void> {
    if (this.flushing || !this.canReplay()) return
    this.flushing = true
    try {
      for (const entry of readMutations()) {
        try {
          await this.applyRemoteMutation(entry.mutation)
          removeMutation(entry.id)
        } catch (error) {
          if (isNetworkError(error)) {
            this.options.onOffline?.()
            return
          }
          // FR-SESSION-011: keep the queue until the member signs in again.
          if (isSessionEndedError(error)) {
            reportSessionEnded()
            return
          }
          // The server rejected this edit (for example the user lost admin
          // rights). Drop it and let the caller refresh authoritative state.
          removeMutation(entry.id)
          this.options.onMutationRejected?.(error)
        }
      }
    } finally {
      this.flushing = false
    }
  }

  private async enqueueOrSend(mutation: RelationMutation): Promise<void> {
    const entry = enqueueMutation(mutation)
    updateObjectRelationsCache(mutation)
    if (!this.options.isOnline()) return
    try {
      await this.applyRemoteMutation(mutation)
      removeMutation(entry.id)
    } catch (error) {
      if (isNetworkError(error)) {
        this.options.onOffline?.()
        return
      }
      // FR-REL-034, FR-SESSION-011: the edit stays queued for the next
      // sign-in.
      if (isSessionEndedError(error)) {
        reportSessionEnded()
        return
      }
      removeMutation(entry.id)
      this.options.onMutationRejected?.(error)
      throw error
    }
  }

  private applyRemoteMutation(mutation: RelationMutation): Promise<void> {
    switch (mutation.kind) {
      case 'set_relation':
        return this.remote.setRelation(
          mutation.subject_id,
          mutation.object_type,
          mutation.object_id,
          mutation.relation,
        )
      case 'delete_relation':
        return this.remote.deleteRelation(
          mutation.subject_id,
          mutation.object_type,
          mutation.object_id,
        )
    }
  }

  userActivity(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserActivityEntry>> {
    return this.call(
      () => this.remote.userActivity(userId, before, limit),
      () => this.local.userActivity(userId, before, limit),
    )
  }

  userDocuments(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<DocumentSummary>> {
    return this.call(
      () => this.remote.userDocuments(userId, before, limit),
      () => this.local.userDocuments(userId, before, limit),
    )
  }

  /**
   * FR-PROFILE-005, FR-PROFILE-006: the server's list while online; the
   * device's when offline or the request finds the network gone.
   */
  userMentions(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserMentionEntry>> {
    return this.call(
      () => this.remote.userMentions(userId, before, limit),
      () => this.local.userMentions(userId, before, limit),
    )
  }
}
