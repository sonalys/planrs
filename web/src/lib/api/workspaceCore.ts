import {
  jsonStorageKey,
  listCachedDocumentIds,
  onDeviceDataClear,
  onOfflineSearchIndexChange,
  persistWorkspaceCoreDelta,
  readCachedBlob,
  readCachedState,
  readJson,
  readJsonArray,
  readOfflineDocumentIds,
  readWorkspaceCoreRecords,
  unsyncedDocumentIds,
} from './offline'
import {
  accessObjectId,
  documentId,
  subjectId,
  tryDocumentId,
  tryUserId,
  userId,
} from '@/lib/models/ids'
import type { DocumentId, FolderKey, SubjectId, UserId } from '@/lib/models/ids'
import type {
  AutomationServerStatus,
  PluginCatalog,
} from '@/lib/models/automations/automations'
import type {
  ThemeCatalog,
  ThemeManifest,
  ThemeOptionValues,
  ThemeSelection,
  UserAppearance,
} from '@/lib/models/theme/schema'
import type {
  AccessGrant,
  AccessRelation,
  BlobKindFilter,
  DocumentActivity,
  DocumentGroupBy,
  DocumentQueryOptions,
  DocumentQueryPage,
  DocumentSearchHit,
  DocumentSearchOptions,
  DocumentSortBy,
  DocumentSummary,
  EffectivePropertySchemaEntry,
  FolderPropertySchemaRecord,
  GroupSummary,
  Page,
  PropertySchemaEntry,
  ResolvedFolderPropertySchema,
  SortDirection,
  UploadedBlobItem,
  UploadedBlobRecord,
  UserActivityEntry,
  UserFavorite,
  UserFavoriteInput,
  UserFavoriteTargetType,
  UserSummary,
  UserViewPreference,
  ViewMode,
} from '@/lib/models/types'
import { STRUCTURAL_PROPERTY_KEYS } from '@/lib/models/page/properties'
import { MEMBER_GROUP, sortGroups } from '@/lib/models/workspace/users'
import { sameValue } from '@/lib/utils/equality'
import type { UpdateAppearancePayload } from './themes'
import {
  mergeDocumentStateForIndex,
  readLiveDocumentPropertiesJson,
  readLiveDocumentSearchPayload,
} from './offlineDocumentStore'
import { WorkspaceCore, initWasm } from './wasm'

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

interface LocalUploadedBlob {
  id: string
  name: string | null
  mediaType: string
  size: number
  sha256: string
  createdAt: string
}

interface LocalUploadedBlobPage {
  items: LocalUploadedBlob[]
  nextCursor: string | null
}

export interface LocalUploadedBlobMeta {
  id: DocumentId
  ownerId: string | null
  width?: number
  height?: number
}

let corePromise: Promise<WorkspaceCore> | null = null
let persistTimer: ReturnType<typeof setTimeout> | null = null
let seededSignature = ''
let lastSeedDocsRef: DocumentSummary[] | null = null
let lastSeedRelsRef: AccessRelation[] | null = null
let lastSeedTrashRaw = ''
let lastSeedGroupsJson = ''
let lastSeedOfflineSig = ''
let seedPromise: Promise<void> | null = null
let searchListenerInstalled = false
const lastIndexedPropertiesJson = new Map<string, string>()
const TRASH_STORAGE_KEY = jsonStorageKey('trashDocuments')
const SESSION_STORAGE_KEY = jsonStorageKey('session')
const OFFLINE_ACCESS_STORAGE_KEY = jsonStorageKey('offlineAccess')
const OFFLINE_DOCUMENTS_STORAGE_KEY = jsonStorageKey('offlineDocuments')
const OFFLINE_RECENT_STORAGE_KEY = jsonStorageKey('offlineRecent')
const OFFLINE_POLICIES_STORAGE_KEY = jsonStorageKey('offlinePolicies')
let cachedGroupsSessionRaw: string | null = null
let cachedGroupsOfflineAccessRaw: string | null = null
let cachedGroupsJson = ''
let cachedGroupsValue: string[] | null = null
let hasCachedGroups = false
let cachedOfflineDocsRaw: string | null = null
let cachedOfflineRecentRaw: string | null = null
let cachedOfflinePoliciesRaw: string | null = null
let cachedConfiguredOfflineSet: DocumentId[] | null = null
let hasCachedOfflineSet = false
const UTF8_DECODER = new TextDecoder()

const BLOB_ROW_KEYS = new Set([
  'blob_size',
  'blob_mime',
  'blob_sha256',
  'blob_name',
])

function resetWorkspaceCore(): void {
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = null
  corePromise = null
  seededSignature = ''
  lastSeedDocsRef = null
  lastSeedRelsRef = null
  lastSeedTrashRaw = ''
  lastSeedGroupsJson = ''
  lastSeedOfflineSig = ''
  cachedGroupsSessionRaw = null
  cachedGroupsOfflineAccessRaw = null
  cachedGroupsJson = ''
  cachedGroupsValue = null
  hasCachedGroups = false
  cachedOfflineDocsRaw = null
  cachedOfflineRecentRaw = null
  cachedOfflinePoliciesRaw = null
  cachedConfiguredOfflineSet = null
  hasCachedOfflineSet = false
  lastIndexedPropertiesJson.clear()
}

function unpackDirtySearchChanges(packed: Uint8Array): {
  upserts: Array<{ id: string; bytes: Uint8Array }>
  deletes: string[]
} {
  if (packed.byteLength < 8) return { upserts: [], deletes: [] }
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
  let offset = 0
  const upsertCount = view.getUint32(offset, true)
  offset += 4
  const upserts: Array<{ id: string; bytes: Uint8Array }> = []
  for (let i = 0; i < upsertCount; i += 1) {
    const idLen = view.getUint32(offset, true)
    offset += 4
    const id = UTF8_DECODER.decode(packed.subarray(offset, offset + idLen))
    offset += idLen
    const bytesLen = view.getUint32(offset, true)
    offset += 4
    const bytes = packed.slice(offset, offset + bytesLen)
    offset += bytesLen
    upserts.push({ id, bytes })
  }
  const deleteCount = view.getUint32(offset, true)
  offset += 4
  const deletes: string[] = []
  for (let i = 0; i < deleteCount; i += 1) {
    const idLen = view.getUint32(offset, true)
    offset += 4
    const id = UTF8_DECODER.decode(packed.subarray(offset, offset + idLen))
    offset += idLen
    deletes.push(id)
  }
  return { upserts, deletes }
}

async function loadCore(): Promise<WorkspaceCore> {
  if (!searchListenerInstalled) {
    searchListenerInstalled = true
    onOfflineSearchIndexChange({
      onUpsertChunks: (id, title, chunks) => {
        if (!corePromise) return
        void workspaceCoreReplaceDocumentSearchChunks(
          id,
          title,
          chunks,
          true,
        ).catch(() => undefined)
      },
      onDelete: (id) => {
        if (!corePromise) return
        void workspaceCoreDeleteDocumentSearchIndex(id).catch(() => undefined)
      },
    })
  }
  if (!corePromise) {
    onDeviceDataClear(resetWorkspaceCore)
    corePromise = (async () => {
      await initWasm()
      const core = new WorkspaceCore()
      const records = await readWorkspaceCoreRecords()
      if (records.core && records.core.length > 0 && core.restore(records.core)) {
        for (const entry of records.searchDocs) {
          core.restoreSearchDoc(entry.id, entry.bytes)
        }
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
    const coreBytes = core.takeCoreDirty() ? core.snapshotCore() : null
    const packedSearch = core.takeDirtySearchChangesPacked()
    const { upserts, deletes } = unpackDirtySearchChanges(packedSearch)
    if (coreBytes !== null || upserts.length > 0 || deletes.length > 0) {
      void persistWorkspaceCoreDelta(coreBytes, upserts, deletes).catch(
        () => undefined,
      )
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
  } catch {}
  return {
    id: documentId(document.id),
    created_at: document.createdAt,
    updated_at: document.updatedAt,
    deleted_at: document.deletedAt,
    deleted_by: document.deletedBy ? tryUserId(document.deletedBy) : null,
    properties,
  }
}

function fnv1aUpdate(hash: number, str: string): number {
  let h = hash
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h
}

function hashDocumentsUnordered(documents: readonly DocumentSummary[]): string {
  let xorA = 0
  let sumA = 0
  let xorB = 0
  let sumB = 0
  for (let i = 0; i < documents.length; i += 1) {
    const doc = documents[i]
    let h1 = 0x811c9dc5
    h1 = fnv1aUpdate(h1, doc.id)
    h1 = Math.imul(h1 ^ 0x3a, 0x01000193)
    h1 = fnv1aUpdate(h1, doc.updated_at)
    h1 = Math.imul(h1 ^ 0x3a, 0x01000193)
    if (doc.deleted_at) h1 = fnv1aUpdate(h1, doc.deleted_at)
    const h2 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b)
    xorA ^= h1
    sumA = (sumA + (h1 >>> 0)) >>> 0
    xorB ^= h2
    sumB = (sumB + (h2 >>> 0)) >>> 0
  }
  return `${documents.length}:${xorA >>> 0}:${sumA}:${xorB >>> 0}:${sumB}`
}

function hashRelationsUnordered(relations: readonly AccessRelation[]): string {
  let xorA = 0
  let sumA = 0
  let xorB = 0
  let sumB = 0
  for (let i = 0; i < relations.length; i += 1) {
    const rel = relations[i]
    let h1 = 0x811c9dc5
    h1 = fnv1aUpdate(h1, rel.subject_id)
    h1 = Math.imul(h1 ^ 0x7c, 0x01000193)
    h1 = fnv1aUpdate(h1, rel.object_type)
    h1 = Math.imul(h1 ^ 0x7c, 0x01000193)
    h1 = fnv1aUpdate(h1, rel.object_id)
    h1 = Math.imul(h1 ^ 0x7c, 0x01000193)
    h1 = fnv1aUpdate(h1, rel.relation)
    const h2 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b)
    xorA ^= h1
    sumA = (sumA + (h1 >>> 0)) >>> 0
    xorB ^= h2
    sumB = (sumB + (h2 >>> 0)) >>> 0
  }
  return `${relations.length}:${xorA >>> 0}:${sumA}:${xorB >>> 0}:${sumB}`
}

function resolveCoreGroupsJson(
  explicitGroups?: readonly string[] | null,
): string {
  if (explicitGroups !== undefined) {
    return JSON.stringify(
      explicitGroups === null ? null : sortGroups(explicitGroups),
    )
  }
  let sessionRaw: string | null = null
  let offlineAccessRaw: string | null = null
  try {
    if (typeof localStorage !== 'undefined') {
      sessionRaw = localStorage.getItem(SESSION_STORAGE_KEY)
      offlineAccessRaw = localStorage.getItem(OFFLINE_ACCESS_STORAGE_KEY)
    }
  } catch {}
  if (
    hasCachedGroups &&
    sessionRaw === cachedGroupsSessionRaw &&
    offlineAccessRaw === cachedGroupsOfflineAccessRaw
  ) {
    return cachedGroupsJson
  }
  let resolved: string[] | null = null
  const session = readJson<{ user_id?: string; groups?: string[] } | null>(
    'session',
    null,
  )
  if (session) {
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
      resolved = sortGroups(offlineAccess.groups)
    } else {
      resolved =
        Array.isArray(session.groups) && session.groups.length > 0
          ? sortGroups(session.groups)
          : [MEMBER_GROUP]
    }
  }
  cachedGroupsSessionRaw = sessionRaw
  cachedGroupsOfflineAccessRaw = offlineAccessRaw
  cachedGroupsValue = resolved
  cachedGroupsJson = JSON.stringify(cachedGroupsValue)
  hasCachedGroups = true
  return cachedGroupsJson
}

function readConfiguredOfflineSetCached(): DocumentId[] | null {
  let docsRaw: string | null = null
  let recentRaw: string | null = null
  let policiesRaw: string | null = null
  try {
    if (typeof localStorage !== 'undefined') {
      docsRaw = localStorage.getItem(OFFLINE_DOCUMENTS_STORAGE_KEY)
      recentRaw = localStorage.getItem(OFFLINE_RECENT_STORAGE_KEY)
      policiesRaw = localStorage.getItem(OFFLINE_POLICIES_STORAGE_KEY)
    }
  } catch {}
  if (
    hasCachedOfflineSet &&
    docsRaw === cachedOfflineDocsRaw &&
    recentRaw === cachedOfflineRecentRaw &&
    policiesRaw === cachedOfflinePoliciesRaw
  ) {
    return cachedConfiguredOfflineSet
  }
  const configured = readOfflineDocumentIds()
  cachedOfflineDocsRaw = docsRaw
  cachedOfflineRecentRaw = recentRaw
  cachedOfflinePoliciesRaw = policiesRaw
  cachedConfiguredOfflineSet = configured
  hasCachedOfflineSet = true
  return configured
}

export async function seedWorkspaceCore(
  documents: DocumentSummary[],
  relations: AccessRelation[],
  force = false,
  explicitGroups?: readonly string[] | null,
): Promise<void> {
  let trashRaw = ''
  try {
    if (typeof localStorage !== 'undefined') {
      trashRaw = localStorage.getItem(TRASH_STORAGE_KEY) ?? ''
    }
  } catch {}
  const configuredOfflineSet = readConfiguredOfflineSetCached()
  const storedOfflineSet =
    configuredOfflineSet === null
      ? null
      : [...new Set([...configuredOfflineSet, ...unsyncedDocumentIds()])]
  const offlineSet =
    storedOfflineSet === null
      ? []
      : storedOfflineSet.length > 0
        ? storedOfflineSet
        : ['00000000-0000-0000-0000-000000000000']
  const groupsJson = resolveCoreGroupsJson(explicitGroups)
  const offlineSignature =
    offlineSet.length <= 1
      ? (offlineSet[0] ?? '')
      : offlineSet.toSorted().join(',')
  if (
    !force &&
    seededSignature !== '' &&
    documents === lastSeedDocsRef &&
    relations === lastSeedRelsRef &&
    trashRaw === lastSeedTrashRaw &&
    groupsJson === lastSeedGroupsJson &&
    offlineSignature === lastSeedOfflineSig
  ) {
    return
  }

  let mergedDocuments = documents
  if (trashRaw !== '' && trashRaw !== '[]') {
    const seenIds = new Set<string>(documents.map((document) => document.id))
    const cachedTrash = readJsonArray<DocumentSummary>('trashDocuments').filter(
      (document) => !seenIds.has(document.id),
    )
    if (cachedTrash.length > 0) {
      mergedDocuments = [...documents, ...cachedTrash]
    }
  }

  const signature = `${groupsJson}:${hashDocumentsUnordered(mergedDocuments)}:${hashRelationsUnordered(relations)}:${offlineSignature}`
  if (!force && signature === seededSignature) {
    lastSeedDocsRef = documents
    lastSeedRelsRef = relations
    lastSeedTrashRaw = trashRaw
    lastSeedGroupsJson = groupsJson
    lastSeedOfflineSig = offlineSignature
    return
  }
  if (seedPromise) await seedPromise
  if (!force && signature === seededSignature) return

  seedPromise = (async () => {
    const core = await loadCore()
    core.importWorkspace(
      JSON.stringify(mergedDocuments),
      JSON.stringify(relations),
      groupsJson,
      JSON.stringify(offlineSet),
    )
    seededSignature = signature
    lastSeedDocsRef = documents
    lastSeedRelsRef = relations
    lastSeedTrashRaw = trashRaw
    lastSeedGroupsJson = groupsJson
    lastSeedOfflineSig = offlineSignature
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
  persist = false,
): Promise<WorkspaceCoreResult<T>> {
  const core = await loadCore()
  const result = JSON.parse(
    core.execute(query, JSON.stringify(variables)),
  ) as WorkspaceCoreResult<T>
  if (persist) schedulePersist(core)
  return result
}

function syncLivePropertiesToCore(
  core: WorkspaceCore,
  documentId: DocumentId,
): void {
  const propsJson = readLiveDocumentPropertiesJson(documentId)
  if (propsJson === null) return
  if (lastIndexedPropertiesJson.get(documentId) === propsJson) return
  let parsed: unknown
  try {
    parsed = JSON.parse(propsJson)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  const rawDoc = core.documentFast(documentId)
  if (!rawDoc) {
    lastIndexedPropertiesJson.set(documentId, propsJson)
    return
  }
  let existingProps: Record<string, unknown> = {}
  try {
    const doc = JSON.parse(rawDoc) as { properties?: unknown }
    if (
      doc.properties &&
      typeof doc.properties === 'object' &&
      !Array.isArray(doc.properties)
    ) {
      existingProps = doc.properties as Record<string, unknown>
    }
  } catch {}
  const isBlob = existingProps.content_type === 'blob'
  const merged: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(existingProps)) {
    if (STRUCTURAL_PROPERTY_KEYS.has(key) || (isBlob && BLOB_ROW_KEYS.has(key))) {
      merged[key] = value
    }
  }
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!STRUCTURAL_PROPERTY_KEYS.has(key)) {
      merged[key] = value
    }
  }
  lastIndexedPropertiesJson.set(documentId, propsJson)
  if (sameValue(existingProps, merged)) return
  core.updateDocumentPropertiesFast(documentId, JSON.stringify(merged))
}

export async function applyWorkspaceCoreUpdate(
  documentId: DocumentId,
  update: Uint8Array,
  fullState = false,
  resetProperties = false,
): Promise<void> {
  const core = await loadCore()
  const state = fullState
    ? update
    : await mergeDocumentStateForIndex(documentId, update)
  if (resetProperties && typeof core.resetDocumentState === 'function') {
    lastIndexedPropertiesJson.delete(documentId)
    core.resetDocumentState(documentId, state, true)
  } else {
    syncLivePropertiesToCore(core, documentId)
    core.indexDocumentState(documentId, state, true)
  }
  schedulePersist(core)
}

export async function applyWorkspaceCoreLiveUpdate(
  documentId: DocumentId,
  fallbackEncode?: () => Uint8Array,
): Promise<void> {
  const live = readLiveDocumentSearchPayload(documentId)
  if (live) {
    const core = await loadCore()
    syncLivePropertiesToCore(core, documentId)
    let title = live.title
    if (title === '') {
      const rawDoc = core.documentFast(documentId)
      if (rawDoc) {
        try {
          const parsed = JSON.parse(rawDoc) as {
            properties?: Record<string, unknown>
          }
          if (typeof parsed.properties?.title === 'string') {
            title = parsed.properties.title
          }
        } catch {}
      }
    }
    core.replaceDocumentSearchChunksFast(
      documentId,
      title,
      live.chunksJson,
      true,
    )
    schedulePersist(core)
    return
  }
  const state =
    fallbackEncode?.() ?? (await readCachedState(documentId).catch(() => null))
  if (!state) return
  await applyWorkspaceCoreUpdate(documentId, state, true)
}

export async function workspaceCoreDocuments(
  filter: Record<string, string>,
  before: DocumentId | null,
  limit: number,
  trashed = false,
): Promise<Page<DocumentSummary>> {
  const core = await loadCore()
  const filterJson =
    Object.keys(filter).length === 0 ? '{}' : JSON.stringify(filter)
  return JSON.parse(
    core.documentsFast(filterJson, before ?? undefined, limit, trashed),
  ) as Page<DocumentSummary>
}

export async function workspaceCoreDocument(
  id: DocumentId,
): Promise<DocumentSummary | null> {
  const core = await loadCore()
  const raw = core.documentFast(id)
  return raw ? (JSON.parse(raw) as DocumentSummary) : null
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
  const result = await executeWorkspaceCore<{
    folderRelations: LocalRelation[]
  }>(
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

function fromLocalUploadedBlob(blob: LocalUploadedBlob): UploadedBlobItem {
  return {
    id: documentId(blob.id),
    name: blob.name && blob.name !== '' ? blob.name : null,
    media_type: blob.mediaType || 'application/octet-stream',
    size: Number.isFinite(blob.size) ? blob.size : 0,
    sha256: blob.sha256 ?? '',
    created_at: blob.createdAt,
    queued: false,
  }
}

function toUploadedBlobInput(record: UploadedBlobRecord) {
  return {
    id: record.id,
    ownerId: record.owner,
    name: record.name && record.name !== '' ? record.name : null,
    mediaType: record.media_type || 'application/octet-stream',
    size: Number.isFinite(record.size)
      ? Math.max(0, Math.trunc(record.size))
      : 0,
    sha256: record.sha256 ?? '',
    createdAt: record.created_at,
    width:
      typeof record.width === 'number' && Number.isInteger(record.width)
        ? record.width
        : null,
    height:
      typeof record.height === 'number' && Number.isInteger(record.height)
        ? record.height
        : null,
  }
}

export async function workspaceCoreUploadedBlobs(options: {
  ownerId?: string | null
  q?: string
  kind?: BlobKindFilter
  before?: string | null
  limit?: number
}): Promise<Page<UploadedBlobItem>> {
  const result = await executeWorkspaceCore<{
    uploadedBlobs: LocalUploadedBlobPage
  }>(
    `query UploadedBlobs(
      $q: String
      $kind: String
      $before: String
      $limit: Int
      $ownerId: String
    ) {
      uploadedBlobs(
        q: $q
        kind: $kind
        before: $before
        limit: $limit
        ownerId: $ownerId
      ) {
        items {
          id
          name
          mediaType
          size
          sha256
          createdAt
        }
        nextCursor
      }
    }`,
    {
      q: options.q?.trim() || null,
      kind: options.kind && options.kind !== 'all' ? options.kind : null,
      before: options.before ?? null,
      limit: options.limit ?? 24,
      ownerId: options.ownerId ?? null,
    },
  )
  throwIfErrors(result)
  const page = result.data?.uploadedBlobs
  if (!page)
    throw new Error('The workspace core returned no uploaded blobs page.')
  return {
    items: page.items.map(fromLocalUploadedBlob),
    next_cursor: page.nextCursor,
  }
}

export async function workspaceCoreUploadedBlobMeta(
  id: DocumentId,
): Promise<LocalUploadedBlobMeta | null> {
  try {
    const result = await executeWorkspaceCore<{
      uploadedBlobMeta: {
        id: string
        ownerId: string | null
        width: number | null
        height: number | null
      } | null
    }>(
      `query UploadedBlobMeta($id: String!) {
        uploadedBlobMeta(id: $id) {
          id
          ownerId
          width
          height
        }
      }`,
      { id },
    )
    if (result.errors && result.errors.length > 0) return null
    const meta = result.data?.uploadedBlobMeta
    if (!meta) return null
    const parsedId = tryDocumentId(meta.id)
    if (!parsedId) return null
    return {
      id: parsedId,
      ownerId: meta.ownerId,
      ...(typeof meta.width === 'number' ? { width: meta.width } : {}),
      ...(typeof meta.height === 'number' ? { height: meta.height } : {}),
    }
  } catch {
    return null
  }
}

export async function workspaceCoreUpsertUploadedBlobs(
  blobs: readonly UploadedBlobRecord[],
): Promise<void> {
  if (blobs.length === 0) return
  try {
    await executeWorkspaceCore<{ upsertUploadedBlobs: boolean }>(
      `mutation UpsertUploadedBlobs($blobs: [UploadedBlobInput!]!) {
        upsertUploadedBlobs(blobs: $blobs)
      }`,
      { blobs: blobs.map(toUploadedBlobInput) },
      true,
    )
  } catch {}
}

export async function workspaceCoreReconcileUploadedBlobs(
  ownerId: string | null,
  kind: BlobKindFilter,
  blobs: readonly UploadedBlobRecord[],
  hasMore: boolean,
): Promise<void> {
  try {
    await executeWorkspaceCore<{ reconcileUploadedBlobs: boolean }>(
      `mutation ReconcileUploadedBlobs(
        $ownerId: String
        $kind: String
        $blobs: [UploadedBlobInput!]!
        $hasMore: Boolean!
      ) {
        reconcileUploadedBlobs(
          ownerId: $ownerId
          kind: $kind
          blobs: $blobs
          hasMore: $hasMore
        )
      }`,
      {
        ownerId,
        kind,
        blobs: blobs.map(toUploadedBlobInput),
        hasMore,
      },
      true,
    )
  } catch {}
}

export async function readOwnedCachedBlob(
  blob: DocumentId,
  owner: string | null,
): Promise<Blob | null> {
  if (!owner) return null
  const meta = await workspaceCoreUploadedBlobMeta(blob)
  if (!meta || meta.ownerId !== owner) return null
  const cached = await readCachedBlob(blob, owner)
  if (!cached) return null
  return new Blob([cached.bytes], { type: cached.media_type })
}

interface LocalDirectoryUser {
  id: string
  username: string
  groups: string[]
  firstName: string | null
  lastName: string | null
  avatarUrl: string | null
  deletedAt?: string | null
}

interface LocalGroupSummary {
  name: string
  builtin: boolean
}

interface LocalUserAppearance {
  themeSelection: string
  themeInstallationId: string | null
  themeOptionsJson: string
  customThemeJson: string | null
}

interface LocalUserActivityPage {
  items: Array<{
    document: LocalDocument
    lastActivityAt: string
    activityCount: number
  }>
  nextCursor: string | null
}

const LOCAL_DOCUMENT_FIELDS = `
  id
  createdAt
  updatedAt
  deletedAt
  deletedBy
  properties
`

function parseLocalUserAppearance(raw: LocalUserAppearance): UserAppearance {
  let options: Record<string, ThemeOptionValues> = {}
  try {
    const parsed = JSON.parse(raw.themeOptionsJson)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      options = parsed as Record<string, ThemeOptionValues>
    }
  } catch {
    options = {}
  }
  let customTheme: ThemeManifest | null = null
  if (raw.customThemeJson) {
    try {
      const parsed = JSON.parse(raw.customThemeJson)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        customTheme = parsed as ThemeManifest
      }
    } catch {
      customTheme = null
    }
  }
  const selection: ThemeSelection =
    raw.themeSelection === 'installed' || raw.themeSelection === 'custom'
      ? raw.themeSelection
      : 'default'
  return {
    theme_selection: selection,
    theme_installation_id: raw.themeInstallationId,
    theme_options: options,
    custom_theme: customTheme,
  }
}

function toCoreDocumentJson(
  document: DocumentSummary,
): Record<string, unknown> {
  const properties = document.properties ?? {}
  const readString = (key: string): string | null =>
    typeof properties[key] === 'string' ? (properties[key] as string) : null
  return {
    id: document.id,
    created_at: document.created_at,
    updated_at: document.updated_at,
    deleted_at: document.deleted_at,
    deleted_by: document.deleted_by ?? null,
    properties: JSON.stringify(properties),
    title: readString('title'),
    content_type: readString('content_type'),
    folder: readString('folder'),
    parent: readString('parent'),
    width: readString('width'),
  }
}

export async function workspaceCoreUsers(): Promise<UserSummary[]> {
  const result = await executeWorkspaceCore<{ users: LocalDirectoryUser[] }>(
    `query Users {
      users(includeDeleted: true) { id username groups firstName lastName avatarUrl deletedAt }
    }`,
  )
  throwIfErrors(result)
  return (result.data?.users ?? []).map((entry) => ({
    id: userId(entry.id),
    username: entry.username,
    groups: entry.groups,
    first_name: entry.firstName,
    last_name: entry.lastName,
    avatar_url: entry.avatarUrl,
    ...(entry.deletedAt ? { deleted_at: entry.deletedAt } : {}),
  }))
}

export async function workspaceCoreReplaceUsers(
  users: readonly UserSummary[],
): Promise<void> {
  const result = await executeWorkspaceCore<{ replaceUsers: boolean }>(
    `mutation ReplaceUsers($users: [DirectoryUserInput!]!) {
      replaceUsers(users: $users)
    }`,
    {
      users: users.map((entry) => ({
        id: entry.id,
        username: entry.username,
        groups: entry.groups,
        firstName: entry.first_name ?? null,
        lastName: entry.last_name ?? null,
        avatarUrl: entry.avatar_url ?? null,
        deletedAt: entry.deleted_at ?? null,
      })),
    },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCoreGroups(): Promise<GroupSummary[]> {
  const result = await executeWorkspaceCore<{ groups: LocalGroupSummary[] }>(
    `query Groups { groups { name builtin } }`,
  )
  throwIfErrors(result)
  return (result.data?.groups ?? []).map((entry) => ({
    name: entry.name,
    builtin: entry.builtin,
  }))
}

export async function workspaceCoreReplaceGroups(
  groups: readonly GroupSummary[],
): Promise<void> {
  const result = await executeWorkspaceCore<{ replaceGroups: boolean }>(
    `mutation ReplaceGroups($groups: [GroupSummaryInput!]!) {
      replaceGroups(groups: $groups)
    }`,
    {
      groups: groups.map((entry) => ({
        name: entry.name,
        builtin: entry.builtin,
      })),
    },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCoreThemeCatalog(): Promise<ThemeCatalog> {
  const core = await loadCore()
  return JSON.parse(core.themeCatalogFast()) as ThemeCatalog
}

export async function workspaceCoreSetThemeCatalog(
  catalog: ThemeCatalog,
): Promise<void> {
  const result = await executeWorkspaceCore<{ setThemeCatalog: boolean }>(
    `mutation SetThemeCatalog($workspaceDefaultId: String, $themesJson: String!) {
      setThemeCatalog(
        workspaceDefaultId: $workspaceDefaultId
        themesJson: $themesJson
      )
    }`,
    {
      workspaceDefaultId: catalog.workspace_default_id,
      themesJson: JSON.stringify(catalog.themes),
    },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCoreMyAppearance(): Promise<UserAppearance> {
  const core = await loadCore()
  return JSON.parse(core.myAppearanceFast()) as UserAppearance
}

export async function workspaceCoreSetMyAppearance(
  appearance: UserAppearance,
): Promise<void> {
  const result = await executeWorkspaceCore<{ setMyAppearance: boolean }>(
    `mutation SetMyAppearance(
      $themeSelection: String!
      $themeInstallationId: String
      $themeOptionsJson: String!
      $customThemeJson: String
    ) {
      setMyAppearance(
        themeSelection: $themeSelection
        themeInstallationId: $themeInstallationId
        themeOptionsJson: $themeOptionsJson
        customThemeJson: $customThemeJson
      )
    }`,
    {
      themeSelection: appearance.theme_selection,
      themeInstallationId: appearance.theme_installation_id,
      themeOptionsJson: JSON.stringify(appearance.theme_options ?? {}),
      customThemeJson:
        appearance.custom_theme !== null
          ? JSON.stringify(appearance.custom_theme)
          : null,
    },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCoreUpdateMyAppearance(
  patch: UpdateAppearancePayload,
): Promise<UserAppearance> {
  const result = await executeWorkspaceCore<{
    updateMyAppearance: LocalUserAppearance
  }>(
    `mutation UpdateMyAppearance($patchJson: String!) {
      updateMyAppearance(patchJson: $patchJson) {
        themeSelection
        themeInstallationId
        themeOptionsJson
        customThemeJson
      }
    }`,
    { patchJson: JSON.stringify(patch) },
    true,
  )
  throwIfErrors(result)
  const raw = result.data?.updateMyAppearance
  if (!raw) throw new Error('The workspace core returned no appearance.')
  return parseLocalUserAppearance(raw)
}

export async function workspaceCorePluginCatalog(): Promise<PluginCatalog> {
  const core = await loadCore()
  return JSON.parse(core.pluginCatalogFast()) as PluginCatalog
}

export async function workspaceCoreSetPluginCatalog(
  catalog: PluginCatalog,
): Promise<void> {
  const result = await executeWorkspaceCore<{ setPluginCatalog: boolean }>(
    `mutation SetPluginCatalog($pluginsJson: String!) {
      setPluginCatalog(pluginsJson: $pluginsJson)
    }`,
    { pluginsJson: JSON.stringify(catalog.plugins) },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCoreDocumentAutomations(
  id: DocumentId,
): Promise<AutomationServerStatus[]> {
  const core = await loadCore()
  return JSON.parse(
    core.documentAutomationsFast(id),
  ) as AutomationServerStatus[]
}

export async function workspaceCoreSetDocumentAutomations(
  id: DocumentId,
  statuses: readonly AutomationServerStatus[],
): Promise<void> {
  const payload = statuses.map((status) => ({
    automation: status.automation,
    every_minutes: status.every_minutes,
    next_run_at: status.next_run_at,
    schedule_error: status.schedule_error ?? null,
    anchor_at: status.anchor_at ?? null,
    last_run_at: status.last_run_at,
    last_result_json:
      status.last_result !== undefined && status.last_result !== null
        ? JSON.stringify(status.last_result)
        : null,
    plugin_triggers: status.plugin_triggers ?? [],
  }))
  const result = await executeWorkspaceCore<{
    setDocumentAutomations: boolean
  }>(
    `mutation SetDocumentAutomations($id: String!, $statusesJson: String!) {
      setDocumentAutomations(id: $id, statusesJson: $statusesJson)
    }`,
    { id, statusesJson: JSON.stringify(payload) },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCoreDocumentActivity(
  id: DocumentId,
): Promise<DocumentActivity | null> {
  const core = await loadCore()
  const raw = core.documentActivityFast(id)
  return raw ? (JSON.parse(raw) as DocumentActivity) : null
}

export async function workspaceCoreSetDocumentActivity(
  id: DocumentId,
  activity: DocumentActivity,
): Promise<void> {
  const payload = {
    author: activity.author
      ? { id: activity.author.id, username: activity.author.username }
      : null,
    author_at: activity.author_at,
    last_editor: activity.last_editor
      ? { id: activity.last_editor.id, username: activity.last_editor.username }
      : null,
    last_editor_at: activity.last_editor_at,
    deleted_by: activity.deleted_by
      ? { id: activity.deleted_by.id, username: activity.deleted_by.username }
      : null,
    deleted_at: activity.deleted_at,
  }
  const result = await executeWorkspaceCore<{ setDocumentActivity: boolean }>(
    `mutation SetDocumentActivity($id: String!, $activityJson: String!) {
      setDocumentActivity(id: $id, activityJson: $activityJson)
    }`,
    { id, activityJson: JSON.stringify(payload) },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCoreUserActivity(
  targetUserId: UserId,
  before: string | null,
  limit: number,
): Promise<Page<UserActivityEntry> | null> {
  const result = await executeWorkspaceCore<{
    userActivity: LocalUserActivityPage
  }>(
    `query UserActivity($userId: String!, $before: String, $limit: Int) {
      userActivity(userId: $userId, before: $before, limit: $limit) {
        items {
          document { ${LOCAL_DOCUMENT_FIELDS} }
          lastActivityAt
          activityCount
        }
        nextCursor
      }
    }`,
    { userId: targetUserId, before, limit },
  )
  if (result.errors && result.errors.length > 0) return null
  const page = result.data?.userActivity
  if (!page) return null
  return {
    items: page.items.map((entry) => ({
      document: fromLocalDocument(entry.document),
      last_activity_at: entry.lastActivityAt,
      activity_count: entry.activityCount,
    })),
    next_cursor: page.nextCursor,
  }
}

export async function workspaceCoreSetUserActivityPage(
  targetUserId: UserId,
  before: string | null,
  page: Page<UserActivityEntry>,
): Promise<void> {
  const payload = {
    items: page.items.map((entry) => ({
      document: toCoreDocumentJson(entry.document),
      last_activity_at: entry.last_activity_at,
      activity_count: entry.activity_count,
    })),
    next_cursor: page.next_cursor,
  }
  const result = await executeWorkspaceCore<{ setUserActivityPage: boolean }>(
    `mutation SetUserActivityPage(
      $userId: String!
      $before: String
      $pageJson: String!
    ) {
      setUserActivityPage(
        userId: $userId
        before: $before
        pageJson: $pageJson
      )
    }`,
    { userId: targetUserId, before, pageJson: JSON.stringify(payload) },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCoreUserDocuments(
  targetUserId: UserId,
  before: string | null,
  limit: number,
): Promise<Page<DocumentSummary> | null> {
  const result = await executeWorkspaceCore<{
    userDocuments: LocalDocumentPage
  }>(
    `query UserDocuments($userId: String!, $before: String, $limit: Int) {
      userDocuments(userId: $userId, before: $before, limit: $limit) {
        items { ${LOCAL_DOCUMENT_FIELDS} }
        nextCursor
      }
    }`,
    { userId: targetUserId, before, limit },
  )
  if (result.errors && result.errors.length > 0) return null
  const page = result.data?.userDocuments
  if (!page) return null
  return {
    items: page.items.map(fromLocalDocument),
    next_cursor: page.nextCursor,
  }
}

export async function workspaceCoreSetUserDocumentsPage(
  targetUserId: UserId,
  before: string | null,
  page: Page<DocumentSummary>,
): Promise<void> {
  const payload = {
    items: page.items.map(toCoreDocumentJson),
    next_cursor: page.next_cursor,
  }
  const result = await executeWorkspaceCore<{ setUserDocumentsPage: boolean }>(
    `mutation SetUserDocumentsPage(
      $userId: String!
      $before: String
      $pageJson: String!
    ) {
      setUserDocumentsPage(
        userId: $userId
        before: $before
        pageJson: $pageJson
      )
    }`,
    { userId: targetUserId, before, pageJson: JSON.stringify(payload) },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCoreUpdateDocumentProperties(
  id: DocumentId,
  properties: Record<string, unknown>,
): Promise<DocumentSummary> {
  const core = await loadCore()
  const updated = JSON.parse(
    core.updateDocumentPropertiesFast(id, JSON.stringify(properties)),
  ) as DocumentSummary
  schedulePersist(core)
  lastIndexedPropertiesJson.delete(id)
  return updated
}

export async function workspaceCoreAddBlobReference(
  blobId: DocumentId,
  targetDocumentId: DocumentId,
): Promise<void> {
  const result = await executeWorkspaceCore<{ addBlobReference: boolean }>(
    `mutation AddBlobReference($blobId: String!, $documentId: String!) {
      addBlobReference(blobId: $blobId, documentId: $documentId)
    }`,
    { blobId, documentId: targetDocumentId },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCorePruneCaches(options: {
  keepDocumentIds?: Iterable<string>
  deletedUserIds?: Iterable<string>
}): Promise<void> {
  const result = await executeWorkspaceCore<{ pruneCaches: boolean }>(
    `mutation PruneCaches(
      $keepDocumentIds: [String!]
      $deletedUserIds: [String!]
    ) {
      pruneCaches(
        keepDocumentIds: $keepDocumentIds
        deletedUserIds: $deletedUserIds
      )
    }`,
    {
      keepDocumentIds: options.keepDocumentIds
        ? [...options.keepDocumentIds]
        : null,
      deletedUserIds: options.deletedUserIds
        ? [...options.deletedUserIds]
        : null,
    },
    true,
  )
  throwIfErrors(result)
}

interface LocalUserFavorite {
  targetType: string
  targetId: string
  position: number
}

interface LocalUserViewPreference {
  scopeKey: string
  viewMode: string
  sortBy: string
  sortDir: string
  groupBy: string
}

function fromLocalFavorite(entry: LocalUserFavorite): UserFavorite {
  return {
    target_type: entry.targetType as UserFavoriteTargetType,
    target_id: entry.targetId,
    position: entry.position,
  }
}

function fromLocalViewPreference(
  entry: LocalUserViewPreference,
): UserViewPreference {
  return {
    scope_key: entry.scopeKey,
    view_mode: entry.viewMode as ViewMode,
    sort_by: entry.sortBy as DocumentSortBy,
    sort_dir: entry.sortDir as SortDirection,
    group_by: entry.groupBy as DocumentGroupBy,
  }
}

async function workspaceCoreReplaceDocumentSearchChunks(
  id: string,
  titleText: string,
  chunks: Readonly<Record<string, string>>,
  offlineAvailable = true,
): Promise<void> {
  let resolvedTitle = titleText
  if (resolvedTitle === '') {
    const parsedId = tryDocumentId(id)
    if (parsedId) {
      const existing = await workspaceCoreDocument(parsedId).catch(() => null)
      if (typeof existing?.properties?.title === 'string') {
        resolvedTitle = existing.properties.title
      }
    }
  }
  const core = await loadCore()
  core.replaceDocumentSearchChunksFast(
    id,
    resolvedTitle,
    JSON.stringify(chunks),
    offlineAvailable,
  )
  schedulePersist(core)
}

async function workspaceCoreDeleteDocumentSearchIndex(
  id: string,
): Promise<void> {
  const result = await executeWorkspaceCore<{
    deleteDocumentSearchIndex: boolean
  }>(
    `mutation DeleteDocumentSearchIndex($documentId: String!) {
      deleteDocumentSearchIndex(documentId: $documentId)
    }`,
    { documentId: id },
    true,
  )
  throwIfErrors(result)
}

export async function ensureOfflineSearchIndexHydrated(): Promise<void> {
  const core = await loadCore()
  const cachedIds = await listCachedDocumentIds()
  const available = [...new Set([...cachedIds, ...unsyncedDocumentIds()])]
  const missing = JSON.parse(
    core.syncOfflineAvailableDocumentsFast(JSON.stringify(available)),
  ) as string[]
  if (missing.length === 0) return
  let indexedAny = false
  for (const id of missing) {
    const state = await readCachedState(id).catch(() => null)
    if (!state) continue
    try {
      core.indexDocumentState(id, state, true)
      indexedAny = true
    } catch {}
  }
  if (indexedAny) schedulePersist(core)
}

export async function workspaceCoreQueryDocuments(
  options: DocumentQueryOptions,
  offlineOnly = false,
): Promise<DocumentQueryPage> {
  const core = await loadCore()
  const trimmedSearch = options.search?.trim() ?? ''
  const includeSnippets = trimmedSearch !== '' && !options.cursor
  const snippetLimit = includeSnippets
    ? Math.min(50, Math.max(1, options.limit ?? 50))
    : undefined
  return JSON.parse(
    core.queryDocumentsFast(
      options.folder ?? undefined,
      options.filter ? JSON.stringify(options.filter) : undefined,
      trimmedSearch || undefined,
      offlineOnly,
      options.sortBy ?? undefined,
      options.sortDir ?? undefined,
      options.groupBy ?? undefined,
      options.cursor ?? undefined,
      options.limit ?? undefined,
      includeSnippets,
      options.folder == null,
      snippetLimit,
    ),
  ) as DocumentQueryPage
}

export async function workspaceCoreSearchDocuments(
  options: DocumentSearchOptions,
  offlineOnly = true,
): Promise<DocumentSearchHit[]> {
  const trimmed = options.query.trim()
  if (trimmed === '') return []
  const core = await loadCore()
  return JSON.parse(
    core.searchDocumentsFast(
      trimmed,
      options.folder ?? undefined,
      options.includeSubfolders ?? true,
      offlineOnly,
      options.limit ?? 30,
    ),
  ) as DocumentSearchHit[]
}

export async function workspaceCoreMyFavorites(): Promise<UserFavorite[]> {
  const result = await executeWorkspaceCore<{
    myFavorites: LocalUserFavorite[]
  }>(`query MyFavorites { myFavorites { targetType targetId position } }`)
  throwIfErrors(result)
  return (result.data?.myFavorites ?? []).map(fromLocalFavorite)
}

export async function workspaceCoreSetMyFavorites(
  items: readonly UserFavoriteInput[],
): Promise<UserFavorite[]> {
  const core = await loadCore()
  const saved = JSON.parse(
    core.setMyFavoritesFast(
      JSON.stringify(
        items.map((item) => ({
          targetType: item.target_type,
          targetId: item.target_id,
        })),
      ),
    ),
  ) as UserFavorite[]
  schedulePersist(core)
  return saved
}

export async function workspaceCoreMyViewPreferences(): Promise<
  UserViewPreference[]
> {
  const result = await executeWorkspaceCore<{
    myViewPreferences: LocalUserViewPreference[]
  }>(
    `query MyViewPreferences {
      myViewPreferences { scopeKey viewMode sortBy sortDir groupBy }
    }`,
  )
  throwIfErrors(result)
  return (result.data?.myViewPreferences ?? []).map(fromLocalViewPreference)
}

export async function workspaceCoreSetMyViewPreference(
  input: UserViewPreference,
): Promise<UserViewPreference> {
  const core = await loadCore()
  const saved = JSON.parse(
    core.setMyViewPreferenceFast(
      input.scope_key,
      input.view_mode,
      input.sort_by,
      input.sort_dir,
      input.group_by,
    ),
  ) as UserViewPreference
  schedulePersist(core)
  return saved
}

export async function workspaceCoreReplaceMyViewPreferences(
  items: readonly UserViewPreference[],
): Promise<void> {
  const result = await executeWorkspaceCore<{
    replaceMyViewPreferences: boolean
  }>(
    `mutation ReplaceMyViewPreferences($items: [UserViewPreferenceInput!]!) {
      replaceMyViewPreferences(items: $items)
    }`,
    {
      items: items.map((item) => ({
        scopeKey: item.scope_key,
        viewMode: item.view_mode,
        sortBy: item.sort_by,
        sortDir: item.sort_dir,
        groupBy: item.group_by,
      })),
    },
    true,
  )
  throwIfErrors(result)
}

interface LocalResolvedFolderPropertySchema {
  folderKey: string
  version: string
  effectiveVersion: string
  ownEntriesJson: string
  inheritedEntriesJson: string
  effectiveEntriesJson: string
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function fromLocalResolvedFolderPropertySchema(
  raw: LocalResolvedFolderPropertySchema,
): ResolvedFolderPropertySchema {
  const ownVersion = Number(raw.version)
  const effectiveVersion = Number(raw.effectiveVersion)
  return {
    folder_key: raw.folderKey,
    own_version: Number.isFinite(ownVersion) ? ownVersion : 0,
    effective_version: Number.isFinite(effectiveVersion) ? effectiveVersion : 0,
    own: parseJsonArray<PropertySchemaEntry>(raw.ownEntriesJson),
    inherited: parseJsonArray<EffectivePropertySchemaEntry>(
      raw.inheritedEntriesJson,
    ),
    effective: parseJsonArray<EffectivePropertySchemaEntry>(
      raw.effectiveEntriesJson,
    ),
  }
}

export async function workspaceCoreFolderPropertySchemas(): Promise<
  FolderPropertySchemaRecord[]
> {
  const core = await loadCore()
  return JSON.parse(
    core.folderPropertySchemasFast(),
  ) as FolderPropertySchemaRecord[]
}

export async function workspaceCoreFolderPropertySchema(
  folderKey: string,
): Promise<ResolvedFolderPropertySchema> {
  const result = await executeWorkspaceCore<{
    folderPropertySchema: LocalResolvedFolderPropertySchema
  }>(
    `query FolderPropertySchema($folderKey: String!) {
      folderPropertySchema(folderKey: $folderKey) {
        folderKey
        version
        effectiveVersion
        ownEntriesJson
        inheritedEntriesJson
        effectiveEntriesJson
      }
    }`,
    { folderKey },
  )
  throwIfErrors(result)
  const resolved = result.data?.folderPropertySchema
  if (!resolved) {
    throw new Error('The workspace core returned no folder property schema.')
  }
  return fromLocalResolvedFolderPropertySchema(resolved)
}

export async function workspaceCoreReplaceFolderPropertySchemas(
  schemas: readonly FolderPropertySchemaRecord[],
): Promise<void> {
  const result = await executeWorkspaceCore<{
    replaceFolderPropertySchemas: boolean
  }>(
    `mutation ReplaceFolderPropertySchemas($schemas: [FolderPropertySchemaInput!]!) {
      replaceFolderPropertySchemas(schemas: $schemas)
    }`,
    {
      schemas: schemas.map((schema) => ({
        folderKey: schema.folder_key,
        entriesJson: JSON.stringify(schema.entries),
        version: String(schema.version),
        updatedAt: schema.updated_at,
      })),
    },
    true,
  )
  throwIfErrors(result)
}

export async function workspaceCoreUpsertFolderPropertySchema(
  schema: FolderPropertySchemaRecord,
): Promise<void> {
  const result = await executeWorkspaceCore<{
    upsertFolderPropertySchema: boolean
  }>(
    `mutation UpsertFolderPropertySchema($schema: FolderPropertySchemaInput!) {
      upsertFolderPropertySchema(schema: $schema)
    }`,
    {
      schema: {
        folderKey: schema.folder_key,
        entriesJson: JSON.stringify(schema.entries),
        version: String(schema.version),
        updatedAt: schema.updated_at,
      },
    },
    true,
  )
  throwIfErrors(result)
}
