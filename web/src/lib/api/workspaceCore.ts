import {
  onDeviceDataClear,
  readCachedBlob,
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
import type {
  DocumentId,
  FolderKey,
  SubjectId,
  UserId,
} from '@/lib/models/ids'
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
  DocumentSummary,
  GroupSummary,
  Page,
  UploadedBlobItem,
  UploadedBlobRecord,
  UserActivityEntry,
  UserSummary,
} from '@/lib/models/types'
import { MEMBER_GROUP, sortGroups } from '@/lib/models/workspace/users'
import type { UpdateAppearancePayload } from './themes'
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
  // Include cached trashed documents not already present in `documents` so
  // `WorkspaceCore` answers `documents(trashed: true)` with full pagination
  // parity (`FR-REL-050`, DR-0111).
  const seenIds = new Set<string>(documents.map((document) => document.id))
  const cachedTrash = readJsonArray<DocumentSummary>('trashDocuments').filter(
    (document) => !seenIds.has(document.id),
  )
  const mergedDocuments =
    cachedTrash.length > 0 ? [...documents, ...cachedTrash] : documents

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
    size: Number.isFinite(record.size) ? Math.max(0, Math.trunc(record.size)) : 0,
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

/**
 * Execute `uploadedBlobs` against the local WASM GraphQL workspace core
 * (`FR-BLOB-050`–`052`, `FR-IMAGE-068`, `FR-FILE-018`, DR-0110).
 */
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
  if (!page) throw new Error('The workspace core returned no uploaded blobs page.')
  return {
    items: page.items.map(fromLocalUploadedBlob),
    next_cursor: page.nextCursor,
  }
}

/**
 * Look up owner and cached dimensions for a locally mirrored upload in
 * `WorkspaceCore` (`FR-IMAGE-069`, `FR-FILE-019`, DR-0110).
 */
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

/**
 * Mirror one or more uploaded blob metadata records into the local WASM
 * GraphQL catalog (`FR-IMAGE-068`, DR-0110). Best-effort: never rejects.
 */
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
  } catch {
    // Best-effort offline metadata mirror.
  }
}

/**
 * Reconcile an authoritative unfiltered first page from server GraphQL
 * `uploadedBlobs` into the local WASM catalog, pruning blobs purged on the
 * server (`FR-BLOB-054`, `FR-IMAGE-068`, DR-0110).
 */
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
  } catch {
    // Best-effort offline catalog reconciliation.
  }
}

/**
 * FR-IMAGE-069, FR-FILE-019, DR-0110: read locally cached bytes for `blob`
 * strictly when `WorkspaceCore` confirms `owner` uploaded it. Non-owned blobs
 * cached from other members' pages always return null so reader access stays
 * server-revalidated (`DR-0042`).
 */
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

function toCoreDocumentJson(document: DocumentSummary): Record<string, unknown> {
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
  const result = await executeWorkspaceCore<{ themeCatalog: LocalThemeCatalog }>(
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
  }>(
    `query PluginCatalog { pluginCatalog { pluginsJson } }`,
  )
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
