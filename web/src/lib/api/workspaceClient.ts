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
import type {
  AccessGrant,
  AccessRelation,
  DocumentActivity,
  DocumentSummary,
  GroupSummary,
  HistoryEvent,
  Page,
  UploadedBlobItem,
  UploadedBlobRecord,
  UploadedBlobsQueryOptions,
  UserActivityEntry,
  UserCommentEntry,
  UserMentionEntry,
  UserSummary,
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
  NetworkError,
  uploadBlob as uploadBlobRest,
} from './client'
import {
  clearAppearancePatch,
  hasQueuedAppearancePatch,
  hasQueuedCreations,
  isNetworkError,
  isUnsyncedDocument,
  listQueuedBlobUploads,
  mergeAppearancePayloads,
  readAppearancePatch,
  readDocumentMutations,
  readPropertyPatches,
  readTrashMutations,
  removeDocumentMutation,
  removePropertyPatch,
  removeTrashMutation,
  type DocumentMutation,
} from './offline'
import { isSessionEndedError, reportSessionEnded } from './sessionEnd'
import {
  discardUpdatesRequiring,
  documentSynced,
  replayPendingContent,
  subscribeAccess as subscribeAccessTransport,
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
  workspaceCoreReplaceUsers,
  workspaceCoreSetMyAppearance,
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

/** Result of `WorkspaceClient.uploadBlob` (FR-REL-047, DR-0111). */
export interface StoredBlob {
  id: DocumentId
  name: string | null
  media_type: string
  size: number
  sha256: string | null
  /** True when the bytes were queued on this device to upload later. */
  queued: boolean
}

export interface WorkspaceClientOptions {
  isOnline: () => boolean
  /**
   * FR-SESSION-020: whether the queued changes may be sent now. They belong
   * to the device owner and wait until that account is confirmed.
   */
  canReplay?: () => boolean
  /**
   * FR-SESSION-012, FR-SESSION-014: whether the device holds a previous
   * owner's data on hold; public refreshes must not overwrite `WorkspaceCore`
   * caches while true.
   */
  isDeviceDataOnHold?: () => boolean
  onOffline?: () => void
  onMutationRejected?: (error: unknown) => void
  /** The server accepted a document that was made on this device. */
  onDocumentSynced?: (id: DocumentId) => void
  /** The server accepted a queued structural property patch (FR-REL-049). */
  onDocumentUpdated?: (document: DocumentSummary) => void
  /** The server permanently refused a queued structural property patch (FR-REL-049). */
  onPropertyPatchRejected?: (id: DocumentId, error: unknown) => void
  /** The server accepted a queued appearance update on replay (FR-REL-044). */
  onAppearanceSynced?: (appearance: UserAppearance) => void
  /** The server permanently refused a queued appearance update on replay (FR-REL-044). */
  onAppearanceRejected?: (error: unknown) => void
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
  /**
   * The signed-in active owner allowed to read/reconcile owner-scoped local
   * blob metadata and cached bytes (`FR-IMAGE-069`, `FR-FILE-019`,
   * `FR-SESSION-011`, `FR-SESSION-020`). Returns `null` when signed out, in
   * public mode, or while `deviceDataOnHold()` is active.
   */
  activeOwner?: () => string | null
  /** Optional in-memory blob fallback for resyncing cleaned-up blobs (DR-0092). */
  fallbackBlob?: (blob: DocumentId) => Blob | undefined
  /** Queued images and references the server refused and that were dropped. */
  onBlobsRejected?: (rejected: RejectedBlob[]) => void
}

/**
 * Chooses the remote or local adapter and falls back when a request discovers
 * the network is gone. Callers never branch on connectivity themselves.
 */
export class WorkspaceClient implements WorkspaceSocket {
  private readonly remote = new RemoteWorkspaceSocket()
  private readonly local: LocalWorkspaceSocket
  private flushing = false
  private documentFlush: Promise<boolean> | null = null
  private postFlush: Promise<void> = Promise.resolve()
  private appearanceFlush: Promise<boolean> | null = null
  private appearanceEpoch = 0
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
  /**
   * FR-IMAGE-063: non-blob documents created/cloned/batched offline that were
   * accepted by the server and should have their referenced blobs verified
   * once held content has been released.
   */
  private readonly syncedDocumentsForBlobs: DocumentId[] = []

  constructor(private readonly options: WorkspaceClientOptions) {
    this.local = new LocalWorkspaceSocket(() => this.deviceOwner())
  }

  get kind(): 'remote' | 'local' {
    return this.options.isOnline() ? 'remote' : 'local'
  }

  /** The device owner's user id, or null when unowned. */
  deviceOwner(): string | null {
    return this.options.deviceOwner?.() ?? null
  }

  /**
   * The active signed-in owner permitted to access owner-scoped local blob
   * data (`FR-IMAGE-069`, `FR-FILE-019`, `FR-SESSION-020`). Falls back to
   * `deviceOwner()` when the caller did not supply a separate session gate.
   */
  private activeOwner(): string | null {
    return this.options.activeOwner
      ? this.options.activeOwner()
      : this.deviceOwner()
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
    handler: (
      relations: AccessRelation[],
      meta?: { livePush: boolean },
    ) => void,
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

  /** Structural document property patches waiting for the server (FR-REL-049). */
  pendingPropertyPatches(): number {
    return readPropertyPatches().length
  }

  /** Queued appearance preference patch waiting for the server (FR-REL-044). */
  pendingAppearance(): number {
    return hasQueuedAppearancePatch() ? 1 : 0
  }

  /**
   * DR-0022, DR-0111: tell the server about queued document creations,
   * structural property patches, and trash changes in order, then release held
   * CRDT updates, drain queued blobs, and flush any queued appearance patch.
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
      // FR-SYNC-011: content was held while any creation was queued; with
      // none left it goes now. A flush cut short keeps holding it.
      const content = hasQueuedCreations()
        ? Promise.resolve()
        : this.releaseHeldContent()
      // FR-IMAGE-032, FR-IMAGE-063, FR-REL-044: reconcile blobs referenced by
      // newly synced offline documents, drain queued uploads/references, and
      // replay any queued appearance update unless this flush was cut short.
      if (!this.documentFlushStopped) {
        this.postFlush = content
          .then(() => this.reconcileSyncedCreations())
          .then(() => this.flushBlobQueue())
          .catch(() => undefined)
        void this.postFlush.then(() => this.flushAppearancePatch())
      }
    })
    return this.documentFlush
  }

  /**
   * DR-0022, DR-0111: replay all queued workspace mutations sequentially
   * (creations -> property patches -> trash -> held CRDT updates -> blob
   * reconciliation/uploads -> appearance patch), returning whether anything
   * synced.
   */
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
    return documentChanged || appearanceChanged
  }

  /** FR-SYNC-011: send the content held while creations were queued. */
  private releaseHeldContent(): Promise<void> {
    for (const id of this.syncedAwaitingContent.splice(0)) {
      this.options.onDocumentSynced?.(id)
    }
    return replayPendingContent()
  }

  /** FR-IMAGE-063: enqueue blob checks for offline-created documents just synced. */
  private async reconcileSyncedCreations(): Promise<void> {
    if (!this.canReplay() || hasQueuedCreations()) return
    const ids = this.syncedDocumentsForBlobs.splice(0)
    if (ids.length === 0) return
    const owner = this.deviceOwner()
    for (const id of ids) {
      await reconcileDocumentBlobs(id, owner, this.options.fallbackBlob)
    }
  }

  /**
   * FR-IMAGE-063: verify blobs referenced by a synced offline document and
   * drain the blob queue if any locally cached blob needs checking or resync.
   */
  async reconcileDocumentBlobs(documentId: DocumentId): Promise<void> {
    if (!this.canReplay() || hasQueuedCreations()) return
    const queued = await reconcileDocumentBlobs(
      documentId,
      this.deviceOwner(),
      this.options.fallbackBlob,
    )
    if (queued) await this.flushBlobQueue()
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
      create: () =>
        this.createDocument(pendingBlobProperties(file, page), blob),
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
   * FR-IMAGE-032–FR-IMAGE-034, FR-REL-047: send the queued images and GraphQL
   * references once the owner is confirmed and every document made on this
   * device before them is on the server.
   */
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
      // After a server error, or another tab's drain: through these checks
      // again, so nothing goes while offline, signed out, or behind a
      // queued creation.
      retry: () => {
        void this.flushBlobQueue()
      },
    })
  }

  /**
   * FR-REL-044, FR-THEME-023: replay a queued appearance patch once online and
   * owner-confirmed. Preserves the patch across network errors, ended sessions,
   * and transient server failures; drops and reverts on permanent refusal.
   */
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
        if (isServerFailure(error)) return false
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
          if (entry.properties.content_type !== 'blob') {
            this.syncedDocumentsForBlobs.push(entry.id)
          }
        }
        this.creationRetryDelay = CREATION_RETRY_BASE_MS
        this.creationFailures = 0
        applied = true
      }
      // Structural property patches made offline, in order, once every
      // created document exists (FR-REL-049, DR-0111).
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
          if (isServerFailure(error)) {
            this.documentFlushStopped = true
            this.scheduleCreationRetry()
            return applied
          }
          // Permanently refused (e.g. target trashed or access revoked): drop
          // the patch and report so later queued changes continue.
          removePropertyPatch(patch)
          this.options.onPropertyPatchRejected?.(patch.id, error)
        }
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
            this.documentFlushStopped = true
            this.options.onOffline?.()
            return applied
          }
          if (isSessionEndedError(error)) {
            this.documentFlushStopped = true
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

  /**
   * FR-PROFILE-007, FR-PROFILE-008: the server's list while online; the
   * device's when offline or the request finds the network gone.
   */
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

  /**
   * FR-BLOB-050–052, FR-IMAGE-067–068, FR-FILE-017–018, DR-0110: list,
   * search, and cursor-paginate uploaded blobs via GraphQL (server online,
   * local WASM GraphQL offline or on network fallback).
   */
  async listUploadedBlobs(
    options: UploadedBlobsQueryOptions = {},
  ): Promise<Page<UploadedBlobItem>> {
    return (await this.queryUploadedBlobs(options)).page
  }

  /**
   * As `listUploadedBlobs`, and whether the server answered so the picker UI
   * can surface offline mode when it falls back to local WASM GraphQL.
   */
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

    // FR-SESSION-020: only write server results into `WorkspaceCore` once the
    // active owner is confirmed so a switched session never stamps another
    // account's blobs under the previous device owner.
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

  /** Record a stored uploaded blob in the local WASM GraphQL catalog (FR-IMAGE-068). */
  rememberUploadedBlob(record: UploadedBlobRecord): Promise<void> {
    return workspaceCoreUpsertUploadedBlobs([record])
  }

  /** Look up locally remembered image dimensions for a mirrored upload. */
  async uploadedBlobDimensions(
    id: DocumentId,
  ): Promise<{ width: number; height: number } | null> {
    const meta = await workspaceCoreUploadedBlobMeta(id)
    return meta?.width !== undefined && meta.height !== undefined
      ? { width: meta.width, height: meta.height }
      : null
  }

  /**
   * FR-IMAGE-069, FR-FILE-019, DR-0110: read locally cached bytes strictly
   * when `WorkspaceCore` confirms the active signed-in device owner uploaded `id`.
   */
  readOwnedCachedBlob(id: DocumentId): Promise<Blob | null> {
    return readOwnedCachedBlob(id, this.activeOwner())
  }

  /**
   * Best-effort background warm-up after workspace boot when online and owner
   * is confirmed so recent uploads are mirrored in `WorkspaceCore` before going
   * offline (`FR-IMAGE-068`, `FR-SESSION-020`).
   */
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
      // Best-effort offline catalog warm-up.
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

  /** Keep the cached directory aligned after online-only admin GraphQL edits. */
  async syncCachedUsers(users: readonly UserSummary[]): Promise<void> {
    await workspaceCoreReplaceUsers(users).catch(() => undefined)
  }

  /** Keep the cached groups aligned after online-only admin GraphQL edits. */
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

  /**
   * FR-REL-044, FR-THEME-023: never let stale server state overwrite pending
   * offline appearance edits; flush queued changes first when replay is
   * allowed, and return the optimistic local appearance while anything remains
   * queued or raced in flight.
   */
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

  /**
   * FR-REL-047, FR-IMAGE-033, FR-IMAGE-062: register `documentId` as a
   * referrer of `blobId` over GraphQL, queueing automatically when offline,
   * when `documentId` is unsynced, when `blobId` still has a queued upload, or
   * when the session ended; attempts local-cache resync on `NOT_FOUND`.
   */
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

  /**
   * FR-IMAGE-065, FR-REL-047: one-shot restore attempt for a missing blob using
   * local cached bytes and GraphQL `Mutation.addBlobReference`.
   */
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

  /**
   * FR-REL-047, FR-IMAGE-005, FR-IMAGE-030, FR-FILE-002, FR-FILE-005: upload
   * binary bytes over REST `POST /api/blobs` while online (caching locally for
   * 404 resync), falling back to `queueBlobUpload` when offline, when `page`
   * is unsynced, or when the upload receives no answer (`NetworkError`).
   */
  async uploadBlob(
    file: Blob & { name?: string },
    page: DocumentId,
  ): Promise<StoredBlob> {
    if (this.options.isOnline() && !isUnsyncedDocument(page)) {
      try {
        const uploaded = await uploadBlobRest(file, { document: page })
        // FR-IMAGE-061: keep a local hash-deduplicated copy for offline resync.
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
        // FR-IMAGE-007: only an upload that got no answer is queued.
        if (!(error instanceof NetworkError)) throw error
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
}
