import {
  isDocumentId,
  newDocumentId,
  type DocumentId,
  type FolderKey,
  type SubjectId,
  type UserId,
} from '@/lib/models/ids'
import type {
  AutomationServerStatus,
  PluginCatalog,
} from '@/lib/models/automations/automations'
import type { ThemeCatalog, UserAppearance } from '@/lib/models/theme/schema'
import type {
  AccessGrant,
  AccessRelation,
  DocumentActivity,
  DocumentSummary,
  GroupSummary,
  HistoryEvent,
  Page,
  UploadedBlobItem,
  UploadedBlobsQueryOptions,
  UserActivityEntry,
  UserCommentEntry,
  UserMentionEntry,
  UserSummary,
} from '@/lib/models/types'
import { queueBlobReference } from './blobQueue'
import { MAX_ANCESTORS } from './documentAccess'
import {
  cacheDocumentInitial,
  cacheJson,
  isUnsyncedDocument,
  listQueuedBlobUploads,
  queueAppearancePatch,
  queueDocumentMutation,
  queuePropertyPatch,
  queueTrashMutation,
  readCachedState,
  readCommentedDocuments,
  readJson,
  readJsonArray,
  readOfflineDocumentIds,
  readTaggingDocuments,
  type DocumentMutation,
  type QueuedBlobUploadSummary,
} from './offline'
import { loadedCopy } from './pageDeclaration'
import type { UpdateAppearancePayload } from './themes'
import {
  initWasm,
  parseSnapshot,
  resolveInheritedRelations,
  WasmCrdtDocument,
} from './wasm'
import { folderShareChain } from '@/lib/models/workspace/folders'
import {
  seedWorkspaceCore,
  workspaceCoreAddBlobReference,
  workspaceCoreDocument,
  workspaceCoreDocumentActivity,
  workspaceCoreDocumentAutomations,
  workspaceCoreDocuments,
  workspaceCoreFolderRelations,
  workspaceCoreGroups,
  workspaceCoreMyAppearance,
  workspaceCorePluginCatalog,
  workspaceCoreRelations,
  workspaceCoreThemeCatalog,
  workspaceCoreUpdateDocumentProperties,
  workspaceCoreUpdateMyAppearance,
  workspaceCoreUploadedBlobs,
  workspaceCoreUserActivity,
  workspaceCoreUserDocuments,
  workspaceCoreUsers,
} from './workspaceCore'
import {
  applyRelationMutation,
  hasObjectRelationsCache,
  readInheritedRelationsCache,
  readMutations,
  readObjectRelationsCache,
  updateObjectRelationsCache,
  type RelationMutation,
} from './workspaceQueue'

/**
 * Transport-neutral workspace operations, local doc/relation cache helpers,
 * filter matching, and the offline `LocalWorkspaceSocket` implementation.
 */

export interface DocumentFilter {
  [key: string]: string | undefined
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
  inheritedRelations(
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<AccessRelation[]>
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
  /**
   * FR-PROFILE-007, FR-PROFILE-008: the documents where the member has an
   * active comment and that the signed-in member may read, most recently
   * commented first.
   */
  userComments(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserCommentEntry>>
  /**
   * FR-BLOB-050–052, FR-IMAGE-067–068, FR-FILE-017–018, DR-0110: list,
   * search, and cursor-paginate uploaded blobs via GraphQL (server online,
   * `planrs-local-graphql` offline).
   */
  listUploadedBlobs(
    options?: UploadedBlobsQueryOptions,
    ownerId?: string | null,
  ): Promise<Page<UploadedBlobItem>>
  /** FR-REL-042, FR-REL-046: workspace user directory (members + admins, or all accounts for admins). */
  listUsers(): Promise<UserSummary[]>
  /** FR-REL-046, FR-GRAPHQL-034: workspace group catalog (built-in and custom). */
  listGroups(): Promise<GroupSummary[]>
  /** FR-REL-044, FR-GRAPHQL-035: enabled workspace theme catalog. */
  themeCatalog(): Promise<ThemeCatalog>
  /** FR-REL-044, FR-GRAPHQL-036: signed-in member's synced appearance preferences. */
  myAppearance(): Promise<UserAppearance>
  /** FR-REL-044, FR-THEME-023: update the signed-in member's appearance preferences. */
  updateMyAppearance(patch: UpdateAppearancePayload): Promise<UserAppearance>
  /** FR-REL-045, FR-GRAPHQL-037: enabled member plugin catalog. */
  pluginCatalog(): Promise<PluginCatalog>
  /** FR-REL-048, FR-GRAPHQL-038: scheduled automation statuses for one document. */
  documentAutomations(id: DocumentId): Promise<AutomationServerStatus[]>
  /** FR-REL-047, FR-GRAPHQL-057: register `documentId` as a referrer of `blobId`. */
  addBlobReference(blobId: DocumentId, documentId: DocumentId): Promise<void>
}

export function compactFilter(filter: DocumentFilter): Record<string, string> {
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
export const TRASH_CACHE_KEY = 'trashDocuments'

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

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

export function fromBase64(value: string): Uint8Array {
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
  const byId = new Map(source.map((document) => [document.id, document]))
  for (const id of [...keep]) {
    let current = byId.get(id)
    let depth = 0
    while (current && depth < MAX_ANCESTORS) {
      const parent =
        typeof current.properties.parent === 'string'
          ? current.properties.parent
          : ''
      const parentId = isDocumentId(parent) ? parent : null
      if (!parentId || keep.has(parentId)) break
      keep.add(parentId)
      current = byId.get(parentId)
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
    (session
      ? snapshot.userId === session.user_id || snapshot.userId === '*'
      : snapshot.userId === '*')
  ) {
    return snapshot.relations
  }
  return session ? readJsonArray<AccessRelation>('accessRelations') : []
}

/** The time and document of a `userMentions`/`userComments` cursor, `<time>|<id>`. */
function documentTimeCursorParts(
  cursor: string | null,
): { at: string; id: string } | null {
  if (cursor === null) return null
  const split = cursor.lastIndexOf('|')
  if (split < 0) return null
  return { at: cursor.slice(0, split), id: cursor.slice(split + 1) }
}

/** Whether a `(time, id)` pair comes after the cursor, newest first then by id. */
function isAfterDocumentTimeCursor(
  time: string,
  id: string,
  cursor: { at: string; id: string },
): boolean {
  const at = time.localeCompare(cursor.at)
  return at < 0 || (at === 0 && id.localeCompare(cursor.id) < 0)
}

export class LocalWorkspaceSocket implements WorkspaceSocket {
  readonly kind = 'local' as const

  constructor(private readonly deviceOwner?: () => string | null) {}

  async listDocuments(
    filter: DocumentFilter,
    before: DocumentId | null,
    limit: number,
    trashed = false,
  ): Promise<Page<DocumentSummary>> {
    const allDocuments = cachedDocuments()
    const cached = offlineDocuments(allDocuments)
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
      let documents: DocumentSummary[]
      if (trashed) {
        // FR-TRASH-005: public visitors cannot read trashed documents.
        if (readJson('session', null) === null) {
          return { items: [], next_cursor: null }
        }
        const local = new Map(
          allDocuments.map((document) => [document.id, document]),
        )
        documents = [
          ...allDocuments.filter((document) => document.deleted_at != null),
          ...readJsonArray<DocumentSummary>(TRASH_CACHE_KEY).filter(
            (document) => !local.has(document.id),
          ),
        ].filter((document) => matchesFilter(document, properties))
      } else {
        documents = cached.filter(
          (document) =>
            document.deleted_at == null && matchesFilter(document, properties),
        )
      }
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
        const cached =
          earlier?.state ?? (await readCachedState(operation.sourceId))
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

  /**
   * FR-REL-049 (DR-0111): apply a structural property patch optimistically in
   * both the cached document list and `WorkspaceCore`, and queue it for replay
   * on reconnect so offline moves/reparenting survive reloads.
   */
  async updateDocumentProperties(
    id: DocumentId,
    properties: Record<string, unknown>,
  ): Promise<DocumentSummary> {
    const now = new Date().toISOString()
    const current = cachedDocuments()
    const existing = current.find((document) => document.id === id)
    if (existing?.deleted_at != null) {
      throw new Error('Cannot update a trashed document')
    }
    let optimistic: DocumentSummary | null = null
    if (existing) {
      const merged: DocumentSummary = {
        ...existing,
        updated_at: now,
        properties: {
          ...existing.properties,
          ...properties,
        },
      }
      optimistic = merged
      cacheJson(
        'documents',
        current.map((document) => (document.id === id ? merged : document)),
      )
    }
    let coreUpdated: DocumentSummary | null = null
    try {
      await seedWorkspaceCore(cachedDocuments(), cachedRelations())
      coreUpdated = await workspaceCoreUpdateDocumentProperties(id, properties)
    } catch {
      // Fall back to the locally merged summary when WASM is unavailable or
      // the document is not yet projected into the core.
    }
    const result =
      coreUpdated ??
      optimistic ??
      ({
        id,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        properties: { ...properties },
      } satisfies DocumentSummary)
    queuePropertyPatch(id, properties)
    return result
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

  async documentActivity(id: DocumentId): Promise<DocumentActivity> {
    try {
      const cached = await workspaceCoreDocumentActivity(id)
      if (cached) return cached
    } catch {
      // Fall through to unavailable error when WASM is unavailable.
    }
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
      const local = await workspaceCoreRelations()
      // FR-ACCESS-016: never drop cached system grants (such as
      // `system:workspace#admin`) if a core projection omits them.
      if (
        relations.some((relation) => relation.object_type === 'system') &&
        !local.some((relation) => relation.object_type === 'system')
      ) {
        return [
          ...local,
          ...relations.filter((relation) => relation.object_type === 'system'),
        ]
      }
      return local
    } catch {
      return relations
    }
  }

  async objectRelations(
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<AccessRelation[]> {
    // Keep multi-user per-object snapshots out of `WorkspaceCore`: the core's
    // `AccessControl` treats every user UUID as the current principal.
    if (hasObjectRelationsCache(objectType, objectId)) {
      return readObjectRelationsCache(objectType, objectId)
    }
    try {
      await seedWorkspaceCore(cachedDocuments(), cachedRelations())
      return await workspaceCoreRelations(null, objectType, objectId)
    } catch {
      return []
    }
  }

  async folderRelations(keys: FolderKey[]): Promise<AccessRelation[]> {
    if (keys.length === 0) return []
    const cached: AccessRelation[] = []
    const missing: FolderKey[] = []
    for (const key of keys) {
      if (hasObjectRelationsCache('folder', key)) {
        cached.push(...readObjectRelationsCache('folder', key))
      } else {
        missing.push(key)
      }
    }
    if (missing.length === 0) return cached
    try {
      await seedWorkspaceCore(cachedDocuments(), cachedRelations())
      const local = await workspaceCoreFolderRelations(missing)
      return [...cached, ...local]
    } catch {
      return cached
    }
  }

  async inheritedRelations(
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<AccessRelation[]> {
    const documents = cachedDocuments()
    let start = ''
    if (objectType === 'folder') {
      const slash = objectId.lastIndexOf('/')
      start = slash < 0 ? '' : objectId.slice(0, slash)
      if (!start) return []
    } else {
      const summary = documents.find((document) => document.id === objectId)
      const folder = summary?.properties.folder
      start = typeof folder === 'string' ? folder : ''
    }
    const chain = folderShareChain(start, true)
    const cachedInherited = readInheritedRelationsCache(objectType, objectId)
    if (chain.length === 0) return cachedInherited

    const chainSet = new Set<string>(chain)
    const ownRelations = cachedRelations()
    const queuedForChain = readMutations().filter(
      (entry) =>
        entry.mutation.object_type === 'folder' &&
        chainSet.has(entry.mutation.object_id),
    )
    // Prefer authoritative per-folder snapshots where present so grants removed
    // from a folder are never resurrected by an older `cachedInherited` entry.
    let folderRows: AccessRelation[] = []
    for (const key of chain) {
      if (hasObjectRelationsCache('folder', key)) {
        folderRows.push(...readObjectRelationsCache('folder', key))
        continue
      }
      const inheritedForKey = cachedInherited.filter(
        (relation) =>
          relation.object_type === 'folder' && relation.object_id === key,
      )
      if (inheritedForKey.length > 0) {
        folderRows.push(...inheritedForKey)
      } else {
        folderRows.push(
          ...ownRelations.filter(
            (relation) =>
              relation.object_type === 'folder' && relation.object_id === key,
          ),
        )
      }
    }
    folderRows = queuedForChain.reduce(
      (current, entry) => applyRelationMutation(current, entry.mutation),
      folderRows,
    )
    const systemRows = ownRelations.filter(
      (relation) => relation.object_type === 'system',
    )
    try {
      return await resolveInheritedRelations(chain, folderRows, systemRows)
    } catch {
      return cachedInherited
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
    limit: number,
  ): Promise<Page<UserActivityEntry>> {
    try {
      const cached = await workspaceCoreUserActivity(userId, before, limit)
      if (cached) return cached
    } catch {
      // Fall through to legacy localStorage fallback below.
    }
    if (before === null) {
      const legacy = readJson<Page<UserActivityEntry> | null>(
        `profileActivity:${userId}`,
        null,
      )
      if (legacy) return legacy
    }
    throw new OfflineUnavailableError(
      before !== null
        ? 'Older activity pages are not cached offline.'
        : 'This profile is not cached offline.',
    )
  }

  async userDocuments(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<DocumentSummary>> {
    try {
      const cached = await workspaceCoreUserDocuments(userId, before, limit)
      if (cached) return cached
    } catch {
      // Fall through to legacy localStorage fallback below.
    }
    if (before === null) {
      const legacy = readJson<Page<DocumentSummary> | null>(
        `profileDocuments:${userId}`,
        null,
      )
      if (legacy) return legacy
    }
    throw new OfflineUnavailableError(
      before !== null
        ? 'Older created-page lists are not cached offline.'
        : 'This profile is not cached offline.',
    )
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
    const cursor = documentTimeCursorParts(before)
    const remaining = cursor
      ? entries.filter((entry) =>
          isAfterDocumentTimeCursor(entry.mentioned_at, entry.document.id, cursor),
        )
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

  /**
   * FR-PROFILE-008, DR-0100: the documents this device holds where the member
   * has an active comment, among the summaries the server listed for the
   * signed-in member (what they may read), leaving out the trash, most
   * recently recorded first as the device saw it. Never unavailable: none is
   * an empty page. The cursor is `<since>|<document id>`.
   */
  async userComments(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserCommentEntry>> {
    const commented = await readCommentedDocuments(userId)
    if (commented.length === 0) return { items: [], next_cursor: null }
    const summaries = new Map(
      cachedDocuments().map((document) => [document.id, document]),
    )
    const entries: UserCommentEntry[] = []
    for (const { id, since } of commented) {
      const document = summaries.get(id)
      if (!document || document.deleted_at) continue
      entries.push({ document, commented_at: since })
    }
    const cursor = documentTimeCursorParts(before)
    const remaining = cursor
      ? entries.filter((entry) =>
          isAfterDocumentTimeCursor(entry.commented_at, entry.document.id, cursor),
        )
      : entries
    const size = Math.max(1, Math.floor(limit))
    const items = remaining.slice(0, size)
    const last = items.at(-1)
    return {
      items,
      next_cursor:
        remaining.length > items.length && last
          ? `${last.commented_at}|${last.document.id}`
          : null,
    }
  }

  /**
   * FR-IMAGE-068, FR-FILE-018, DR-0110: query `uploadedBlobs` through the
   * local WASM GraphQL engine merged with locally queued uploads on this
   * device using exact keyset cursor continuity.
   */
  async listUploadedBlobs(
    options: UploadedBlobsQueryOptions = {},
    ownerId: string | null = null,
  ): Promise<Page<UploadedBlobItem>> {
    if (!ownerId) {
      return { items: [], next_cursor: null }
    }
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 24)))
    const [corePage, queued] = await Promise.all([
      workspaceCoreUploadedBlobs({
        ownerId,
        q: options.q,
        kind: options.kind,
        before: options.before,
        limit,
      }).catch(
        (): Page<UploadedBlobItem> => ({ items: [], next_cursor: null }),
      ),
      listQueuedBlobUploads(ownerId).catch(() => []),
    ])
    const cursor = documentTimeCursorParts(options.before ?? null)
    const matchingQueued = filterMatchingQueuedBlobs(queued, options).filter(
      (item) => !cursor || isBeforeBlobCursor(item, cursor),
    )
    if (matchingQueued.length === 0) return corePage

    const byId = new Map<DocumentId, UploadedBlobItem>()
    for (const item of corePage.items) byId.set(item.id, item)
    for (const item of matchingQueued) byId.set(item.id, item)

    const merged = [...byId.values()].sort(compareBlobOrderDesc)
    const hasMore = merged.length > limit || corePage.next_cursor !== null
    const items = merged.slice(0, limit)
    const last = items.at(-1)
    return {
      items,
      next_cursor: hasMore && last ? `${last.created_at}|${last.id}` : null,
    }
  }

  async listUsers(): Promise<UserSummary[]> {
    try {
      return await workspaceCoreUsers()
    } catch {
      return []
    }
  }

  async listGroups(): Promise<GroupSummary[]> {
    try {
      return await workspaceCoreGroups()
    } catch {
      return []
    }
  }

  async themeCatalog(): Promise<ThemeCatalog> {
    try {
      return await workspaceCoreThemeCatalog()
    } catch {
      return { workspace_default_id: null, themes: [] }
    }
  }

  async myAppearance(): Promise<UserAppearance> {
    try {
      return await workspaceCoreMyAppearance()
    } catch {
      return {
        theme_selection: 'default',
        theme_installation_id: null,
        theme_options: {},
        custom_theme: null,
      }
    }
  }

  async updateMyAppearance(
    patch: UpdateAppearancePayload,
  ): Promise<UserAppearance> {
    queueAppearancePatch(patch)
    try {
      return await workspaceCoreUpdateMyAppearance(patch)
    } catch {
      return {
        theme_selection: patch.theme_selection ?? 'default',
        theme_installation_id: patch.theme_installation_id ?? null,
        theme_options: patch.theme_options ?? {},
        custom_theme: patch.custom_theme ?? null,
      }
    }
  }

  async pluginCatalog(): Promise<PluginCatalog> {
    try {
      return await workspaceCorePluginCatalog()
    } catch {
      return { plugins: [] }
    }
  }

  async documentAutomations(id: DocumentId): Promise<AutomationServerStatus[]> {
    try {
      return await workspaceCoreDocumentAutomations(id)
    } catch {
      return []
    }
  }

  async addBlobReference(
    blobId: DocumentId,
    documentId: DocumentId,
  ): Promise<void> {
    await queueBlobReference({
      blob: blobId,
      document: documentId,
      owner: this.deviceOwner?.() ?? null,
    })
    await workspaceCoreAddBlobReference(blobId, documentId).catch(
      () => undefined,
    )
  }
}

/**
 * Parse an RFC 3339 timestamp to UTC nanoseconds (preserving sub-millisecond
 * precision from Postgres/Rust `SecondsFormat::AutoSi` cursors) so keyset
 * comparisons match the server and WASM engines identically.
 */
function parseRfc3339Nanos(iso: string): bigint | null {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  const fracMatch = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i.exec(iso)
  const extraDigits = fracMatch?.[1] ? fracMatch[1].slice(3, 9).padEnd(6, '0') : '0'
  return BigInt(Math.trunc(ms)) * 1_000_000n + BigInt(extraDigits)
}

function isBeforeBlobCursor(
  item: { created_at: string; id: string },
  cursor: { at: string; id: string },
): boolean {
  const itemNanos = parseRfc3339Nanos(item.created_at)
  const cursorNanos = parseRfc3339Nanos(cursor.at)
  if (itemNanos !== null && cursorNanos !== null) {
    if (itemNanos !== cursorNanos) return itemNanos < cursorNanos
    return item.id < cursor.id
  }
  if (item.created_at !== cursor.at) return item.created_at < cursor.at
  return item.id < cursor.id
}

function compareBlobOrderDesc(
  left: { created_at: string; id: string },
  right: { created_at: string; id: string },
): number {
  const leftNanos = parseRfc3339Nanos(left.created_at) ?? 0n
  const rightNanos = parseRfc3339Nanos(right.created_at) ?? 0n
  if (rightNanos !== leftNanos) return rightNanos > leftNanos ? 1 : -1
  if (right.id === left.id) return 0
  return right.id > left.id ? 1 : -1
}

/**
 * Filter locally queued blob uploads (`BLOBS` store) using the same kind and
 * multi-token substring matching as `uploadedBlobs` (`FR-BLOB-051`,
 * `FR-BLOB-052`).
 */
export function filterMatchingQueuedBlobs(
  queued: readonly QueuedBlobUploadSummary[],
  options: Pick<UploadedBlobsQueryOptions, 'q' | 'kind'>,
): UploadedBlobItem[] {
  const kind = options.kind ?? 'all'
  const tokens: string[] = []
  const trimmed = (options.q ?? '').trim()
  if (trimmed !== '') {
    for (const part of trimmed.split(/\s+/)) {
      const lower = part.toLowerCase()
      if (lower !== '' && !tokens.includes(lower)) {
        tokens.push(lower)
        if (tokens.length >= 5) break
      }
    }
  }
  return queued
    .filter((entry) => {
      if (
        kind === 'image' &&
        !entry.media_type.toLowerCase().startsWith('image/')
      ) {
        return false
      }
      if (tokens.length === 0) return true
      const haystack = `${entry.name.toLowerCase()} ${entry.media_type.toLowerCase()}`
      return tokens.every((token) => haystack.includes(token))
    })
    .sort(compareBlobOrderDesc)
    .map((entry) => ({
      id: entry.id,
      name: entry.name === '' ? null : entry.name,
      media_type: entry.media_type,
      size: entry.size,
      sha256: '',
      created_at: entry.created_at,
      queued: true,
    }))
}
