import type { DocumentId } from '@/lib/models/ids'
import {
  addBlobReference,
  ApiError,
  blobName,
  NetworkError,
  uploadBlob,
} from './client'
import {
  newUpdateKey,
  putQueuedBlob,
  type QueuedBlobRecord,
  readQueuedBlob,
  readQueuedBlobKeys,
  readQueuedBlobUpload,
  removeQueuedBlob,
} from './offline'
import { isSessionEndedError, reportSessionEnded } from './sessionEnd'

/**
 * Images inserted while the server could not be reached, and blob
 * references that could not be sent, waiting on this device (DR-0043,
 * FR-IMAGE-030–FR-IMAGE-034). Records live in the offline database's
 * `blobs` store and are sent one at a time, in the order queued.
 */

/** What an image queued on this device is doing (FR-IMAGE-038). */
export type QueuedImageStatus = 'waiting' | 'uploading'

/** A change to one queued image, for the blocks that show it. */
type BlobQueueEvent = 'uploading' | 'waiting' | 'sent' | 'dropped'

type BlobQueueListener = (blob: DocumentId, event: BlobQueueEvent) => void

const listeners = new Set<BlobQueueListener>()
/** Uploads this tab is sending right now. */
const sending = new Set<DocumentId>()
/**
 * Uploads stored whose pending blob document is not created yet: the drain
 * leaves them, so an upload never creates the document first.
 */
const preparing = new Set<DocumentId>()

/** Follow the queued images' progress; returns the unsubscribe. */
export function watchBlobQueue(listener: BlobQueueListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function emit(blob: DocumentId, event: BlobQueueEvent): void {
  for (const listener of listeners) listener(blob, event)
}

export function queuedImageStatus(blob: DocumentId): QueuedImageStatus {
  return sending.has(blob) ? 'uploading' : 'waiting'
}

/** The bytes of an image queued on this device, or null (FR-IMAGE-031). */
export async function readQueuedImage(blob: DocumentId): Promise<Blob | null> {
  const record = await readQueuedBlobUpload(blob)
  if (!record?.bytes) return null
  return new Blob([record.bytes], { type: record.media_type })
}

/** Whether this device still holds `blob`'s bytes for upload. */
export async function hasQueuedUpload(blob: DocumentId): Promise<boolean> {
  try {
    return (await readQueuedBlobUpload(blob)) !== null
  } catch {
    return false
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
 * when `create` fails the bytes are dropped again. Rejects in both cases.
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
  preparing.add(target.blob)
  try {
    await putQueuedBlob(record)
    try {
      await target.create()
    } catch (error) {
      await removeQueuedBlob(record.key).catch(() => undefined)
      throw error
    }
  } finally {
    preparing.delete(target.blob)
  }
}

/**
 * Forget the queued upload of `blob`, for an image whose block was not
 * added after all. Best effort: its pending blob document stays until the
 * server removes it (FR-BLOB-032).
 */
export async function dropQueuedUpload(blob: DocumentId): Promise<void> {
  try {
    const record = await readQueuedBlobUpload(blob)
    if (record) await removeQueuedBlob(record.key)
  } catch {
    // Storage that cannot be read holds nothing to drop.
  }
}

/** FR-IMAGE-033: send the reference of `blob` by `document` later. */
export async function queueBlobReference(target: {
  blob: DocumentId
  document: DocumentId
  owner: string | null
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
  })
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
}

/**
 * How one record went: sent and confirmed; `later`, its document or page is
 * not on the server yet; `stop`, nothing more can be sent now; or refused.
 */
type Outcome = 'sent' | 'later' | 'stop' | 'refused'

function outcomeOf(error: unknown, options: BlobQueueDrain): Outcome {
  if (error instanceof NetworkError) {
    options.onOffline?.()
    return 'stop'
  }
  // FR-SESSION-011: an ended session keeps the record until the owner is back.
  if (isSessionEndedError(error)) {
    reportSessionEnded()
    return 'stop'
  }
  if (!(error instanceof ApiError)) return 'stop'
  if (error.status === 404) return 'later'
  // A failing server, not a refusal: try again on the next drain.
  if (error.status >= 500) return 'stop'
  return 'refused'
}

async function send(
  record: QueuedBlobRecord,
  options: BlobQueueDrain,
): Promise<Outcome> {
  if (record.kind === 'reference') {
    try {
      await addBlobReference(record.blob, record.document)
      return 'sent'
    } catch (error) {
      return outcomeOf(error, options)
    }
  }
  if (!record.bytes) return 'refused'
  sending.add(record.blob)
  emit(record.blob, 'uploading')
  try {
    // FR-BLOB-018: the pending document is filled; a replay changes nothing.
    await uploadBlob(new Blob([record.bytes], { type: record.media_type }), {
      document: record.document,
      id: record.blob,
      name: record.name,
    })
    return 'sent'
  } catch (error) {
    return outcomeOf(error, options)
  } finally {
    sending.delete(record.blob)
  }
}

function withoutBytes(record: QueuedBlobRecord): RejectedBlob {
  const { bytes: _bytes, ...rest } = record
  return rest
}

/** Resolves whether the whole queue was gone through. */
async function drainOnce(options: BlobQueueDrain): Promise<boolean> {
  const rejected: RejectedBlob[] = []
  try {
    // A blob whose upload waits keeps its later references waiting too.
    const held = new Set<DocumentId>()
    for (const key of await readQueuedBlobKeys()) {
      const record = await readQueuedBlob(key)
      if (!record) continue
      if (
        held.has(record.blob) ||
        preparing.has(record.blob) ||
        // FR-IMAGE-034: never sent as another account.
        (record.owner !== null && record.owner !== options.owner)
      ) {
        held.add(record.blob)
        continue
      }
      const outcome = await send(record, options)
      if (outcome === 'stop') {
        if (record.kind === 'upload') emit(record.blob, 'waiting')
        return false
      }
      if (outcome === 'later') {
        held.add(record.blob)
        if (record.kind === 'upload') emit(record.blob, 'waiting')
        continue
      }
      // FR-IMAGE-032: the device's copy goes only once the server has it.
      await removeQueuedBlob(record.key)
      if (outcome === 'refused') rejected.push(withoutBytes(record))
      if (record.kind === 'upload') {
        emit(record.blob, outcome === 'sent' ? 'sent' : 'dropped')
      }
    }
    return true
  } catch {
    // The device storage went away (cleared, or closed): nothing to send.
    return false
  } finally {
    if (rejected.length > 0) options.onRejected?.(rejected)
  }
}

let draining: Promise<void> | null = null
let drainAgain = false

/**
 * FR-IMAGE-032, FR-IMAGE-033: send the queued uploads and references, one at
 * a time in the order queued. A call while a drain runs makes it go through
 * the queue once more when it finishes.
 */
export function drainBlobQueue(options: BlobQueueDrain): Promise<void> {
  if (draining) {
    drainAgain = true
    return draining
  }
  const run = async () => {
    do {
      drainAgain = false
      if (!(await drainOnce(options))) return
    } while (drainAgain)
  }
  draining = run().finally(() => {
    draining = null
    drainAgain = false
  })
  return draining
}
