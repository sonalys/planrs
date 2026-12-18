import { type DocumentId, isDocumentId } from '@/lib/models/ids'
import type { BlobQueueEvent, QueuedImageStatus } from '@/lib/models/page/image'
import type { UploadedBlobRecord } from '@/lib/models/types'
import {
  ApiError,
  blobName,
  NetworkError,
  UnexpectedResponseError,
  uploadBlob,
} from './client'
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

export type { QueuedImageStatus }

const BLOB_QUEUE_EVENTS: ReadonlySet<string> = new Set<BlobQueueEvent>([
  'uploading',
  'waiting',
  'sent',
  'dropped',
])

type BlobQueueListener = (blob: DocumentId, event: BlobQueueEvent) => void

const listeners = new Set<BlobQueueListener>()

const sending = new Set<DocumentId>()

const sendingElsewhere = new Set<DocumentId>()

const preparing = new Set<DocumentId>()

const QUEUE_LOCK = 'planrs-blob-queue'

const PREPARE_LOCK = 'planrs-blob-prepare:'

function webLocks(): LockManager | null {
  if (typeof navigator === 'undefined') return null
  return (navigator.locks as LockManager | undefined) ?? null
}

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

function forgetOtherTabs(): void {
  for (const blob of [...sendingElsewhere]) {
    sendingElsewhere.delete(blob)
    notify(blob, 'waiting')
  }
}

export function queuedImageStatus(blob: DocumentId): QueuedImageStatus {
  return sending.has(blob) || sendingElsewhere.has(blob)
    ? 'uploading'
    : 'waiting'
}

const FIRST_RETRY_MS = 5_000

const LAST_RETRY_MS = 5 * 60_000

const UNEXPECTED_LIMIT = 5

let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryDelay = FIRST_RETRY_MS

const unexpectedFailures = new Map<string, number>()

const attemptedBlockRestores = new Set<string>()

const pendingCacheWrites = new Map<DocumentId, Promise<unknown>>()

function cancelRetry(): void {
  if (retryTimer !== null) clearTimeout(retryTimer)
  retryTimer = null
}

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

async function awaitPendingCache(blob: DocumentId): Promise<void> {
  const pending = pendingCacheWrites.get(blob)
  if (pending) await pending.catch(() => undefined)
}

export async function readQueuedImage(blob: DocumentId): Promise<Blob | null> {
  const record = await readQueuedBlobUpload(blob)
  if (!record?.bytes) return null
  return new Blob([record.bytes], { type: record.media_type })
}

export async function hasQueuedUpload(blob: DocumentId): Promise<boolean> {
  try {
    return (await readQueuedBlobUploadKey(blob)) !== null
  } catch {
    return false
  }
}

export class QueueStorageError extends Error {
  constructor(cause: unknown) {
    super('The device could not keep the image to upload later', { cause })
    this.name = 'QueueStorageError'
  }
}

const MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/

function mediaType(type: string): string {
  const bare = type.split(';')[0]?.trim().toLowerCase() ?? ''
  return MEDIA_TYPE.test(bare) ? bare : 'application/octet-stream'
}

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
    const locks = webLocks()
    if (locks) await locks.request(`${PREPARE_LOCK}${target.blob}`, prepare)
    else await prepare()
  } finally {
    preparing.delete(target.blob)
  }
}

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

export async function dropQueuedUpload(blob: DocumentId): Promise<void> {
  try {
    const key = await readQueuedBlobUploadKey(blob)
    if (key !== null) await removeQueuedBlob(key)
  } catch {}
}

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
    (!(error instanceof ApiError) &&
      !(error instanceof UnexpectedResponseError) &&
      isNetworkError(error))
  )
}

function isNotFoundError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    !error.fromHtml &&
    (error.status === 404 || error.code === 'NOT_FOUND')
  )
}

function isForbiddenError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.acknowledged &&
    graphqlErrorStatus(error.code, error.message, error.status) === 403
  )
}

function isServerError(error: unknown): boolean {
  return error instanceof ApiError && isNetworkError(error)
}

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
      await addReference(blob, document)
    }
    emit(blob, 'sent')
    return true
  } catch (error) {
    if (isForbiddenError(error)) {
      try {
        await addReference(blob, document)
        emit(blob, 'sent')
        return true
      } catch {
        return false
      }
    }
    if (isOfflineError(error)) {
      attemptedBlockRestores.delete(attemptKey)
    }
    return false
  }
}

export type RejectedBlob = Omit<QueuedBlobRecord, 'bytes'>

export interface BlobQueueDrain {
  owner: string | null

  onOffline?: () => void

  onRejected?: (rejected: RejectedBlob[]) => void

  fallbackBlob?: (blob: DocumentId) => Blob | undefined

  onUploaded?: (record: UploadedBlobRecord) => void | Promise<void>

  addReference?: (
    blob: DocumentId,
    document: DocumentId,
    options?: { priority?: 'low' },
  ) => Promise<void>

  retry?: () => void
}

type Outcome = 'sent' | 'later' | 'stop' | 'retry' | 'refused'

type DrainResult = 'done' | 'stop' | 'retry'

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
  if (isSessionEndedError(error)) {
    reportSessionEnded()
    return 'stop'
  }
  if (isServerError(error)) {
    options.onOffline?.()
    return 'retry'
  }
  if (error instanceof ApiError) {
    if (isNotFoundError(error)) {
      return waitsForCreation(record) ? 'later' : 'refused'
    }
    return 'refused'
  }
  const failures = (unexpectedFailures.get(record.key) ?? 0) + 1
  unexpectedFailures.set(record.key, failures)
  return failures >= UNEXPECTED_LIMIT ? 'refused' : 'retry'
}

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
      await sendReference(record.blob, record.document, { priority: 'low' })
    }
    emit(record.blob, 'sent')
    return 'sent'
  } catch (error) {
    if (isForbiddenError(error)) {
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
        if (isServerError(error)) {
          options.onOffline?.()
          return 'retry'
        }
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
      if (isServerError(error)) {
        options.onOffline?.()
        return 'retry'
      }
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
    const uploaded = await uploadBlob(
      new Blob([record.bytes], { type: record.media_type }),
      {
        document: record.document,
        id: record.blob,
        name: record.name,
        priority: 'low',
      },
    )
    const cachedSha = await cacheLocalBlob({
      blob: record.blob,
      bytes: record.bytes,
      name: uploaded.name ?? record.name,
      media_type: uploaded.media_type || record.media_type,
      owner: record.owner,
    }).catch(() => null)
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
    const held = new Set<DocumentId>()
    for (const key of await readQueuedBlobKeys()) {
      const record = await readQueuedBlob(key)
      if (!record) continue
      if (
        held.has(record.blob) ||
        (record.owner !== null && record.owner !== options.owner) ||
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
      await removeQueuedBlob(record.key)
      unexpectedFailures.delete(record.key)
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
    return 'stop'
  } finally {
    if (rejected.length > 0) options.onRejected?.(rejected)
  }
}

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

let waitingForOtherTab = false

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

export function drainBlobQueue(options: BlobQueueDrain): Promise<void> {
  if (draining) {
    drainAgain = true
    return draining
  }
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
