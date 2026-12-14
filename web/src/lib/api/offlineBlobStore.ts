import type { DocumentId } from '@/lib/models/ids'
import {
  BLOBS,
  BLOBS_BY_KIND,
  deleteRecords,
  openDatabase,
  putRecord,
  readRecord,
} from './offlineDb'

export interface QueuedBlobRecord {
  key: string
  kind: 'upload' | 'reference'

  blob: DocumentId

  document: DocumentId

  name: string
  media_type: string
  size: number

  bytes?: ArrayBuffer

  owner: string | null
  queuedAt: number

  silent?: boolean
}

export function putQueuedBlob(record: QueuedBlobRecord): Promise<void> {
  return putRecord(BLOBS, record)
}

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

export interface QueuedBlobUploadSummary {
  id: DocumentId
  name: string
  media_type: string
  size: number
  created_at: string
  owner: string | null
}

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
