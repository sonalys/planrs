import { type DocumentId, isDocumentId } from '@/lib/models/ids'
import type { BlobQueueEvent, QueuedImageStatus } from '@/lib/models/page/image'
import type { UploadedBlobRecord } from '@/lib/models/types'
import { ApiError, blobName, NetworkError, uploadBlob } from './client'
import { graphqlErrorStatus } from './errors'
import { graphqlRequest } from './graphql'
import { snapshotBlobIds } from './documentBlobs'
import {
  cacheLocalBlob,
  hasAnyCachedBlobs,
  hasQueuedBlobReference,
  isNetworkError,
  newUpdateKey,
  onDeviceDataClear,
  putQueuedBlob,
  type QueuedBlobRecord,
  readCachedBlob,
  readCachedBlobEntry,
  readCachedState,
  readDocumentMutations,
  readQueuedBlob,
  readQueuedBlobKeys,
  readQueuedBlobReferences,
  readQueuedBlobUpload,
  readQueuedBlobUploadKey,
  removeQueuedBlob,
  snapshotFromState,
} from './offline'
import { isSessionEndedError, reportSessionEnded } from './sessionEnd'

/**
 * Images inserted while the server could not be reached, and blob
 * references that could not be sent, waiting on this device (DR-0045,
 * FR-IMAGE-030–FR-IMAGE-034). Records live in the offline database's
 * `blobs` store and are sent one at a time, in the order queued.
 */

/** What an image queued on this device is doing (FR-IMAGE-038). */
export type { QueuedImageStatus }

const BLOB_QUEUE_EVENTS: ReadonlySet<string> = new Set<BlobQueueEvent>([
  'uploading',
  'waiting',
  'sent',
  'dropped',
])

type BlobQueueListener = (blob: DocumentId, event: BlobQueueEvent) => void

const listeners = new Set<BlobQueueListener>()
/** Uploads this tab is sending right now. */
const sending = new Set<DocumentId>()
/** Uploads another tab of this device said it is sending (FR-IMAGE-038). */
const sendingElsewhere = new Set<DocumentId>()
/**
 * Uploads stored whose pending blob document is not created yet: the drain
 * leaves them, so an upload never creates the document first. This tab's
 * own; the prepare lock covers the other tabs where Web Locks exist.
 */
const preparing = new Set<DocumentId>()

/**
 * FR-IMAGE-032: one tab of the device sends the queue at a time. Held by the
 * tab that drains, for the whole drain.
 */
const QUEUE_LOCK = 'planrs-blob-queue'
/**
 * Held by a tab while it stores an image and makes its pending blob document
 * (`queueBlobUpload`), so no tab uploads the image before the document is
 * made: the upload would make the document itself.
 */
const PREPARE_LOCK = 'planrs-blob-prepare:'

/** The Web Locks API; absent outside secure contexts and in old browsers. */
function webLocks(): LockManager | null {
  if (typeof navigator === 'undefined') return null
  return (navigator.locks as LockManager | undefined) ?? null
}

/**
 * The other tabs of this device: the tab that sends the queue tells them how
 * each upload goes, so their blocks' labels follow it too (FR-IMAGE-038).
 */
const otherTabs: BroadcastChannel | null =
  typeof BroadcastChannel === 'undefined'
    ? null
    : new BroadcastChannel('planrs-blob-queue')

function notify(blob: DocumentId, event: BlobQueueEvent): void {
  for (const listener of listeners) listener(blob, event)
}

otherTabs?.addEventListener('message', (message: MessageEvent<unknown>) => {
  const data = message.data as { blob?: unknown; event?: unknown } | null
  const blob = data?.blob
  const event = data?.event
  if (!isDocumentId(blob) || typeof event !== 'string') return
  if (!BLOB_QUEUE_EVENTS.has(event)) return
  if (event === 'uploading') sendingElsewhere.add(blob)
  else sendingElsewhere.delete(blob)
  notify(blob, event as BlobQueueEvent)
})

/** Follow the queued images' progress; returns the unsubscribe. */
export function watchBlobQueue(listener: BlobQueueListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function emit(blob: DocumentId, event: BlobQueueEvent): void {
  notify(blob, event)
  otherTabs?.postMessage({ blob, event })
}

/**
 * This tab now sends the queue, so no other tab does: an upload another
 * tab said it was sending (it may have closed meanwhile) is waiting again.
 */
function forgetOtherTabs(): void {
  for (const blob of [...sendingElsewhere]) {
    sendingElsewhere.delete(blob)
    notify(blob, 'waiting')
  }
}

export function queuedImageStatus(blob: DocumentId): QueuedImageStatus {
  return sending.has(blob) || sendingElsewhere.has(blob) ? 'uploading' : 'waiting'
}

/** The first wait before sending again after a server error (FR-IMAGE-032). */
const FIRST_RETRY_MS = 5_000
/** Each wait doubles, up to this one. */
const LAST_RETRY_MS = 5 * 60_000
/**
 * An answer the page cannot read (`UnexpectedResponseError`), or an error of
 * no known kind, may come from the record rather than the server. It is
 * tried again like a server error, but the record is dropped as refused
 * when its upload or reference failed this way this many times, so it never
 * holds the queue for good.
 */
const UNEXPECTED_LIMIT = 5

let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryDelay = FIRST_RETRY_MS
/** Unexpected failures per queued record, by key; a reload starts over. */
const unexpectedFailures = new Map<string, number>()
/**
 * FR-IMAGE-065: `(blob, document)` pairs already attempted by an open block's
 * one-shot 404 restore during this online session, so a server refusal (`403`)
 * is never repeated on every retry tick.
 */
const attemptedBlockRestores = new Set<string>()
/** In-flight `cacheBlobData` writes, awaited before concluding a blob is absent. */
const pendingCacheWrites = new Map<DocumentId, Promise<unknown>>()

function cancelRetry(): void {
  if (retryTimer !== null) clearTimeout(retryTimer)
  retryTimer = null
}

/** No wait is due: back to the first one. */
function resetRetry(): void {
  cancelRetry()
  retryDelay = FIRST_RETRY_MS
}

function scheduleRetry(retry: () => void): void {
  cancelRetry()
  const delay = retryDelay
  retryDelay = Math.min(retryDelay * 2, LAST_RETRY_MS)
  retryTimer = setTimeout(() => {
    retryTimer = null
    retry()
  }, delay)
}

// The wait is cancelled when the device goes offline (the connection coming
// back sends the queue) and when its data is cleared. A sign-out reloads the
// page; an ended session stops the drain without a wait (FR-SESSION-011).
onDeviceDataClear(() => {
  resetRetry()
  unexpectedFailures.clear()
  attemptedBlockRestores.clear()
  pendingCacheWrites.clear()
})
if (typeof window !== 'undefined') {
  window.addEventListener('offline', () => {
    resetRetry()
    attemptedBlockRestores.clear()
  })
}

/**
 * FR-IMAGE-061: keep a local hash-deduplicated copy of an uploaded or
 * downloaded blob on this device so it can be re-synced if the server later
 * cleans up the unreferenced blob before an offline document using it syncs.
 */
export function cacheBlobData(
  blob: DocumentId,
  data: Blob & { name?: string },
  meta: { name?: string; mediaType?: string; owner: string | null },
): Promise<string | null> {
  const previous = pendingCacheWrites.get(blob) ?? Promise.resolve()
  const write = previous
    .catch(() => undefined)
    .then(async () => {
      try {
        const bytes = await data.arrayBuffer()
        return await cacheLocalBlob({
          blob,
          bytes,
          name: blobName(meta.name ?? data.name ?? ''),
          media_type: mediaType(meta.mediaType ?? data.type),
          owner: meta.owner,
        })
      } catch {
        return null
      }
    })
  pendingCacheWrites.set(blob, write)
  void write.finally(() => {
    if (pendingCacheWrites.get(blob) === write) pendingCacheWrites.delete(blob)
  })
  return write
}

/** Await any in-flight `cacheBlobData` write for `blob` before reading it. */
async function awaitPendingCache(blob: DocumentId): Promise<void> {
  const pending = pendingCacheWrites.get(blob)
  if (pending) await pending.catch(() => undefined)
}
/** The bytes of an image queued on this device, or null (FR-IMAGE-031). */
export async function readQueuedImage(blob: DocumentId): Promise<Blob | null> {
  const record = await readQueuedBlobUpload(blob)
  if (!record?.bytes) return null
  return new Blob([record.bytes], { type: record.media_type })
}

/**
 * Whether this device still holds `blob`'s bytes for upload, answered
 * without reading them.
 */
export async function hasQueuedUpload(blob: DocumentId): Promise<boolean> {
  try {
    return (await readQueuedBlobUploadKey(blob)) !== null
  } catch {
    return false
  }
}

/**
 * The device could not keep an image's bytes to upload later: its storage
 * is full or unavailable (FR-IMAGE-035). Other failures of
 * `queueBlobUpload` are the pending blob document's.
 */
export class QueueStorageError extends Error {
  constructor(cause: unknown) {
    super('The device could not keep the image to upload later', { cause })
    this.name = 'QueueStorageError'
  }
}

const MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/

/**
 * The media type the server records (FR-BLOB-002): lowercased, without
 * parameters, and `application/octet-stream` for anything else, so a
 * pending blob document is not refused for it (FR-BLOB-019).
 */
function mediaType(type: string): string {
  const bare = type.split(';')[0]?.trim().toLowerCase() ?? ''
  return MEDIA_TYPE.test(bare) ? bare : 'application/octet-stream'
}

/**
 * The properties of an image's pending blob document (FR-BLOB-019): only
 * these, the page as its one referrer; the server sets its state.
 */
export function pendingBlobProperties(
  file: Blob & { name?: string },
  page: DocumentId,
): Record<string, unknown> {
  const name = blobName(file.name ?? '')
  return {
    content_type: 'blob',
    referrers: [page],
    ...(name === '' ? {} : { name }),
    media_type: mediaType(file.type),
  }
}

/**
 * FR-IMAGE-030, FR-IMAGE-035: keep `file` on the device to upload as `blob`
 * for `page`, then make its pending blob document with `create`. The bytes
 * are stored first, so a device that cannot keep them makes no document;
 * when `create` fails the bytes are dropped again. Rejects in both cases:
 * with a `QueueStorageError` when the bytes could not be kept, and with
 * `create`'s own error otherwise.
 */
export async function queueBlobUpload(
  file: Blob & { name?: string },
  target: {
    blob: DocumentId
    page: DocumentId
    owner: string | null
    create: () => Promise<unknown>
  },
): Promise<void> {
  const bytes = await file.arrayBuffer()
  const record: QueuedBlobRecord = {
    key: newUpdateKey(),
    kind: 'upload',
    blob: target.blob,
    document: target.page,
    name: blobName(file.name ?? ''),
    media_type: mediaType(file.type),
    size: bytes.byteLength,
    bytes,
    owner: target.owner,
    queuedAt: Date.now(),
  }
  const prepare = async (): Promise<void> => {
    try {
      await putQueuedBlob(record)
    } catch (error) {
      throw new QueueStorageError(error)
    }
    try {
      await target.create()
    } catch (error) {
      await removeQueuedBlob(record.key).catch(() => undefined)
      throw error
    }
  }
  preparing.add(target.blob)
  try {
    // Held from storing the bytes until the document is made, so a tab that
    // finds the record stored but the lock taken leaves it (`prepared`).
    const locks = webLocks()
    if (locks) await locks.request(`${PREPARE_LOCK}${target.blob}`, prepare)
    else await prepare()
  } finally {
    preparing.delete(target.blob)
  }
}

/**
 * Whether `blob`'s pending blob document is made, as far as this device
 * knows: no tab is still storing the image (`queueBlobUpload`). Asked only
 * once its record was read: a stored record is past `put`, so a free
 * prepare lock means the document was made, or the record removed.
 */
async function prepared(blob: DocumentId): Promise<boolean> {
  if (preparing.has(blob)) return false
  const locks = webLocks()
  if (!locks) return true
  return locks.request(
    `${PREPARE_LOCK}${blob}`,
    { ifAvailable: true },
    (lock) => lock !== null,
  )
}

/**
 * Forget the queued upload of `blob`, for an image whose block was not
 * added after all. Best effort: its pending blob document stays until the
 * server removes it (FR-BLOB-032).
 */
export async function dropQueuedUpload(blob: DocumentId): Promise<void> {
  try {
    const key = await readQueuedBlobUploadKey(blob)
    if (key !== null) await removeQueuedBlob(key)
  } catch {
    // Storage that cannot be read holds nothing to drop.
  }
}

/** FR-IMAGE-033: send the reference of `blob` by `document` later. */
export async function queueBlobReference(target: {
  blob: DocumentId
  document: DocumentId
  owner: string | null
  silent?: boolean
}): Promise<void> {
  await putQueuedBlob({
    key: newUpdateKey(),
    kind: 'reference',
    blob: target.blob,
    document: target.document,
    name: '',
    media_type: '',
    size: 0,
    owner: target.owner,
    queuedAt: Date.now(),
    ...(target.silent ? { silent: true } : {}),
  })
}

/**
 * FR-IMAGE-063: scan a synced offline document's snapshot and enqueue a silent
 * reference check for every referenced blob whose content this device holds
 * locally for `owner`, so any blob cleaned up on the server while offline is
 * re-uploaded when the blob queue drains. Resolves to whether at least one
 * check was queued.
 */
export async function reconcileDocumentBlobs(
  documentId: DocumentId,
  owner: string | null,
  fallbackBlob?: (blob: DocumentId) => Blob | undefined,
): Promise<boolean> {
  try {
    const hasCached = await hasAnyCachedBlobs()
    if (!hasCached && !fallbackBlob && pendingCacheWrites.size === 0) {
      return false
    }
    const state = await readCachedState(documentId)
    if (!state || state.length === 0) return false
    const snapshot = await snapshotFromState(state, documentId)
    const blobs = snapshotBlobIds(snapshot)
    if (blobs.length === 0) return false
    let queued = false
    for (const blob of blobs) {
      await awaitPendingCache(blob)
      const upload = await readQueuedBlobUpload(blob).catch(() => null)
      if (upload && upload.document === documentId) continue
      const cached = await readCachedBlobEntry(blob, owner)
      const inMemory = !cached ? fallbackBlob?.(blob) : undefined
      if (!cached && !inMemory && !upload) continue
      if (await hasQueuedBlobReference(blob, documentId).catch(() => false)) {
        continue
      }
      await queueBlobReference({
        blob,
        document: documentId,
        owner,
        silent: true,
      })
      queued = true
    }
    return queued
  } catch {
    return false
  }
}

/**
 * Local bytes and metadata for `blob` available on this device for `owner`:
 * checks the SHA-256 local blob cache first, then an optional in-memory
 * fallback (such as `shownImages`).
 */
async function readLocalBlobContent(
  blob: DocumentId,
  owner: string | null,
  fallbackBlob?: (blob: DocumentId) => Blob | undefined,
): Promise<{ bytes: ArrayBuffer; name: string; media_type: string } | null> {
  await awaitPendingCache(blob)
  const cached = await readCachedBlob(blob, owner)
  if (cached) {
    return {
      bytes: cached.bytes,
      name: cached.name,
      media_type: cached.media_type,
    }
  }
  const memory = fallbackBlob?.(blob)
  if (!memory) return null
  try {
    const bytes = await memory.arrayBuffer()
    return {
      bytes,
      name: '',
      media_type: mediaType(memory.type),
    }
  } catch {
    return null
  }
}

function isOfflineError(error: unknown): boolean {
  return (
    error instanceof NetworkError ||
    (!(error instanceof ApiError) && isNetworkError(error))
  )
}

function isNotFoundError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 404 || error.code === 'NOT_FOUND')
  )
}

function isForbiddenError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    graphqlErrorStatus(error.code, error.message, error.status) === 403
  )
}

function isServerError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status >= 500 || error.code === 'INTERNAL')
  )
}

/**
 * FR-GRAPHQL-057, FR-REL-047: default GraphQL `addBlobReference` sender used
 * when a caller does not inject a custom transport.
 */
async function sendGraphqlBlobReference(
  blob: DocumentId,
  document: DocumentId,
): Promise<void> {
  try {
    await graphqlRequest<{ addBlobReference: boolean }>(
      `mutation AddBlobReference($blobId: String!, $documentId: String!) {
        addBlobReference(blobId: $blobId, documentId: $documentId)
      }`,
      { blobId: blob, documentId: document },
    )
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new NetworkError(error)
  }
}

/**
 * FR-IMAGE-065: one-shot restore attempt for a writable online image block
 * that received `404` while this device holds the blob's bytes for `owner`.
 * Returns true when the blob was recreated or referenced on the server.
 */
export async function restoreMissingBlob(
  blob: DocumentId,
  document: DocumentId,
  owner: string | null,
  fallbackBlob?: (blob: DocumentId) => Blob | undefined,
  addReference: (
    blob: DocumentId,
    document: DocumentId,
  ) => Promise<void> = sendGraphqlBlobReference,
): Promise<boolean> {
  const attemptKey = `${blob}\0${document}`
  if (attemptedBlockRestores.has(attemptKey)) return false
  const local = await readLocalBlobContent(blob, owner, fallbackBlob)
  if (!local) return false
  attemptedBlockRestores.add(attemptKey)
  try {
    const uploaded = await uploadBlob(
      new Blob([local.bytes], { type: local.media_type }),
      {
        document,
        id: blob,
        name: local.name,
      },
    )
    if (!uploaded.created) {
      // 200 OK replay: ensure `document` is listed as a referrer.
      await addReference(blob, document)
    }
    emit(blob, 'sent')
    return true
  } catch (error) {
    if (isForbiddenError(error)) {
      // Another collaborator may have concurrently restored `blob`.
      try {
        await addReference(blob, document)
        emit(blob, 'sent')
        return true
      } catch {
        return false
      }
    }
    if (isOfflineError(error)) {
      // Allow trying again once connectivity returns.
      attemptedBlockRestores.delete(attemptKey)
    }
    return false
  }
}

/** A queued record the server refused, without its bytes. */
export type RejectedBlob = Omit<QueuedBlobRecord, 'bytes'>

export interface BlobQueueDrain {
  /**
   * The device owner, as confirmed by the server. A record queued by
   * another account is never sent (FR-IMAGE-034, FR-SESSION-020).
   */
  owner: string | null
  /** A request got no answer: the device is offline. */
  onOffline?: () => void
  /**
   * Once per drain, the records the server refused, which are dropped
   * (FR-IMAGE-032, FR-IMAGE-022).
   */
  onRejected?: (rejected: RejectedBlob[]) => void
  /**
   * Optional in-memory fallback (such as `shownImages`) when a blob's bytes
   * are currently displayed but were not persisted to IndexedDB.
   */
  fallbackBlob?: (blob: DocumentId) => Blob | undefined
  /**
   * Invoked after a queued upload is confirmed by the server so the caller
   * can mirror its metadata into `WorkspaceCore` (`FR-IMAGE-068`).
   */
  onUploaded?: (record: UploadedBlobRecord) => void | Promise<void>
  /**
   * Optional override for sending a blob reference (`WorkspaceClient` supplies
   * GraphQL `Mutation.addBlobReference`, FR-REL-047, DR-0111).
   */
  addReference?: (
    blob: DocumentId,
    document: DocumentId,
    options?: { priority?: 'low' },
  ) => Promise<void>
  /**
   * Send the queue again later, through the caller's own checks (online,
   * owner confirmed, no creation queued): after a growing wait when the
   * server failed (FR-IMAGE-032), and once another tab that was sending the
   * queue is done, as it may have read it before this tab added to it.
   * Without it, the queue waits for the next drain.
   */
  retry?: () => void
}

/**
 * How one record went: sent and confirmed; `later`, its blob document or
 * page is still queued for creation on this device; `stop`, nothing more
 * can be sent now (no connection, or the session ended), and the next
 * drain comes when that changes; `retry`, the server failed or answered
 * unexpectedly, and the queue is sent again after a growing wait; or
 * refused, and dropped.
 */
type Outcome = 'sent' | 'later' | 'stop' | 'retry' | 'refused'

/** How a drain ended: through the whole queue, stopped, or to retry. */
type DrainResult = 'done' | 'stop' | 'retry'

/** Whether the device still has the record's blob document or page queued. */
function waitsForCreation(record: QueuedBlobRecord): boolean {
  return readDocumentMutations().some(
    (entry) => entry.id === record.blob || entry.id === record.document,
  )
}

function outcomeOf(
  error: unknown,
  record: QueuedBlobRecord,
  options: BlobQueueDrain,
): Outcome {
  if (isOfflineError(error)) {
    options.onOffline?.()
    return 'stop'
  }
  // FR-SESSION-011: an ended session keeps the record until the owner is back.
  if (isSessionEndedError(error)) {
    reportSessionEnded()
    return 'stop'
  }
  if (error instanceof ApiError) {
    // FR-IMAGE-032: the server has not got the blob document or the page
    // only while the device still has it queued; once both were sent, the
    // server's `404` / `NOT_FOUND` is its answer, and the record is refused.
    if (isNotFoundError(error)) {
      return waitsForCreation(record) ? 'later' : 'refused'
    }
    // A failing server, not a refusal: sent again after a wait.
    if (isServerError(error)) return 'retry'
    return 'refused'
  }
  // An answer the page cannot read, or an error of no known kind.
  const failures = (unexpectedFailures.get(record.key) ?? 0) + 1
  unexpectedFailures.set(record.key, failures)
  return failures >= UNEXPECTED_LIMIT ? 'refused' : 'retry'
}

/**
 * FR-IMAGE-062: when adding a blob reference gets `404` / `NOT_FOUND`
 * after neither document is still queued for creation, re-upload the blob
 * under its original id if the device holds its content for `options.owner`.
 */
async function resyncMissingReference(
  record: QueuedBlobRecord,
  options: BlobQueueDrain,
): Promise<Outcome> {
  const sendReference = options.addReference ?? sendGraphqlBlobReference
  const local = await readLocalBlobContent(
    record.blob,
    options.owner,
    options.fallbackBlob,
  )
  if (!local) return 'refused'
  sending.add(record.blob)
  emit(record.blob, 'uploading')
  try {
    const uploaded = await uploadBlob(
      new Blob([local.bytes], { type: local.media_type }),
      {
        document: record.document,
        id: record.blob,
        name: local.name,
        priority: 'low',
      },
    )
    if (!uploaded.created) {
      // 200 OK replay (same account recreated it concurrently): ensure this
      // document is also added as a referrer.
      await sendReference(record.blob, record.document, { priority: 'low' })
    }
    emit(record.blob, 'sent')
    return 'sent'
  } catch (error) {
    if (isForbiddenError(error)) {
      // Another collaborator may have concurrently restored `blob` on a
      // shared document: retry adding the reference once.
      try {
        await sendReference(record.blob, record.document, {
          priority: 'low',
        })
        emit(record.blob, 'sent')
        return 'sent'
      } catch (retryError) {
        if (isNotFoundError(retryError)) {
          return 'refused'
        }
        return outcomeOf(retryError, record, options)
      }
    }
    return outcomeOf(error, record, options)
  } finally {
    sending.delete(record.blob)
  }
}

/**
 * FR-IMAGE-064: when a queued upload fails (`404` or `400`) because its
 * original page was deleted on the server, preserve its bytes in the local
 * blob cache and try uploading it for any surviving queued reference of the
 * same blob.
 */
async function fallbackUploadToSurvivingReferrer(
  record: QueuedBlobRecord,
  originalStatus: number,
  options: BlobQueueDrain,
): Promise<Outcome> {
  if (!record.bytes) return 'refused'
  const sendReference = options.addReference ?? sendGraphqlBlobReference
  const cachedSha = await cacheLocalBlob({
    blob: record.blob,
    bytes: record.bytes,
    name: record.name,
    media_type: record.media_type,
    owner: record.owner ?? options.owner,
  }).catch(() => null)
  const references = await readQueuedBlobReferences(record.blob).catch(() => [])
  const candidates = references.filter(
    (candidate) =>
      candidate.document !== record.document &&
      (candidate.owner === null || candidate.owner === options.owner) &&
      !waitsForCreation(candidate),
  )
  for (const candidate of candidates) {
    if (originalStatus === 400) {
      // Pending blob still exists with its deleted original referrer stripped:
      // attach the surviving referrer first so `POST /api/blobs?id=...` accepts it.
      try {
        await sendReference(record.blob, candidate.document, {
          priority: 'low',
        })
      } catch (error) {
        if (isOfflineError(error)) {
          options.onOffline?.()
          return 'stop'
        }
        if (isSessionEndedError(error)) {
          reportSessionEnded()
          return 'stop'
        }
        if (isServerError(error)) return 'retry'
        // `404` / `NOT_FOUND` means the pending blob itself was purged too; proceed to POST.
        if (!isNotFoundError(error)) continue
      }
    }
    try {
      const uploaded = await uploadBlob(
        new Blob([record.bytes], { type: record.media_type }),
        {
          document: candidate.document,
          id: record.blob,
          name: record.name,
          priority: 'low',
        },
      )
      if (!uploaded.created) {
        await sendReference(record.blob, candidate.document, {
          priority: 'low',
        })
      }
      await Promise.resolve(
        options.onUploaded?.({
          id: record.blob,
          name: uploaded.name ?? (record.name || null),
          media_type: uploaded.media_type || record.media_type,
          size: Number.isFinite(uploaded.size) ? uploaded.size : record.size,
          sha256: uploaded.sha256 ?? cachedSha ?? '',
          created_at: new Date(record.queuedAt).toISOString(),
          owner: record.owner ?? options.owner,
        }),
      ).catch(() => undefined)
      return 'sent'
    } catch (error) {
      if (isOfflineError(error)) {
        options.onOffline?.()
        return 'stop'
      }
      if (isSessionEndedError(error)) {
        reportSessionEnded()
        return 'stop'
      }
      if (isServerError(error)) return 'retry'
    }
  }
  return 'refused'
}

async function send(
  record: QueuedBlobRecord,
  options: BlobQueueDrain,
): Promise<Outcome> {
  const sendReference = options.addReference ?? sendGraphqlBlobReference
  if (record.kind === 'reference') {
    try {
      await sendReference(record.blob, record.document, { priority: 'low' })
      return 'sent'
    } catch (error) {
      if (isNotFoundError(error)) {
        if (waitsForCreation(record)) return 'later'
        return resyncMissingReference(record, options)
      }
      return outcomeOf(error, record, options)
    }
  }
  if (!record.bytes) return 'refused'
  sending.add(record.blob)
  emit(record.blob, 'uploading')
  try {
    // FR-BLOB-018: the pending document is filled; a replay changes nothing.
    const uploaded = await uploadBlob(
      new Blob([record.bytes], { type: record.media_type }),
      {
        document: record.document,
        id: record.blob,
        name: record.name,
        priority: 'low',
      },
    )
    // FR-IMAGE-061: retain a SHA-256 deduplicated local copy after upload.
    const cachedSha = await cacheLocalBlob({
      blob: record.blob,
      bytes: record.bytes,
      name: uploaded.name ?? record.name,
      media_type: uploaded.media_type || record.media_type,
      owner: record.owner,
    }).catch(() => null)
    // FR-IMAGE-068: let the caller mirror confirmed upload metadata into
    // `WorkspaceCore` so it remains searchable offline after leaving the queue.
    await Promise.resolve(
      options.onUploaded?.({
        id: record.blob,
        name: uploaded.name ?? (record.name || null),
        media_type: uploaded.media_type || record.media_type,
        size: Number.isFinite(uploaded.size) ? uploaded.size : record.size,
        sha256: uploaded.sha256 ?? cachedSha ?? '',
        created_at: new Date(record.queuedAt).toISOString(),
        owner: record.owner ?? options.owner,
      }),
    ).catch(() => undefined)
    return 'sent'
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.status === 404 || error.status === 400) &&
      !waitsForCreation(record)
    ) {
      return fallbackUploadToSurvivingReferrer(record, error.status, options)
    }
    return outcomeOf(error, record, options)
  } finally {
    sending.delete(record.blob)
  }
}

function withoutBytes(record: QueuedBlobRecord): RejectedBlob {
  const { bytes: _bytes, ...rest } = record
  return rest
}

async function drainOnce(options: BlobQueueDrain): Promise<DrainResult> {
  const rejected: RejectedBlob[] = []
  try {
    // A blob whose upload waits keeps its later references waiting too.
    const held = new Set<DocumentId>()
    for (const key of await readQueuedBlobKeys()) {
      const record = await readQueuedBlob(key)
      if (!record) continue
      if (
        held.has(record.blob) ||
        // FR-IMAGE-034: never sent as another account.
        (record.owner !== null && record.owner !== options.owner) ||
        // FR-IMAGE-030: its pending blob document is still being made.
        (record.kind === 'upload' && !(await prepared(record.blob)))
      ) {
        held.add(record.blob)
        continue
      }
      const outcome = await send(record, options)
      if (outcome === 'stop' || outcome === 'retry') {
        if (record.kind === 'upload') emit(record.blob, 'waiting')
        return outcome
      }
      if (outcome === 'later') {
        held.add(record.blob)
        if (record.kind === 'upload') emit(record.blob, 'waiting')
        continue
      }
      // FR-IMAGE-032: the device's copy goes only once the server has it.
      await removeQueuedBlob(record.key)
      unexpectedFailures.delete(record.key)
      // The server answered: a later failure waits the shortest time again.
      if (outcome === 'sent') retryDelay = FIRST_RETRY_MS
      if (outcome === 'refused' && !record.silent) {
        rejected.push(withoutBytes(record))
      }
      if (record.kind === 'upload') {
        emit(record.blob, outcome === 'sent' ? 'sent' : 'dropped')
      }
    }
    return 'done'
  } catch {
    // The device storage went away (cleared, or closed): nothing to send.
    return 'stop'
  } finally {
    if (rejected.length > 0) options.onRejected?.(rejected)
  }
}

/**
 * Run `drain` as the one tab of the device that sends the queue
 * (FR-IMAGE-032). Null when another tab is sending it. Without Web Locks
 * every tab drains, as the server takes a replayed upload or reference
 * without change (FR-BLOB-018).
 */
async function asSendingTab(
  drain: () => Promise<DrainResult>,
): Promise<DrainResult | null> {
  const locks = webLocks()
  if (!locks) return drain()
  return locks.request(QUEUE_LOCK, { ifAvailable: true }, (lock) => {
    if (!lock) return null
    forgetOtherTabs()
    return drain()
  })
}

/** A wait for the tab sending the queue is under way. */
let waitingForOtherTab = false

/**
 * Another tab sends the queue: once it is done, send again here, as that
 * tab may have read the queue before this one added to it.
 */
function afterOtherTab(retry: () => void): void {
  const locks = webLocks()
  if (!locks || waitingForOtherTab) return
  waitingForOtherTab = true
  void locks
    .request(QUEUE_LOCK, () => undefined)
    .finally(() => {
      waitingForOtherTab = false
    })
    .then(retry, () => undefined)
}

let draining: Promise<void> | null = null
let drainAgain = false

/**
 * FR-IMAGE-032, FR-IMAGE-033: send the queued uploads and references, one at
 * a time in the order queued, from one tab of the device at a time. A call
 * while a drain runs makes it go through the queue once more when it
 * finishes. After a server error the queue is sent again through
 * `options.retry`, 5 s later, then at doubling waits up to 5 min; the wait
 * goes back to 5 s once the server takes a record, and is cancelled when a
 * drain goes through the queue or stops (offline, session ended), when the
 * device goes offline, and when its data is cleared.
 */
export function drainBlobQueue(options: BlobQueueDrain): Promise<void> {
  if (draining) {
    drainAgain = true
    return draining
  }
  // This drain decides whether another is due.
  cancelRetry()
  const run = async (): Promise<DrainResult> => {
    let result: DrainResult
    do {
      drainAgain = false
      result = await drainOnce(options)
    } while (result === 'done' && drainAgain)
    return result
  }
  draining = asSendingTab(run)
    .then((result) => {
      if (result === null) {
        if (options.retry) afterOtherTab(options.retry)
      } else if (result === 'retry') {
        if (options.retry) scheduleRetry(options.retry)
      } else {
        resetRetry()
      }
    })
    .finally(() => {
      draining = null
      drainAgain = false
    })
  return draining
}
