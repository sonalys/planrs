import * as Y from 'yjs'
import { isDocumentId, type DocumentId } from '@/lib/models/ids'
import type { Snapshot } from '@/lib/models/types'
import { loadedCopy } from './pageDeclaration'
import { WasmCrdtDocument, initWasm, normalizeSnapshot } from './wasm'

/**
 * Local-first storage for the document CRDTs.
 *
 * Every document state that reaches the browser is merged into IndexedDB.
 * Local edits are also stored as pending Yrs updates. When a socket comes
 * back the pending updates are replayed, so edits made while disconnected
 * converge with the server instead of being discarded.
 */
const DB_NAME = 'planrs-offline'
const DB_VERSION = 6
const DOCUMENTS = 'documents'
/**
 * FR-SYNC-044, DR-0061: the members each stored copy tags (version 6), one
 * record per document, written with the copy and removed with it.
 */
const MENTIONS = 'mentions'
/** The documents that tag a member, by the member's id. */
const MENTIONS_BY_MEMBER = 'member'
const PENDING = 'pending'
const WORKSPACE_CORE = 'workspaceCore'
/** DR-0045: image uploads and blob references waiting for the server. */
const BLOBS = 'blobs'
/**
 * The queued records by `[kind, blob]` (version 5), so whether an image's
 * upload is queued is answered from the index, without reading its bytes.
 */
const BLOBS_BY_KIND = 'kindBlob'
const PROPERTY_PATCHES_KEY = 'propertyPatches'
const JSON_PREFIX = 'planrs:offline:'

/**
 * Pages opened on this device rotate through a fixed-size offline cache.
 * `offlineRecent` keeps the access order used to evict the oldest pages;
 * `offlineDocuments` mirrors the ids for the local workspace and core, which
 * only need the current set.
 */
const OFFLINE_RECENT_KEY = 'offlineRecent'
const OFFLINE_DOCUMENTS_KEY = 'offlineDocuments'
const OFFLINE_POLICIES_KEY = 'offlinePolicies'
const OFFLINE_LIMIT_KEY = 'offlineLimit'
const OFFLINE_DEPENDENCIES_KEY = 'offlineDependencies'
const OFFLINE_DEPENDENCY_LIMIT = 2_000

const DEFAULT_OFFLINE_DOCUMENT_LIMIT = 30
export const OFFLINE_DOCUMENT_LIMIT_OPTIONS = [10, 25, 30, 50, 100] as const

export type OfflinePagePolicy = 'auto' | 'pinned' | 'excluded'

export interface RecentOfflineDocument {
  id: DocumentId
  accessedAt: number
}

export interface OfflineDocumentUsage {
  id: string
  stateBytes: number
  pendingCount: number
  pendingBytes: number
  updatedAt: number
}

export interface PendingUpdate {
  key: string
  id: string
  update: Uint8Array
  createdAt: number
  /**
   * DR-0051, FR-SYNC-038: documents made on this device that the update
   * names. When the server finally refuses the creation of one, the update
   * is discarded with it.
   */
  requires?: string[]
}

export interface PropertyPatch {
  id: DocumentId
  properties: Record<string, unknown>
  queuedAt: number
}

interface DocumentRecord {
  id: string
  state: Uint8Array
  updatedAt: number
  /**
   * DR-0051, FR-SYNC-037: the key of an update the server refused finally.
   * The device then holds no copy of the document (`state` is empty) until
   * the server's state is installed again, so no session shows, or merges
   * the server's state into, the edits that were discarded.
   */
  rolledBackFrom?: string
}

/** FR-SYNC-044: whom a stored copy's register tags. */
interface MentionsRecord {
  /** The document. */
  id: string
  /** The members' ids, ascending. */
  members: string[]
  /** For each member, when this device first saw them tagged (ISO time). */
  since: Record<string, string>
}

let database: Promise<IDBDatabase> | null = null
let keySequence = 0
const locks = new Map<string, Promise<unknown>>()

/**
 * Set once the device data is cleared, or is about to be by a reload
 * (FR-SESSION-004, FR-SESSION-007): nothing is written to the device again,
 * and the deleted database is not created anew. In memory only, so the next
 * page load starts writing again.
 */
let deviceWritesStopped = false

function writesStoppedError(): Error {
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

function openDatabase(): Promise<IDBDatabase> {
  if (deviceWritesStopped) return Promise.reject(writesStoppedError())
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

function readRecord<T>(store: string, key: IDBValidKey): Promise<T | null> {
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

function putRecord(store: string, value: unknown): Promise<void> {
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

function deleteRecords(store: string, keys: IDBValidKey[]): Promise<void> {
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

function readPendingRaw(id: string): Promise<PendingUpdate[]> {
  return openDatabase().then(
    (db) =>
      new Promise<PendingUpdate[]>((resolve, reject) => {
        const transaction = db.transaction(PENDING, 'readonly')
        const index = transaction.objectStore(PENDING).index('document')
        const request = index.getAll(IDBKeyRange.only(id))
        request.onsuccess = () => {
          const updates = (request.result as PendingUpdate[]).slice()
          updates.sort((left, right) => left.key.localeCompare(right.key))
          resolve(updates)
        }
        request.onerror = () =>
          reject(request.error ?? new Error('Offline pending read failed'))
      }),
  )
}

function withLock<T>(id: string, action: () => Promise<T>): Promise<T> {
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

async function readStateRaw(id: string): Promise<Uint8Array | null> {
  const record = await readRecord<DocumentRecord>(DOCUMENTS, id)
  // Rolled back: the device keeps no copy until the server's state comes.
  if (record?.rolledBackFrom !== undefined) return null
  return record?.state ?? null
}

/**
 * Replace the device's copy, and in the same transaction whom it tags
 * (FR-SYNC-044); `members` null, unknown, removes the projection rather
 * than keep the replaced copy's.
 */
function writeStateRaw(
  id: string,
  state: Uint8Array,
  members: readonly string[] | null,
): Promise<void> {
  return openDatabase().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const transaction = db.transaction([DOCUMENTS, MENTIONS], 'readwrite')
        const record: DocumentRecord = { id, state, updatedAt: Date.now() }
        transaction.objectStore(DOCUMENTS).put(record)
        replaceMentions(transaction.objectStore(MENTIONS), id, members)
        transaction.oncomplete = () => resolve()
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Offline write failed'))
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Offline write aborted'))
      }),
  )
}

/**
 * The members a copy held in memory tags, with when this page first saw
 * each tagged, until the copy is written (FR-SYNC-044).
 */
interface TaggedMembers {
  members: string[]
  seen: Record<string, string>
}

function taggedMembers(
  members: readonly string[],
  earlier?: TaggedMembers,
): TaggedMembers {
  const now = new Date().toISOString()
  const seen: Record<string, string> = {}
  for (const member of members) seen[member] = earlier?.seen[member] ?? now
  return { members: [...members], seen }
}

/** The members a copy's register tags, or null when they cannot be read. */
function membersOf(document: WasmCrdtDocument): string[] | null {
  try {
    const parsed: unknown = JSON.parse(document.mentions())
    if (!Array.isArray(parsed)) return null
    return parsed.filter((member): member is string => typeof member === 'string')
  } catch {
    return null
  }
}

/** As `membersOf`, for an encoded state; needs the WASM module loaded. */
function membersOfState(state: Uint8Array): string[] | null {
  let document: WasmCrdtDocument | null = null
  try {
    document = new WasmCrdtDocument()
    if (state.length > 0) document.loadSnapshot(state)
    return membersOf(document)
  } catch {
    return null
  } finally {
    document?.free()
  }
}

/**
 * FR-SYNC-044: inside the transaction that stores a copy, make its record
 * in `mentions` the members it tags. A member already recorded keeps when
 * the device first saw them tagged; a document that tags nobody has none.
 */
function projectMentions(
  store: IDBObjectStore,
  id: string,
  tagged: TaggedMembers,
): void {
  if (tagged.members.length === 0) {
    store.delete(id)
    return
  }
  const current = store.get(id)
  current.onsuccess = () => {
    const stored = current.result as MentionsRecord | undefined
    if (
      stored &&
      stored.members.length === tagged.members.length &&
      stored.members.every((member, index) => member === tagged.members[index])
    ) {
      return
    }
    const now = new Date().toISOString()
    const since: Record<string, string> = {}
    for (const member of tagged.members) {
      since[member] = stored?.since?.[member] ?? tagged.seen[member] ?? now
    }
    const record: MentionsRecord = { id, members: [...tagged.members], since }
    store.put(record)
  }
}

/** As `projectMentions` for a replaced copy; null, unknown, removes it. */
function replaceMentions(
  store: IDBObjectStore,
  id: string,
  members: readonly string[] | null,
): void {
  if (members === null) store.delete(id)
  else projectMentions(store, id, taggedMembers(members))
}

/**
 * CRDT updates arrive once per keystroke. Re-reading, re-merging, and
 * re-writing the whole document state for each one makes IndexedDB the
 * bottleneck and stalls collaborative rendering. Keep the merged state in
 * memory and coalesce the durable write instead.
 */
const STATE_WRITE_DELAY = 600
const stateCache = new Map<string, Uint8Array>()
/**
 * FR-SYNC-044: whom a copy in `stateCache` tags, while that copy waits to be
 * written; the write projects it. A copy read from the database, or one
 * whose members could not be read, has none and leaves its projection.
 */
const mentionsCache = new Map<string, TaggedMembers>()
const stateWriteTimers = new Map<string, ReturnType<typeof setTimeout>>()

async function loadState(id: string): Promise<Uint8Array | null> {
  const cached = stateCache.get(id)
  if (cached) return cached
  const stored = await readStateRaw(id)
  if (stored) stateCache.set(id, stored)
  return stored
}

/** Forget the state held in memory, and its write still waiting. */
function dropStateMemory(id: string): void {
  stateCache.delete(id)
  mentionsCache.delete(id)
  const timer = stateWriteTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    stateWriteTimers.delete(id)
  }
}

/**
 * Hold a merged copy, and whom it tags, and write both a short while after
 * the last change. `members` null: they could not be read, and the
 * projection is left as it is.
 */
function publishState(
  id: string,
  state: Uint8Array,
  members: readonly string[] | null,
): void {
  stateCache.set(id, state)
  if (members === null) mentionsCache.delete(id)
  else mentionsCache.set(id, taggedMembers(members, mentionsCache.get(id)))
  const existing = stateWriteTimers.get(id)
  if (existing) clearTimeout(existing)
  stateWriteTimers.set(
    id,
    setTimeout(() => {
      stateWriteTimers.delete(id)
      void flushState(id)
    }, STATE_WRITE_DELAY),
  )
}

/**
 * Write a coalesced copy, unless a rollback marked the document meanwhile,
 * maybe in another tab whose word has not arrived yet (FR-SYNC-037): the
 * copy then holds discarded edits, and goes. One transaction, so the check
 * and the write see the same record; whom the copy tags is written in it
 * too (FR-SYNC-044). True when written.
 */
async function writeUnlessMarked(
  id: string,
  state: Uint8Array,
  tagged: TaggedMembers | null,
): Promise<boolean> {
  const db = await openDatabase()
  return new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction([DOCUMENTS, MENTIONS], 'readwrite')
    const documents = transaction.objectStore(DOCUMENTS)
    let written = false
    const current = documents.get(id)
    current.onsuccess = () => {
      const record = current.result as DocumentRecord | undefined
      if (record?.rolledBackFrom !== undefined) return
      const next: DocumentRecord = { id, state, updatedAt: Date.now() }
      documents.put(next)
      if (tagged) projectMentions(transaction.objectStore(MENTIONS), id, tagged)
      written = true
    }
    transaction.oncomplete = () => resolve(written)
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('Offline write failed'))
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('Offline write aborted'))
  })
}

async function flushState(id: string): Promise<void> {
  if (deviceWritesStopped) return
  try {
    await withLock(id, async () => {
      const state = stateCache.get(id)
      if (!state) return
      const tagged = mentionsCache.get(id) ?? null
      if (!(await writeUnlessMarked(id, state, tagged))) dropStateMemory(id)
      // Written: the store now answers whom this copy tags.
      else if (tagged && mentionsCache.get(id) === tagged) mentionsCache.delete(id)
    })
  } catch {
    // Offline storage is best-effort; pending updates remain authoritative.
  }
}

/** Flush every buffered document state, for page hide/unload. */
async function flushCachedStates(): Promise<void> {
  if (deviceWritesStopped) return
  await Promise.all([...stateCache.keys()].map((id) => flushState(id)))
}

if (typeof window !== 'undefined') {
  const flush = () => {
    void flushCachedStates()
  }
  window.addEventListener('pagehide', flush)
  window.addEventListener('beforeunload', flush)
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush()
    })
  }
}

interface MergedState {
  state: Uint8Array
  /**
   * FR-SYNC-044: the members the merged copy's register tags; null when
   * they could not be read.
   */
  members: string[] | null
}

async function mergedState(
  base: Uint8Array | null,
  updates: Uint8Array[],
): Promise<MergedState> {
  await initWasm()
  const document = new WasmCrdtDocument()
  if (base && base.length > 0) document.loadSnapshot(base)
  for (const update of updates) document.applyUpdate(update)
  return { state: document.encodeState(), members: membersOf(document) }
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
    if (!deviceWritesStopped) localStorage.setItem(LAST_UPDATE_KEY_AT, String(at))
  } catch {
    // Without storage the clock alone orders this page's keys.
  }
  const stamp = at.toString().padStart(13, '0')
  const sequence = String(keySequence).padStart(6, '0')
  const random = Math.random().toString(36).slice(2, 8)
  return `${stamp}-${sequence}-${random}`
}

export function readCachedState(id: string): Promise<Uint8Array | null> {
  return withLock(id, () => loadState(id))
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

export interface CachedInitial {
  state: Uint8Array
  pending: PendingUpdate[]
  /**
   * FR-SYNC-037: the document was rolled back and had no copy on the
   * device: `state` replaces what a subscriber holds instead of merging.
   */
  reset: boolean
}

/**
 * The rollback marker of a document, read inside its lock. The database is
 * the only record of it: every tab of the device reads the same answer, and
 * a marker cleared by any tab is cleared for all (FR-SYNC-037). A copy held
 * in memory is never one of a marked document, since marking drops it.
 */
async function rollbackMarker(id: string): Promise<string | null> {
  if (stateCache.has(id)) return null
  const record = await readRecord<DocumentRecord>(DOCUMENTS, id)
  return record?.rolledBackFrom ?? null
}

/** A rollback floor that discards every update of the document. */
export const ROLLBACK_ALL = '0'

/**
 * FR-SYNC-037: another tab rolled the document back. Its marker is in the
 * database; this page's copy in memory goes, so the next read finds it.
 */
export function noteRollback(id: string): Promise<void> {
  return withLock(id, async () => {
    dropStateMemory(id)
  })
}

/** FR-SYNC-037: whether a rollback of the document waits for its state. */
export function readRollbackMarker(id: string): Promise<string | null> {
  return withLock(id, () => rollbackMarker(id))
}

/**
 * Install the server's state as the device's copy, merged with every update
 * still pending. With `marked`, it replaces a copy a rollback dropped: it is
 * written at once, and only then is the marker cleared. Nothing is discarded
 * here: the refused update and those after it went when it was refused, and
 * an update stored since is an edit made after the rollback (FR-SYNC-037).
 */
async function installServerState(
  id: string,
  serverState: Uint8Array,
  marked: boolean,
): Promise<{ state: Uint8Array; kept: PendingUpdate[] }> {
  const kept = await readPendingRaw(id)
  const { state, members } = await mergedState(
    serverState,
    kept.map((entry) => entry.update),
  )
  if (marked) {
    dropStateMemory(id)
    await writeStateRaw(id, state, members)
    stateCache.set(id, state)
  } else {
    publishState(id, state, members)
  }
  return { state, kept }
}

/**
 * Merge a full server state with any local updates that have not reached the
 * server yet, then store the merged result and return the pending queue so the
 * caller can replay it. For a document a rollback left without a copy
 * (FR-SYNC-037), this is the state it is rebuilt from: `reset` is set.
 */
export function cacheDocumentInitial(
  id: string,
  serverState: Uint8Array,
): Promise<CachedInitial> {
  return withLock(id, async () => {
    const marked = (await rollbackMarker(id)) !== null
    const { state, kept } = await installServerState(id, serverState, marked)
    return { state, pending: kept, reset: marked }
  })
}

/**
 * FR-SYNC-037: a final refusal of the update `floor`. In one database
 * transaction: remove it and every later update of the document, and
 * replace the device's copy of the document with a durable marker, so that
 * no session shows the discarded edits or merges the server's state into
 * them, and a tab closing midway leaves either all of it or none. Whom the
 * dropped copy tagged goes with it (FR-SYNC-044). Resolves with the keys
 * removed.
 */
export function discardForRollback(id: string, floor: string): Promise<string[]> {
  return withLock(id, async () => {
    const db = await openDatabase()
    const removed = await new Promise<string[]>((resolve, reject) => {
      const transaction = db.transaction(
        [PENDING, DOCUMENTS, MENTIONS],
        'readwrite',
      )
      const documents = transaction.objectStore(DOCUMENTS)
      const pending = transaction.objectStore(PENDING)
      transaction.objectStore(MENTIONS).delete(id)
      const keys: string[] = []
      const current = documents.get(id)
      current.onsuccess = () => {
        const earlier = (current.result as DocumentRecord | undefined)
          ?.rolledBackFrom
        const marker =
          earlier !== undefined && earlier.localeCompare(floor) < 0
            ? earlier
            : floor
        const records = pending.index('document').getAll(IDBKeyRange.only(id))
        records.onsuccess = () => {
          for (const entry of records.result as PendingUpdate[]) {
            if (entry.key.localeCompare(marker) < 0) continue
            keys.push(entry.key)
            pending.delete(entry.key)
          }
          const record: DocumentRecord = {
            id,
            state: new Uint8Array(),
            updatedAt: Date.now(),
            rolledBackFrom: marker,
          }
          documents.put(record)
        }
      }
      transaction.oncomplete = () => {
        keys.sort((left, right) => left.localeCompare(right))
        resolve(keys)
      }
      transaction.onerror = () =>
        reject(transaction.error ?? new Error('Offline rollback failed'))
      transaction.onabort = () =>
        reject(transaction.error ?? new Error('Offline rollback aborted'))
    })
    dropStateMemory(id)
    if (removed.length > 0) notifyUnsentChange()
    return removed
  })
}

/**
 * FR-SYNC-037: a final refusal of the update `floor` of a document whose
 * confirmed state the tab holds. In one database transaction: remove it
 * and every later update of the document, and store as the device's copy
 * the confirmed state plus the updates that remain, so a tab closing
 * afterwards already has the right copy and no marker is needed; whom that
 * copy tags is projected in the same transaction (FR-SYNC-044). Resolves
 * with the copy stored and the keys removed.
 */
export function rollbackToConfirmed(
  id: string,
  floor: string,
  confirmed: Uint8Array,
): Promise<{ state: Uint8Array; removed: string[] }> {
  return withLock(id, async () => {
    // Loaded first: the copy's members are read inside the transaction.
    await initWasm()
    const db = await openDatabase()
    const result = await new Promise<{ state: Uint8Array; removed: string[] }>(
      (resolve, reject) => {
        const transaction = db.transaction(
          [PENDING, DOCUMENTS, MENTIONS],
          'readwrite',
        )
        const pending = transaction.objectStore(PENDING)
        const removed: string[] = []
        let state = confirmed
        const records = pending.index('document').getAll(IDBKeyRange.only(id))
        records.onsuccess = () => {
          const entries = (records.result as PendingUpdate[]).toSorted(
            (left, right) => left.key.localeCompare(right.key),
          )
          // Merged here, synchronously, so the transaction is still open
          // for the write below.
          const document = new Y.Doc()
          Y.applyUpdate(document, confirmed)
          for (const entry of entries) {
            if (entry.key.localeCompare(floor) >= 0) {
              removed.push(entry.key)
              pending.delete(entry.key)
            } else {
              Y.applyUpdate(document, entry.update)
            }
          }
          state = Y.encodeStateAsUpdate(document)
          document.destroy()
          const record: DocumentRecord = { id, state, updatedAt: Date.now() }
          transaction.objectStore(DOCUMENTS).put(record)
          replaceMentions(
            transaction.objectStore(MENTIONS),
            id,
            membersOfState(state),
          )
        }
        transaction.oncomplete = () => resolve({ state, removed })
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Offline rollback failed'))
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Offline rollback aborted'))
      },
    )
    dropStateMemory(id)
    stateCache.set(id, result.state)
    if (result.removed.length > 0) notifyUnsentChange()
    return result
  })
}

/**
 * FR-SYNC-037: the device's copy rebuilt after a final refusal: the
 * server's state plus the updates that remain replaces it, and the marker
 * is cleared.
 */
export function rebuildDocumentState(
  id: string,
  serverState: Uint8Array,
): Promise<{ state: Uint8Array }> {
  return withLock(id, async () => {
    const { state } = await installServerState(id, serverState, true)
    return { state }
  })
}

/**
 * Merge a server update into the device's copy. Null, storing nothing,
 * while a rolled-back document has no copy (FR-SYNC-037).
 */
export function cacheDocumentUpdate(
  id: string,
  update: Uint8Array,
): Promise<Uint8Array | null> {
  return withLock(id, async () => {
    if ((await rollbackMarker(id)) !== null) return null
    const base = await loadState(id)
    const { state, members } = await mergedState(base, [update])
    publishState(id, state, members)
    return state
  })
}

/** Local edits on their way into the pending queue (FR-SESSION-015). */
const pendingWrites = new Set<Promise<unknown>>()

/**
 * Resolves once every local edit handed to `cacheLocalUpdate` so far is
 * stored, or failed to be, so a navigation away does not drop it.
 */
export function pendingWritesSettled(): Promise<void> {
  return Promise.allSettled([...pendingWrites]).then(() => undefined)
}

/**
 * Store a local update in the pending queue and merge it into the device's
 * copy. Resolves with the merged copy, or null while a rolled-back document
 * has none (FR-SYNC-037).
 */
export function cacheLocalUpdate(
  id: string,
  key: string,
  update: Uint8Array,
  requires?: readonly string[],
): Promise<Uint8Array | null> {
  if (deviceWritesStopped) return Promise.reject(writesStoppedError())
  const write = withLock(id, async () => {
    const marked = (await rollbackMarker(id)) !== null
    const base = marked ? null : await loadState(id)
    const merged = marked ? null : await mergedState(base, [update])
    if (merged) publishState(id, merged.state, merged.members)
    const state = merged?.state ?? null
    const pending: PendingUpdate = {
      key,
      id,
      update,
      createdAt: Date.now(),
      ...(requires && requires.length > 0 ? { requires: [...requires] } : {}),
    }
    // The pending record is the durable copy of an unsynced edit, so write it
    // eagerly while the merged snapshot is coalesced.
    await putRecord(PENDING, pending)
    return state
  })
  pendingWrites.add(write)
  const settle = () => {
    pendingWrites.delete(write)
  }
  write.then(settle, settle)
  return write
}

export function readPendingUpdates(id: string): Promise<PendingUpdate[]> {
  return withLock(id, () => readPendingRaw(id))
}

/** Number of document updates waiting for a server acknowledgement. */
export function pendingDocumentUpdateCount(): Promise<number> {
  return openDatabase().then(
    (db) =>
      new Promise<number>((resolve, reject) => {
        const transaction = db.transaction(PENDING, 'readonly')
        const request = transaction.objectStore(PENDING).count()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () =>
          reject(
            request.error ?? new Error('Offline pending count failed'),
          )
      }),
  )
}

export function removePendingUpdates(
  id: string,
  keys: string[],
): Promise<void> {
  return withLock(id, () => deleteRecords(PENDING, keys))
}

/**
 * FR-SYNC-037: remove the update `key` of a document and every later one of
 * the same document, since a later edit may build on it. Resolves with the
 * keys removed, oldest first.
 */
export function discardPendingFrom(id: string, key: string): Promise<string[]> {
  return withLock(id, async () => {
    const removed = (await readPendingRaw(id))
      .filter((entry) => entry.key.localeCompare(key) >= 0)
      .map((entry) => entry.key)
    await deleteRecords(PENDING, removed)
    return removed
  })
}

/**
 * FR-SYNC-038: the pending updates, of any document, that name `id` among
 * the documents they require; oldest first.
 */
export function findPendingRequiring(id: string): Promise<PendingUpdate[]> {
  return openDatabase().then(
    (db) =>
      new Promise<PendingUpdate[]>((resolve, reject) => {
        const transaction = db.transaction(PENDING, 'readonly')
        const request = transaction.objectStore(PENDING).getAll()
        request.onsuccess = () => {
          const updates = (request.result as PendingUpdate[]).filter(
            (entry) => entry.requires?.includes(id) ?? false,
          )
          updates.sort((left, right) => left.key.localeCompare(right.key))
          resolve(updates)
        }
        request.onerror = () =>
          reject(request.error ?? new Error('Offline pending read failed'))
      }),
  )
}

/** FR-SYNC-035: the documents that have updates waiting on this device. */
export function pendingDocumentIds(): Promise<string[]> {
  return openDatabase().then(
    (db) =>
      new Promise<string[]>((resolve, reject) => {
        const transaction = db.transaction(PENDING, 'readonly')
        const ids: string[] = []
        const request = transaction
          .objectStore(PENDING)
          .index('document')
          .openKeyCursor(null, 'nextunique')
        request.onsuccess = () => {
          const cursor = request.result
          if (!cursor) {
            resolve(ids)
            return
          }
          ids.push(String(cursor.key))
          cursor.continue()
        }
        request.onerror = () =>
          reject(request.error ?? new Error('Offline pending read failed'))
      }),
  )
}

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

export function removeQueuedBlob(key: string): Promise<void> {
  return deleteRecords(BLOBS, [key])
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

/**
 * The snapshot of the document `id` held in `state`, read from a copy
 * declared from its row (DR-0068 6a-3c), so a page's `properties` are the
 * projection by name the server sends.
 */
export async function snapshotFromState(
  state: Uint8Array,
  id: string,
): Promise<Snapshot> {
  await initWasm()
  const document = loadedCopy(state, id)
  try {
    return normalizeSnapshot(
      JSON.parse(document.snapshot()) as Partial<Snapshot>,
    )
  } finally {
    document.free()
  }
}

/** The local-storage key a JSON cache is stored under. */
export function jsonStorageKey(key: string): string {
  return `${JSON_PREFIX}${key}`
}

export function cacheJson(key: string, value: unknown): void {
  if (deviceWritesStopped) return
  try {
    localStorage.setItem(`${JSON_PREFIX}${key}`, JSON.stringify(value))
  } catch {
    // A full quota or private browsing should not break the app.
  }
}

/**
 * Reads and parses a JSON cache. The generic return value is an unchecked cast:
 * use `readJsonArray` for array-shaped caches or validate the shape before
 * trusting it.
 */
export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`${JSON_PREFIX}${key}`)
    return raw === null ? fallback : (JSON.parse(raw) as T)
  } catch {
    return fallback
  }
}

/**
 * Reads an array-shaped cache. Versioned/local caches can hold data from an
 * older build or a different browser profile, so the generic `readJson` cast
 * must not be trusted until the value is confirmed to be an array.
 */
export function readJsonArray<T>(key: string, fallback: T[] = []): T[] {
  const value = readJson<unknown>(key, fallback)
  return Array.isArray(value) ? (value as T[]) : fallback
}

export function removeJson(key: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(`${JSON_PREFIX}${key}`)
  } catch {
    // A full quota or private browsing should not break the app.
  }
}

/** Logical (unprefixed) localStorage keys that start with `prefix`. */
export function listJsonKeys(prefix = ''): string[] {
  if (typeof localStorage === 'undefined') return []
  const fullPrefix = `${JSON_PREFIX}${prefix}`
  const keys: string[] = []
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (key?.startsWith(fullPrefix)) {
        keys.push(key.slice(JSON_PREFIX.length))
      }
    }
  } catch {
    return []
  }
  return keys
}

export function clampOfflineDocumentLimit(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return DEFAULT_OFFLINE_DOCUMENT_LIMIT
  return Math.max(1, Math.min(500, Math.floor(numeric)))
}

export function readOfflineDocumentLimit(): number {
  return clampOfflineDocumentLimit(
    readJson<unknown>(OFFLINE_LIMIT_KEY, DEFAULT_OFFLINE_DOCUMENT_LIMIT),
  )
}

export function normalizeOfflinePagePolicy(
  value: unknown,
): OfflinePagePolicy {
  return value === 'pinned' || value === 'excluded' ? value : 'auto'
}

/**
 * Per-page overrides for the rotation. Only non-default policies are stored:
 * `auto` follows the rotation, `pinned` is always kept, and `excluded` is
 * never kept.
 */
export function readOfflinePagePolicies(): Record<
  string,
  OfflinePagePolicy
> {
  const stored = readJson<unknown>(OFFLINE_POLICIES_KEY, null)
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return {}
  }
  const policies: Record<string, OfflinePagePolicy> = {}
  for (const [id, value] of Object.entries(stored)) {
    if (!isDocumentId(id)) continue
    const policy = normalizeOfflinePagePolicy(value)
    if (policy !== 'auto') policies[id] = policy
  }
  return policies
}

export function writeOfflinePagePolicies(
  policies: Readonly<Record<string, OfflinePagePolicy>>,
): void {
  cacheJson(OFFLINE_POLICIES_KEY, policies)
}

/** The effective offline set implied by the rotation and page rules. */
export function effectiveOfflineDocumentIds(
  recent: readonly RecentOfflineDocument[],
  policies: Readonly<Record<string, OfflinePagePolicy>>,
): DocumentId[] {
  const ids = new Set<DocumentId>()
  for (const entry of recent) {
    if ((policies[entry.id] ?? 'auto') !== 'excluded') ids.add(entry.id)
  }
  for (const [id, policy] of Object.entries(policies)) {
    if (policy === 'pinned' && isDocumentId(id)) ids.add(id)
  }
  return [...ids]
}

/**
 * Effective offline set for the local workspace. `null` means no set has been
 * established yet, so legacy callers may fall back to every cached page. An
 * empty array means the cache was cleared or every page is excluded.
 */
export function readOfflineDocumentIds(): DocumentId[] | null {
  const stored = readJson<unknown>(OFFLINE_DOCUMENTS_KEY, null)
  const recentRaw = readJson<unknown>(OFFLINE_RECENT_KEY, null)
  const policies = readOfflinePagePolicies()
  const hasRotation = Array.isArray(recentRaw)
  const hasPolicies = Object.keys(policies).length > 0
  // An empty legacy pin list (written before the rotation existed) still means
  // "every cached page". A rotation or policy written by the new cache makes
  // the empty set intentional.
  if (!hasRotation && !hasPolicies) {
    if (!Array.isArray(stored)) return null
    const legacy = stored.filter(isDocumentId)
    return legacy.length > 0 ? legacy : null
  }
  const recent = Array.isArray(recentRaw)
    ? recentRaw
        .map(recentDocumentEntry)
        .filter((entry): entry is RecentOfflineDocument => entry !== null)
    : []
  return effectiveOfflineDocumentIds(recent, policies)
}

export function writeOfflineDocumentIds(ids: readonly string[]): void {
  // The local workspace and WASM core read this id-only list.
  cacheJson(OFFLINE_DOCUMENTS_KEY, ids)
}

/**
 * Documents linked from cached pages (references, views, checklist items, and
 * table cells). They are not part of the sidebar rotation, but their cached
 * state and authorization metadata must survive so links resolve offline.
 */
export function readOfflineDependencyIds(): DocumentId[] {
  const stored = readJson<unknown>(OFFLINE_DEPENDENCIES_KEY, null)
  if (!Array.isArray(stored)) return []
  const ids: DocumentId[] = []
  const seen = new Set<DocumentId>()
  for (const value of stored) {
    if (!isDocumentId(value) || seen.has(value)) continue
    seen.add(value)
    ids.push(value)
  }
  return ids
}

export function writeOfflineDependencyIds(ids: readonly string[]): void {
  const unique: DocumentId[] = []
  const seen = new Set<DocumentId>()
  for (const value of ids) {
    if (!isDocumentId(value) || seen.has(value)) continue
    seen.add(value)
    unique.push(value)
  }
  cacheJson(
    OFFLINE_DEPENDENCIES_KEY,
    unique.slice(-OFFLINE_DEPENDENCY_LIMIT),
  )
}

function recentDocumentEntry(
  value: unknown,
): RecentOfflineDocument | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (!isDocumentId(record.id)) return null
  const accessedAt =
    typeof record.accessedAt === 'number' && Number.isFinite(record.accessedAt)
      ? record.accessedAt
      : 0
  return { id: record.id, accessedAt }
}

/**
 * Load the rotating offline set. Older releases stored an explicit pin list in
 * `offlineDocuments`; migrate it in access order on first read so previously
 * pinned pages are not lost.
 */
export function readRecentOfflineDocuments(): RecentOfflineDocument[] {
  const stored = readJson<unknown>(OFFLINE_RECENT_KEY, null)
  if (Array.isArray(stored)) {
    const byId = new Map<DocumentId, RecentOfflineDocument>()
    for (const entry of stored.map(recentDocumentEntry)) {
      if (entry) byId.set(entry.id, entry)
    }
    return [...byId.values()].sort(
      (left, right) => left.accessedAt - right.accessedAt,
    )
  }

  const legacy = readJson<unknown>(OFFLINE_DOCUMENTS_KEY, null)
  if (!Array.isArray(legacy)) return []
  const ids = legacy.filter(isDocumentId)
  if (ids.length === 0) return []
  const now = Date.now()
  const entries = ids
    .map((id, index) => ({
      id,
      accessedAt: now - (ids.length - index) * 1_000,
    }))
    .slice(-readOfflineDocumentLimit())
  writeRecentOfflineDocuments(entries)
  writeOfflineDocumentIds(entries.map((entry) => entry.id))
  return entries
}

export function writeRecentOfflineDocuments(
  entries: readonly RecentOfflineDocument[],
): void {
  cacheJson(OFFLINE_RECENT_KEY, entries)
}

/** Move a page to the most-recent end of the rotation. */
export function touchRecentDocument(
  entries: readonly RecentOfflineDocument[],
  id: DocumentId,
  accessedAt = Date.now(),
): RecentOfflineDocument[] {
  return [...entries.filter((entry) => entry.id !== id), { id, accessedAt }]
}

/** Size of each page's CRDT state and unsynced update queue. */
export async function readOfflineDocumentUsage(): Promise<
  OfflineDocumentUsage[]
> {
  if (typeof indexedDB === 'undefined') return []
  const db = await openDatabase()
  return await new Promise<OfflineDocumentUsage[]>((resolve, reject) => {
    const transaction = db.transaction([DOCUMENTS, PENDING], 'readonly')
    const states = transaction.objectStore(DOCUMENTS).getAll()
    const pending = transaction.objectStore(PENDING).getAll()
    transaction.oncomplete = () => {
      const usage = new Map<string, OfflineDocumentUsage>()
      for (const record of states.result as DocumentRecord[]) {
        usage.set(record.id, {
          id: record.id,
          stateBytes: record.state?.byteLength ?? 0,
          pendingCount: 0,
          pendingBytes: 0,
          updatedAt: record.updatedAt ?? 0,
        })
      }
      for (const update of pending.result as PendingUpdate[]) {
        const entry = usage.get(update.id) ?? {
          id: update.id,
          stateBytes: 0,
          pendingCount: 0,
          pendingBytes: 0,
          updatedAt: update.createdAt ?? 0,
        }
        entry.pendingCount += 1
        entry.pendingBytes += update.update?.byteLength ?? 0
        usage.set(update.id, entry)
      }
      resolve([...usage.values()])
    }
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('Offline usage read failed'))
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('Offline usage read aborted'))
  })
}

/** Ids of documents whose CRDT state is persisted in IndexedDB. */
export async function listCachedDocumentIds(): Promise<string[]> {
  if (typeof indexedDB === 'undefined') return []
  try {
    const db = await openDatabase()
    return await new Promise<string[]>((resolve, reject) => {
      const transaction = db.transaction(DOCUMENTS, 'readonly')
      const request = transaction.objectStore(DOCUMENTS).getAllKeys()
      request.onsuccess = () =>
        resolve((request.result as IDBValidKey[]).map((key) => String(key)))
      request.onerror = () =>
        reject(request.error ?? new Error('Offline key read failed'))
    })
  } catch {
    return []
  }
}

/** A document this device holds that tags a member (FR-SYNC-044). */
export interface TaggingDocument {
  id: DocumentId
  /** When this device first saw the member tagged in it (ISO time). */
  since: string
}

/**
 * FR-SYNC-044, FR-PROFILE-006: the documents whose copy on this device tags
 * `member`, most recently tagged first (then by id, descending). A copy
 * still waiting in memory to be written counts as it is now. Best-effort:
 * without the offline database only those in memory are found.
 */
export async function readTaggingDocuments(
  member: string,
): Promise<TaggingDocument[]> {
  // Read before the database: a copy written meanwhile is then still found.
  const inMemory = [...mentionsCache]
  const found = new Map<string, string>()
  if (typeof indexedDB !== 'undefined') {
    try {
      const db = await openDatabase()
      const records = await new Promise<MentionsRecord[]>((resolve, reject) => {
        const transaction = db.transaction(MENTIONS, 'readonly')
        const request = transaction
          .objectStore(MENTIONS)
          .index(MENTIONS_BY_MEMBER)
          .getAll(IDBKeyRange.only(member))
        request.onsuccess = () => resolve(request.result as MentionsRecord[])
        request.onerror = () =>
          reject(request.error ?? new Error('Offline mentions read failed'))
      })
      for (const record of records) {
        const since = record.since?.[member]
        if (typeof since === 'string') found.set(record.id, since)
      }
    } catch {
      // Offline storage is best-effort; the list is then what memory holds.
    }
  }
  for (const [id, tagged] of inMemory) {
    if (!tagged.members.includes(member)) {
      found.delete(id)
      continue
    }
    const seen = tagged.seen[member]
    if (!found.has(id) && seen !== undefined) found.set(id, seen)
  }
  const documents: TaggingDocument[] = []
  for (const [id, since] of found) {
    if (isDocumentId(id)) documents.push({ id, since })
  }
  return documents.sort(
    (left, right) =>
      right.since.localeCompare(left.since) || right.id.localeCompare(left.id),
  )
}

/** Delete a document's copy and whom it tags in one transaction (FR-SYNC-044). */
function deleteCopy(id: string): Promise<void> {
  return openDatabase().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const transaction = db.transaction([DOCUMENTS, MENTIONS], 'readwrite')
        transaction.objectStore(DOCUMENTS).delete(id)
        transaction.objectStore(MENTIONS).delete(id)
        transaction.oncomplete = () => resolve()
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Offline delete failed'))
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Offline delete aborted'))
      }),
  )
}

/**
 * Remove a document's cached state and pending updates. With `keepPending`,
 * abort before deleting anything when unsynced updates still exist.
 */
async function removeCachedDocument(
  id: string,
  keepPending: boolean,
): Promise<boolean> {
  const clearMemory = () => {
    dropStateMemory(id)
  }
  if (typeof indexedDB === 'undefined') {
    clearMemory()
    return true
  }
  try {
    return await withLock(id, async () => {
      const pending = await readPendingRaw(id)
      // Rotation eviction must never discard an unsynced local edit. Check
      // inside the document lock so a concurrent edit cannot slip in between.
      if (keepPending && pending.length > 0) return false
      clearMemory()
      await deleteRecords(
        PENDING,
        pending.map((entry) => entry.key),
      )
      await deleteCopy(id)
      return true
    })
  } catch {
    // Offline storage is best-effort; a failed delete is retried next cleanup.
    return false
  }
}

/**
 * Drop every trace of a document that no longer exists on the server. Pending
 * local updates are discarded too: replaying them would only resurrect writes
 * for a document the user can no longer read.
 */
export async function forgetDocument(id: string): Promise<void> {
  await removeCachedDocument(id, false)
}

/**
 * Drop a cached document only when it has no unsynced updates. Returns false
 * when the document was kept because local edits still need to sync.
 */
export function forgetSyncedDocument(id: string): Promise<boolean> {
  return removeCachedDocument(id, true)
}

/** Remove cached documents absent from `keep` and return the removed ids. */
export async function pruneOfflineDocuments(
  keep: ReadonlySet<string>,
): Promise<string[]> {
  const cached = await listCachedDocumentIds()
  const removed = cached.filter((id) => !keep.has(id))
  await Promise.all(removed.map((id) => forgetDocument(id)))
  return removed
}

/**
 * Prune like `pruneOfflineDocuments`, but keep any document that still has
 * unsynced updates. Used by the offline storage UI so pruning never loses
 * local work.
 */
export async function pruneSyncedOfflineDocuments(
  keep: ReadonlySet<string>,
): Promise<string[]> {
  const cached = await listCachedDocumentIds()
  const candidates = cached.filter((id) => !keep.has(id))
  const removed: string[] = []
  for (const id of candidates) {
    if (await forgetSyncedDocument(id)) removed.push(id)
  }
  return removed
}

/**
 * A document created or cloned on this device that the server has not been
 * told about yet (DR-0022). The id was chosen here and is the one the server
 * will use, so everything written against it meanwhile stays valid.
 */
export interface DocumentMutation {
  kind: 'create' | 'clone'
  id: DocumentId
  /** The document a clone copies. */
  sourceId?: DocumentId
  properties: Record<string, unknown>
  /**
   * Entries queued by one bulk operation share this, and are replayed as one
   * all-or-nothing request.
   */
  batch?: string
  /** Base64 content update the bulk operation applies to the new document. */
  update?: string
  queuedAt: number
}

const DOCUMENT_MUTATIONS_KEY = 'documentMutations'
let unsyncedDocuments: Set<string> | null = null

function unsyncedDocumentSet(): Set<string> {
  unsyncedDocuments ??= new Set(
    readJsonArray<DocumentMutation>(DOCUMENT_MUTATIONS_KEY).map(
      (entry) => entry.id,
    ),
  )
  return unsyncedDocuments
}

/** Queued in creation order, so a parent is always replayed before a child. */
export function queueDocumentMutation(
  mutation: Omit<DocumentMutation, 'queuedAt'>,
): void {
  const queued = readJsonArray<DocumentMutation>(DOCUMENT_MUTATIONS_KEY)
  if (queued.some((entry) => entry.id === mutation.id)) return
  queued.push({ ...mutation, queuedAt: Date.now() })
  cacheJson(DOCUMENT_MUTATIONS_KEY, queued)
  unsyncedDocumentSet().add(mutation.id)
  notifyUnsentChange()
}

export function readDocumentMutations(): DocumentMutation[] {
  return readJsonArray<DocumentMutation>(DOCUMENT_MUTATIONS_KEY)
}

/** The local-storage key of the queued creations, which every tab shares. */
export const DOCUMENT_MUTATIONS_STORAGE_KEY = jsonStorageKey(
  DOCUMENT_MUTATIONS_KEY,
)

/**
 * FR-SYNC-011: whether any creation still waits to be replayed, by any tab
 * of this device. Read from the shared queue rather than this tab's view of
 * it, and cheap while the queue is empty, as every local edit asks.
 */
export function hasQueuedCreations(): boolean {
  let raw: string | null
  try {
    raw = localStorage.getItem(DOCUMENT_MUTATIONS_STORAGE_KEY)
  } catch {
    return false
  }
  if (raw === null || raw === '[]') return false
  return readDocumentMutations().length > 0
}

/**
 * Give a queued creation its first content after it was queued. False when
 * it is no longer queued: it was replayed meanwhile.
 */
export function setDocumentMutationContent(id: string, update: string): boolean {
  const queued = readDocumentMutations()
  const entry = queued.find((candidate) => candidate.id === id)
  if (!entry) return false
  entry.update = update
  cacheJson(DOCUMENT_MUTATIONS_KEY, queued)
  return true
}

export function removeDocumentMutation(id: string): void {
  cacheJson(
    DOCUMENT_MUTATIONS_KEY,
    readDocumentMutations().filter((entry) => entry.id !== id),
  )
  unsyncedDocumentSet().delete(id)
  notifyUnsentChange()
}

/** Whether the server does not know this document yet. */
export function isUnsyncedDocument(id: string): boolean {
  return unsyncedDocumentSet().has(id)
}

export function unsyncedDocumentIds(): string[] {
  return [...unsyncedDocumentSet()]
}

/** For tests and for a workspace reset: forget the in-memory view. */
export function resetUnsyncedDocuments(): void {
  unsyncedDocuments = null
}

/**
 * A document moved to the trash, or taken out of it, on this device and not
 * yet on the server (DR-0022). Replayed in order after queued creations.
 */
export interface TrashMutation {
  id: DocumentId
  action: 'delete' | 'restore'
  queuedAt: number
}

const TRASH_MUTATIONS_KEY = 'trashMutations'

export function readTrashMutations(): TrashMutation[] {
  return readJsonArray<TrashMutation>(TRASH_MUTATIONS_KEY)
}

/**
 * Queue a trash change. The opposite change still waiting for the same
 * document is cancelled instead: the server never needs to see either.
 */
export function queueTrashMutation(
  id: DocumentId,
  action: TrashMutation['action'],
): void {
  const queued = readTrashMutations()
  const opposite = queued.findLastIndex(
    (entry) => entry.id === id && entry.action !== action,
  )
  if (opposite >= 0) {
    queued.splice(opposite, 1)
  } else if (!queued.some((entry) => entry.id === id)) {
    queued.push({ id, action, queuedAt: Date.now() })
  }
  cacheJson(TRASH_MUTATIONS_KEY, queued)
  notifyUnsentChange()
}

export function removeTrashMutation(mutation: TrashMutation): void {
  cacheJson(
    TRASH_MUTATIONS_KEY,
    readTrashMutations().filter(
      (entry) =>
        !(entry.id === mutation.id && entry.queuedAt === mutation.queuedAt),
    ),
  )
  notifyUnsentChange()
}

export function queuePropertyPatch(
  id: DocumentId,
  properties: Record<string, unknown>,
): void {
  const patches = readJsonArray<PropertyPatch>(PROPERTY_PATCHES_KEY)
  patches.push({ id, properties, queuedAt: Date.now() })
  cacheJson(PROPERTY_PATCHES_KEY, patches)
  notifyUnsentChange()
}

export function readPropertyPatches(): PropertyPatch[] {
  return readJsonArray<PropertyPatch>(PROPERTY_PATCHES_KEY)
}

export function removePropertyPatch(patch: PropertyPatch): void {
  const patches = readPropertyPatches().filter(
    (entry) =>
      !(
        entry.id === patch.id &&
        entry.queuedAt === patch.queuedAt
      ),
  )
  cacheJson(PROPERTY_PATCHES_KEY, patches)
  notifyUnsentChange()
}

export function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) return true
  if (
    error !== null &&
    typeof error === 'object' &&
    'status' in error
  ) {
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
      'tableColumnWidths:',
    ]) {
      for (const key of listJsonKeys(prefix)) {
        localStorage.removeItem(`${JSON_PREFIX}${key}`)
      }
    }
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
  if (deviceWritesStopped) return
  deviceWritesStopped = true
  for (const listener of deviceDataClearListeners) listener()
  for (const timer of stateWriteTimers.values()) clearTimeout(timer)
  stateWriteTimers.clear()
  stateCache.clear()
  mentionsCache.clear()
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
  resetUnsyncedDocuments()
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
