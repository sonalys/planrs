import {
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
import {
  compareNotificationDesc,
  mergeReadCursors,
  type NotificationPage,
  type NotificationReadCursor,
  type UserNotification,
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
  UploadedBlobRecord,
  UploadedBlobsQueryOptions,
  UserActivityEntry,
  UserCommentEntry,
  UserFavorite,
  UserFavoriteInput,
  UserMentionEntry,
  UserSummary,
  UserViewPreference,
} from '@/lib/models/types'
import {
  cacheBlobData,
  drainBlobQueue,
  hasQueuedUpload,
  pendingBlobProperties,
  queueBlobReference,
  queueBlobUpload,
  reconcileDocumentBlobs,
  restoreMissingBlob,
  type RejectedBlob,
} from './blobQueue'
import {
  ApiError,
  blobName,
  uploadBlob as uploadBlobRest,
} from './client'
import {
  cacheNotificationCursor,
  cacheServerNotifications,
  clearAppearancePatch,
  clearQueuedFavorites,
  hasQueuedAppearancePatch,
  hasQueuedCreations,
  hasQueuedFavorites,
  hasQueuedNotificationCursor,
  hasQueuedNotificationReads,
  hasQueuedViewPreferences,
  isNetworkError,
  isUnsyncedDocument,
  listQueuedBlobUploads,
  mergeAppearancePayloads,
  queuedNotificationReadCount,
  readAppearancePatch,
  readCachedNotificationCursor,
  readCachedServerNotifications,
  readDocumentMutations,
  readPropertyPatches,
  readQueuedFavorites,
  readQueuedNotificationCursor,
  readQueuedNotificationReads,
  readQueuedViewPreferences,
  readTrashMutations,
  removeDocumentMutation,
  removePropertyPatch,
  removeQueuedNotificationCursor,
  removeQueuedNotificationRead,
  removeQueuedViewPreference,
  removeTrashMutation,
  type DocumentMutation,
} from './offline'
import { isSessionEndedError, reportSessionEnded } from './sessionEnd'
import {
  discardUpdatesRequiring,
  documentSynced,
  replayPendingContent,
  subscribeAccess as subscribeAccessTransport,
  subscribeNotifications as subscribeNotificationsTransport,
} from './socket'
import type { UpdateAppearancePayload } from './themes'
import {
  filterMatchingQueuedBlobs,
  fromBase64,
  LocalWorkspaceSocket,
  type DocumentBatchOperation,
  type DocumentFilter,
  type WorkspaceSocket,
} from './workspaceCache'
import {
  readOwnedCachedBlob,
  workspaceCoreReconcileUploadedBlobs,
  workspaceCoreReplaceGroups,
  workspaceCoreReplaceMyViewPreferences,
  workspaceCoreReplaceUsers,
  workspaceCoreSetMyAppearance,
  workspaceCoreSetMyFavorites,
  workspaceCoreSetMyViewPreference,
  workspaceCoreUploadedBlobMeta,
  workspaceCoreUpsertUploadedBlobs,
} from './workspaceCore'
import { RemoteWorkspaceSocket } from './workspaceGraphqlMappers'
import {
  applyRelationMutation,
  enqueueMutation,
  mergeQueuedMutations,
  pendingMutationCount,
  readMutations,
  removeMutation,
  updateObjectRelationsCache,
  type RelationMutation,
} from './workspaceQueue'

const TRANSIENT_STATUSES = new Set([408, 425, 429])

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

function upsertCachedServerNotification(updated: UserNotification): void {
  const existing = readCachedServerNotifications()
  const rest = existing.filter(
    (item) =>
      item.id !== updated.id &&
      (!updated.dedup_key || item.dedup_key !== updated.dedup_key),
  )
  cacheServerNotifications([updated, ...rest].sort(compareNotificationDesc))
}

const CREATION_RETRY_BASE_MS = 2_000
const CREATION_RETRY_MAX_MS = 60_000
const CREATION_FAILURES_TO_REPORT = 3

export interface StoredBlob {
  id: DocumentId
  name: string | null
  media_type: string
  size: number
  sha256: string | null
  queued: boolean
}

export interface WorkspaceClientOptions {
  isOnline: () => boolean
  canReplay?: () => boolean
  isDeviceDataOnHold?: () => boolean
  onOffline?: () => void
  onMutationRejected?: (error: unknown) => void
  onDocumentSynced?: (id: DocumentId) => void
  onDocumentUpdated?: (document: DocumentSummary) => void
  onPropertyPatchRejected?: (id: DocumentId, error: unknown) => void
  onAppearanceSynced?: (appearance: UserAppearance) => void
  onAppearanceRejected?: (error: unknown) => void
  onFavoritesSynced?: (favorites: UserFavorite[]) => void
  onViewPreferenceSynced?: (preference: UserViewPreference) => void
  onNotificationCursorSynced?: (cursor: NotificationReadCursor) => void
  onNotificationSynced?: (notification: UserNotification) => void
  onTrashRejected?: (
    id: DocumentId,
    action: 'delete' | 'restore',
    error: unknown,
  ) => void
  onDocumentRejected?: (
    id: DocumentId,
    error: unknown,
    refusedKeys: readonly string[],
  ) => void
  onCreationsStuck?: (error: unknown) => void
  deviceOwner?: () => string | null
  activeOwner?: () => string | null
  fallbackBlob?: (blob: DocumentId) => Blob | undefined
  onBlobsRejected?: (rejected: RejectedBlob[]) => void
}

export class WorkspaceClient implements WorkspaceSocket {
  private readonly remote = new RemoteWorkspaceSocket()
  private readonly local: LocalWorkspaceSocket
  private flushing = false
  private documentFlush: Promise<boolean> | null = null
  private postFlush: Promise<void> = Promise.resolve()
  private appearanceFlush: Promise<boolean> | null = null
  private appearanceEpoch = 0
  private favoritesFlush: Promise<boolean> | null = null
  private favoritesEpoch = 0
  private viewPrefsFlush: Promise<boolean> | null = null
  private viewPrefsEpoch = new Map<string, number>()
  private viewPrefsReadEpoch = 0
  private notificationCursorFlush: Promise<boolean> | null = null
  private notificationCursorEpoch = 0
  private notificationReadsFlush: Promise<boolean> | null = null
  private documentFlushAgain = false
  private documentFlushStopped = false
  private creationRetryTimer: ReturnType<typeof setTimeout> | null = null
  private creationRetryDelay = CREATION_RETRY_BASE_MS
  private creationFailures = 0
  private readonly syncedAwaitingContent: DocumentId[] = []
  private readonly syncedDocumentsForBlobs: DocumentId[] = []

  constructor(private readonly options: WorkspaceClientOptions) {
    this.local = new LocalWorkspaceSocket(() => this.deviceOwner())
  }

  get kind(): 'remote' | 'local' {
    return this.options.isOnline() ? 'remote' : 'local'
  }

  deviceOwner(): string | null {
    return this.options.deviceOwner?.() ?? null
  }

  private activeOwner(): string | null {
    return this.options.activeOwner
      ? this.options.activeOwner()
      : this.deviceOwner()
  }

  private canReplay(): boolean {
    return this.options.isOnline() && (this.options.canReplay?.() ?? true)
  }

  subscribeAccess(
    handler: (
      relations: AccessRelation[],
      meta?: { livePush: boolean },
    ) => void,
  ): () => void {
    return subscribeAccessTransport(handler)
  }

  subscribeNotifications(
    handler: (payload: {
      notification?: unknown
      read_cursor?: unknown
    }) => void,
  ): () => void {
    return subscribeNotificationsTransport(handler)
  }

  private async call<T>(
    remote: () => Promise<T>,
    local: () => Promise<T>,
  ): Promise<T> {
    return (await this.callFrom(remote, local)).value
  }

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

  lookupDocument(
    id: DocumentId,
  ): Promise<{ document: DocumentSummary | null; fromServer: boolean }> {
    return this.callFrom(
      () => this.remote.getDocument(id),
      () => this.local.getDocument(id),
    ).then(({ value, fromServer }) => ({ document: value, fromServer }))
  }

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

  pendingDocuments(): number {
    return readDocumentMutations().length + readTrashMutations().length
  }

  pendingPropertyPatches(): number {
    return readPropertyPatches().length
  }

  pendingAppearance(): number {
    return hasQueuedAppearancePatch() ? 1 : 0
  }

  pendingFavorites(): number {
    return hasQueuedFavorites() ? 1 : 0
  }

  pendingViewPreferences(): number {
    return Object.keys(readQueuedViewPreferences()).length
  }

  pendingNotificationCursor(): number {
    return hasQueuedNotificationCursor() ? 1 : 0
  }

  pendingNotificationReads(): number {
    return queuedNotificationReadCount()
  }

  flushDocumentMutations(): Promise<boolean> {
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
        if (
          !this.documentFlushStopped &&
          (hasQueuedCreations() ||
            readPropertyPatches().length > 0 ||
            readTrashMutations().length > 0)
        ) {
          void this.flushDocumentMutations()
          return
        }
      }
      const content = hasQueuedCreations()
        ? Promise.resolve()
        : this.releaseHeldContent()
      if (!this.documentFlushStopped) {
        this.postFlush = content
          .then(() => this.reconcileSyncedCreations())
          .then(() => this.flushBlobQueue())
          .catch(() => undefined)
        void this.postFlush.then(async () => {
          await this.flushAppearancePatch()
          await this.flushFavorites()
          await this.flushViewPreferences()
          await this.flushNotificationCursor()
          await this.flushNotificationReads()
        })
      }
    })
    return this.documentFlush
  }

  async flushAllQueues(): Promise<boolean> {
    if (!this.canReplay()) return false
    const documentChanged = await this.flushDocumentMutations()
    if (this.documentFlushStopped || !this.canReplay()) {
      return documentChanged
    }
    await this.postFlush
    if (this.documentFlushStopped || !this.canReplay()) {
      return documentChanged
    }
    const appearanceChanged = await this.flushAppearancePatch()
    const favoritesChanged = await this.flushFavorites()
    const viewPrefsChanged = await this.flushViewPreferences()
    const notificationCursorChanged = await this.flushNotificationCursor()
    const notificationReadsChanged = await this.flushNotificationReads()
    return (
      documentChanged ||
      appearanceChanged ||
      favoritesChanged ||
      viewPrefsChanged ||
      notificationCursorChanged ||
      notificationReadsChanged
    )
  }

  private releaseHeldContent(): Promise<void> {
    for (const id of this.syncedAwaitingContent.splice(0)) {
      this.options.onDocumentSynced?.(id)
    }
    return replayPendingContent()
  }

  private async reconcileSyncedCreations(): Promise<void> {
    if (!this.canReplay() || hasQueuedCreations()) return
    const ids = this.syncedDocumentsForBlobs.splice(0)
    if (ids.length === 0) return
    const owner = this.deviceOwner()
    for (const id of ids) {
      await reconcileDocumentBlobs(id, owner, this.options.fallbackBlob)
    }
  }

  async reconcileDocumentBlobs(documentId: DocumentId): Promise<void> {
    if (!this.canReplay() || hasQueuedCreations()) return
    const queued = await reconcileDocumentBlobs(
      documentId,
      this.deviceOwner(),
      this.options.fallbackBlob,
    )
    if (queued) await this.flushBlobQueue()
  }

  async queueBlobUpload(
    file: Blob & { name?: string },
    page: DocumentId,
  ): Promise<DocumentId> {
    const blob = newDocumentId()
    await queueBlobUpload(file, {
      blob,
      page,
      owner: this.options.deviceOwner?.() ?? null,
      create: () =>
        this.createDocument(pendingBlobProperties(file, page), blob),
    })
    return blob
  }

  queueBlobReference(blob: DocumentId, document: DocumentId): Promise<void> {
    return queueBlobReference({
      blob,
      document,
      owner: this.options.deviceOwner?.() ?? null,
    })
  }

  flushBlobQueue(): Promise<void> {
    if (!this.canReplay() || hasQueuedCreations()) {
      return Promise.resolve()
    }
    return drainBlobQueue({
      owner: this.options.deviceOwner?.() ?? null,
      fallbackBlob: this.options.fallbackBlob,
      onUploaded: (record) => this.rememberUploadedBlob(record),
      addReference: (blob, document) =>
        this.remote.addBlobReference(blob, document),
      onOffline: () => this.options.onOffline?.(),
      onRejected: (rejected) => this.options.onBlobsRejected?.(rejected),
      retry: () => {
        void this.flushBlobQueue()
      },
    })
  }

  flushAppearancePatch(): Promise<boolean> {
    if (this.appearanceFlush) return this.appearanceFlush
    if (!this.canReplay()) return Promise.resolve(false)
    const queued = readAppearancePatch()
    if (!queued) return Promise.resolve(false)
    const epoch = this.appearanceEpoch
    this.appearanceFlush = (async () => {
      try {
        const saved = await this.remote.updateMyAppearance(queued.patch, false)
        const stillCurrent =
          this.appearanceEpoch === epoch &&
          readAppearancePatch()?.revision === queued.revision
        if (stillCurrent) {
          clearAppearancePatch()
          await workspaceCoreSetMyAppearance(saved).catch(() => undefined)
          this.options.onAppearanceSynced?.(saved)
        }
        return true
      } catch (error) {
        if (isNetworkError(error)) {
          this.options.onOffline?.()
          return false
        }
        if (isSessionEndedError(error)) {
          reportSessionEnded()
          return false
        }
        const stillCurrent =
          this.appearanceEpoch === epoch &&
          readAppearancePatch()?.revision === queued.revision
        if (stillCurrent) {
          clearAppearancePatch()
          const serverState = await this.remote
            .myAppearance(false)
            .catch(() => null)
          if (
            serverState &&
            this.appearanceEpoch === epoch &&
            !hasQueuedAppearancePatch()
          ) {
            await workspaceCoreSetMyAppearance(serverState).catch(
              () => undefined,
            )
            this.options.onAppearanceSynced?.(serverState)
          }
          this.options.onAppearanceRejected?.(error)
        }
        return false
      }
    })().finally(() => {
      this.appearanceFlush = null
      if (hasQueuedAppearancePatch() && this.canReplay()) {
        const latest = readAppearancePatch()
        if (latest && latest.revision !== queued.revision) {
          void this.flushAppearancePatch()
        }
      }
    })
    return this.appearanceFlush
  }

  private scheduleCreationRetry(): void {
    if (this.creationRetryTimer) return
    const delay = this.creationRetryDelay
    this.creationRetryDelay = Math.min(delay * 2, CREATION_RETRY_MAX_MS)
    this.creationRetryTimer = setTimeout(() => {
      this.creationRetryTimer = null
      void this.flushDocumentMutations()
    }, delay)
  }

  private async replayDocumentMutations(): Promise<boolean> {
    let applied = false
    {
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
          if (isServerFailure(error)) {
            this.documentFlushStopped = true
            this.options.onOffline?.()
            this.creationFailures += 1
            if (this.creationFailures === CREATION_FAILURES_TO_REPORT) {
              this.options.onCreationsStuck?.(error)
            }
            this.scheduleCreationRetry()
            return applied
          }
          if (isNetworkError(error)) {
            this.documentFlushStopped = true
            this.options.onOffline?.()
            return applied
          }
          if (isSessionEndedError(error)) {
            this.documentFlushStopped = true
            reportSessionEnded()
            return applied
          }
          this.creationFailures = 0
          const message = error instanceof Error ? error.message : String(error)
          const refusedKeys = new Map<DocumentId, string[]>()
          for (const entry of group) {
            try {
              refusedKeys.set(
                entry.id,
                await discardUpdatesRequiring(entry.id, message),
              )
            } catch {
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
          this.syncedAwaitingContent.push(entry.id)
          if (entry.properties.content_type !== 'blob') {
            this.syncedDocumentsForBlobs.push(entry.id)
          }
        }
        this.creationRetryDelay = CREATION_RETRY_BASE_MS
        this.creationFailures = 0
        applied = true
      }
      for (const patch of readPropertyPatches()) {
        if (
          isUnsyncedDocument(patch.id) ||
          this.dependsOnUnsynced(patch.properties)
        ) {
          continue
        }
        try {
          const updated = await this.remote.updateDocumentProperties(
            patch.id,
            patch.properties,
          )
          removePropertyPatch(patch)
          this.options.onDocumentUpdated?.(updated)
          applied = true
        } catch (error) {
          if (isServerFailure(error)) {
            this.documentFlushStopped = true
            this.options.onOffline?.()
            this.scheduleCreationRetry()
            return applied
          }
          if (isNetworkError(error)) {
            this.documentFlushStopped = true
            this.options.onOffline?.()
            return applied
          }
          if (isSessionEndedError(error)) {
            this.documentFlushStopped = true
            reportSessionEnded()
            return applied
          }
          removePropertyPatch(patch)
          this.options.onPropertyPatchRejected?.(patch.id, error)
        }
      }
      for (const entry of readTrashMutations()) {
        try {
          if (entry.action === 'delete') {
            await this.remote.deleteDocument(entry.id)
          } else {
            await this.remote.restoreDocument(entry.id)
          }
        } catch (error) {
          if (isNetworkError(error)) {
            this.documentFlushStopped = true
            this.options.onOffline?.()
            return applied
          }
          if (isSessionEndedError(error)) {
            this.documentFlushStopped = true
            reportSessionEnded()
            return applied
          }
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

  async updateDocumentProperties(
    id: DocumentId,
    properties: Record<string, unknown>,
  ): Promise<DocumentSummary> {
    const queuedPatches = readPropertyPatches()
    if (
      !this.options.isOnline() ||
      isUnsyncedDocument(id) ||
      this.dependsOnUnsynced(properties) ||
      queuedPatches.some((patch) => patch.id === id) ||
      (queuedPatches.length > 0 && !this.canReplay())
    ) {
      return this.local.updateDocumentProperties(id, properties)
    }
    try {
      return await this.remote.updateDocumentProperties(id, properties)
    } catch (error) {
      if (isSessionEndedError(error)) {
        const optimistic = await this.local.updateDocumentProperties(
          id,
          properties,
        )
        reportSessionEnded()
        return optimistic
      }
      if (!isNetworkError(error)) throw error
      this.options.onOffline?.()
      return this.local.updateDocumentProperties(id, properties)
    }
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

  documentWriters(id: DocumentId): Promise<UserId[]> {
    return this.call(
      () => this.remote.documentWriters(id),
      () => this.local.documentWriters(id),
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

  documentSnapshots(
    id: DocumentId,
    before: string | null,
    limit: number,
  ): Promise<Page<DocumentSnapshotSummary>> {
    return this.call(
      () => this.remote.documentSnapshots(id, before, limit),
      () => this.local.documentSnapshots(id, before, limit),
    )
  }

  documentSnapshot(
    id: DocumentId,
    snapshotId: string,
  ): Promise<DocumentSnapshot | null> {
    return this.call(
      () => this.remote.documentSnapshot(id, snapshotId),
      () => this.local.documentSnapshot(id, snapshotId),
    )
  }

  createDocumentSnapshot(id: DocumentId): Promise<DocumentSnapshotSummary> {
    return this.call(
      () => this.remote.createDocumentSnapshot(id),
      () => this.local.createDocumentSnapshot(id),
    )
  }

  restoreDocumentSnapshot(
    id: DocumentId,
    snapshotId: string,
  ): Promise<DocumentSnapshotSummary> {
    return this.call(
      () => this.remote.restoreDocumentSnapshot(id, snapshotId),
      () => this.local.restoreDocumentSnapshot(id, snapshotId),
    )
  }

  async relations(): Promise<AccessRelation[]> {
    const relations = await this.call(
      () => this.remote.relations(),
      () => this.local.relations(),
    )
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
        (current, entry) => applyRelationMutation(current, entry.mutation),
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
        (current, entry) => applyRelationMutation(current, entry.mutation),
        relations,
      )
  }

  inheritedRelations(
    objectType: 'document' | 'folder',
    objectId: DocumentId | FolderKey,
  ): Promise<AccessRelation[]> {
    return this.call(
      () => this.remote.inheritedRelations(objectType, objectId),
      () => this.local.inheritedRelations(objectType, objectId),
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
          if (isSessionEndedError(error)) {
            reportSessionEnded()
            return
          }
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

  userComments(
    userId: UserId,
    before: string | null,
    limit: number,
  ): Promise<Page<UserCommentEntry>> {
    return this.call(
      () => this.remote.userComments(userId, before, limit),
      () => this.local.userComments(userId, before, limit),
    )
  }

  userProfileDocument(userId: UserId): Promise<DocumentSummary | null> {
    return this.call(
      () => this.remote.userProfileDocument(userId),
      () => this.local.userProfileDocument(userId),
    )
  }

  ensureUserProfileDocument(userId?: UserId): Promise<DocumentSummary> {
    return this.call(
      () => this.remote.ensureUserProfileDocument(),
      () => this.local.ensureUserProfileDocument(userId),
    )
  }

  async listUploadedBlobs(
    options: UploadedBlobsQueryOptions = {},
  ): Promise<Page<UploadedBlobItem>> {
    return (await this.queryUploadedBlobs(options)).page
  }

  async queryUploadedBlobs(
    options: UploadedBlobsQueryOptions = {},
  ): Promise<{ page: Page<UploadedBlobItem>; fromServer: boolean }> {
    const owner = this.activeOwner()
    const { value, fromServer } = await this.callFrom(
      () => this.remote.listUploadedBlobs(options),
      () => this.local.listUploadedBlobs(options, owner),
    )
    if (!fromServer) {
      return { page: value, fromServer: false }
    }

    if (owner && this.canReplay()) {
      const records: UploadedBlobRecord[] = value.items.map((item) => ({
        id: item.id,
        owner,
        name: item.name,
        media_type: item.media_type,
        size: item.size,
        sha256: item.sha256,
        created_at: item.created_at,
      }))
      if (!options.before && (options.q?.trim() ?? '') === '') {
        void workspaceCoreReconcileUploadedBlobs(
          owner,
          options.kind ?? 'all',
          records,
          value.next_cursor !== null,
        )
      } else {
        void workspaceCoreUpsertUploadedBlobs(records)
      }
    }

    if (options.before || !owner) {
      return { page: value, fromServer: true }
    }

    const serverIds = new Set(value.items.map((item) => item.id))
    const queued = filterMatchingQueuedBlobs(
      await listQueuedBlobUploads(owner).catch(() => []),
      options,
    ).filter((entry) => !serverIds.has(entry.id))
    return {
      page: {
        items: queued.length > 0 ? [...queued, ...value.items] : value.items,
        next_cursor: value.next_cursor,
      },
      fromServer: true,
    }
  }

  rememberUploadedBlob(record: UploadedBlobRecord): Promise<void> {
    return workspaceCoreUpsertUploadedBlobs([record])
  }

  async uploadedBlobDimensions(
    id: DocumentId,
  ): Promise<{ width: number; height: number } | null> {
    const meta = await workspaceCoreUploadedBlobMeta(id)
    return meta?.width !== undefined && meta.height !== undefined
      ? { width: meta.width, height: meta.height }
      : null
  }

  readOwnedCachedBlob(id: DocumentId): Promise<Blob | null> {
    return readOwnedCachedBlob(id, this.activeOwner())
  }

  async warmUploadedBlobs(): Promise<void> {
    if (!this.canReplay()) return
    const owner = this.activeOwner()
    if (!owner) return
    try {
      const page = await this.remote.listUploadedBlobs({
        limit: 50,
        priority: 'low',
      })
      if (!this.canReplay() || this.activeOwner() !== owner) return
      await workspaceCoreReconcileUploadedBlobs(
        owner,
        'all',
        page.items.map((item) => ({
          id: item.id,
          owner,
          name: item.name,
          media_type: item.media_type,
          size: item.size,
          sha256: item.sha256,
          created_at: item.created_at,
        })),
        page.next_cursor !== null,
      )
    } catch {
    }
  }

  listUsers(): Promise<UserSummary[]> {
    return this.call(
      () => this.remote.listUsers(),
      () => this.local.listUsers(),
    )
  }

  listGroups(): Promise<GroupSummary[]> {
    return this.call(
      () => this.remote.listGroups(),
      () => this.local.listGroups(),
    )
  }

  async syncCachedUsers(users: readonly UserSummary[]): Promise<void> {
    await workspaceCoreReplaceUsers(users).catch(() => undefined)
  }

  async syncCachedGroups(groups: readonly GroupSummary[]): Promise<void> {
    await workspaceCoreReplaceGroups(groups).catch(() => undefined)
  }

  themeCatalog(): Promise<ThemeCatalog> {
    const persist = !(this.options.isDeviceDataOnHold?.() ?? false)
    return this.call(
      () => this.remote.themeCatalog(persist),
      () => this.local.themeCatalog(),
    )
  }

  async myAppearance(): Promise<UserAppearance> {
    if (hasQueuedAppearancePatch()) {
      if (this.canReplay()) {
        await this.flushAppearancePatch()
      }
      if (hasQueuedAppearancePatch()) {
        return this.local.myAppearance()
      }
    }
    const epoch = this.appearanceEpoch
    const { value, fromServer } = await this.callFrom(
      () => this.remote.myAppearance(false),
      () => this.local.myAppearance(),
    )
    if (fromServer) {
      if (this.appearanceEpoch !== epoch || hasQueuedAppearancePatch()) {
        return this.local.myAppearance()
      }
      await workspaceCoreSetMyAppearance(value).catch(() => undefined)
    }
    return value
  }

  async updateMyAppearance(
    patch: UpdateAppearancePayload,
  ): Promise<UserAppearance> {
    const epoch = ++this.appearanceEpoch
    const queued = readAppearancePatch()
    if (!this.options.isOnline() || (queued !== null && !this.canReplay())) {
      return this.local.updateMyAppearance(patch)
    }
    const beforeRevision = queued?.revision ?? null
    const effective = mergeAppearancePayloads(queued?.patch, patch)
    try {
      const saved = await this.remote.updateMyAppearance(effective, false)
      const stillCurrent =
        this.appearanceEpoch === epoch &&
        (readAppearancePatch()?.revision ?? null) === beforeRevision
      if (!stillCurrent) {
        return this.local.myAppearance()
      }
      clearAppearancePatch()
      await workspaceCoreSetMyAppearance(saved).catch(() => undefined)
      return saved
    } catch (error) {
      if (isSessionEndedError(error)) {
        const current =
          this.appearanceEpoch === epoch
            ? await this.local.updateMyAppearance(effective)
            : await this.local.myAppearance()
        reportSessionEnded()
        return current
      }
      if (!isNetworkError(error)) throw error
      this.options.onOffline?.()
      return this.appearanceEpoch === epoch
        ? this.local.updateMyAppearance(effective)
        : this.local.myAppearance()
    }
  }

  pluginCatalog(): Promise<PluginCatalog> {
    return this.call(
      () => this.remote.pluginCatalog(),
      () => this.local.pluginCatalog(),
    )
  }

  documentAutomations(id: DocumentId): Promise<AutomationServerStatus[]> {
    return this.call(
      () => this.remote.documentAutomations(id),
      () => this.local.documentAutomations(id),
    )
  }

  async addBlobReference(
    blobId: DocumentId,
    documentId: DocumentId,
  ): Promise<void> {
    if (
      !this.options.isOnline() ||
      isUnsyncedDocument(documentId) ||
      (await hasQueuedUpload(blobId))
    ) {
      await this.local.addBlobReference(blobId, documentId)
      return
    }
    try {
      await this.remote.addBlobReference(blobId, documentId)
    } catch (error) {
      if (isSessionEndedError(error)) {
        await this.local.addBlobReference(blobId, documentId)
        reportSessionEnded()
        return
      }
      if (isNetworkError(error)) {
        this.options.onOffline?.()
        await this.local.addBlobReference(blobId, documentId)
        return
      }
      if (
        error instanceof ApiError &&
        (error.status === 404 || error.code === 'NOT_FOUND')
      ) {
        const restored = await restoreMissingBlob(
          blobId,
          documentId,
          this.deviceOwner(),
          this.options.fallbackBlob,
          (blob, document) => this.remote.addBlobReference(blob, document),
        )
        if (restored) return
      }
      throw error
    }
  }

  restoreMissingBlob(
    blobId: DocumentId,
    documentId: DocumentId,
  ): Promise<boolean> {
    return restoreMissingBlob(
      blobId,
      documentId,
      this.deviceOwner(),
      this.options.fallbackBlob,
      (blob, document) => this.remote.addBlobReference(blob, document),
    )
  }

  async uploadBlob(
    file: Blob & { name?: string },
    page: DocumentId,
  ): Promise<StoredBlob> {
    if (this.options.isOnline() && !isUnsyncedDocument(page)) {
      try {
        const uploaded = await uploadBlobRest(file, { document: page })
        void cacheBlobData(uploaded.id, file, {
          name: uploaded.name ?? file.name ?? '',
          mediaType: uploaded.media_type,
          owner: this.deviceOwner(),
        })
        return {
          id: uploaded.id,
          name: uploaded.name,
          media_type: uploaded.media_type,
          size: uploaded.size,
          sha256: uploaded.sha256,
          queued: false,
        }
      } catch (error) {
        if (!isNetworkError(error)) throw error
        this.options.onOffline?.()
      }
    }
    const id = await this.queueBlobUpload(file, page)
    return {
      id,
      name: blobName(file.name ?? '') || null,
      media_type: file.type || 'application/octet-stream',
      size: file.size,
      sha256: null,
      queued: true,
    }
  }

  queryDocuments(options: DocumentQueryOptions): Promise<DocumentQueryPage> {
    return this.call(
      () => this.remote.queryDocuments(options),
      () => this.local.queryDocuments(options),
    )
  }

  searchDocuments(
    options: DocumentSearchOptions,
  ): Promise<DocumentSearchHit[]> {
    return this.call(
      () => this.remote.searchDocuments(options),
      () => this.local.searchDocuments(options),
    )
  }

  flushFavorites(): Promise<boolean> {
    if (this.favoritesFlush) return this.favoritesFlush
    if (!this.canReplay()) return Promise.resolve(false)
    const queued = readQueuedFavorites()
    if (!queued) return Promise.resolve(false)
    const epoch = this.favoritesEpoch
    this.favoritesFlush = (async () => {
      try {
        const saved = await this.remote.setMyFavorites(queued.items, false)
        const stillCurrent =
          this.favoritesEpoch === epoch &&
          readQueuedFavorites()?.revision === queued.revision
        if (stillCurrent) {
          clearQueuedFavorites()
          await workspaceCoreSetMyFavorites(saved).catch(() => undefined)
          this.options.onFavoritesSynced?.(saved)
        }
        return true
      } catch (error) {
        if (isNetworkError(error)) {
          this.options.onOffline?.()
          return false
        }
        if (isSessionEndedError(error)) {
          reportSessionEnded()
          return false
        }
        const stillCurrent =
          this.favoritesEpoch === epoch &&
          readQueuedFavorites()?.revision === queued.revision
        if (stillCurrent) {
          clearQueuedFavorites()
          const serverState = await this.remote
            .myFavorites(false)
            .catch(() => null)
          if (
            serverState &&
            this.favoritesEpoch === epoch &&
            !hasQueuedFavorites()
          ) {
            await workspaceCoreSetMyFavorites(serverState).catch(
              () => undefined,
            )
            this.options.onFavoritesSynced?.(serverState)
          }
        }
        return false
      }
    })().finally(() => {
      this.favoritesFlush = null
      if (hasQueuedFavorites() && this.canReplay()) {
        const latest = readQueuedFavorites()
        if (latest && latest.revision !== queued.revision) {
          void this.flushFavorites()
        }
      }
    })
    return this.favoritesFlush
  }

  async myFavorites(): Promise<UserFavorite[]> {
    if (hasQueuedFavorites()) {
      if (this.canReplay()) {
        await this.flushFavorites()
      }
      if (hasQueuedFavorites()) {
        return this.local.myFavorites()
      }
    }
    const epoch = this.favoritesEpoch
    const { value, fromServer } = await this.callFrom(
      () => this.remote.myFavorites(false),
      () => this.local.myFavorites(),
    )
    if (fromServer) {
      if (this.favoritesEpoch !== epoch || hasQueuedFavorites()) {
        return this.local.myFavorites()
      }
      await workspaceCoreSetMyFavorites(value).catch(() => undefined)
    }
    return value
  }

  async setMyFavorites(
    items: readonly UserFavoriteInput[],
  ): Promise<UserFavorite[]> {
    const epoch = ++this.favoritesEpoch
    const queued = readQueuedFavorites()
    if (!this.options.isOnline() || (queued !== null && !this.canReplay())) {
      return this.local.setMyFavorites(items)
    }
    const beforeRevision = queued?.revision ?? null
    try {
      const saved = await this.remote.setMyFavorites(items, false)
      const stillCurrent =
        this.favoritesEpoch === epoch &&
        (readQueuedFavorites()?.revision ?? null) === beforeRevision
      if (!stillCurrent) {
        return this.local.myFavorites()
      }
      clearQueuedFavorites()
      await workspaceCoreSetMyFavorites(saved).catch(() => undefined)
      return saved
    } catch (error) {
      if (isSessionEndedError(error)) {
        const current =
          this.favoritesEpoch === epoch
            ? await this.local.setMyFavorites(items)
            : await this.local.myFavorites()
        reportSessionEnded()
        return current
      }
      if (!isNetworkError(error)) throw error
      this.options.onOffline?.()
      return this.favoritesEpoch === epoch
        ? this.local.setMyFavorites(items)
        : this.local.myFavorites()
    }
  }

  flushViewPreferences(): Promise<boolean> {
    if (this.viewPrefsFlush) return this.viewPrefsFlush
    if (!this.canReplay()) return Promise.resolve(false)
    const queuedEntries = Object.values(readQueuedViewPreferences())
    if (queuedEntries.length === 0) return Promise.resolve(false)
    this.viewPrefsFlush = (async () => {
      let syncedAny = false
      for (const entry of queuedEntries) {
        if (!this.canReplay()) break
        const scopeKey = entry.preference.scope_key
        const epoch = this.viewPrefsEpoch.get(scopeKey) ?? 0
        try {
          const saved = await this.remote.setMyViewPreference(
            entry.preference,
            false,
          )
          const latest = readQueuedViewPreferences()[scopeKey]
          if (
            (this.viewPrefsEpoch.get(scopeKey) ?? 0) === epoch &&
            latest?.revision === entry.revision
          ) {
            removeQueuedViewPreference(scopeKey, entry.revision)
            await workspaceCoreSetMyViewPreference(saved).catch(() => undefined)
            this.options.onViewPreferenceSynced?.(saved)
          }
          syncedAny = true
        } catch (error) {
          if (isNetworkError(error)) {
            this.options.onOffline?.()
            break
          }
          if (isSessionEndedError(error)) {
            reportSessionEnded()
            break
          }
          removeQueuedViewPreference(scopeKey, entry.revision)
        }
      }
      return syncedAny
    })().finally(() => {
      this.viewPrefsFlush = null
      if (hasQueuedViewPreferences() && this.canReplay()) {
        const remaining = Object.values(readQueuedViewPreferences())
        const progressed = remaining.some(
          (entry) =>
            !queuedEntries.some(
              (prev) =>
                prev.preference.scope_key === entry.preference.scope_key &&
                prev.revision === entry.revision,
            ),
        )
        if (progressed) {
          void this.flushViewPreferences()
        }
      }
    })
    return this.viewPrefsFlush
  }

  async myViewPreferences(): Promise<UserViewPreference[]> {
    if (hasQueuedViewPreferences() && this.canReplay()) {
      await this.flushViewPreferences()
    }
    const epochBefore = this.viewPrefsReadEpoch
    const pendingBefore = readQueuedViewPreferences()
    const { value, fromServer } = await this.callFrom(
      () => this.remote.myViewPreferences(false),
      () => this.local.myViewPreferences(),
    )
    if (fromServer) {
      const pendingNow = readQueuedViewPreferences()
      if (this.viewPrefsReadEpoch !== epochBefore) {
        const localNow = await this.local.myViewPreferences()
        const merged = new Map<string, UserViewPreference>()
        for (const pref of value) merged.set(pref.scope_key, pref)
        for (const pref of localNow) merged.set(pref.scope_key, pref)
        for (const entry of Object.values(pendingNow)) {
          merged.set(entry.preference.scope_key, entry.preference)
        }
        return [...merged.values()]
      }
      const merged = new Map<string, UserViewPreference>()
      for (const pref of value) merged.set(pref.scope_key, pref)
      for (const entry of Object.values(pendingNow)) {
        merged.set(entry.preference.scope_key, entry.preference)
      }
      const next = [...merged.values()]
      if (
        Object.keys(pendingBefore).length === 0 &&
        Object.keys(pendingNow).length === 0
      ) {
        await workspaceCoreReplaceMyViewPreferences(next).catch(() => undefined)
      }
      return next
    }
    return value
  }

  async setMyViewPreference(
    input: UserViewPreference,
  ): Promise<UserViewPreference> {
    this.viewPrefsReadEpoch += 1
    const scopeKey = input.scope_key
    const epoch = (this.viewPrefsEpoch.get(scopeKey) ?? 0) + 1
    this.viewPrefsEpoch.set(scopeKey, epoch)
    const queued = readQueuedViewPreferences()[scopeKey]
    if (
      !this.options.isOnline() ||
      (queued !== undefined && !this.canReplay())
    ) {
      return this.local.setMyViewPreference(input)
    }
    const beforeRevision = queued?.revision
    try {
      const saved = await this.remote.setMyViewPreference(input, false)
      const latest = readQueuedViewPreferences()[scopeKey]
      const stillCurrent =
        (this.viewPrefsEpoch.get(scopeKey) ?? 0) === epoch &&
        latest?.revision === beforeRevision
      if (!stillCurrent) {
        const local = await this.local.myViewPreferences()
        return local.find((p) => p.scope_key === scopeKey) ?? saved
      }
      if (beforeRevision !== undefined) {
        removeQueuedViewPreference(scopeKey, beforeRevision)
      }
      await workspaceCoreSetMyViewPreference(saved).catch(() => undefined)
      return saved
    } catch (error) {
      if (isSessionEndedError(error)) {
        const current =
          (this.viewPrefsEpoch.get(scopeKey) ?? 0) === epoch
            ? await this.local.setMyViewPreference(input)
            : input
        reportSessionEnded()
        return current
      }
      if (!isNetworkError(error)) throw error
      this.options.onOffline?.()
      return (this.viewPrefsEpoch.get(scopeKey) ?? 0) === epoch
        ? this.local.setMyViewPreference(input)
        : input
    }
  }

  flushNotificationCursor(): Promise<boolean> {
    if (this.notificationCursorFlush) return this.notificationCursorFlush
    if (!this.canReplay()) return Promise.resolve(false)
    const queued = readQueuedNotificationCursor()
    if (!queued) return Promise.resolve(false)
    const epoch = this.notificationCursorEpoch
    this.notificationCursorFlush = (async () => {
      try {
        const saved = await this.remote.setMyNotificationReadCursor(
          queued.cursor,
        )
        const latest = readQueuedNotificationCursor()
        if (
          this.notificationCursorEpoch === epoch &&
          latest?.revision === queued.revision
        ) {
          removeQueuedNotificationCursor(queued.revision)
          const merged = cacheNotificationCursor(saved) ?? saved
          this.options.onNotificationCursorSynced?.(merged)
        }
        return true
      } catch (error) {
        if (isNetworkError(error)) {
          this.options.onOffline?.()
          return false
        }
        if (isSessionEndedError(error)) {
          reportSessionEnded()
          return false
        }
        removeQueuedNotificationCursor(queued.revision)
        return false
      }
    })().finally(() => {
      this.notificationCursorFlush = null
      const remaining = readQueuedNotificationCursor()
      if (
        remaining &&
        remaining.revision !== queued.revision &&
        this.canReplay()
      ) {
        void this.flushNotificationCursor()
      }
    })
    return this.notificationCursorFlush
  }

  flushNotificationReads(): Promise<boolean> {
    if (this.notificationReadsFlush) return this.notificationReadsFlush
    if (!this.canReplay()) return Promise.resolve(false)
    const queued = readQueuedNotificationReads()
    if (queued.length === 0) return Promise.resolve(false)
    let stoppedEarly = false
    this.notificationReadsFlush = (async () => {
      let changed = false
      for (const id of queued) {
        if (!this.canReplay()) {
          stoppedEarly = true
          break
        }
        try {
          const updated = await this.remote.markMyNotificationRead(id)
          removeQueuedNotificationRead(id)
          if (updated) {
            upsertCachedServerNotification(updated)
            this.options.onNotificationSynced?.(updated)
          }
          changed = true
        } catch (error) {
          if (isNetworkError(error)) {
            this.options.onOffline?.()
            stoppedEarly = true
            break
          }
          if (isSessionEndedError(error)) {
            reportSessionEnded()
            stoppedEarly = true
            break
          }
          removeQueuedNotificationRead(id)
        }
      }
      return changed
    })().finally(() => {
      this.notificationReadsFlush = null
      if (!stoppedEarly && hasQueuedNotificationReads() && this.canReplay()) {
        void this.flushNotificationReads()
      }
    })
    return this.notificationReadsFlush
  }

  async myNotifications(
    before?: string | null,
    limit?: number,
  ): Promise<NotificationPage> {
    if (this.canReplay()) {
      if (hasQueuedNotificationCursor()) {
        await this.flushNotificationCursor()
      }
      if (hasQueuedNotificationReads()) {
        await this.flushNotificationReads()
      }
    }
    const { value, fromServer } = await this.callFrom(
      () => this.remote.myNotifications(before, limit),
      () => this.local.myNotifications(),
    )
    if (fromServer) {
      const stillQueuedReads = new Set(readQueuedNotificationReads())
      const items =
        stillQueuedReads.size > 0
          ? (() => {
              const cachedById = new Map(
                readCachedServerNotifications().map((item) => [item.id, item]),
              )
              const nowIso = new Date().toISOString()
              return value.items.map((item) =>
                !item.read_at && stillQueuedReads.has(item.id)
                  ? {
                      ...item,
                      read_at: cachedById.get(item.id)?.read_at ?? nowIso,
                    }
                  : item,
              )
            })()
          : value.items
      if (!before) {
        cacheServerNotifications(items)
      }
      const queued = readQueuedNotificationCursor()
      const mergedCursor = mergeReadCursors(
        mergeReadCursors(readCachedNotificationCursor(), value.read_cursor),
        queued?.cursor ?? null,
      )
      if (mergedCursor) cacheNotificationCursor(mergedCursor)
      return {
        ...value,
        items,
        read_cursor: mergedCursor,
      }
    }
    return value
  }

  async setMyNotificationReadCursor(
    cursor: NotificationReadCursor,
  ): Promise<NotificationReadCursor> {
    this.notificationCursorEpoch += 1
    const epoch = this.notificationCursorEpoch
    const effective = cacheNotificationCursor(cursor) ?? cursor
    const queued = readQueuedNotificationCursor()
    if (
      !this.options.isOnline() ||
      (queued !== undefined && queued !== null && !this.canReplay())
    ) {
      return this.local.setMyNotificationReadCursor(effective)
    }
    const beforeRevision = queued?.revision
    try {
      const saved = await this.remote.setMyNotificationReadCursor(effective)
      const latest = readQueuedNotificationCursor()
      const stillCurrent =
        this.notificationCursorEpoch === epoch &&
        latest?.revision === beforeRevision
      if (stillCurrent && beforeRevision !== undefined) {
        removeQueuedNotificationCursor(beforeRevision)
      }
      return cacheNotificationCursor(saved) ?? saved
    } catch (error) {
      if (isSessionEndedError(error)) {
        const current =
          this.notificationCursorEpoch === epoch
            ? await this.local.setMyNotificationReadCursor(effective)
            : effective
        reportSessionEnded()
        return current
      }
      if (!isNetworkError(error)) throw error
      this.options.onOffline?.()
      return this.notificationCursorEpoch === epoch
        ? this.local.setMyNotificationReadCursor(effective)
        : effective
    }
  }

  async markMyNotificationRead(id: string): Promise<UserNotification | null> {
    const trimmed = id.trim()
    if (!trimmed) return null
    if (
      !this.options.isOnline() ||
      this.options.isDeviceDataOnHold?.() ||
      (hasQueuedNotificationReads() && !this.canReplay())
    ) {
      return this.local.markMyNotificationRead(trimmed)
    }
    try {
      const updated = await this.remote.markMyNotificationRead(trimmed)
      removeQueuedNotificationRead(trimmed)
      if (updated) {
        upsertCachedServerNotification(updated)
      }
      return updated
    } catch (error) {
      if (isSessionEndedError(error)) {
        const queued = await this.local.markMyNotificationRead(trimmed)
        reportSessionEnded()
        return queued
      }
      if (isNetworkError(error)) {
        this.options.onOffline?.()
        return this.local.markMyNotificationRead(trimmed)
      }
      throw error
    }
  }

  folderPropertySchemas(): Promise<FolderPropertySchemaRecord[]> {
    return this.call(
      () => this.remote.folderPropertySchemas(),
      () => this.local.folderPropertySchemas(),
    )
  }

  folderPropertySchema(
    folderKey: string,
  ): Promise<ResolvedFolderPropertySchema> {
    return this.call(
      () => this.remote.folderPropertySchema(folderKey),
      () => this.local.folderPropertySchema(folderKey),
    )
  }

  setFolderPropertySchema(
    folderKey: string,
    entries: readonly PropertySchemaEntry[],
  ): Promise<ResolvedFolderPropertySchema> {
    return this.call(
      () => this.remote.setFolderPropertySchema(folderKey, entries),
      () => this.local.setFolderPropertySchema(folderKey, entries),
    )
  }
}
