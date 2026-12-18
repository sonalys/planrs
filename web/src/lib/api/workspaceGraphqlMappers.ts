import {
  accessObjectId,
  documentId,
  subjectId,
  tryUserId,
  userId,
  type DocumentId,
  type FolderKey,
  type SubjectId,
  type UserId,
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
import {
  type NotificationPage,
  type NotificationReadCursor,
  parseReadCursor,
  parseServerNotification,
  type UserNotification,
} from '@/lib/models/workspace/notifications'
import type {
  AccessGrant,
  AccessRelation,
  DocumentActivity,
  DocumentGroupBy,
  DocumentQueryOptions,
  DocumentQueryPage,
  DocumentSearchHit,
  DocumentSearchOptions,
  DocumentSnapshot,
  DocumentSnapshotSummary,
  DocumentSortBy,
  DocumentSummary,
  EffectivePropertySchemaEntry,
  FolderPropertySchemaRecord,
  GroupSummary,
  HistoryEvent,
  Page,
  PropertySchemaEntry,
  ResolvedFolderPropertySchema,
  SortDirection,
  UploadedBlobItem,
  UploadedBlobsQueryOptions,
  UserActivityEntry,
  UserCommentEntry,
  UserFavorite,
  UserFavoriteInput,
  UserFavoriteTargetType,
  UserMentionEntry,
  UserSummary,
  UserViewPreference,
  ViewMode,
} from '@/lib/models/types'
import { ApiError } from './client'
import { graphqlRequest } from './graphql'
import { cacheJson, readJsonArray } from './offline'
import { ThemeProblemsError, type UpdateAppearancePayload } from './themes'
import {
  compactFilter,
  toBase64,
  TRASH_CACHE_KEY,
  type DocumentBatchOperation,
  type DocumentFilter,
  type WorkspaceSocket,
} from './workspaceCache'
import {
  workspaceCoreAddBlobReference,
  workspaceCoreReplaceFolderPropertySchemas,
  workspaceCoreReplaceGroups,
  workspaceCoreReplaceMyViewPreferences,
  workspaceCoreReplaceUsers,
  workspaceCoreSetDocumentActivity,
  workspaceCoreSetDocumentAutomations,
  workspaceCoreSetMyAppearance,
  workspaceCoreSetMyFavorites,
  workspaceCoreSetMyViewPreference,
  workspaceCoreSetPluginCatalog,
  workspaceCoreSetThemeCatalog,
  workspaceCoreSetUserActivityPage,
  workspaceCoreSetUserDocumentsPage,
  workspaceCoreUpdateDocumentProperties,
  workspaceCoreUpsertFolderPropertySchema,
} from './workspaceCore'
import {
  cacheInheritedRelations,
  cacheObjectRelations,
  type RelationMutation,
} from './workspaceQueue'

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

interface GraphqlDocumentSearchHit {
  document: GraphqlDocument
  snippet: string | null
  matchedInTitle: boolean
  matchedInContent: boolean
  score: number
}

interface GraphqlRelation {
  subjectId: string
  objectType: string
  objectId: string
  relation: string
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

interface GraphqlUserCommentEntry {
  document: GraphqlDocument
  commentedAt: string
}

interface GraphqlUploadedBlob {
  id: string
  name: string | null
  mediaType: string
  size: number
  sha256: string
  createdAt: string
}

interface GraphqlUploadedBlobPage {
  items: GraphqlUploadedBlob[]
  nextCursor: string | null
}

interface GraphqlDirectoryUser {
  id: string
  username: string
  groups: string[]
  firstName?: string | null
  lastName?: string | null
  avatarUrl?: string | null
}

interface GraphqlGroupSummary {
  name: string
  builtin: boolean
}

interface GraphqlThemeCatalog {
  workspaceDefaultId: string | null
  themesJson: string
}

interface GraphqlUserAppearance {
  themeSelection: string
  themeInstallationId: string | null
  themeOptionsJson: string
  customThemeJson: string | null
}

interface GraphqlPluginCatalog {
  pluginsJson: string
}

interface GraphqlDocumentAutomationStatus {
  automation: string
  everyMinutes: number | null
  nextRunAt: string | null
  scheduleError: string | null
  anchorAt: string | null
  lastRunAt: string | null
  lastResultJson: string | null
  pluginTriggers: string[]
}

function parseGraphqlUserAppearance(
  raw: GraphqlUserAppearance,
): UserAppearance {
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

function parseGraphqlAutomationStatus(
  raw: GraphqlDocumentAutomationStatus,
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
  } catch {}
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

function parseActivityPerson(
  value: {
    id: string
    username: string | null
  } | null,
): { id: UserId; username: string | null } | null {
  return value ? { id: userId(value.id), username: value.username } : null
}

export class RemoteWorkspaceSocket implements WorkspaceSocket {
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
    if (trashed) {
      const hasFilter = Object.keys(compactFilter(filter)).length > 0
      if (before === null && !hasFilter) {
        cacheJson(TRASH_CACHE_KEY, page.items)
      } else if (page.items.length > 0) {
        const merged = new Map(
          readJsonArray<DocumentSummary>(TRASH_CACHE_KEY).map((document) => [
            document.id,
            document,
          ]),
        )
        for (const document of page.items) merged.set(document.id, document)
        cacheJson(TRASH_CACHE_KEY, [...merged.values()])
      }
    }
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
    const data = await graphqlRequest<{
      applyDocumentBatch: GraphqlDocument[]
    }>(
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
    const updated = fromGraphqlDocument(data.updateDocumentProperties)
    const cached = readJsonArray<DocumentSummary>('documents')
    if (cached.some((document) => document.id === id)) {
      cacheJson(
        'documents',
        cached.map((document) => (document.id === id ? updated : document)),
      )
    }
    await workspaceCoreUpdateDocumentProperties(id, updated.properties).catch(
      () => undefined,
    )
    return updated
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
    const activity: DocumentActivity = {
      author: parseActivityPerson(data.documentActivity.author),
      author_at: data.documentActivity.authorAt,
      last_editor: parseActivityPerson(data.documentActivity.lastEditor),
      last_editor_at: data.documentActivity.lastEditorAt,
      deleted_by: parseActivityPerson(data.documentActivity.deletedBy),
      deleted_at: data.documentActivity.deletedAt,
    }
    await workspaceCoreSetDocumentActivity(id, activity).catch(() => undefined)
    return activity
  }

  async documentWriters(id: DocumentId): Promise<UserId[]> {
    const data = await graphqlRequest<{
      documentWriters: string[]
    }>(
      `query DocumentWriters($id: String!) {
        documentWriters(id: $id)
      }`,
      { id },
    )
    const writers = data.documentWriters
      .map((entry) => tryUserId(entry))
      .filter((entry): entry is UserId => entry !== null)
    cacheJson(`documentWriters:${id}`, writers)
    return writers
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

  async documentSnapshots(
    id: DocumentId,
    before: string | null,
    limit: number,
  ): Promise<Page<DocumentSnapshotSummary>> {
    const data = await graphqlRequest<{
      documentSnapshots: {
        items: Array<{
          id: string
          counter: number
          actor: { id: string; username: string | null } | null
          createdAt: string
          sizeBytes: number
        }>
        nextCursor: string | null
      }
    }>(
      `query DocumentSnapshots($id: String!, $before: String, $limit: Int) {
        documentSnapshots(id: $id, before: $before, limit: $limit) {
          items {
            id
            counter
            actor { id username }
            createdAt
            sizeBytes
          }
          nextCursor
        }
      }`,
      { id, before, limit },
    )
    return {
      items: data.documentSnapshots.items.map((item) => ({
        id: item.id,
        counter: item.counter,
        actor: parseActivityPerson(item.actor),
        created_at: item.createdAt,
        size_bytes: item.sizeBytes,
      })),
      next_cursor: data.documentSnapshots.nextCursor,
    }
  }

  async documentSnapshot(
    id: DocumentId,
    snapshotId: string,
  ): Promise<DocumentSnapshot | null> {
    const data = await graphqlRequest<{
      documentSnapshot: {
        id: string
        counter: number
        actor: { id: string; username: string | null } | null
        createdAt: string
        sizeBytes: number
        snapshotBase64: string
      } | null
    }>(
      `query DocumentSnapshot($id: String!, $snapshotId: String!) {
        documentSnapshot(id: $id, snapshotId: $snapshotId) {
          id
          counter
          actor { id username }
          createdAt
          sizeBytes
          snapshotBase64
        }
      }`,
      { id, snapshotId },
    )
    const snapshot = data.documentSnapshot
    if (!snapshot) return null
    return {
      id: snapshot.id,
      counter: snapshot.counter,
      actor: parseActivityPerson(snapshot.actor),
      created_at: snapshot.createdAt,
      size_bytes: snapshot.sizeBytes,
      snapshot_base64: snapshot.snapshotBase64,
    }
  }

  async createDocumentSnapshot(
    id: DocumentId,
  ): Promise<DocumentSnapshotSummary> {
    const data = await graphqlRequest<{
      createDocumentSnapshot: {
        id: string
        counter: number
        actor: { id: string; username: string | null } | null
        createdAt: string
        sizeBytes: number
      }
    }>(
      `mutation CreateDocumentSnapshot($id: String!) {
        createDocumentSnapshot(id: $id) {
          id
          counter
          actor { id username }
          createdAt
          sizeBytes
        }
      }`,
      { id },
    )
    const created = data.createDocumentSnapshot
    return {
      id: created.id,
      counter: created.counter,
      actor: parseActivityPerson(created.actor),
      created_at: created.createdAt,
      size_bytes: created.sizeBytes,
    }
  }

  async restoreDocumentSnapshot(
    id: DocumentId,
    snapshotId: string,
  ): Promise<DocumentSnapshotSummary> {
    const data = await graphqlRequest<{
      restoreDocumentSnapshot: {
        id: string
        counter: number
        actor: { id: string; username: string | null } | null
        createdAt: string
        sizeBytes: number
      }
    }>(
      `mutation RestoreDocumentSnapshot($id: String!, $snapshotId: String!) {
        restoreDocumentSnapshot(id: $id, snapshotId: $snapshotId) {
          id
          counter
          actor { id username }
          createdAt
          sizeBytes
        }
      }`,
      { id, snapshotId },
    )
    const restored = data.restoreDocumentSnapshot
    return {
      id: restored.id,
      counter: restored.counter,
      actor: parseActivityPerson(restored.actor),
      created_at: restored.createdAt,
      size_bytes: restored.sizeBytes,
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

  async inheritedRelations(
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<AccessRelation[]> {
    const data = await graphqlRequest<{
      inheritedRelations: GraphqlRelation[]
    }>(
      `query InheritedRelations($objectType: String!, $objectId: String!) {
        inheritedRelations(objectType: $objectType, objectId: $objectId) {
          subjectId objectType objectId relation
        }
      }`,
      { objectType, objectId },
    )
    const relations = data.inheritedRelations.map(fromGraphqlRelation)
    cacheInheritedRelations(objectType, objectId, relations)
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
          relation: change.kind === 'set_relation' ? change.relation : null,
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
    await workspaceCoreSetUserActivityPage(userId, before, page).catch(
      () => undefined,
    )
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
    await workspaceCoreSetUserDocumentsPage(userId, before, page).catch(
      () => undefined,
    )
    return page
  }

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

  async userComments(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserCommentEntry>> {
    const data = await graphqlRequest<{
      userComments: {
        items: GraphqlUserCommentEntry[]
        nextCursor: string | null
      }
    }>(
      `query UserComments($userId: String!, $before: String, $limit: Int) {
        userComments(userId: $userId, before: $before, limit: $limit) {
          items {
            document { ${DOCUMENT_FIELDS} }
            commentedAt
          }
          nextCursor
        }
      }`,
      { userId, before, limit },
    )
    return {
      items: data.userComments.items.map((entry) => ({
        document: fromGraphqlDocument(entry.document),
        commented_at: entry.commentedAt,
      })),
      next_cursor: data.userComments.nextCursor,
    }
  }

  async userProfileDocument(userId: UserId): Promise<DocumentSummary | null> {
    const data = await graphqlRequest<{
      userProfileDocument: GraphqlDocument | null
    }>(
      `query UserProfileDocument($userId: String!) {
        userProfileDocument(userId: $userId) {
          ${DOCUMENT_FIELDS}
        }
      }`,
      { userId },
    )
    const document = data.userProfileDocument
      ? fromGraphqlDocument(data.userProfileDocument)
      : null
    cacheJson(`profileDocument:${userId}`, document)
    return document
  }

  async ensureUserProfileDocument(): Promise<DocumentSummary> {
    const data = await graphqlRequest<{
      ensureUserProfileDocument: GraphqlDocument
    }>(
      `mutation EnsureUserProfileDocument {
        ensureUserProfileDocument {
          ${DOCUMENT_FIELDS}
        }
      }`,
    )
    const document = fromGraphqlDocument(data.ensureUserProfileDocument)
    const owner = document.properties.owner_user_id
    if (typeof owner === 'string' && owner.trim() !== '') {
      cacheJson(`profileDocument:${owner.trim()}`, document)
    }
    return document
  }

  async listUploadedBlobs(
    options: UploadedBlobsQueryOptions = {},
  ): Promise<Page<UploadedBlobItem>> {
    const trimmed = options.q?.trim() ?? ''
    const data = await graphqlRequest<{
      uploadedBlobs: GraphqlUploadedBlobPage
    }>(
      `query UploadedBlobs(
        $q: String
        $kind: String
        $before: String
        $limit: Int
      ) {
        uploadedBlobs(q: $q, kind: $kind, before: $before, limit: $limit) {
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
        q: trimmed === '' ? null : trimmed,
        kind: options.kind && options.kind !== 'all' ? options.kind : null,
        before: options.before ?? null,
        limit: options.limit ?? 24,
      },
      'UploadedBlobs',
      {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.priority ? { priority: options.priority } : {}),
      },
    )
    return {
      items: data.uploadedBlobs.items.map((item) => ({
        id: documentId(item.id),
        name: item.name && item.name !== '' ? item.name : null,
        media_type: item.mediaType || 'application/octet-stream',
        size: Number.isFinite(item.size) ? item.size : 0,
        sha256: item.sha256 ?? '',
        created_at: item.createdAt,
        queued: false,
      })),
      next_cursor: data.uploadedBlobs.nextCursor,
    }
  }

  async listUsers(): Promise<UserSummary[]> {
    const data = await graphqlRequest<{ users: GraphqlDirectoryUser[] }>(
      `query Users {
        users { id username groups firstName lastName avatarUrl }
      }`,
    )
    const users: UserSummary[] = data.users.map((entry) => ({
      id: userId(entry.id),
      username: entry.username,
      groups: entry.groups,
      first_name: entry.firstName ?? null,
      last_name: entry.lastName ?? null,
      avatar_url: entry.avatarUrl ?? null,
    }))
    await workspaceCoreReplaceUsers(users).catch(() => undefined)
    return users
  }

  async listGroups(): Promise<GroupSummary[]> {
    const data = await graphqlRequest<{ groups: GraphqlGroupSummary[] }>(
      `query Groups { groups { name builtin } }`,
    )
    const groups: GroupSummary[] = data.groups.map((entry) => ({
      name: entry.name,
      builtin: entry.builtin,
    }))
    await workspaceCoreReplaceGroups(groups).catch(() => undefined)
    return groups
  }

  async themeCatalog(persist = true): Promise<ThemeCatalog> {
    const data = await graphqlRequest<{ themeCatalog: GraphqlThemeCatalog }>(
      `query ThemeCatalog {
        themeCatalog { workspaceDefaultId themesJson }
      }`,
    )
    let themes: CatalogTheme[] = []
    try {
      const parsed = JSON.parse(data.themeCatalog.themesJson)
      if (Array.isArray(parsed)) themes = parsed as CatalogTheme[]
    } catch {
      themes = []
    }
    const catalog: ThemeCatalog = {
      workspace_default_id: data.themeCatalog.workspaceDefaultId,
      themes,
    }
    if (persist) {
      await workspaceCoreSetThemeCatalog(catalog).catch(() => undefined)
    }
    return catalog
  }

  async myAppearance(persist = true): Promise<UserAppearance> {
    const data = await graphqlRequest<{ myAppearance: GraphqlUserAppearance }>(
      `query MyAppearance {
        myAppearance {
          themeSelection
          themeInstallationId
          themeOptionsJson
          customThemeJson
        }
      }`,
    )
    const appearance = parseGraphqlUserAppearance(data.myAppearance)
    if (persist) {
      await workspaceCoreSetMyAppearance(appearance).catch(() => undefined)
    }
    return appearance
  }

  async updateMyAppearance(
    patch: UpdateAppearancePayload,
    persist = true,
  ): Promise<UserAppearance> {
    try {
      const data = await graphqlRequest<{
        updateMyAppearance: GraphqlUserAppearance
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
      )
      const saved = parseGraphqlUserAppearance(data.updateMyAppearance)
      if (persist) {
        await workspaceCoreSetMyAppearance(saved).catch(() => undefined)
      }
      return saved
    } catch (error) {
      if (error instanceof ApiError && error.problems?.length) {
        throw new ThemeProblemsError(
          [...error.problems],
          error.status >= 400 ? error.status : 422,
        )
      }
      throw error
    }
  }

  async pluginCatalog(): Promise<PluginCatalog> {
    const data = await graphqlRequest<{ pluginCatalog: GraphqlPluginCatalog }>(
      `query PluginCatalog { pluginCatalog { pluginsJson } }`,
    )
    let plugins: PluginCatalog['plugins'] = []
    try {
      const parsed = JSON.parse(data.pluginCatalog.pluginsJson)
      if (Array.isArray(parsed)) plugins = parsed
    } catch {
      plugins = []
    }
    const catalog: PluginCatalog = { plugins }
    await workspaceCoreSetPluginCatalog(catalog).catch(() => undefined)
    return catalog
  }

  async documentAutomations(id: DocumentId): Promise<AutomationServerStatus[]> {
    const data = await graphqlRequest<{
      documentAutomations: GraphqlDocumentAutomationStatus[]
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
    const statuses = data.documentAutomations.map(parseGraphqlAutomationStatus)
    await workspaceCoreSetDocumentAutomations(id, statuses).catch(
      () => undefined,
    )
    return statuses
  }

  async addBlobReference(
    blobId: DocumentId,
    documentId: DocumentId,
  ): Promise<void> {
    await graphqlRequest<{ addBlobReference: boolean }>(
      `mutation AddBlobReference($blobId: String!, $documentId: String!) {
        addBlobReference(blobId: $blobId, documentId: $documentId)
      }`,
      { blobId, documentId },
    )
    await workspaceCoreAddBlobReference(blobId, documentId).catch(
      () => undefined,
    )
  }

  async queryDocuments(
    options: DocumentQueryOptions,
  ): Promise<DocumentQueryPage> {
    const trimmedSearch = options.search?.trim() ?? ''
    if (trimmedSearch !== '' && !options.cursor) {
      const data = await graphqlRequest<{
        queryDocuments: GraphqlDocumentPage
        searchDocuments: GraphqlDocumentSearchHit[]
      }>(
        `query QueryDocuments(
          $folder: String
          $filterRulesJson: String
          $search: String
          $searchQuery: String!
          $includeSubfolders: Boolean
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
            sortBy: $sortBy
            sortDir: $sortDir
            groupBy: $groupBy
            cursor: $cursor
            limit: $limit
          ) {
            items { ${DOCUMENT_FIELDS} }
            nextCursor
          }
          searchDocuments(
            query: $searchQuery
            folder: $folder
            includeSubfolders: $includeSubfolders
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
          filterRulesJson: options.filter
            ? JSON.stringify(options.filter)
            : null,
          search: trimmedSearch,
          searchQuery: trimmedSearch,
          includeSubfolders: options.folder == null,
          sortBy: options.sortBy ?? null,
          sortDir: options.sortDir ?? null,
          groupBy: options.groupBy ?? null,
          cursor: options.cursor ?? null,
          limit: options.limit ?? null,
          snippetLimit: Math.min(50, Math.max(1, options.limit ?? 50)),
        },
        'QueryDocuments',
        options.signal ? { signal: options.signal } : undefined,
      )
      const snippets: Record<string, string> = {}
      for (const hit of data.searchDocuments ?? []) {
        if (hit.snippet && hit.document?.id) {
          snippets[hit.document.id] = hit.snippet
        }
      }
      return {
        ...fromGraphqlPage(data.queryDocuments),
        snippets,
      }
    }
    const data = await graphqlRequest<{
      queryDocuments: GraphqlDocumentPage
    }>(
      `query QueryDocuments(
        $folder: String
        $filterRulesJson: String
        $search: String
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
          sortBy: $sortBy
          sortDir: $sortDir
          groupBy: $groupBy
          cursor: $cursor
          limit: $limit
        ) {
          items { ${DOCUMENT_FIELDS} }
          nextCursor
        }
      }`,
      {
        folder: options.folder ?? null,
        filterRulesJson: options.filter ? JSON.stringify(options.filter) : null,
        search: trimmedSearch || null,
        sortBy: options.sortBy ?? null,
        sortDir: options.sortDir ?? null,
        groupBy: options.groupBy ?? null,
        cursor: options.cursor ?? null,
        limit: options.limit ?? null,
      },
      'QueryDocuments',
      options.signal ? { signal: options.signal } : undefined,
    )
    return fromGraphqlPage(data.queryDocuments)
  }

  async searchDocuments(
    options: DocumentSearchOptions,
  ): Promise<DocumentSearchHit[]> {
    const trimmed = options.query.trim()
    if (trimmed === '') return []
    const data = await graphqlRequest<{
      searchDocuments: GraphqlDocumentSearchHit[]
    }>(
      `query SearchDocuments(
        $query: String!
        $folder: String
        $includeSubfolders: Boolean
        $limit: Int
      ) {
        searchDocuments(
          query: $query
          folder: $folder
          includeSubfolders: $includeSubfolders
          limit: $limit
        ) {
          document { ${DOCUMENT_FIELDS} }
          snippet
          matchedInTitle
          matchedInContent
          score
        }
      }`,
      {
        query: trimmed,
        folder: options.folder ?? null,
        includeSubfolders: options.includeSubfolders ?? true,
        limit: options.limit ?? 30,
      },
      'SearchDocuments',
      options.signal ? { signal: options.signal } : undefined,
    )
    return (data.searchDocuments ?? []).map((hit) => ({
      document: fromGraphqlDocument(hit.document),
      snippet: hit.snippet ?? null,
      matched_in_title: hit.matchedInTitle,
      matched_in_content: hit.matchedInContent,
      score: hit.score,
    }))
  }

  async myFavorites(persist = true): Promise<UserFavorite[]> {
    const data = await graphqlRequest<{
      myFavorites: Array<{
        targetType: string
        targetId: string
        position: number
      }>
    }>(`query MyFavorites { myFavorites { targetType targetId position } }`)
    const items: UserFavorite[] = data.myFavorites.map((entry) => ({
      target_type: entry.targetType as UserFavoriteTargetType,
      target_id: entry.targetId,
      position: entry.position,
    }))
    if (persist) {
      await workspaceCoreSetMyFavorites(items).catch(() => undefined)
    }
    return items
  }

  async setMyFavorites(
    items: readonly UserFavoriteInput[],
    persist = true,
  ): Promise<UserFavorite[]> {
    const data = await graphqlRequest<{
      setMyFavorites: Array<{
        targetType: string
        targetId: string
        position: number
      }>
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
    )
    const saved: UserFavorite[] = data.setMyFavorites.map((entry) => ({
      target_type: entry.targetType as UserFavoriteTargetType,
      target_id: entry.targetId,
      position: entry.position,
    }))
    if (persist) {
      await workspaceCoreSetMyFavorites(saved).catch(() => undefined)
    }
    return saved
  }

  async myViewPreferences(persist = true): Promise<UserViewPreference[]> {
    const data = await graphqlRequest<{
      myViewPreferences: Array<{
        scopeKey: string
        viewMode: string
        sortBy: string
        sortDir: string
        groupBy: string
      }>
    }>(
      `query MyViewPreferences {
        myViewPreferences { scopeKey viewMode sortBy sortDir groupBy }
      }`,
    )
    const items: UserViewPreference[] = data.myViewPreferences.map((entry) => ({
      scope_key: entry.scopeKey,
      view_mode: entry.viewMode as ViewMode,
      sort_by: entry.sortBy as DocumentSortBy,
      sort_dir: entry.sortDir as SortDirection,
      group_by: entry.groupBy as DocumentGroupBy,
    }))
    if (persist) {
      await workspaceCoreReplaceMyViewPreferences(items).catch(() => undefined)
    }
    return items
  }

  async setMyViewPreference(
    input: UserViewPreference,
    persist = true,
  ): Promise<UserViewPreference> {
    const data = await graphqlRequest<{
      setMyViewPreference: {
        scopeKey: string
        viewMode: string
        sortBy: string
        sortDir: string
        groupBy: string
      }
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
    )
    const saved: UserViewPreference = {
      scope_key: data.setMyViewPreference.scopeKey,
      view_mode: data.setMyViewPreference.viewMode as ViewMode,
      sort_by: data.setMyViewPreference.sortBy as DocumentSortBy,
      sort_dir: data.setMyViewPreference.sortDir as SortDirection,
      group_by: data.setMyViewPreference.groupBy as DocumentGroupBy,
    }
    if (persist) {
      await workspaceCoreSetMyViewPreference(saved).catch(() => undefined)
    }
    return saved
  }

  async myNotifications(
    before?: string | null,
    limit?: number,
  ): Promise<NotificationPage> {
    const data = await graphqlRequest<{
      myNotifications: {
        items: Array<{
          id: string
          kind: string
          title: string
          body: string
          actorId: string | null
          documentId: string | null
          actionJson: string
          dedupKey: string | null
          createdAt: string
          readAt: string | null
        }>
        nextCursor: string | null
        readCursor: {
          readAt: string
          notificationId: string | null
        } | null
      }
    }>(
      `query MyNotifications($before: String, $limit: Int) {
        myNotifications(before: $before, limit: $limit) {
          items {
            id
            kind
            title
            body
            actorId
            documentId
            actionJson
            dedupKey
            createdAt
            readAt
          }
          nextCursor
          readCursor {
            readAt
            notificationId
          }
        }
      }`,
      {
        before: before ?? null,
        limit: limit ?? null,
      },
    )
    const items: UserNotification[] = data.myNotifications.items
      .map(parseServerNotification)
      .filter((item): item is UserNotification => item !== null)
    return {
      items,
      next_cursor: data.myNotifications.nextCursor ?? null,
      read_cursor: parseReadCursor(data.myNotifications.readCursor),
    }
  }

  async setMyNotificationReadCursor(
    cursor: NotificationReadCursor,
  ): Promise<NotificationReadCursor> {
    const data = await graphqlRequest<{
      setMyNotificationReadCursor: {
        readAt: string
        notificationId: string | null
      }
    }>(
      `mutation SetMyNotificationReadCursor($readAt: String!, $notificationId: String) {
        setMyNotificationReadCursor(readAt: $readAt, notificationId: $notificationId) {
          readAt
          notificationId
        }
      }`,
      {
        readAt: cursor.read_at,
        notificationId: cursor.notification_id ?? null,
      },
    )
    return (
      parseReadCursor(data.setMyNotificationReadCursor) ?? {
        read_at: cursor.read_at,
        notification_id: cursor.notification_id ?? null,
      }
    )
  }

  async markMyNotificationRead(id: string): Promise<UserNotification | null> {
    const data = await graphqlRequest<{
      markMyNotificationRead: {
        id: string
        kind: string
        title: string
        body: string
        actorId: string | null
        documentId: string | null
        actionJson: string
        dedupKey: string | null
        createdAt: string
        readAt: string | null
      } | null
    }>(
      `mutation MarkMyNotificationRead($id: String!) {
        markMyNotificationRead(id: $id) {
          id
          kind
          title
          body
          actorId
          documentId
          actionJson
          dedupKey
          createdAt
          readAt
        }
      }`,
      { id },
    )
    return parseServerNotification(data.markMyNotificationRead)
  }

  async folderPropertySchemas(): Promise<FolderPropertySchemaRecord[]> {
    const data = await graphqlRequest<{
      folderPropertySchemas: Array<{
        folderKey: string
        entriesJson: string
        version: string
        updatedAt: string
      }>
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
    const records: FolderPropertySchemaRecord[] =
      data.folderPropertySchemas.map((raw) => {
        let entries: PropertySchemaEntry[] = []
        try {
          const parsed = JSON.parse(raw.entriesJson) as unknown
          if (Array.isArray(parsed)) entries = parsed as PropertySchemaEntry[]
        } catch {}
        const version = Number(raw.version)
        return {
          folder_key: raw.folderKey,
          entries,
          version: Number.isFinite(version) ? version : 0,
          updated_at: raw.updatedAt,
        }
      })
    cacheJson('folderPropertySchemas', records)
    await workspaceCoreReplaceFolderPropertySchemas(records).catch(
      () => undefined,
    )
    return records
  }

  async folderPropertySchema(
    folderKey: string,
  ): Promise<ResolvedFolderPropertySchema> {
    const data = await graphqlRequest<{
      folderPropertySchema: {
        folderKey: string
        version: string
        effectiveVersion: string
        ownEntriesJson: string
        inheritedEntriesJson: string
        effectiveEntriesJson: string
      }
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
    return parseGraphqlResolvedSchema(data.folderPropertySchema)
  }

  async setFolderPropertySchema(
    folderKey: string,
    entries: readonly PropertySchemaEntry[],
  ): Promise<ResolvedFolderPropertySchema> {
    const data = await graphqlRequest<{
      setFolderPropertySchema: {
        folderKey: string
        version: string
        effectiveVersion: string
        ownEntriesJson: string
        inheritedEntriesJson: string
        effectiveEntriesJson: string
      }
    }>(
      `mutation SetFolderPropertySchema($folderKey: String!, $entriesJson: String!) {
        setFolderPropertySchema(folderKey: $folderKey, entriesJson: $entriesJson) {
          folderKey
          version
          effectiveVersion
          ownEntriesJson
          inheritedEntriesJson
          effectiveEntriesJson
        }
      }`,
      { folderKey, entriesJson: JSON.stringify(entries) },
    )
    const resolved = parseGraphqlResolvedSchema(data.setFolderPropertySchema)
    await workspaceCoreUpsertFolderPropertySchema({
      folder_key: resolved.folder_key,
      entries: resolved.own,
      version: resolved.own_version,
      updated_at: new Date().toISOString(),
    }).catch(() => undefined)
    return resolved
  }
}

function parseGraphqlResolvedSchema(raw: {
  folderKey: string
  version: string
  effectiveVersion: string
  ownEntriesJson: string
  inheritedEntriesJson: string
  effectiveEntriesJson: string
}): ResolvedFolderPropertySchema {
  const parseList = <T>(text: string): T[] => {
    try {
      const parsed = JSON.parse(text) as unknown
      return Array.isArray(parsed) ? (parsed as T[]) : []
    } catch {
      return []
    }
  }
  const ownVersion = Number(raw.version)
  const effectiveVersion = Number(raw.effectiveVersion)
  return {
    folder_key: raw.folderKey,
    own_version: Number.isFinite(ownVersion) ? ownVersion : 0,
    effective_version: Number.isFinite(effectiveVersion) ? effectiveVersion : 0,
    own: parseList<PropertySchemaEntry>(raw.ownEntriesJson),
    inherited: parseList<EffectivePropertySchemaEntry>(
      raw.inheritedEntriesJson,
    ),
    effective: parseList<EffectivePropertySchemaEntry>(
      raw.effectiveEntriesJson,
    ),
  }
}
