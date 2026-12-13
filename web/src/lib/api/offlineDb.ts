import {
  areDeviceWritesStopped,
  JSON_PREFIX,
  listJsonKeys,
  markDeviceWritesStopped,
} from '@/lib/storage/jsonCache'

/**
 * IndexedDB connection, schema migrations, low-level transactions, cross-tab
 * unsent-change broadcast, and device-data reset lifecycle for offline storage.
 */
const DB_NAME = 'planrs-offline'
const DB_VERSION = 8
export const DOCUMENTS = 'documents'
/**
 * FR-SYNC-044, DR-0061: the members each stored copy tags (version 6), one
 * record per document, written with the copy and removed with it.
 */
export const MENTIONS = 'mentions'
/** The documents that tag a member, by the member's id. */
export const MENTIONS_BY_MEMBER = 'member'
/**
 * FR-SYNC-046, DR-0100: the members with an active comment on each stored copy
 * (version 8), one record per document, written with the copy and removed with
 * it.
 */
export const COMMENTERS = 'commenters'
/** The documents where a member has commented, by the member's id. */
export const COMMENTERS_BY_MEMBER = 'member'
export const PENDING = 'pending'
const WORKSPACE_CORE = 'workspaceCore'
/** DR-0045: image uploads and blob references waiting for the server. */
export const BLOBS = 'blobs'
/**
 * The queued records by `[kind, blob]` (version 5), so whether an image's
 * upload is queued is answered from the index, without reading its bytes.
 */
export const BLOBS_BY_KIND = 'kindBlob'
/**
 * DR-0092 (version 7): metadata for locally cached blobs keyed by blob
 * document id, pointing to deduplicated bytes in `BLOB_CONTENTS`. Not counted
 * as unsent changes.
 */
export const BLOB_ENTRIES = 'blobEntries'
const BLOB_ENTRIES_BY_SHA256 = 'sha256'
const BLOB_ENTRIES_BY_ACCESSED = 'accessedAt'
/** DR-0092 (version 7): immutable cached blob bytes deduplicated by SHA-256. */
export const BLOB_CONTENTS = 'blobContents'

let database: Promise<IDBDatabase> | null = null
let keySequence = 0
const locks = new Map<string, Promise<unknown>>()

export function writesStoppedError(): Error {
  return new Error('Offline storage is closed: the device data was cleared')
}

/**
 * Why this page cannot use the offline database for now: `blocked`, another
 * tab of an older version holds it open and the upgrade waits for that tab
 * to close or reload; `stale`, a newer version of the app upgraded it in
 * another tab, and this page cannot open it again until it reloads.
 */
export type OfflineStorageProblem = 'blocked' | 'stale'

const storageProblemListeners = new Set<
  (problem: OfflineStorageProblem) => void
>()

/** Set once the database was upgraded past this page's version. */
let storageStale = false

/** Hear when the offline database cannot be used; the app tells the member. */
export function onOfflineStorageProblem(
  listener: (problem: OfflineStorageProblem) => void,
): void {
  storageProblemListeners.add(listener)
}

function reportStorageProblem(problem: OfflineStorageProblem): void {
  for (const listener of storageProblemListeners) listener(problem)
}

const unsentChangeListeners = new Set<() => void>()

/** Carries the notice of `notifyUnsentChange` to the device's other tabs. */
let unsentChangeChannel: BroadcastChannel | null | undefined

function unsentChannel(): BroadcastChannel | null {
  if (unsentChangeChannel !== undefined) return unsentChangeChannel
  unsentChangeChannel =
    typeof BroadcastChannel === 'undefined'
      ? null
      : new BroadcastChannel('planrs-unsent-changes')
  unsentChangeChannel?.addEventListener('message', tellUnsentChangeListeners)
  return unsentChangeChannel
}

function tellUnsentChangeListeners(): void {
  for (const listener of unsentChangeListeners) {
    try {
      listener()
    } catch {
      // The indicator is advisory; a queue write never fails because of it.
    }
  }
}

/**
 * FR-SIDEBAR-073: hear when a tab of this device queued, or took off a
 * queue, a change the server has not stored yet, so the sync indicator
 * counts them again without polling. Returns a function that stops
 * listening.
 */
export function onUnsentChange(listener: () => void): () => void {
  unsentChannel()
  unsentChangeListeners.add(listener)
  return () => {
    unsentChangeListeners.delete(listener)
  }
}

/**
 * Tell the listeners of `onUnsentChange`, in this tab and the device's
 * others; a failing listener stops none.
 */
export function notifyUnsentChange(): void {
  tellUnsentChangeListeners()
  try {
    unsentChannel()?.postMessage(null)
  } catch {
    // A closed channel only means the other tabs count on their own poll.
  }
}

/** Once: every later read and write fails until the page reloads. */
function markStorageStale(): void {
  if (storageStale) return
  storageStale = true
  reportStorageProblem('stale')
}

function staleStorageError(): Error {
  return new Error(
    'Offline storage was upgraded by a newer version of the app: reload the page',
  )
}

export function openDatabase(): Promise<IDBDatabase> {
  if (areDeviceWritesStopped()) return Promise.reject(writesStoppedError())
  if (storageStale) return Promise.reject(staleStorageError())
  if (database) return database
  const opened = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable'))
      return
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(DOCUMENTS)) {
        db.createObjectStore(DOCUMENTS, { keyPath: 'id' })
      }
      if (!db.objectStoreNames.contains(PENDING)) {
        const store = db.createObjectStore(PENDING, { keyPath: 'key' })
        store.createIndex('document', 'id', { unique: false })
      }
      if (!db.objectStoreNames.contains(WORKSPACE_CORE)) {
        db.createObjectStore(WORKSPACE_CORE, { keyPath: 'id' })
      }
      // Version 4 (DR-0045) adds the store and version 5 its `[kind, blob]`
      // index; older databases keep every other store, and their records,
      // as they are.
      const blobs = db.objectStoreNames.contains(BLOBS)
        ? request.transaction?.objectStore(BLOBS)
        : db.createObjectStore(BLOBS, { keyPath: 'key' })
      if (blobs && !blobs.indexNames.contains('blob')) {
        blobs.createIndex('blob', 'blob', { unique: false })
      }
      if (blobs && !blobs.indexNames.contains(BLOBS_BY_KIND)) {
        blobs.createIndex(BLOBS_BY_KIND, ['kind', 'blob'], { unique: false })
      }
      // Version 6 (DR-0061) adds whom each copy tags. It starts empty: a
      // copy is projected the next time it is stored.
      const mentions = db.objectStoreNames.contains(MENTIONS)
        ? request.transaction?.objectStore(MENTIONS)
        : db.createObjectStore(MENTIONS, { keyPath: 'id' })
      if (mentions && !mentions.indexNames.contains(MENTIONS_BY_MEMBER)) {
        mentions.createIndex(MENTIONS_BY_MEMBER, 'members', {
          unique: false,
          multiEntry: true,
        })
      }
      // Version 7 (DR-0092) adds the SHA-256 deduplicated local blob cache so
      // cleaned-up blobs can be re-synced when a document referencing them
      // comes back online.
      const blobEntries = db.objectStoreNames.contains(BLOB_ENTRIES)
        ? request.transaction?.objectStore(BLOB_ENTRIES)
        : db.createObjectStore(BLOB_ENTRIES, { keyPath: 'blob' })
      if (
        blobEntries &&
        !blobEntries.indexNames.contains(BLOB_ENTRIES_BY_SHA256)
      ) {
        blobEntries.createIndex(BLOB_ENTRIES_BY_SHA256, 'sha256', {
          unique: false,
        })
      }
      if (
        blobEntries &&
        !blobEntries.indexNames.contains(BLOB_ENTRIES_BY_ACCESSED)
      ) {
        blobEntries.createIndex(BLOB_ENTRIES_BY_ACCESSED, 'accessedAt', {
          unique: false,
        })
      }
      if (!db.objectStoreNames.contains(BLOB_CONTENTS)) {
        db.createObjectStore(BLOB_CONTENTS, { keyPath: 'sha256' })
      }
      // Version 8 (DR-0100) adds who has commented on each stored copy. It
      // starts empty: a copy is projected the next time it is stored.
      const commenters = db.objectStoreNames.contains(COMMENTERS)
        ? request.transaction?.objectStore(COMMENTERS)
        : db.createObjectStore(COMMENTERS, { keyPath: 'id' })
      if (commenters && !commenters.indexNames.contains(COMMENTERS_BY_MEMBER)) {
        commenters.createIndex(COMMENTERS_BY_MEMBER, 'members', {
          unique: false,
          multiEntry: true,
        })
      }
      if (db.objectStoreNames.contains('localGraphql')) {
        db.deleteObjectStore('localGraphql')
      }
    }
    // An older tab keeps the database open at its version: the upgrade, and
    // every read and write of this page, waits until that tab closes or
    // reloads.
    request.onblocked = () => reportStorageProblem('blocked')
    request.onsuccess = () => {
      const db = request.result
      // Another tab is deleting or upgrading the database: let it, instead of
      // blocking it with this connection.
      db.onversionchange = (event) => {
        db.close()
        if (database === opened) database = null
        // An upgrade by a newer version of the app, not the device data being
        // cleared (`newVersion` null): this page cannot open the database
        // again, so it must reload rather than lose its writes unseen.
        if (event.newVersion !== null) markStorageStale()
      }
      resolve(db)
    }
    request.onerror = () => {
      // The database is already newer than this page's version.
      if (request.error?.name === 'VersionError') markStorageStale()
      reject(request.error ?? new Error('Could not open offline storage'))
    }
  })
  database = opened
  return opened
}

export function readRecord<T>(
  store: string,
  key: IDBValidKey,
): Promise<T | null> {
  return openDatabase().then(
    (db) =>
      new Promise<T | null>((resolve, reject) => {
        const transaction = db.transaction(store, 'readonly')
        const request = transaction.objectStore(store).get(key)
        request.onsuccess = () =>
          resolve((request.result as T | undefined) ?? null)
        request.onerror = () =>
          reject(request.error ?? new Error('Offline read failed'))
      }),
  )
}

/** The stores whose records are changes the server has not stored yet. */
const UNSENT_STORES: ReadonlySet<string> = new Set([PENDING, BLOBS])

export function putRecord(store: string, value: unknown): Promise<void> {
  return openDatabase().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(store, 'readwrite')
        transaction.objectStore(store).put(value)
        transaction.oncomplete = () => {
          resolve()
          if (UNSENT_STORES.has(store)) notifyUnsentChange()
        }
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Offline write failed'))
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Offline write aborted'))
      }),
  )
}

export function deleteRecords(
  store: string,
  keys: IDBValidKey[],
): Promise<void> {
  if (keys.length === 0) return Promise.resolve()
  return openDatabase().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(store, 'readwrite')
        const objectStore = transaction.objectStore(store)
        for (const key of keys) objectStore.delete(key)
        transaction.oncomplete = () => {
          resolve()
          if (UNSENT_STORES.has(store)) notifyUnsentChange()
        }
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Offline delete failed'))
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Offline delete aborted'))
      }),
  )
}

export function withLock<T>(id: string, action: () => Promise<T>): Promise<T> {
  const previous = locks.get(id) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(action)
  locks.set(
    id,
    next.then(
      () => undefined,
      () => undefined,
    ),
  )
  return next
}

/** The time of the last key issued on this device, kept across reloads. */
const LAST_UPDATE_KEY_AT = 'planrs:lastUpdateKeyAt'
let lastKeyAt: number | null = null

function previousKeyAt(): number {
  if (lastKeyAt !== null) return lastKeyAt
  let stored = 0
  try {
    stored = Number(localStorage.getItem(LAST_UPDATE_KEY_AT) ?? 0)
  } catch {
    stored = 0
  }
  lastKeyAt = Number.isFinite(stored) ? stored : 0
  return lastKeyAt
}

/**
 * The key of a new pending update. Keys sort in the order updates were
 * made on this device, also across reloads when the clock steps back: a
 * rollback discards every update whose key sorts after the refused one
 * (FR-SYNC-037).
 */
export function newUpdateKey(): string {
  keySequence += 1
  const at = Math.max(Date.now(), previousKeyAt() + 1)
  lastKeyAt = at
  try {
    if (!areDeviceWritesStopped()) {
      localStorage.setItem(LAST_UPDATE_KEY_AT, String(at))
    }
  } catch {
    // Without storage the clock alone orders this page's keys.
  }
  const stamp = at.toString().padStart(13, '0')
  const sequence = String(keySequence).padStart(6, '0')
  const random = Math.random().toString(36).slice(2, 8)
  return `${stamp}-${sequence}-${random}`
}

const WORKSPACE_CORE_KEY = 'snapshot'

/**
 * Binary snapshot of the unified WASM workspace core
 * (CRDT documents + SQL projection + access model). Bincode-encoded, so the
 * value is an opaque byte array.
 */
export async function readWorkspaceCoreSnapshot(): Promise<Uint8Array | null> {
  const record = await readRecord<{ id: string; snapshot: Uint8Array }>(
    WORKSPACE_CORE,
    WORKSPACE_CORE_KEY,
  )
  return record?.snapshot ?? null
}

export function writeWorkspaceCoreSnapshot(
  snapshot: Uint8Array,
): Promise<void> {
  return putRecord(WORKSPACE_CORE, {
    id: WORKSPACE_CORE_KEY,
    snapshot,
    updatedAt: Date.now(),
  })
}

export function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) return true
  if (error !== null && typeof error === 'object' && 'status' in error) {
    const status = (error as { status: unknown }).status
    // A dev proxy reports an unreachable backend as a gateway error.
    if (status === 502 || status === 503 || status === 504) return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return /failed to fetch|networkerror|load failed|network request failed|offline|bad gateway/i.test(
    message,
  )
}

const DATA_VERSION_KEY = 'planrs:data-version'
const DATA_VERSION = '2026-11-27-uuid-folder-paths'
const LEGACY_WORKSPACE_KEYS = [
  'documents',
  'pageTitles',
  'users',
  'accessRelations',
  'offlineAccess',
  'offlineDocuments',
  'offlineRecent',
  'offlinePolicies',
  'offlineDependencies',
  'pageAccess',
  'indexId',
  'indexTitle',
  'indexTree',
]

async function deleteOfflineDatabase(): Promise<void> {
  if (typeof indexedDB === 'undefined') return
  if (database) {
    try {
      ;(await database).close()
    } catch {
      // The connection may already be closed or interrupted.
    }
    database = null
  }
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(DB_NAME)
    request.onsuccess = () => resolve()
    request.onerror = () => resolve()
    request.onblocked = () => resolve()
  })
}

/**
 * Drop workspace data written by older, incompatible schemas. Authentication
 * and UI preferences are preserved so the user only loses derived workspace
 * caches, and the starter workspace is recreated from the fresh server state.
 */
export async function resetLegacyWorkspaceCaches(): Promise<void> {
  if (typeof localStorage === 'undefined') return
  if (localStorage.getItem(DATA_VERSION_KEY) === DATA_VERSION) return
  for (const key of LEGACY_WORKSPACE_KEYS) {
    localStorage.removeItem(`${JSON_PREFIX}${key}`)
  }
  localStorage.removeItem('planrs:route')
  await deleteOfflineDatabase()
  localStorage.setItem(DATA_VERSION_KEY, DATA_VERSION)
}

const WORKSPACE_RESET_KEYS = [
  ...LEGACY_WORKSPACE_KEYS,
  'propertyPatches',
  'appearancePatch',
  'userSummaries',
  'session',
  'localAuth',
]

/**
 * Drop every workspace cache on this device. Called when the server reports
 * that onboarding has not run yet: any cached document, route, or account
 * belongs to a previous database and must not leak into the new workspace.
 * UI preferences such as sidebar width stay intact.
 */
export async function resetWorkspaceCaches(): Promise<void> {
  if (typeof localStorage !== 'undefined') {
    for (const key of WORKSPACE_RESET_KEYS) {
      localStorage.removeItem(`${JSON_PREFIX}${key}`)
    }
    // Column widths are kept per table block, and those blocks are gone too.
    for (const prefix of [
      'profileActivity:',
      'profileDocuments:',
      'pluginCatalog:',
      'tableColumnWidths:',
    ]) {
      for (const key of listJsonKeys(prefix)) {
        localStorage.removeItem(`${JSON_PREFIX}${key}`)
      }
    }
    localStorage.removeItem('planrs:theme-boot')
    localStorage.removeItem('planrs:theme-catalog')
    localStorage.removeItem('planrs:theme-appearance')
    localStorage.removeItem('planrs:route')
  }
  await deleteOfflineDatabase()
}

/**
 * The signed-out mark (FR-SESSION-006). It is not device data: clearing the
 * device keeps it, and its `storage` event reaches the other tabs
 * (FR-SESSION-007).
 */
export const SIGNED_OUT_KEY = 'planrs:signedOut'
const DEVICE_DATA_PREFIX = 'planrs:'

const deviceDataClearListeners = new Set<() => void>()

/**
 * Run `listener` when the device data is cleared, before it is deleted, so
 * in-memory state that would write it back is dropped first.
 */
export function onDeviceDataClear(listener: () => void): void {
  deviceDataClearListeners.add(listener)
}

/**
 * Stop writing to the device for the rest of this page: the data is being
 * cleared, or a reload is about to drop this tab's in-memory copy of a
 * previous account's data (FR-SESSION-004, FR-SESSION-007). The handlers
 * that flush on the way out then write nothing, and a deleted database is
 * not created again. Buffered writes are dropped.
 */
export function stopDeviceWrites(): void {
  if (!markDeviceWritesStopped()) return
  for (const listener of deviceDataClearListeners) listener()
}

/**
 * Delete everything the app stores in this browser except the signed-out
 * mark: every `planrs:` local-storage key (caches, queues, the cached session
 * and offline sign-in verifier, the route, preferences) and the offline
 * database (FR-SESSION-004, FR-SESSION-021, FR-SESSION-022). Nothing is
 * written to the device afterwards on this page, which must reload.
 */
export async function clearDeviceData(): Promise<void> {
  // Buffered writes must not recreate what is about to be deleted.
  stopDeviceWrites()
  if (typeof localStorage !== 'undefined') {
    try {
      const keys: string[] = []
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index)
        if (key?.startsWith(DEVICE_DATA_PREFIX) && key !== SIGNED_OUT_KEY) {
          keys.push(key)
        }
      }
      for (const key of keys) localStorage.removeItem(key)
    } catch {
      // Storage the browser refuses to read holds nothing to clear.
    }
  }
  await deleteOfflineDatabase()
}
