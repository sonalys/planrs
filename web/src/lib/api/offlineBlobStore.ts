import type { DocumentId } from '@/lib/models/ids'
import {
  BLOBS,
  BLOBS_BY_KIND,
  deleteRecords,
  openDatabase,
  putRecord,
  readRecord,
} from './offlineDb'

/**
 * An image upload, or a blob reference, waiting on this device for the
 * server (DR-0045, FR-IMAGE-030–FR-IMAGE-034). Both kinds share one store
 * and are sent in `key` order.
 */
export interface QueuedBlobRecord {
  /** Its place in the queue (`newUpdateKey`). */
  key: string
  kind: 'upload' | 'reference'
  /** The blob document. */
  blob: DocumentId
  /** An upload's page, or the document a reference adds as a referrer. */
  document: DocumentId
  /** The file's name, empty when it had none. */
  name: string
  media_type: string
  size: number
  /**
   * An upload's bytes. Kept as an `ArrayBuffer` rather than a `Blob`: every
   * IndexedDB implementation clones it, and the image is rebuilt from it.
   */
  bytes?: ArrayBuffer
  /** The device owner's user id when it was queued (FR-IMAGE-034). */
  owner: string | null
  queuedAt: number
  /**
   * DR-0092: background document-sync reconciliation reference check; a
   * refusal is dropped quietly instead of warning the member.
   */
  silent?: boolean
}

/** Queue an upload or reference; rejects when the device cannot keep it. */
export function putQueuedBlob(record: QueuedBlobRecord): Promise<void> {
  return putRecord(BLOBS, record)
}

/** The keys of the queued blob records, in queue order. */
export function readQueuedBlobKeys(): Promise<string[]> {
  return openDatabase().then(
    (db) =>
      new Promise<string[]>((resolve, reject) => {
        const transaction = db.transaction(BLOBS, 'readonly')
        const request = transaction.objectStore(BLOBS).getAllKeys()
        request.onsuccess = () =>
          resolve((request.result as IDBValidKey[]).map(String).sort())
        request.onerror = () =>
          reject(request.error ?? new Error('Offline blob queue read failed'))
      }),
  )
}

export function readQueuedBlob(key: string): Promise<QueuedBlobRecord | null> {
  return readRecord<QueuedBlobRecord>(BLOBS, key)
}

/**
 * The queued upload of `blob` on this device, with its bytes, if any. Its
 * references are not read.
 */
export function readQueuedBlobUpload(
  blob: string,
): Promise<QueuedBlobRecord | null> {
  return openDatabase().then(
    (db) =>
      new Promise<QueuedBlobRecord | null>((resolve, reject) => {
        const transaction = db.transaction(BLOBS, 'readonly')
        const request = transaction
          .objectStore(BLOBS)
          .index(BLOBS_BY_KIND)
          .get(['upload', blob])
        request.onsuccess = () =>
          resolve((request.result as QueuedBlobRecord | undefined) ?? null)
        request.onerror = () =>
          reject(request.error ?? new Error('Offline blob queue read failed'))
      }),
  )
}

/**
 * The key of `blob`'s queued upload, or null: whether the device holds its
 * bytes, answered from the index without reading them.
 */
export function readQueuedBlobUploadKey(blob: string): Promise<string | null> {
  return openDatabase().then(
    (db) =>
      new Promise<string | null>((resolve, reject) => {
        const transaction = db.transaction(BLOBS, 'readonly')
        const request = transaction
          .objectStore(BLOBS)
          .index(BLOBS_BY_KIND)
          .getKey(['upload', blob])
        request.onsuccess = () =>
          resolve(request.result === undefined ? null : String(request.result))
        request.onerror = () =>
          reject(request.error ?? new Error('Offline blob queue read failed'))
      }),
  )
}

/**
 * All queued reference records naming `blob` (no bytes stored on reference
 * records). Used for deduplication and surviving-referrer fallback (DR-0092).
 */
export function readQueuedBlobReferences(
  blob: string,
): Promise<QueuedBlobRecord[]> {
  return openDatabase().then(
    (db) =>
      new Promise<QueuedBlobRecord[]>((resolve, reject) => {
        const transaction = db.transaction(BLOBS, 'readonly')
        const request = transaction
          .objectStore(BLOBS)
          .index(BLOBS_BY_KIND)
          .getAll(['reference', blob])
        request.onsuccess = () => {
          const records = (request.result as QueuedBlobRecord[]).slice()
          records.sort((left, right) => left.key.localeCompare(right.key))
          resolve(records)
        }
        request.onerror = () =>
          reject(request.error ?? new Error('Offline blob queue read failed'))
      }),
  )
}

/** Whether a queued reference already exists for `(blob, document)`. */
export async function hasQueuedBlobReference(
  blob: DocumentId,
  document: DocumentId,
): Promise<boolean> {
  const references = await readQueuedBlobReferences(blob)
  return references.some((record) => record.document === document)
}

export function removeQueuedBlob(key: string): Promise<void> {
  return deleteRecords(BLOBS, [key])
}

/** Metadata of a locally queued upload, without retaining its byte payload. */
export interface QueuedBlobUploadSummary {
  id: DocumentId
  name: string
  media_type: string
  size: number
  created_at: string
  owner: string | null
}

/**
 * List metadata of queued uploads for `owner` without retaining their
 * `ArrayBuffer` payloads in memory (DR-0110).
 */
export function listQueuedBlobUploads(
  owner: string | null,
): Promise<QueuedBlobUploadSummary[]> {
  return openDatabase().then(
    (db) =>
      new Promise<QueuedBlobUploadSummary[]>((resolve, reject) => {
        const transaction = db.transaction(BLOBS, 'readonly')
        const index = transaction.objectStore(BLOBS).index(BLOBS_BY_KIND)
        const range = IDBKeyRange.bound(['upload', ''], ['upload', '\uffff'])
        const request = index.openCursor(range)
        const items: QueuedBlobUploadSummary[] = []
        request.onsuccess = () => {
          const cursor = request.result
          if (!cursor) {
            resolve(items)
            return
          }
          const record = cursor.value as QueuedBlobRecord
          if (record.owner === null || record.owner === owner) {
            items.push({
              id: record.blob,
              name: record.name,
              media_type: record.media_type,
              size: record.size,
              created_at: new Date(record.queuedAt).toISOString(),
              owner: record.owner,
            })
          }
          cursor.continue()
        }
        request.onerror = () =>
          reject(request.error ?? new Error('Offline blob queue read failed'))
      }),
  )
}

/** Queued image uploads and references, unsent changes (FR-IMAGE-034). */
export function queuedBlobCount(): Promise<number> {
  return openDatabase().then(
    (db) =>
      new Promise<number>((resolve, reject) => {
        const transaction = db.transaction(BLOBS, 'readonly')
        const request = transaction.objectStore(BLOBS).count()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () =>
          reject(request.error ?? new Error('Offline blob queue count failed'))
      }),
  )
}
