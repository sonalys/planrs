import {
  isDocumentId,
  newDocumentId,
  tryUserId,
  type DocumentId,
  type FolderKey,
  type SubjectId,
  type UserId,
} from '@/lib/models/ids'
import type {
  AutomationServerStatus,
  PluginCatalog,
} from '@/lib/models/automations/automations'
import {
  DEFAULT_DOCUMENT_WIDTH,
  parseDocumentWidth,
  STRUCTURAL_PROPERTY_KEYS,
} from '@/lib/models/page/properties'
import type { ThemeCatalog, UserAppearance } from '@/lib/models/theme/schema'
import type {
  NotificationPage,
  NotificationReadCursor,
  UserNotification,
} from '@/lib/models/workspace/notifications'
import type {
  AccessGrant,
  AccessRelation,
  DocumentActivity,
  DocumentQueryOptions,
  DocumentQueryPage,
  DocumentSearchHit,
  DocumentSearchOptions,
  DocumentSnapshot,
  DocumentSnapshotSummary,
  DocumentSummary,
  FolderPropertySchemaRecord,
  GroupSummary,
  HistoryEvent,
  Page,
  PropertySchemaEntry,
  ResolvedFolderPropertySchema,
  UploadedBlobItem,
  UploadedBlobsQueryOptions,
  UserActivityEntry,
  UserCommentEntry,
  UserFavorite,
  UserFavoriteInput,
  UserMentionEntry,
  UserSummary,
  UserViewPreference,
} from '@/lib/models/types'
import { queueBlobReference } from './blobQueue'
import { MAX_ANCESTORS } from './documentAccess'
import {
  cacheDocumentInitial,
  cacheJson,
  cacheNotificationCursor,
  cacheServerNotifications,
  isUnsyncedDocument,
  jsonStorageKey,
  listQueuedBlobUploads,
  queueAppearancePatch,
  queueNotificationCursor,
  queueNotificationRead,
  readCachedNotificationCursor,
  readCachedServerNotifications,
  queueDocumentMutation,
  queueFavorites,
  queuePropertyPatch,
  queueTrashMutation,
  queueViewPreference,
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
  declarePage,
  initWasm,
  parseSnapshot,
  reconcilePropertiesWithSchema,
  resolveInheritedRelations,
  WasmCrdtDocument,
} from './wasm'
import { folderShareChain } from '@/lib/models/workspace/folders'
import {
  customEffectiveEntries,
  resolveFolderPropertySchema,
} from '@/lib/models/workspace/propertySchemas'
import {
  ensureOfflineSearchIndexHydrated,
  seedWorkspaceCore,
  workspaceCoreAddBlobReference,
  workspaceCoreDocument,
  workspaceCoreDocumentActivity,
  workspaceCoreDocumentAutomations,
  workspaceCoreDocuments,
  workspaceCoreFolderPropertySchema,
  workspaceCoreFolderPropertySchemas,
  workspaceCoreFolderRelations,
  workspaceCoreGroups,
  workspaceCoreMyAppearance,
  workspaceCoreMyFavorites,
  workspaceCoreMyViewPreferences,
  workspaceCorePluginCatalog,
  workspaceCoreQueryDocuments,
  workspaceCoreRelations,
  workspaceCoreSearchDocuments,
  workspaceCoreSetMyFavorites,
  workspaceCoreSetMyViewPreference,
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

export interface DocumentFilter {
  [key: string]: string | undefined
}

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

  createDocument(
    properties: Record<string, unknown>,
    id?: DocumentId,
  ): Promise<DocumentSummary>

  cloneDocument(
    sourceId: DocumentId,
    properties: Record<string, unknown>,
    id?: DocumentId,
  ): Promise<DocumentSummary>

  cloneDocuments(
    sourceIds: readonly DocumentId[],
    properties: Record<string, unknown>,
    ids?: readonly DocumentId[],
  ): Promise<Array<DocumentSummary | null>>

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
  documentWriters(id: DocumentId): Promise<UserId[]>
  documentEvents(
    id: DocumentId,
    before: string | null,
    limit: number,
  ): Promise<Page<HistoryEvent>>
  documentSnapshots(
    id: DocumentId,
    before: string | null,
    limit: number,
  ): Promise<Page<DocumentSnapshotSummary>>
  documentSnapshot(
    id: DocumentId,
    snapshotId: string,
  ): Promise<DocumentSnapshot | null>
  createDocumentSnapshot(id: DocumentId): Promise<DocumentSnapshotSummary>
  restoreDocumentSnapshot(
    id: DocumentId,
    snapshotId: string,
  ): Promise<DocumentSnapshotSummary>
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

  userMentions(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserMentionEntry>>

  userComments(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserCommentEntry>>

  userProfileDocument(userId: UserId): Promise<DocumentSummary | null>

  ensureUserProfileDocument(userId?: UserId): Promise<DocumentSummary>

  listUploadedBlobs(
    options?: UploadedBlobsQueryOptions,
    ownerId?: string | null,
  ): Promise<Page<UploadedBlobItem>>

  listUsers(): Promise<UserSummary[]>

  listGroups(): Promise<GroupSummary[]>

  themeCatalog(): Promise<ThemeCatalog>

  myAppearance(): Promise<UserAppearance>

  updateMyAppearance(patch: UpdateAppearancePayload): Promise<UserAppearance>

  pluginCatalog(): Promise<PluginCatalog>

  documentAutomations(id: DocumentId): Promise<AutomationServerStatus[]>

  addBlobReference(blobId: DocumentId, documentId: DocumentId): Promise<void>
  queryDocuments(options: DocumentQueryOptions): Promise<DocumentQueryPage>
  searchDocuments(options: DocumentSearchOptions): Promise<DocumentSearchHit[]>
  myFavorites(): Promise<UserFavorite[]>
  setMyFavorites(items: readonly UserFavoriteInput[]): Promise<UserFavorite[]>
  myViewPreferences(): Promise<UserViewPreference[]>
  setMyViewPreference(input: UserViewPreference): Promise<UserViewPreference>
  myNotifications(
    before?: string | null,
    limit?: number,
  ): Promise<NotificationPage>
  setMyNotificationReadCursor(
    cursor: NotificationReadCursor,
  ): Promise<NotificationReadCursor>
  markMyNotificationRead(id: string): Promise<UserNotification | null>
  folderPropertySchemas(): Promise<FolderPropertySchemaRecord[]>
  folderPropertySchema(folderKey: string): Promise<ResolvedFolderPropertySchema>
  setFolderPropertySchema(
    folderKey: string,
    entries: readonly PropertySchemaEntry[],
  ): Promise<ResolvedFolderPropertySchema>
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

export const TRASH_CACHE_KEY = 'trashDocuments'

const DOCUMENTS_STORAGE_KEY = jsonStorageKey('documents')
const SESSION_STORAGE_KEY = jsonStorageKey('session')
const OFFLINE_ACCESS_STORAGE_KEY = jsonStorageKey('offlineAccess')
const ACCESS_RELATIONS_STORAGE_KEY = jsonStorageKey('accessRelations')

let cachedDocsRaw: string | null = null
let cachedDocsValue: DocumentSummary[] | null = null
let cachedRelsSessionRaw: string | null = null
let cachedRelsOfflineAccessRaw: string | null = null
let cachedRelsAccessRaw: string | null = null
let cachedRelsValue: AccessRelation[] | null = null

function cachedDocuments(): DocumentSummary[] {
  try {
    const raw = localStorage.getItem(DOCUMENTS_STORAGE_KEY)
    if (raw === null) {
      cachedDocsRaw = null
      cachedDocsValue = null
      return []
    }
    if (raw === cachedDocsRaw && cachedDocsValue !== null) {
      return cachedDocsValue
    }
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      cachedDocsRaw = null
      cachedDocsValue = null
      return []
    }
    cachedDocsRaw = raw
    cachedDocsValue = parsed as DocumentSummary[]
    return cachedDocsValue
  } catch {
    return []
  }
}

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

export function encodeCreationContent(update: Uint8Array): string {
  return toBase64(update)
}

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

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_ENCODE_BYTES = new Uint8Array(64)
const BASE64_DECODE = new Uint8Array(128).fill(255)
for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
  const code = BASE64_ALPHABET.charCodeAt(index)
  BASE64_ENCODE_BYTES[index] = code
  BASE64_DECODE[code] = index
}
const ASCII_DECODER = new TextDecoder('ascii')

type NativeBase64Uint8Array = Uint8Array & { toBase64?: () => string }
type NativeBase64Constructor = Uint8ArrayConstructor & {
  fromBase64?: (input: string) => Uint8Array
}

export function toBase64(bytes: Uint8Array): string {
  const native = bytes as NativeBase64Uint8Array
  if (typeof native.toBase64 === 'function') {
    return native.toBase64()
  }
  const len = bytes.length
  if (len === 0) return ''
  const limit = len - (len % 3)
  const out = new Uint8Array((((len + 2) / 3) | 0) * 4)
  let outIndex = 0
  for (let i = 0; i < limit; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out[outIndex] = BASE64_ENCODE_BYTES[(n >>> 18) & 63]
    out[outIndex + 1] = BASE64_ENCODE_BYTES[(n >>> 12) & 63]
    out[outIndex + 2] = BASE64_ENCODE_BYTES[(n >>> 6) & 63]
    out[outIndex + 3] = BASE64_ENCODE_BYTES[n & 63]
    outIndex += 4
  }
  const rem = len - limit
  if (rem === 1) {
    const n = bytes[limit] << 16
    out[outIndex] = BASE64_ENCODE_BYTES[(n >>> 18) & 63]
    out[outIndex + 1] = BASE64_ENCODE_BYTES[(n >>> 12) & 63]
    out[outIndex + 2] = 61
    out[outIndex + 3] = 61
  } else if (rem === 2) {
    const n = (bytes[limit] << 16) | (bytes[limit + 1] << 8)
    out[outIndex] = BASE64_ENCODE_BYTES[(n >>> 18) & 63]
    out[outIndex + 1] = BASE64_ENCODE_BYTES[(n >>> 12) & 63]
    out[outIndex + 2] = BASE64_ENCODE_BYTES[(n >>> 6) & 63]
    out[outIndex + 3] = 61
  }
  return ASCII_DECODER.decode(out)
}

function fromBase64Slow(value: string, outLen: number): Uint8Array {
  const out = new Uint8Array(outLen)
  let outIndex = 0
  let buffer = 0
  let bits = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 61) break
    const sextet = code < 128 ? BASE64_DECODE[code] : 255
    if (sextet === 255) continue
    buffer = (buffer << 6) | sextet
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[outIndex] = (buffer >>> bits) & 0xff
      outIndex += 1
    }
  }
  return outIndex === outLen ? out : out.subarray(0, outIndex)
}

export function fromBase64(value: string): Uint8Array {
  const ctor = Uint8Array as NativeBase64Constructor
  if (typeof ctor.fromBase64 === 'function') {
    return ctor.fromBase64(value)
  }
  const len = value.length
  if (len === 0) return new Uint8Array(0)
  let padding = 0
  if (value.charCodeAt(len - 1) === 61) padding += 1
  if (len > 1 && value.charCodeAt(len - 2) === 61) padding += 1
  const outLen = ((len * 3) >>> 2) - padding
  if ((len & 3) !== 0) {
    return fromBase64Slow(value, outLen)
  }
  const out = new Uint8Array(outLen)
  const mainEnd = padding > 0 ? len - 4 : len
  let outIndex = 0
  for (let i = 0; i < mainEnd; i += 4) {
    const c0 = value.charCodeAt(i)
    const c1 = value.charCodeAt(i + 1)
    const c2 = value.charCodeAt(i + 2)
    const c3 = value.charCodeAt(i + 3)
    if ((c0 | c1 | c2 | c3) >= 128) return fromBase64Slow(value, outLen)
    const v0 = BASE64_DECODE[c0]
    const v1 = BASE64_DECODE[c1]
    const v2 = BASE64_DECODE[c2]
    const v3 = BASE64_DECODE[c3]
    if ((v0 | v1 | v2 | v3) >= 64) return fromBase64Slow(value, outLen)
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3
    out[outIndex] = (n >>> 16) & 0xff
    out[outIndex + 1] = (n >>> 8) & 0xff
    out[outIndex + 2] = n & 0xff
    outIndex += 3
  }
  if (padding > 0 && mainEnd >= 0) {
    const c0 = value.charCodeAt(mainEnd)
    const c1 = value.charCodeAt(mainEnd + 1)
    if ((c0 | c1) >= 128) return fromBase64Slow(value, outLen)
    const v0 = BASE64_DECODE[c0]
    const v1 = BASE64_DECODE[c1]
    if ((v0 | v1) >= 64) return fromBase64Slow(value, outLen)
    if (padding === 2) {
      out[outIndex] = ((v0 << 2) | (v1 >>> 4)) & 0xff
      outIndex += 1
    } else {
      const c2 = value.charCodeAt(mainEnd + 2)
      if (c2 >= 128) return fromBase64Slow(value, outLen)
      const v2 = BASE64_DECODE[c2]
      if (v2 >= 64) return fromBase64Slow(value, outLen)
      out[outIndex] = ((v0 << 2) | (v1 >>> 4)) & 0xff
      out[outIndex + 1] = (((v1 & 15) << 4) | (v2 >>> 2)) & 0xff
      outIndex += 2
    }
  }
  return outIndex === outLen ? out : out.subarray(0, outIndex)
}

function withContentProperties(
  id: string,
  properties: Record<string, unknown>,
  state: Uint8Array,
): Record<string, unknown> {
  try {
    const document = loadedCopy(state, id, properties.content_type)
    try {
      const merged = { ...properties }
      for (const [name, value] of Object.entries(
        parseSnapshot(document).properties,
      )) {
        if (!STRUCTURAL_PROPERTY_KEYS.has(name)) merged[name] = value
      }
      return merged
    } finally {
      if (typeof document.free === 'function') document.free()
    }
  } catch {
    return properties
  }
}

function offlineDocuments(source: DocumentSummary[]): DocumentSummary[] {
  const selected = readOfflineDocumentIds()
  if (selected === null) return source
  const keep = new Set<DocumentId>(selected)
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
  try {
    const sessionRaw = localStorage.getItem(SESSION_STORAGE_KEY)
    const offlineAccessRaw = localStorage.getItem(OFFLINE_ACCESS_STORAGE_KEY)
    const accessRaw = localStorage.getItem(ACCESS_RELATIONS_STORAGE_KEY)
    if (
      cachedRelsValue !== null &&
      sessionRaw === cachedRelsSessionRaw &&
      offlineAccessRaw === cachedRelsOfflineAccessRaw &&
      accessRaw === cachedRelsAccessRaw
    ) {
      return cachedRelsValue
    }
    const session = sessionRaw
      ? (JSON.parse(sessionRaw) as { user_id?: string } | null)
      : null
    const snapshot = offlineAccessRaw
      ? (JSON.parse(offlineAccessRaw) as {
          userId?: string
          relations?: AccessRelation[]
        } | null)
      : null
    let result: AccessRelation[]
    if (
      Array.isArray(snapshot?.relations) &&
      (session
        ? snapshot.userId === session.user_id || snapshot.userId === '*'
        : snapshot.userId === '*')
    ) {
      result = snapshot.relations
    } else if (session && accessRaw) {
      const parsed = JSON.parse(accessRaw) as unknown
      result = Array.isArray(parsed) ? (parsed as AccessRelation[]) : []
    } else {
      result = []
    }
    cachedRelsSessionRaw = sessionRaw
    cachedRelsOfflineAccessRaw = offlineAccessRaw
    cachedRelsAccessRaw = accessRaw
    cachedRelsValue = result
    return result
  } catch {
    return []
  }
}

function documentTimeCursorParts(
  cursor: string | null,
): { at: string; id: string } | null {
  if (cursor === null) return null
  const split = cursor.lastIndexOf('|')
  if (split < 0) return null
  return { at: cursor.slice(0, split), id: cursor.slice(split + 1) }
}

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
    try {
      await seedWorkspaceCore(allDocuments, cachedRelations())
      return await workspaceCoreDocuments(
        compactFilter(filter),
        before,
        limit,
        trashed,
      )
    } catch {
      const cached = offlineDocuments(allDocuments)
      const properties = compactFilter(filter)
      let documents: DocumentSummary[]
      if (trashed) {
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
      return document ?? documents.find((entry) => entry.id === id) ?? null
    } catch {
      return documents.find((document) => document.id === id) ?? null
    }
  }

  async createDocument(
    properties: Record<string, unknown>,
    id: DocumentId,
  ): Promise<DocumentSummary> {
    await initWasm()
    const contentType =
      typeof properties.content_type === 'string' ? properties.content_type : ''
    let storedProperties: Record<string, unknown> =
      contentType !== 'blob' &&
      contentType !== 'workspace-index' &&
      contentType !== 'access-index' &&
      !('width' in properties)
        ? { ...properties, width: DEFAULT_DOCUMENT_WIDTH }
        : properties
    let initialState: Uint8Array
    const crdt = new WasmCrdtDocument()
    try {
      const folderKey =
        typeof properties.folder === 'string' ? properties.folder.trim() : ''
      const isRootPage =
        properties.content_type === 'page' &&
        folderKey !== '' &&
        (properties.parent === undefined ||
          properties.parent === null ||
          properties.parent === '')
      if (isRootPage) {
        declarePage(crdt, id)
        const cachedSchemas = readJsonArray<FolderPropertySchemaRecord>(
          'folderPropertySchemas',
        )
        const resolved = resolveFolderPropertySchema(folderKey, cachedSchemas)
        const customEntries = customEffectiveEntries(resolved)
        if (customEntries.length > 0) {
          reconcilePropertiesWithSchema(
            crdt,
            id,
            folderKey,
            resolved.effective_version,
            customEntries,
            Date.now(),
          )
          storedProperties = withContentProperties(
            id,
            properties,
            crdt.encodeState(),
          )
        }
      }
      initialState = crdt.encodeState()
    } finally {
      if (typeof crdt.free === 'function') crdt.free()
    }
    await cacheDocumentInitial(id, initialState)
    return rememberLocalDocument({
      kind: 'create',
      id,
      properties: storedProperties,
      requested: properties,
    })
  }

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
        const empty = new WasmCrdtDocument()
        try {
          state = empty.encodeState()
        } finally {
          if (typeof empty.free === 'function') empty.free()
        }
      }
      if (operation.update && operation.update.length > 0) {
        const document = new WasmCrdtDocument()
        try {
          document.loadSnapshot(state)
          document.applyUpdate(operation.update)
          state = document.encodeState()
        } finally {
          if (typeof document.free === 'function') document.free()
        }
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

  async updateDocumentProperties(
    id: DocumentId,
    properties: Record<string, unknown>,
  ): Promise<DocumentSummary> {
    if ('width' in properties && parseDocumentWidth(properties.width) === null) {
      throw new Error(
        'Invalid document width; expected "thin", "wide", or "full"',
      )
    }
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
    } catch {}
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

  async deleteDocument(id: DocumentId): Promise<void> {
    setLocalTrashState(id, new Date().toISOString())
    queueTrashMutation(id, 'delete')
  }

  async restoreDocument(id: DocumentId): Promise<DocumentSummary> {
    let restored = setLocalTrashState(id, null)
    if (!restored) {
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
    } catch {}
    throw new OfflineUnavailableError(
      'Document activity is not cached offline.',
    )
  }

  async documentWriters(id: DocumentId): Promise<UserId[]> {
    const cached = readJson<unknown[] | null>(`documentWriters:${id}`, null)
    if (Array.isArray(cached)) {
      return cached
        .map((entry) => tryUserId(entry))
        .filter((entry): entry is UserId => entry !== null)
    }
    throw new OfflineUnavailableError(
      'Document editors are not cached offline.',
    )
  }

  async documentEvents(
    _id: DocumentId,
    _before: string | null,
    _limit: number,
  ): Promise<Page<HistoryEvent>> {
    throw new OfflineUnavailableError('Document history is not cached offline.')
  }

  async documentSnapshots(
    _id: DocumentId,
    _before: string | null,
    _limit: number,
  ): Promise<Page<DocumentSnapshotSummary>> {
    throw new OfflineUnavailableError(
      'Document snapshots require a network connection.',
    )
  }

  async documentSnapshot(
    _id: DocumentId,
    _snapshotId: string,
  ): Promise<DocumentSnapshot | null> {
    throw new OfflineUnavailableError(
      'Document snapshots require a network connection.',
    )
  }

  async createDocumentSnapshot(
    _id: DocumentId,
  ): Promise<DocumentSnapshotSummary> {
    throw new OfflineUnavailableError(
      'Taking a snapshot requires a network connection.',
    )
  }

  async restoreDocumentSnapshot(
    _id: DocumentId,
    _snapshotId: string,
  ): Promise<DocumentSnapshotSummary> {
    throw new OfflineUnavailableError(
      'Restoring a snapshot requires a network connection.',
    )
  }

  async relations(): Promise<AccessRelation[]> {
    const relations = cachedRelations()
    try {
      await seedWorkspaceCore(cachedDocuments(), relations)
      const local = await workspaceCoreRelations()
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
      return [...relations]
    }
  }

  async objectRelations(
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<AccessRelation[]> {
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
    } catch {}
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
    } catch {}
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
          isAfterDocumentTimeCursor(
            entry.mentioned_at,
            entry.document.id,
            cursor,
          ),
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
          isAfterDocumentTimeCursor(
            entry.commented_at,
            entry.document.id,
            cursor,
          ),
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

  async userProfileDocument(userId: UserId): Promise<DocumentSummary | null> {
    return readJson<DocumentSummary | null>(`profileDocument:${userId}`, null)
  }

  async ensureUserProfileDocument(userId?: UserId): Promise<DocumentSummary> {
    if (userId) {
      const cached = readJson<DocumentSummary | null>(
        `profileDocument:${userId}`,
        null,
      )
      if (cached) return cached
    }
    throw new OfflineUnavailableError(
      'Starting your profile page needs a connection.',
    )
  }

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

  async queryDocuments(
    options: DocumentQueryOptions,
  ): Promise<DocumentQueryPage> {
    await seedWorkspaceCore(cachedDocuments(), cachedRelations())
    const hasSearch = (options.search?.trim() ?? '') !== ''
    if (hasSearch) {
      await ensureOfflineSearchIndexHydrated()
    }
    return workspaceCoreQueryDocuments(options, hasSearch)
  }

  async searchDocuments(
    options: DocumentSearchOptions,
  ): Promise<DocumentSearchHit[]> {
    if (options.query.trim() === '') return []
    await seedWorkspaceCore(cachedDocuments(), cachedRelations())
    await ensureOfflineSearchIndexHydrated()
    return workspaceCoreSearchDocuments(options, true)
  }

  async myFavorites(): Promise<UserFavorite[]> {
    try {
      return await workspaceCoreMyFavorites()
    } catch {
      return []
    }
  }

  async setMyFavorites(
    items: readonly UserFavoriteInput[],
  ): Promise<UserFavorite[]> {
    queueFavorites(items)
    try {
      return await workspaceCoreSetMyFavorites(items)
    } catch {
      return items.map((item, position) => ({
        target_type: item.target_type,
        target_id: item.target_id,
        position,
      }))
    }
  }

  async myViewPreferences(): Promise<UserViewPreference[]> {
    try {
      return await workspaceCoreMyViewPreferences()
    } catch {
      return []
    }
  }

  async setMyViewPreference(
    input: UserViewPreference,
  ): Promise<UserViewPreference> {
    queueViewPreference(input)
    try {
      return await workspaceCoreSetMyViewPreference(input)
    } catch {
      return { ...input }
    }
  }

  async myNotifications(): Promise<NotificationPage> {
    return {
      items: readCachedServerNotifications(),
      next_cursor: null,
      read_cursor: readCachedNotificationCursor(),
    }
  }

  async setMyNotificationReadCursor(
    cursor: NotificationReadCursor,
  ): Promise<NotificationReadCursor> {
    const entry = queueNotificationCursor(cursor)
    return cacheNotificationCursor(entry.cursor) ?? entry.cursor
  }

  async markMyNotificationRead(id: string): Promise<UserNotification | null> {
    const trimmed = id.trim()
    if (!trimmed) return null
    queueNotificationRead(trimmed)
    const cached = readCachedServerNotifications()
    const nowIso = new Date().toISOString()
    let updated: UserNotification | null = null
    const next = cached.map((item) => {
      if (item.id !== trimmed) return item
      updated = item.read_at ? item : { ...item, read_at: nowIso }
      return updated
    })
    if (updated) {
      cacheServerNotifications(next)
    }
    return updated
  }

  async folderPropertySchemas(): Promise<FolderPropertySchemaRecord[]> {
    try {
      return await workspaceCoreFolderPropertySchemas()
    } catch {
      return readJsonArray<FolderPropertySchemaRecord>('folderPropertySchemas')
    }
  }

  async folderPropertySchema(
    folderKey: string,
  ): Promise<ResolvedFolderPropertySchema> {
    try {
      return await workspaceCoreFolderPropertySchema(folderKey)
    } catch {
      const cached = readJsonArray<FolderPropertySchemaRecord>(
        'folderPropertySchemas',
      )
      return resolveFolderPropertySchema(folderKey, cached)
    }
  }

  async setFolderPropertySchema(
    _folderKey: string,
    _entries: readonly PropertySchemaEntry[],
  ): Promise<ResolvedFolderPropertySchema> {
    throw new OfflineUnavailableError(
      'Directory property schemas can only be updated while online.',
    )
  }
}

function parseRfc3339Nanos(iso: string): bigint | null {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  const fracMatch = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/i.exec(iso)
  const extraDigits = fracMatch?.[1]
    ? fracMatch[1].slice(3, 9).padEnd(6, '0')
    : '0'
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
