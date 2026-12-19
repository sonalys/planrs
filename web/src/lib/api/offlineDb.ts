import {
  areDeviceWritesStopped,
  JSON_PREFIX,
  listJsonKeys,
  markDeviceWritesStopped,
} from '@/lib/storage/jsonCache'
import { ApiError, NetworkError, UnexpectedResponseError } from './errors'

const DB_NAME = 'planrs-offline'
const DB_VERSION = 8
export const DOCUMENTS = 'documents'

export const MENTIONS = 'mentions'

export const MENTIONS_BY_MEMBER = 'member'

export const COMMENTERS = 'commenters'

export const COMMENTERS_BY_MEMBER = 'member'
export const PENDING = 'pending'
const WORKSPACE_CORE = 'workspaceCore'

export const BLOBS = 'blobs'

export const BLOBS_BY_KIND = 'kindBlob'

export const BLOB_ENTRIES = 'blobEntries'
const BLOB_ENTRIES_BY_SHA256 = 'sha256'
const BLOB_ENTRIES_BY_ACCESSED = 'accessedAt'

export const BLOB_CONTENTS = 'blobContents'

let database: Promise<IDBDatabase> | null = null
let keySequence = 0
const locks = new Map<string, Promise<unknown>>()

export function writesStoppedError(): Error {
  return new Error('Offline storage is closed: the device data was cleared')
}

export type OfflineStorageProblem = 'blocked' | 'stale'

const storageProblemListeners = new Set<
  (problem: OfflineStorageProblem) => void
>()

let storageStale = false

export function onOfflineStorageProblem(
  listener: (problem: OfflineStorageProblem) => void,
): void {
  storageProblemListeners.add(listener)
}

function reportStorageProblem(problem: OfflineStorageProblem): void {
  for (const listener of storageProblemListeners) listener(problem)
}

const unsentChangeListeners = new Set<() => void>()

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
    } catch {}
  }
}

export function onUnsentChange(listener: () => void): () => void {
  unsentChannel()
  unsentChangeListeners.add(listener)
  return () => {
    unsentChangeListeners.delete(listener)
  }
}

export function notifyUnsentChange(): void {
  tellUnsentChangeListeners()
  try {
    unsentChannel()?.postMessage(null)
  } catch {}
}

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

function createDatabasePromise(): Promise<IDBDatabase> {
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
      const blobs = db.objectStoreNames.contains(BLOBS)
        ? request.transaction?.objectStore(BLOBS)
        : db.createObjectStore(BLOBS, { keyPath: 'key' })
      if (blobs && !blobs.indexNames.contains('blob')) {
        blobs.createIndex('blob', 'blob', { unique: false })
      }
      if (blobs && !blobs.indexNames.contains(BLOBS_BY_KIND)) {
        blobs.createIndex(BLOBS_BY_KIND, ['kind', 'blob'], { unique: false })
      }
      const mentions = db.objectStoreNames.contains(MENTIONS)
        ? request.transaction?.objectStore(MENTIONS)
        : db.createObjectStore(MENTIONS, { keyPath: 'id' })
      if (mentions && !mentions.indexNames.contains(MENTIONS_BY_MEMBER)) {
        mentions.createIndex(MENTIONS_BY_MEMBER, 'members', {
          unique: false,
          multiEntry: true,
        })
      }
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
    request.onblocked = () => reportStorageProblem('blocked')
    request.onsuccess = () => {
      const db = request.result
      if (database !== opened || areDeviceWritesStopped()) {
        db.close()
        reject(
          areDeviceWritesStopped()
            ? writesStoppedError()
            : new Error('Offline storage was reset'),
        )
        return
      }
      db.onversionchange = (event) => {
        db.close()
        if (database === opened) database = null
        if (event.newVersion !== null) markStorageStale()
      }
      resolve(db)
    }
    request.onerror = () => {
      if (database === opened) database = null
      if (request.error?.name === 'VersionError') markStorageStale()
      reject(request.error ?? new Error('Could not open offline storage'))
    }
  })
  database = opened
  return opened
}

export async function openDatabase(): Promise<IDBDatabase> {
  if (areDeviceWritesStopped()) throw writesStoppedError()
  if (storageStale) throw staleStorageError()
  const opened = database ?? createDatabasePromise()
  const db = await opened
  if (areDeviceWritesStopped()) throw writesStoppedError()
  if (database !== opened) throw new Error('Offline storage was reset')
  return db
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
  const settled = next.then(
    () => undefined,
    () => undefined,
  )
  locks.set(id, settled)
  void settled.finally(() => {
    if (locks.get(id) === settled) locks.delete(id)
  })
  return next
}

const LAST_UPDATE_KEY_AT = 'planrs:lastUpdateKeyAt'
const KEY_PERSIST_INTERVAL_MS = 1_000
let lastKeyAt: number | null = null
let persistedKeyAt = 0
let keyPersistQueued = false

function flushPersistedKeyAt(): void {
  keyPersistQueued = false
  if (lastKeyAt === null || lastKeyAt <= persistedKeyAt) return
  if (areDeviceWritesStopped()) return
  persistedKeyAt = lastKeyAt
  try {
    localStorage.setItem(LAST_UPDATE_KEY_AT, String(persistedKeyAt))
  } catch {}
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPersistedKeyAt)
  window.addEventListener('beforeunload', flushPersistedKeyAt)
}

function previousKeyAt(): number {
  if (lastKeyAt !== null) return lastKeyAt
  let stored = 0
  try {
    stored = Number(localStorage.getItem(LAST_UPDATE_KEY_AT) ?? 0)
  } catch {
    stored = 0
  }
  const normalized = Number.isFinite(stored) ? stored : 0
  lastKeyAt = normalized
  persistedKeyAt = normalized
  return normalized
}

export function newUpdateKey(): string {
  keySequence += 1
  const now = Date.now()
  const at = Math.max(now, previousKeyAt() + 1)
  lastKeyAt = at
  if (
    !keyPersistQueued &&
    !areDeviceWritesStopped() &&
    (at > now || at - persistedKeyAt >= KEY_PERSIST_INTERVAL_MS)
  ) {
    keyPersistQueued = true
    queueMicrotask(flushPersistedKeyAt)
  }
  const stamp = at.toString().padStart(13, '0')
  const sequence = String(keySequence).padStart(6, '0')
  const random = Math.random().toString(36).slice(2, 8)
  return `${stamp}-${sequence}-${random}`
}

const WORKSPACE_CORE_KEY = 'snapshot'
const WORKSPACE_CORE_SEARCH_PREFIX = 'search:'

export interface WorkspaceCoreSearchRecord {
  id: string
  bytes: Uint8Array
}

export interface WorkspaceCoreStoredRecords {
  core: Uint8Array | null
  searchDocs: WorkspaceCoreSearchRecord[]
}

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

export function readWorkspaceCoreRecords(): Promise<WorkspaceCoreStoredRecords> {
  return openDatabase().then(
    (db) =>
      new Promise<WorkspaceCoreStoredRecords>((resolve, reject) => {
        const transaction = db.transaction(WORKSPACE_CORE, 'readonly')
        const request = transaction.objectStore(WORKSPACE_CORE).getAll()
        request.onsuccess = () => {
          const rows = request.result as Array<{
            id: string
            snapshot: Uint8Array
          }>
          let core: Uint8Array | null = null
          const searchDocs: WorkspaceCoreSearchRecord[] = []
          for (const row of rows) {
            if (row.id === WORKSPACE_CORE_KEY) {
              core = row.snapshot
            } else if (row.id.startsWith(WORKSPACE_CORE_SEARCH_PREFIX)) {
              searchDocs.push({
                id: row.id.slice(WORKSPACE_CORE_SEARCH_PREFIX.length),
                bytes: row.snapshot,
              })
            }
          }
          resolve({ core, searchDocs })
        }
        request.onerror = () =>
          reject(request.error ?? new Error('Offline read failed'))
      }),
  )
}

export function persistWorkspaceCoreDelta(
  coreSnapshot: Uint8Array | null,
  searchUpserts: readonly WorkspaceCoreSearchRecord[],
  searchDeletes: readonly string[],
): Promise<void> {
  if (
    coreSnapshot === null &&
    searchUpserts.length === 0 &&
    searchDeletes.length === 0
  ) {
    return Promise.resolve()
  }
  return openDatabase().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(WORKSPACE_CORE, 'readwrite')
        const store = transaction.objectStore(WORKSPACE_CORE)
        const now = Date.now()
        if (coreSnapshot !== null) {
          store.put({
            id: WORKSPACE_CORE_KEY,
            snapshot: coreSnapshot,
            updatedAt: now,
          })
        }
        for (const entry of searchUpserts) {
          store.put({
            id: `${WORKSPACE_CORE_SEARCH_PREFIX}${entry.id}`,
            snapshot: entry.bytes,
            updatedAt: now,
          })
        }
        for (const docId of searchDeletes) {
          store.delete(`${WORKSPACE_CORE_SEARCH_PREFIX}${docId}`)
        }
        transaction.oncomplete = () => resolve()
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Offline write failed'))
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Offline write aborted'))
      }),
  )
}

function isTransientHttpStatus(status: unknown): boolean {
  return (
    typeof status === 'number' &&
    (status >= 500 ||
      status === 408 ||
      status === 425 ||
      status === 429 ||
      status === 0)
  )
}

export function isNetworkError(error: unknown): boolean {
  if (
    error !== null &&
    typeof error === 'object' &&
    (error as { name?: unknown }).name === 'AbortError'
  ) {
    return false
  }
  if (error instanceof TypeError) return true
  if (error instanceof NetworkError) return true
  if (error instanceof UnexpectedResponseError) return true
  if (error instanceof Error && error.name === 'TimeoutError') return true
  if (error instanceof ApiError) {
    if (isTransientHttpStatus(error.status)) return true
    if (error.code === 'INTERNAL') return true
    if (
      !error.acknowledged &&
      (error.status === 401 || error.status === 403 || error.fromHtml)
    ) {
      return true
    }
  } else if (error !== null && typeof error === 'object' && 'status' in error) {
    if (isTransientHttpStatus((error as { status: unknown }).status)) {
      return true
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return /failed to fetch|networkerror|load failed|network request failed|offline|bad gateway|service unavailable|gateway timeout/i.test(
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

const offlineDatabaseResetListeners = new Set<() => void>()

export function onOfflineDatabaseReset(listener: () => void): void {
  offlineDatabaseResetListeners.add(listener)
}

const workspaceCacheResetListeners = new Set<() => Promise<void> | void>()

export function onWorkspaceCacheReset(
  listener: () => Promise<void> | void,
): () => void {
  workspaceCacheResetListeners.add(listener)
  return () => {
    workspaceCacheResetListeners.delete(listener)
  }
}

async function runWorkspaceCacheResetListeners(): Promise<void> {
  await Promise.all(
    [...workspaceCacheResetListeners].map((listener) =>
      Promise.resolve()
        .then(() => listener())
        .catch(() => undefined),
    ),
  )
}

async function deleteOfflineDatabase(): Promise<void> {
  for (const listener of offlineDatabaseResetListeners) listener()
  if (typeof indexedDB === 'undefined') return
  const closing = database
  database = null
  if (closing) {
    try {
      ;(await closing).close()
    } catch {}
  }
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(DB_NAME)
    request.onsuccess = () => resolve()
    request.onerror = () => resolve()
    request.onblocked = () => resolve()
  })
}

export function purgeLegacyLocalStorageCaches(): boolean {
  if (typeof localStorage === 'undefined') return false
  if (localStorage.getItem(DATA_VERSION_KEY) === DATA_VERSION) return false
  for (const key of LEGACY_WORKSPACE_KEYS) {
    localStorage.removeItem(`${JSON_PREFIX}${key}`)
  }
  localStorage.removeItem('planrs:route')
  return true
}

export async function resetLegacyWorkspaceCaches(): Promise<void> {
  if (!purgeLegacyLocalStorageCaches()) return
  await deleteOfflineDatabase()
  localStorage.setItem(DATA_VERSION_KEY, DATA_VERSION)
}

const WORKSPACE_RESET_KEYS = [
  ...LEGACY_WORKSPACE_KEYS,
  'propertyPatches',
  'appearancePatch',
  'favoritesOutbox',
  'viewPreferencesOutbox',
  'notificationsCache',
  'offlineNotifications',
  'notificationReadCursor',
  'notificationReadIds',
  'notificationCursorOutbox',
  'notificationReadsOutbox',
  'userSummaries',
  'session',
  'localAuth',
  'trashDocuments',
  'folderPropertySchemas',
  'documentMutations',
  'trashMutations',
  'workspaceMutations',
  'sidebarFavoritesCollapsed',
  'sidebarFavoritesExpandedKeys',
  'favoritesExpanded',
  'workspaceSort',
]

export async function resetWorkspaceCaches(): Promise<void> {
  lastKeyAt = null
  persistedKeyAt = 0
  if (typeof localStorage !== 'undefined') {
    for (const key of WORKSPACE_RESET_KEYS) {
      localStorage.removeItem(`${JSON_PREFIX}${key}`)
    }
    for (const prefix of [
      'profileActivity:',
      'profileDocuments:',
      'profileDocument:',
      'documentWriters:',
      'pluginCatalog:',
      'tableColumnWidths:',
      'tableSort:',
      'shareRelations:',
      'objectRelations:',
      'inheritedRelations:',
      'workspaceSidebarSort:',
    ]) {
      for (const key of listJsonKeys(prefix)) {
        localStorage.removeItem(`${JSON_PREFIX}${key}`)
      }
    }
    localStorage.removeItem(LAST_UPDATE_KEY_AT)
    localStorage.removeItem('planrs:theme-boot')
    localStorage.removeItem('planrs:theme-catalog')
    localStorage.removeItem('planrs:theme-appearance')
    localStorage.removeItem('planrs:guestViewPreferences')
    localStorage.removeItem('planrs:route')
  }
  await Promise.all([
    deleteOfflineDatabase(),
    runWorkspaceCacheResetListeners(),
  ])
}

export const SIGNED_OUT_KEY = 'planrs:signedOut'
const DEVICE_DATA_PREFIX = 'planrs:'

const deviceDataClearListeners = new Set<() => void>()

export function onDeviceDataClear(listener: () => void): void {
  deviceDataClearListeners.add(listener)
}

export function stopDeviceWrites(): void {
  if (!markDeviceWritesStopped()) return
  for (const listener of deviceDataClearListeners) listener()
}

export async function clearDeviceData(): Promise<void> {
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
    } catch {}
  }
  await Promise.all([
    deleteOfflineDatabase(),
    runWorkspaceCacheResetListeners(),
  ])
}
