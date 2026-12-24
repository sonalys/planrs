const PUSH_META_DB = 'planrs-push-meta'
const PUSH_META_STORE = 'kv'
const SCHEDULE_KEY = 'recurring-schedule'
const NOTIFIED_TAGS_KEY = 'notified-tags'
const PENDING_READS_KEY = 'pending-read-refs'
const PENDING_COMPLETIONS_KEY = 'pending-task-completions'
const LAST_SYNC_KEY = 'last-verify-sync-at'
const VAPID_KEY = 'vapid-public-key'
const MAX_NOTIFIED_TAGS = 200
const NOTIFIED_TAG_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface ScheduledRecurringTask {
  docId: string
  taskId: string
  title: string
  dueAtMs: number
  occurrenceKey: string
  dedupKey: string
  url: string
  documentTitle?: string
  status?: string
  completedCount?: number
  lastCompletionId?: string
  scheduleSummary?: string
  scheduleMode?: string
  rotationMode?: string
  assigneeName?: string
  nextAssigneeName?: string
  rotatesToOther?: boolean
  assigneePool?: string[]
  assigneePoolCount?: number
  syncedAtMs?: number
}

export interface StoredRecurringSchedule {
  userId: string
  updatedAt: number
  items: ScheduledRecurringTask[]
}

export interface PushReadFallbackMeta {
  kind?: string | null
  title?: string | null
  body?: string | null
  documentId?: string | null
  blockId?: string | null
  createdAt?: string | null
}

export interface PendingNotificationReadRef extends PushReadFallbackMeta {
  id: string | null
  dedupKey: string | null
}

export interface PendingTaskCompletionRef {
  documentId: string
  taskId: string
  occurrenceKey: string | null
  dedupKey: string | null
  completedAtMs: number
}

let cachedPushMetaDb: Promise<IDBDatabase | null> | null = null

function openPushMetaDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (cachedPushMetaDb) return cachedPushMetaDb
  const opened = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(PUSH_META_DB, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(PUSH_META_STORE)) {
          db.createObjectStore(PUSH_META_STORE)
        }
      }
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => {
          db.close()
          if (cachedPushMetaDb === opened) cachedPushMetaDb = null
        }
        db.onclose = () => {
          if (cachedPushMetaDb === opened) cachedPushMetaDb = null
        }
        resolve(db)
      }
      request.onerror = () => {
        if (cachedPushMetaDb === opened) cachedPushMetaDb = null
        resolve(null)
      }
    } catch {
      if (cachedPushMetaDb === opened) cachedPushMetaDb = null
      resolve(null)
    }
  })
  cachedPushMetaDb = opened
  return opened
}

async function readKey<T>(key: string): Promise<T | null> {
  const db = await openPushMetaDb()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PUSH_META_STORE, 'readonly')
      const req = tx.objectStore(PUSH_META_STORE).get(key)
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null)
      req.onerror = () => resolve(null)
    } catch {
      cachedPushMetaDb = null
      resolve(null)
    }
  })
}

async function writeKey(key: string, value: unknown): Promise<void> {
  const db = await openPushMetaDb()
  if (!db) return
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PUSH_META_STORE, 'readwrite')
      const store = tx.objectStore(PUSH_META_STORE)
      if (value === null || value === undefined) {
        store.delete(key)
      } else {
        store.put(value, key)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      cachedPushMetaDb = null
      resolve()
    }
  })
}

function pruneTags(
  raw: Record<string, number> | null,
  nowMs: number,
): Record<string, number> {
  const out: Record<string, number> = {}
  if (!raw || typeof raw !== 'object') return out
  const entries = Object.entries(raw)
    .filter(
      ([k, ts]) =>
        typeof k === 'string' &&
        typeof ts === 'number' &&
        nowMs - ts <= NOTIFIED_TAG_TTL_MS,
    )
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_NOTIFIED_TAGS)
  for (const [k, ts] of entries) {
    out[k] = ts
  }
  return out
}

export function readRecurringSchedule(): Promise<StoredRecurringSchedule | null> {
  return readKey<StoredRecurringSchedule>(SCHEDULE_KEY)
}

export function writeRecurringSchedule(
  schedule: StoredRecurringSchedule | null,
): Promise<void> {
  return writeKey(SCHEDULE_KEY, schedule)
}

export async function readNotifiedTags(
  nowMs = Date.now(),
): Promise<Record<string, number>> {
  const raw = await readKey<Record<string, number>>(NOTIFIED_TAGS_KEY)
  return pruneTags(raw, nowMs)
}

export async function markTagNotified(
  tag: string,
  nowMs = Date.now(),
): Promise<void> {
  if (!tag) return
  const existing = await readNotifiedTags(nowMs)
  existing[tag] = nowMs
  await writeKey(NOTIFIED_TAGS_KEY, pruneTags(existing, nowMs))
}

export function writeVapidPublicKey(key: string | null): Promise<void> {
  return writeKey(VAPID_KEY, key)
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== ''
    ? value.trim()
    : undefined
}

export async function readPendingNotificationReads(): Promise<
  PendingNotificationReadRef[]
> {
  const raw = await readKey<unknown>(PENDING_READS_KEY)
  if (!Array.isArray(raw)) return []
  const out: PendingNotificationReadRef[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as {
      id?: unknown
      dedupKey?: unknown
      kind?: unknown
      title?: unknown
      body?: unknown
      documentId?: unknown
      blockId?: unknown
      createdAt?: unknown
    }
    const id = nonEmptyTrimmed(rec.id) ?? null
    const dedupKey = nonEmptyTrimmed(rec.dedupKey) ?? null
    if (!id && !dedupKey) continue
    const kind = nonEmptyTrimmed(rec.kind)
    const title = nonEmptyTrimmed(rec.title)
    const body = nonEmptyTrimmed(rec.body)
    const documentId = nonEmptyTrimmed(rec.documentId)
    const blockId = nonEmptyTrimmed(rec.blockId)
    const createdAt = nonEmptyTrimmed(rec.createdAt)
    out.push({
      id,
      dedupKey,
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(body ? { body } : {}),
      ...(documentId ? { documentId } : {}),
      ...(blockId ? { blockId } : {}),
      ...(createdAt ? { createdAt } : {}),
    })
  }
  return out
}

export function writePendingNotificationReads(
  refs: readonly PendingNotificationReadRef[],
): Promise<void> {
  return writeKey(PENDING_READS_KEY, refs.length > 0 ? [...refs] : null)
}

export async function readPendingTaskCompletions(): Promise<
  PendingTaskCompletionRef[]
> {
  const raw = await readKey<unknown>(PENDING_COMPLETIONS_KEY)
  if (!Array.isArray(raw)) return []
  const out: PendingTaskCompletionRef[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as {
      documentId?: unknown
      taskId?: unknown
      occurrenceKey?: unknown
      dedupKey?: unknown
      completedAtMs?: unknown
    }
    const documentId = nonEmptyTrimmed(rec.documentId)
    const taskId = nonEmptyTrimmed(rec.taskId)
    if (!documentId || !taskId) continue
    out.push({
      documentId,
      taskId,
      occurrenceKey: nonEmptyTrimmed(rec.occurrenceKey) ?? null,
      dedupKey: nonEmptyTrimmed(rec.dedupKey) ?? null,
      completedAtMs:
        typeof rec.completedAtMs === 'number' &&
        Number.isFinite(rec.completedAtMs)
          ? rec.completedAtMs
          : Date.now(),
    })
  }
  return out
}

export function writePendingTaskCompletions(
  refs: readonly PendingTaskCompletionRef[],
): Promise<void> {
  return writeKey(PENDING_COMPLETIONS_KEY, refs.length > 0 ? [...refs] : null)
}

export async function clearPushMetaDb(): Promise<void> {
  await Promise.all([
    writeKey(SCHEDULE_KEY, null),
    writeKey(NOTIFIED_TAGS_KEY, null),
    writeKey(PENDING_READS_KEY, null),
    writeKey(PENDING_COMPLETIONS_KEY, null),
    writeKey(LAST_SYNC_KEY, null),
    writeKey(VAPID_KEY, null),
  ])
}
