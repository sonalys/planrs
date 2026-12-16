import {
  listCachedDocumentIds,
  onDeviceDataClear,
  onOfflineSearchIndexChange,
  readCachedBlob,
  readCachedState,
  readJson,
  readJsonArray,
  readOfflineDocumentIds,
  readWorkspaceCoreSnapshot,
  writeWorkspaceCoreSnapshot,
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
  CatalogTheme,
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

interface LocalDocumentSearchHit {
  document: LocalDocument
  snippet: string | null
  matchedInTitle: boolean
  matchedInContent: boolean
  score: number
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
let seedPromise: Promise<void> | null = null
let searchListenerInstalled = false
const lastIndexedPropertiesJson = new Map<string, string>()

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
  lastIndexedPropertiesJson.clear()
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
      void writeWorkspaceCoreSnapshot(snapshot).catch(() => undefined)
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

export async function seedWorkspaceCore(
  documents: DocumentSummary[],
  relations: AccessRelation[],
  force = false,
  explicitGroups?: readonly string[] | null,
): Promise<void> {
  const seenIds = new Set<string>(documents.map((document) => document.id))
  const cachedTrash = readJsonArray<DocumentSummary>('trashDocuments').filter(
    (document) => !seenIds.has(document.id),
  )
  const mergedDocuments =
    cachedTrash.length > 0 ? [...documents, ...cachedTrash] : documents

  const configuredOfflineSet = readOfflineDocumentIds()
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
  const groups = resolveCoreGroups(explicitGroups)
  const groupsJson = JSON.stringify(groups)
  const offlineSignature = offlineSet.toSorted().join(',')
  const documentFingerprint = mergedDocuments
    .map(
      (document) =>
        `${document.id}:${document.updated_at}:${document.deleted_at ?? ''}`,
    )
    .toSorted()
    .join(',')
  const signature = `${groupsJson}:${documentFingerprint}:${relations.map(relationKey).toSorted().join(',')}:${offlineSignature}`
  if (!force && signature === seededSignature) return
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
  const lookup = JSON.parse(
    core.execute(
      'query DocumentProperties($id: String!) { document(id: $id) { properties } }',
      JSON.stringify({ id: documentId }),
    ),
  ) as WorkspaceCoreResult<{ document: { properties: string } | null }>
  const rawExisting = lookup.data?.document?.properties
  if (!rawExisting) {
    lastIndexedPropertiesJson.set(documentId, propsJson)
    return
  }
  let existingProps: Record<string, unknown> = {}
  try {
    const decoded = JSON.parse(rawExisting) as unknown
    if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
      existingProps = decoded as Record<string, unknown>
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
  core.execute(
    `mutation UpdateDocumentProperties($id: String!, $propertiesJson: String!) {
      updateDocumentProperties(id: $id, propertiesJson: $propertiesJson) { id }
    }`,
    JSON.stringify({ id: documentId, propertiesJson: JSON.stringify(merged) }),
  )
}

export async function applyWorkspaceCoreUpdate(
  documentId: DocumentId,
  update: Uint8Array,
  fullState = false,
): Promise<void> {
  const core = await loadCore()
  const state = fullState
    ? update
    : await mergeDocumentStateForIndex(documentId, update)
  syncLivePropertiesToCore(core, documentId)
  core.indexDocumentState(documentId, state, true)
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
}

interface LocalGroupSummary {
  name: string
  builtin: boolean
}

interface LocalThemeCatalog {
  workspaceDefaultId: string | null
  themesJson: string
}

interface LocalUserAppearance {
  themeSelection: string
  themeInstallationId: string | null
  themeOptionsJson: string
  customThemeJson: string | null
}

interface LocalPluginCatalog {
  pluginsJson: string
}

interface LocalDocumentAutomationStatus {
  automation: string
  everyMinutes: number | null
  nextRunAt: string | null
  scheduleError: string | null
  anchorAt: string | null
  lastRunAt: string | null
  lastResultJson: string | null
  pluginTriggers: string[]
}

interface LocalActivityPerson {
  id: string
  username: string | null
}

interface LocalDocumentActivity {
  author: LocalActivityPerson | null
  authorAt: string | null
  lastEditor: LocalActivityPerson | null
  lastEditorAt: string | null
  deletedBy: LocalActivityPerson | null
  deletedAt: string | null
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

function parseLocalAutomationStatus(
  raw: LocalDocumentAutomationStatus,
): AutomationServerStatus {
  let lastResult: unknown = null
  if (raw.lastResultJson) {
    try {
      lastResult = JSON.parse(raw.lastResultJson)
    } catch {
      lastResult = null
    }
  }
  return {
    automation: raw.automation,
    every_minutes: raw.everyMinutes,
    next_run_at: raw.nextRunAt,
    schedule_error: raw.scheduleError,
    anchor_at: raw.anchorAt,
    last_run_at: raw.lastRunAt,
    last_result: lastResult,
    plugin_triggers: raw.pluginTriggers,
  }
}

function parseLocalActivityPerson(
  person: LocalActivityPerson | null,
): { id: UserId; username: string | null } | null {
  return person ? { id: userId(person.id), username: person.username } : null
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
  }
}

export async function workspaceCoreUsers(): Promise<UserSummary[]> {
  const result = await executeWorkspaceCore<{ users: LocalDirectoryUser[] }>(
    `query Users {
      users { id username groups firstName lastName avatarUrl }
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
  const result = await executeWorkspaceCore<{
    themeCatalog: LocalThemeCatalog
  }>(
    `query ThemeCatalog {
      themeCatalog { workspaceDefaultId themesJson }
    }`,
  )
  throwIfErrors(result)
  const raw = result.data?.themeCatalog
  if (!raw) return { workspace_default_id: null, themes: [] }
  let themes: CatalogTheme[] = []
  try {
    const parsed = JSON.parse(raw.themesJson)
    if (Array.isArray(parsed)) themes = parsed as CatalogTheme[]
  } catch {
    themes = []
  }
  return {
    workspace_default_id: raw.workspaceDefaultId,
    themes,
  }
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
  const result = await executeWorkspaceCore<{
    myAppearance: LocalUserAppearance
  }>(
    `query MyAppearance {
      myAppearance {
        themeSelection
        themeInstallationId
        themeOptionsJson
        customThemeJson
      }
    }`,
  )
  throwIfErrors(result)
  const raw = result.data?.myAppearance
  if (!raw) {
    return {
      theme_selection: 'default',
      theme_installation_id: null,
      theme_options: {},
      custom_theme: null,
    }
  }
  return parseLocalUserAppearance(raw)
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
  const result = await executeWorkspaceCore<{
    pluginCatalog: LocalPluginCatalog
  }>(`query PluginCatalog { pluginCatalog { pluginsJson } }`)
  throwIfErrors(result)
  const raw = result.data?.pluginCatalog
  if (!raw) return { plugins: [] }
  try {
    const parsed = JSON.parse(raw.pluginsJson)
    return { plugins: Array.isArray(parsed) ? parsed : [] }
  } catch {
    return { plugins: [] }
  }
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
  const result = await executeWorkspaceCore<{
    documentAutomations: LocalDocumentAutomationStatus[]
  }>(
    `query DocumentAutomations($id: String!) {
      documentAutomations(id: $id) {
        automation
        everyMinutes
        nextRunAt
        scheduleError
        anchorAt
        lastRunAt
        lastResultJson
        pluginTriggers
      }
    }`,
    { id },
  )
  throwIfErrors(result)
  return (result.data?.documentAutomations ?? []).map(
    parseLocalAutomationStatus,
  )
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
  const result = await executeWorkspaceCore<{
    documentActivity: LocalDocumentActivity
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
  if (result.errors && result.errors.length > 0) return null
  const raw = result.data?.documentActivity
  if (!raw) return null
  return {
    author: parseLocalActivityPerson(raw.author),
    author_at: raw.authorAt,
    last_editor: parseLocalActivityPerson(raw.lastEditor),
    last_editor_at: raw.lastEditorAt,
    deleted_by: parseLocalActivityPerson(raw.deletedBy),
    deleted_at: raw.deletedAt,
  }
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
  const result = await executeWorkspaceCore<{
    updateDocumentProperties: LocalDocument
  }>(
    `mutation UpdateDocumentProperties($id: String!, $propertiesJson: String!) {
      updateDocumentProperties(id: $id, propertiesJson: $propertiesJson) {
        ${LOCAL_DOCUMENT_FIELDS}
      }
    }`,
    { id, propertiesJson: JSON.stringify(properties) },
    true,
  )
  throwIfErrors(result)
  const doc = result.data?.updateDocumentProperties
  if (!doc) throw new Error('The workspace core returned no updated document.')
  lastIndexedPropertiesJson.delete(id)
  return fromLocalDocument(doc)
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
  const chunkInputs = Object.entries(chunks)
    .filter(([, text]) => text.length > 0)
    .map(([chunkKey, chunkText]) => ({ chunkKey, chunkText }))
  const result = await executeWorkspaceCore<{
    replaceDocumentSearchChunks: boolean
  }>(
    `mutation ReplaceDocumentSearchChunks(
      $documentId: String!
      $titleText: String!
      $chunks: [SearchChunkInput!]!
      $offlineAvailable: Boolean
    ) {
      replaceDocumentSearchChunks(
        documentId: $documentId
        titleText: $titleText
        chunks: $chunks
        offlineAvailable: $offlineAvailable
      )
    }`,
    {
      documentId: id,
      titleText: resolvedTitle,
      chunks: chunkInputs,
      offlineAvailable,
    },
    true,
  )
  throwIfErrors(result)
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
  const result = JSON.parse(
    core.execute(
      `mutation SyncOfflineAvailableDocuments($documentIds: [String!]!) {
        syncOfflineAvailableDocuments(documentIds: $documentIds)
      }`,
      JSON.stringify({ documentIds: available }),
    ),
  ) as WorkspaceCoreResult<{ syncOfflineAvailableDocuments: string[] }>
  throwIfErrors(result)
  const missing = result.data?.syncOfflineAvailableDocuments ?? []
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

function fromLocalSearchHit(hit: LocalDocumentSearchHit): DocumentSearchHit {
  return {
    document: fromLocalDocument(hit.document),
    snippet: hit.snippet ?? null,
    matched_in_title: hit.matchedInTitle,
    matched_in_content: hit.matchedInContent,
    score: hit.score,
  }
}

export async function workspaceCoreQueryDocuments(
  options: DocumentQueryOptions,
  offlineOnly = false,
): Promise<DocumentQueryPage> {
  const trimmedSearch = options.search?.trim() ?? ''
  const includeSnippets = trimmedSearch !== '' && !options.cursor
  if (includeSnippets) {
    const result = await executeWorkspaceCore<{
      queryDocuments: LocalDocumentPage
      searchDocuments: LocalDocumentSearchHit[]
    }>(
      `query QueryDocumentsWithSnippets(
        $folder: String
        $filterRulesJson: String
        $search: String
        $searchQuery: String!
        $includeSubfolders: Boolean
        $offlineOnly: Boolean
        $sortBy: String
        $sortDir: String
        $groupBy: String
        $cursor: String
        $limit: Int
        $snippetLimit: Int
      ) {
        queryDocuments(
          folder: $folder
          filterRulesJson: $filterRulesJson
          search: $search
          offlineOnly: $offlineOnly
          sortBy: $sortBy
          sortDir: $sortDir
          groupBy: $groupBy
          cursor: $cursor
          limit: $limit
        ) {
          items { ${LOCAL_DOCUMENT_FIELDS} }
          nextCursor
        }
        searchDocuments(
          query: $searchQuery
          folder: $folder
          includeSubfolders: $includeSubfolders
          offlineOnly: $offlineOnly
          limit: $snippetLimit
        ) {
          document { id }
          snippet
          matchedInTitle
          matchedInContent
          score
        }
      }`,
      {
        folder: options.folder ?? null,
        filterRulesJson: options.filter ? JSON.stringify(options.filter) : null,
        search: trimmedSearch,
        searchQuery: trimmedSearch,
        includeSubfolders: options.folder == null,
        offlineOnly,
        sortBy: options.sortBy ?? null,
        sortDir: options.sortDir ?? null,
        groupBy: options.groupBy ?? null,
        cursor: options.cursor ?? null,
        limit: options.limit ?? null,
        snippetLimit: Math.min(50, Math.max(1, options.limit ?? 50)),
      },
    )
    throwIfErrors(result)
    const page = result.data?.queryDocuments
    const snippets: Record<string, string> = {}
    for (const hit of result.data?.searchDocuments ?? []) {
      if (hit.snippet && hit.document?.id) {
        snippets[hit.document.id] = hit.snippet
      }
    }
    return {
      items: (page?.items ?? []).map(fromLocalDocument),
      next_cursor: page?.nextCursor ?? null,
      snippets,
    }
  }
  const result = await executeWorkspaceCore<{
    queryDocuments: LocalDocumentPage
  }>(
    `query QueryDocuments(
      $folder: String
      $filterRulesJson: String
      $search: String
      $offlineOnly: Boolean
      $sortBy: String
      $sortDir: String
      $groupBy: String
      $cursor: String
      $limit: Int
    ) {
      queryDocuments(
        folder: $folder
        filterRulesJson: $filterRulesJson
        search: $search
        offlineOnly: $offlineOnly
        sortBy: $sortBy
        sortDir: $sortDir
        groupBy: $groupBy
        cursor: $cursor
        limit: $limit
      ) {
        items { ${LOCAL_DOCUMENT_FIELDS} }
        nextCursor
      }
    }`,
    {
      folder: options.folder ?? null,
      filterRulesJson: options.filter ? JSON.stringify(options.filter) : null,
      search: trimmedSearch || null,
      offlineOnly,
      sortBy: options.sortBy ?? null,
      sortDir: options.sortDir ?? null,
      groupBy: options.groupBy ?? null,
      cursor: options.cursor ?? null,
      limit: options.limit ?? null,
    },
  )
  throwIfErrors(result)
  const page = result.data?.queryDocuments
  return {
    items: (page?.items ?? []).map(fromLocalDocument),
    next_cursor: page?.nextCursor ?? null,
  }
}

export async function workspaceCoreSearchDocuments(
  options: DocumentSearchOptions,
  offlineOnly = true,
): Promise<DocumentSearchHit[]> {
  const trimmed = options.query.trim()
  if (trimmed === '') return []
  const core = await loadCore()
  const result = JSON.parse(
    core.execute(
      `query SearchDocuments(
        $query: String!
        $folder: String
        $includeSubfolders: Boolean
        $offlineOnly: Boolean
        $limit: Int
      ) {
        searchDocuments(
          query: $query
          folder: $folder
          includeSubfolders: $includeSubfolders
          offlineOnly: $offlineOnly
          limit: $limit
        ) {
          document { ${LOCAL_DOCUMENT_FIELDS} }
          snippet
          matchedInTitle
          matchedInContent
          score
        }
      }`,
      JSON.stringify({
        query: trimmed,
        folder: options.folder ?? null,
        includeSubfolders: options.includeSubfolders ?? true,
        offlineOnly,
        limit: options.limit ?? 30,
      }),
    ),
  ) as WorkspaceCoreResult<{ searchDocuments: LocalDocumentSearchHit[] }>
  throwIfErrors(result)
  return (result.data?.searchDocuments ?? [])
    .filter((hit) => core.canRead(hit.document.id))
    .map(fromLocalSearchHit)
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
  const result = await executeWorkspaceCore<{
    setMyFavorites: LocalUserFavorite[]
  }>(
    `mutation SetMyFavorites($items: [UserFavoriteInput!]!) {
      setMyFavorites(items: $items) { targetType targetId position }
    }`,
    {
      items: items.map((item) => ({
        targetType: item.target_type,
        targetId: item.target_id,
      })),
    },
    true,
  )
  throwIfErrors(result)
  return (result.data?.setMyFavorites ?? []).map(fromLocalFavorite)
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
  const result = await executeWorkspaceCore<{
    setMyViewPreference: LocalUserViewPreference
  }>(
    `mutation SetMyViewPreference($input: UserViewPreferenceInput!) {
      setMyViewPreference(input: $input) {
        scopeKey
        viewMode
        sortBy
        sortDir
        groupBy
      }
    }`,
    {
      input: {
        scopeKey: input.scope_key,
        viewMode: input.view_mode,
        sortBy: input.sort_by,
        sortDir: input.sort_dir,
        groupBy: input.group_by,
      },
    },
    true,
  )
  throwIfErrors(result)
  const saved = result.data?.setMyViewPreference
  if (!saved) {
    throw new Error('The workspace core returned no view preference.')
  }
  return fromLocalViewPreference(saved)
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

interface LocalFolderPropertySchema {
  folderKey: string
  entriesJson: string
  version: string
  updatedAt: string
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

function fromLocalFolderPropertySchema(
  raw: LocalFolderPropertySchema,
): FolderPropertySchemaRecord {
  const parsedVersion = Number(raw.version)
  return {
    folder_key: raw.folderKey,
    entries: parseJsonArray<PropertySchemaEntry>(raw.entriesJson),
    version: Number.isFinite(parsedVersion) ? parsedVersion : 0,
    updated_at: raw.updatedAt,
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
  const result = await executeWorkspaceCore<{
    folderPropertySchemas: LocalFolderPropertySchema[]
  }>(
    `query FolderPropertySchemas {
      folderPropertySchemas {
        folderKey
        entriesJson
        version
        updatedAt
      }
    }`,
  )
  throwIfErrors(result)
  return (result.data?.folderPropertySchemas ?? []).map(
    fromLocalFolderPropertySchema,
  )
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
