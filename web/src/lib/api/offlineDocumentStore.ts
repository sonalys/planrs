import { isDocumentId, type DocumentId } from '@/lib/models/ids'
import type {
  Snapshot,
  UserFavoriteInput,
  UserViewPreference,
} from '@/lib/models/types'
import {
  areDeviceWritesStopped,
  cacheJson,
  jsonStorageKey,
  normalizeOfflinePagePolicy,
  type OfflineDocumentUsage,
  type OfflinePagePolicy,
  readJson,
  readJsonArray,
  readOfflineDocumentLimit,
  removeJson,
} from '@/lib/storage/jsonCache'
import type { UpdateAppearancePayload } from './themes'
import { declareFromRow } from './pageDeclaration'
import {
  BLOBS,
  COMMENTERS,
  deleteRecords,
  DOCUMENTS,
  MENTIONS,
  notifyUnsentChange,
  onDeviceDataClear,
  onOfflineDatabaseReset,
  openDatabase,
  PENDING,
  putRecord,
  readRecord,
  withLock,
  writesStoppedError,
} from './offlineDb'
import {
  clearCommentersCacheEntry,
  type CommentedMembers,
  commentersOf,
  commentersOfState,
  deleteCommentersCache,
  peekCommentersCache,
  projectCommenters,
  replaceCommenters,
  updateCommentersCache,
} from './offlineCommentersStore'
import {
  clearMentionsCacheEntry,
  deleteMentionsCache,
  membersOf,
  membersOfState,
  peekMentionsCache,
  projectMentions,
  replaceMentions,
  type TaggedMembers,
  updateMentionsCache,
} from './offlineMentionsStore'
import {
  mergeReadCursors,
  type NotificationReadCursor,
  parseReadCursor,
  parseServerNotification,
  type UserNotification,
} from '@/lib/models/workspace/notifications'
import { loadedCopy } from './pageDeclaration'
import {
  WasmCrdtDocument,
  WasmYrsDoc,
  initWasm,
  isWasmLoaded,
  normalizeSnapshot,
} from './wasm'

const PROPERTY_PATCHES_KEY = 'propertyPatches'
const APPEARANCE_PATCH_KEY = 'appearancePatch'
const FAVORITES_OUTBOX_KEY = 'favoritesOutbox'
const VIEW_PREFERENCES_OUTBOX_KEY = 'viewPreferencesOutbox'
const NOTIFICATIONS_CACHE_KEY = 'notificationsCache'
const OFFLINE_NOTIFICATIONS_KEY = 'offlineNotifications'
const NOTIFICATION_READ_CURSOR_KEY = 'notificationReadCursor'
const NOTIFICATION_READ_IDS_KEY = 'notificationReadIds'
const NOTIFICATION_CURSOR_OUTBOX_KEY = 'notificationCursorOutbox'
const NOTIFICATION_READS_OUTBOX_KEY = 'notificationReadsOutbox'
const MAX_CACHED_NOTIFICATIONS = 200
const MAX_CACHED_NOTIFICATION_READ_IDS = 500

const OFFLINE_RECENT_KEY = 'offlineRecent'
const OFFLINE_DOCUMENTS_KEY = 'offlineDocuments'
const OFFLINE_POLICIES_KEY = 'offlinePolicies'
const OFFLINE_DEPENDENCIES_KEY = 'offlineDependencies'
const OFFLINE_DEPENDENCY_LIMIT = 2_000

export interface RecentOfflineDocument {
  id: DocumentId
  accessedAt: number
}

export interface PendingUpdate {
  key: string
  id: string
  update: Uint8Array
  createdAt: number
  epoch?: number
  requires?: string[]
}

export interface PropertyPatch {
  id: DocumentId
  properties: Record<string, unknown>
  queuedAt: number
  seq?: number
  epoch?: number
}

interface DocumentRecord {
  id: string
  state: Uint8Array
  updatedAt: number
  epoch?: number
  rolledBackFrom?: string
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

async function readStateRaw(id: string): Promise<Uint8Array | null> {
  const record = await readRecord<DocumentRecord>(DOCUMENTS, id)
  if (record && typeof record.epoch === 'number') {
    documentEpochs.set(id, record.epoch)
  }
  if (record?.rolledBackFrom !== undefined) return null
  return record?.state ?? null
}

async function readStoredEpoch(id: string): Promise<number> {
  const cached = documentEpochs.get(id)
  if (cached !== undefined) return cached
  const record = await readRecord<DocumentRecord>(DOCUMENTS, id)
  const epoch = typeof record?.epoch === 'number' ? record.epoch : 0
  documentEpochs.set(id, epoch)
  return epoch
}

function writeStateRaw(
  id: string,
  state: Uint8Array,
  members: readonly string[] | null,
  commenters: readonly string[] | null,
  epoch?: number,
): Promise<void> {
  const resolvedEpoch = epoch ?? documentEpochs.get(id) ?? 0
  documentEpochs.set(id, resolvedEpoch)
  return openDatabase().then(
    (db) =>
      new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(
          [DOCUMENTS, MENTIONS, COMMENTERS],
          'readwrite',
        )
        const record: DocumentRecord = {
          id,
          state,
          updatedAt: Date.now(),
          epoch: resolvedEpoch,
        }
        transaction.objectStore(DOCUMENTS).put(record)
        replaceMentions(transaction.objectStore(MENTIONS), id, members)
        replaceCommenters(transaction.objectStore(COMMENTERS), id, commenters)
        transaction.oncomplete = () => resolve()
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('Offline write failed'))
        transaction.onabort = () =>
          reject(transaction.error ?? new Error('Offline write aborted'))
      }),
  )
}

const STATE_WRITE_DELAY = 600
const MAX_STATE_CACHE_DOCS = 24
const MAX_STATE_CACHE_BYTES = 16 * 1024 * 1024
const MAX_LIVE_CRDT_DOCS = 12
const stateCache = new Map<string, Uint8Array>()
const documentEpochs = new Map<string, number>()
let stateCacheBytes = 0
const stateWriteTimers = new Map<string, ReturnType<typeof setTimeout>>()
const flushingStateCounts = new Map<string, number>()
const liveCrdtCache = new Map<string, WasmCrdtDocument>()
const dirtyLiveState = new Set<string>()

function reserveFlush(id: string): void {
  flushingStateCounts.set(id, (flushingStateCounts.get(id) ?? 0) + 1)
}

function releaseFlush(id: string): void {
  const next = (flushingStateCounts.get(id) ?? 0) - 1
  if (next <= 0) flushingStateCounts.delete(id)
  else flushingStateCounts.set(id, next)
}

function materializeLiveState(id: string): Uint8Array | null {
  if (!dirtyLiveState.has(id)) return stateCache.get(id) ?? null
  const doc = liveCrdtCache.get(id)
  dirtyLiveState.delete(id)
  if (!doc) return stateCache.get(id) ?? null
  const state = doc.encodeState()
  setStateCacheEntry(id, state)
  return state
}

function freeLiveCrdt(id: string): void {
  const doc = liveCrdtCache.get(id)
  if (!doc) return
  liveCrdtCache.delete(id)
  dirtyLiveState.delete(id)
  try {
    doc.free()
  } catch {}
}

function clearAllLiveCrdts(): void {
  for (const doc of liveCrdtCache.values()) {
    try {
      doc.free()
    } catch {}
  }
  liveCrdtCache.clear()
  dirtyLiveState.clear()
}

function getLiveCrdt(id: string): WasmCrdtDocument | null {
  const doc = liveCrdtCache.get(id)
  if (!doc) return null
  liveCrdtCache.delete(id)
  liveCrdtCache.set(id, doc)
  return doc
}

function setLiveCrdt(id: string, doc: WasmCrdtDocument): void {
  const existing = liveCrdtCache.get(id)
  if (existing && existing !== doc) {
    liveCrdtCache.delete(id)
    dirtyLiveState.delete(id)
    try {
      existing.free()
    } catch {}
  } else if (existing === doc) {
    liveCrdtCache.delete(id)
  }
  liveCrdtCache.set(id, doc)
  while (liveCrdtCache.size > MAX_LIVE_CRDT_DOCS) {
    const oldestKey = liveCrdtCache.keys().next().value
    if (oldestKey === undefined) break
    if (dirtyLiveState.has(oldestKey)) materializeLiveState(oldestKey)
    freeLiveCrdt(oldestKey)
  }
}

function deleteStateCacheEntry(id: string): void {
  const existing = stateCache.get(id)
  if (!existing) return
  stateCacheBytes = Math.max(0, stateCacheBytes - existing.byteLength)
  stateCache.delete(id)
}

function evictStateCacheIfNeeded(keepId?: string): void {
  if (
    stateCache.size <= MAX_STATE_CACHE_DOCS &&
    stateCacheBytes <= MAX_STATE_CACHE_BYTES
  ) {
    return
  }
  for (const candidate of [...stateCache.keys()]) {
    if (
      stateCache.size <= MAX_STATE_CACHE_DOCS &&
      stateCacheBytes <= MAX_STATE_CACHE_BYTES
    ) {
      break
    }
    if (
      candidate === keepId ||
      dirtyLiveState.has(candidate) ||
      stateWriteTimers.has(candidate) ||
      flushingStateCounts.has(candidate)
    ) {
      continue
    }
    deleteStateCacheEntry(candidate)
  }
}

function getStateCacheEntry(id: string): Uint8Array | undefined {
  const cached = stateCache.get(id)
  if (!cached) return undefined
  stateCache.delete(id)
  stateCache.set(id, cached)
  return cached
}

function setStateCacheEntry(id: string, state: Uint8Array): void {
  deleteStateCacheEntry(id)
  stateCache.set(id, state)
  stateCacheBytes += state.byteLength
  evictStateCacheIfNeeded(id)
}

async function loadState(id: string): Promise<Uint8Array | null> {
  if (dirtyLiveState.has(id)) {
    const materialized = materializeLiveState(id)
    if (materialized) return materialized
  }
  const cached = getStateCacheEntry(id)
  if (cached) return cached
  const stored = await readStateRaw(id)
  if (stored) setStateCacheEntry(id, stored)
  return stored
}

function dropStateMemory(id: string): void {
  dirtyLiveState.delete(id)
  deleteStateCacheEntry(id)
  freeLiveCrdt(id)
  deleteMentionsCache(id)
  deleteCommentersCache(id)
  const timer = stateWriteTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    stateWriteTimers.delete(id)
  }
}

function scheduleStateFlushTimer(id: string): void {
  const existing = stateWriteTimers.get(id)
  if (existing) clearTimeout(existing)
  stateWriteTimers.set(
    id,
    setTimeout(() => {
      reserveFlush(id)
      stateWriteTimers.delete(id)
      void flushState(id, true)
    }, STATE_WRITE_DELAY),
  )
}

function publishState(
  id: string,
  state: Uint8Array,
  members: readonly string[] | null,
  commenters: readonly string[] | null,
): void {
  scheduleStateFlushTimer(id)
  dirtyLiveState.delete(id)
  setStateCacheEntry(id, state)
  updateMentionsCache(id, members)
  updateCommentersCache(id, commenters)
}

function publishDirtyState(
  id: string,
  members: readonly string[] | null | undefined,
  commenters: readonly string[] | null | undefined,
): void {
  scheduleStateFlushTimer(id)
  dirtyLiveState.add(id)
  if (members !== undefined) updateMentionsCache(id, members)
  if (commenters !== undefined) updateCommentersCache(id, commenters)
}

async function writeUnlessMarked(
  id: string,
  state: Uint8Array,
  tagged: TaggedMembers | null,
  commented: CommentedMembers | null,
): Promise<boolean> {
  const db = await openDatabase()
  return new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction(
      [DOCUMENTS, MENTIONS, COMMENTERS],
      'readwrite',
    )
    const documents = transaction.objectStore(DOCUMENTS)
    let written = false
    const current = documents.get(id)
    current.onsuccess = () => {
      const record = current.result as DocumentRecord | undefined
      if (record?.rolledBackFrom !== undefined) return
      const epoch = documentEpochs.get(id) ?? record?.epoch ?? 0
      const next: DocumentRecord = { id, state, updatedAt: Date.now(), epoch }
      documents.put(next)
      if (tagged) projectMentions(transaction.objectStore(MENTIONS), id, tagged)
      if (commented) {
        projectCommenters(transaction.objectStore(COMMENTERS), id, commented)
      }
      written = true
    }
    transaction.oncomplete = () => resolve(written)
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('Offline write failed'))
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('Offline write aborted'))
  })
}

async function flushState(id: string, reserved = false): Promise<void> {
  if (!reserved) reserveFlush(id)
  try {
    if (areDeviceWritesStopped()) return
    await withLock(id, async () => {
      const state = dirtyLiveState.has(id)
        ? materializeLiveState(id)
        : stateCache.get(id)
      if (!state) return
      const tagged = peekMentionsCache(id)
      const commented = peekCommentersCache(id)
      if (!(await writeUnlessMarked(id, state, tagged, commented))) {
        dropStateMemory(id)
      } else {
        if (tagged) clearMentionsCacheEntry(id, tagged)
        if (commented) clearCommentersCacheEntry(id, commented)
      }
    })
  } catch {
  } finally {
    releaseFlush(id)
    evictStateCacheIfNeeded()
  }
}

async function flushCachedStates(): Promise<void> {
  if (areDeviceWritesStopped()) return
  await flushPendingDocumentStates()
}

export async function flushPendingDocumentStates(): Promise<void> {
  const ids = [...stateWriteTimers.keys()]
  for (const id of ids) {
    const timer = stateWriteTimers.get(id)
    if (timer) {
      reserveFlush(id)
      clearTimeout(timer)
      stateWriteTimers.delete(id)
    }
  }
  await Promise.all(ids.map((id) => flushState(id, true)))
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

interface OfflineSearchIndexListener {
  onUpsertChunks: (
    id: string,
    title: string,
    chunks: Readonly<Record<string, string>>,
  ) => void
  onDelete: (id: string) => void
}

const searchIndexListeners = new Set<OfflineSearchIndexListener>()

export function onOfflineSearchIndexChange(
  listener: OfflineSearchIndexListener,
): () => void {
  searchIndexListeners.add(listener)
  return () => {
    searchIndexListeners.delete(listener)
  }
}

function notifySearchChunks(
  id: string,
  title: string,
  chunks: Readonly<Record<string, string>> | null,
): void {
  if (!chunks || searchIndexListeners.size === 0) return
  for (const listener of searchIndexListeners) {
    try {
      listener.onUpsertChunks(id, title, chunks)
    } catch {}
  }
}

function notifySearchDeleted(id: string): void {
  if (searchIndexListeners.size === 0) return
  for (const listener of searchIndexListeners) {
    try {
      listener.onDelete(id)
    } catch {}
  }
}

function extractSearchMeta(document: WasmCrdtDocument): {
  title: string
  chunks: Record<string, string> | null
} {
  if (typeof document.extractSearchChunksJson !== 'function') {
    return { title: '', chunks: null }
  }
  let title = ''
  try {
    if (document.readsPropertiesById()) {
      const props = JSON.parse(document.projectPropertiesByName()) as Record<
        string,
        unknown
      >
      if (typeof props.title === 'string') title = props.title
    } else {
      const snap = JSON.parse(document.snapshot()) as {
        properties?: Record<string, unknown>
      }
      if (typeof snap.properties?.title === 'string') {
        title = snap.properties.title
      }
    }
  } catch {}
  try {
    const parsed = JSON.parse(document.extractSearchChunksJson()) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { title, chunks: null }
    }
    const chunks: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.length > 0) {
        chunks[key] = value
      }
    }
    return { title, chunks }
  } catch {
    return { title, chunks: null }
  }
}

function extractSearchMetaFromState(
  state: Uint8Array,
  id?: string,
): {
  title: string
  chunks: Record<string, string> | null
} {
  if (state.length === 0) return { title: '', chunks: {} }
  const document = new WasmCrdtDocument()
  try {
    document.loadSnapshot(state)
    if (id) declareFromRow(document, id)
    return extractSearchMeta(document)
  } catch {
    return { title: '', chunks: null }
  } finally {
    document.free()
  }
}

interface MergedState {
  state: Uint8Array
  members: string[] | null
  commenters: string[] | null
  title: string
  searchChunks: Record<string, string> | null
}

async function applyToLiveCrdt(
  id: string,
  base: Uint8Array | null,
  updates: Uint8Array[],
  replaceBase: boolean,
  includeSearchChunks = false,
): Promise<MergedState> {
  await initWasm()
  let document: WasmCrdtDocument | null = null
  let resolvedBase = base
  if (replaceBase) {
    freeLiveCrdt(id)
  } else {
    document = getLiveCrdt(id)
    if (!document && resolvedBase === null) {
      resolvedBase = await loadState(id)
      document = getLiveCrdt(id)
    }
  }
  if (!document) {
    document = new WasmCrdtDocument()
    try {
      if (resolvedBase && resolvedBase.length > 0) {
        document.loadSnapshot(resolvedBase)
      }
      declareFromRow(document, id)
      for (const update of updates) {
        if (update.length > 0) document.applyUpdate(update)
      }
    } catch (error) {
      document.free()
      throw error
    }
    document.takeMentionsChanged()
    document.takeCommentersChanged()
    setLiveCrdt(id, document)
  } else {
    declareFromRow(document, id)
    try {
      for (const update of updates) {
        if (update.length > 0) document.applyUpdate(update)
      }
    } catch (error) {
      freeLiveCrdt(id)
      throw error
    }
    document.takeMentionsChanged()
    document.takeCommentersChanged()
  }
  const searchMeta = includeSearchChunks
    ? extractSearchMeta(document)
    : { title: '', chunks: null }
  return {
    state: document.encodeState(),
    members: membersOf(document),
    commenters: commentersOf(document),
    title: searchMeta.title,
    searchChunks: searchMeta.chunks,
  }
}

async function applyIncrementalUpdateToLiveCrdt(
  id: string,
  update: Uint8Array,
): Promise<{
  members: string[] | null | undefined
  commenters: string[] | null | undefined
}> {
  if (!isWasmLoaded()) await initWasm()
  let document = getLiveCrdt(id)
  if (!document) {
    const resolvedBase = await loadState(id)
    document = getLiveCrdt(id)
    if (!document) {
      document = new WasmCrdtDocument()
      try {
        if (resolvedBase && resolvedBase.length > 0) {
          document.loadSnapshot(resolvedBase)
        }
        declareFromRow(document, id)
        document.takeMentionsChanged()
        document.takeCommentersChanged()
        if (update.length > 0) document.applyUpdate(update)
      } catch (error) {
        document.free()
        throw error
      }
      setLiveCrdt(id, document)
    } else if (update.length > 0) {
      try {
        document.applyUpdate(update)
      } catch (error) {
        freeLiveCrdt(id)
        throw error
      }
    }
  } else if (update.length > 0) {
    try {
      document.applyUpdate(update)
    } catch (error) {
      freeLiveCrdt(id)
      throw error
    }
  }
  const mentionsDirty = document.takeMentionsChanged()
  const commentersDirty = document.takeCommentersChanged()
  return {
    members: mentionsDirty ? membersOf(document) : undefined,
    commenters: commentersDirty ? commentersOf(document) : undefined,
  }
}

export function readLiveDocumentSearchPayload(id: string): {
  title: string
  chunksJson: string
} | null {
  const doc = liveCrdtCache.get(id)
  if (!doc || typeof doc.extractSearchChunksJson !== 'function') return null
  try {
    let title = ''
    try {
      const propsJson = doc.readsPropertiesById()
        ? doc.projectPropertiesByName()
        : null
      if (propsJson) {
        const props = JSON.parse(propsJson) as Record<string, unknown>
        if (typeof props.title === 'string') title = props.title
      }
    } catch {}
    const chunksJson = doc.extractSearchChunksJson()
    return { title, chunksJson }
  } catch {
    return null
  }
}

export function readLiveDocumentPropertiesJson(id: string): string | null {
  const doc = liveCrdtCache.get(id)
  if (!doc) return null
  try {
    if (!doc.readsPropertiesById()) return null
    return doc.projectPropertiesByName()
  } catch {
    return null
  }
}

export function mergeDocumentStateForIndex(
  id: string,
  update: Uint8Array,
): Promise<Uint8Array> {
  return withLock(id, async () => {
    await initWasm()
    if ((await rollbackMarker(id)) !== null) return update
    const base = await loadState(id)
    const document = new WasmCrdtDocument()
    try {
      if (base && base.length > 0) document.loadSnapshot(base)
      if (update.length > 0) document.applyUpdate(update)
      return document.encodeState()
    } finally {
      document.free()
    }
  })
}

export function readCachedState(id: string): Promise<Uint8Array | null> {
  return withLock(id, () => loadState(id))
}

export function readDocumentEpoch(id: string): Promise<number> {
  return withLock(id, () => readStoredEpoch(id))
}

export function peekDocumentEpoch(id: string): number {
  return documentEpochs.get(id) ?? 0
}

export interface CachedInitial {
  state: Uint8Array
  pending: PendingUpdate[]
  reset: boolean
  discardedKeys: string[]
}

async function rollbackMarker(id: string): Promise<string | null> {
  if (stateCache.has(id) || dirtyLiveState.has(id)) return null
  const record = await readRecord<DocumentRecord>(DOCUMENTS, id)
  return record?.rolledBackFrom ?? null
}

export const ROLLBACK_ALL = '0'

export function noteRollback(id: string): Promise<void> {
  return withLock(id, async () => {
    dropStateMemory(id)
  })
}

export function readRollbackMarker(id: string): Promise<string | null> {
  return withLock(id, () => rollbackMarker(id))
}

function discardStalePropertyPatches(id: string, serverEpoch: number): void {
  const existing = readPropertyPatches()
  if (existing.length === 0) return
  const kept = existing.filter(
    (entry) => entry.id !== id || (entry.epoch ?? 0) >= serverEpoch,
  )
  if (kept.length === existing.length) return
  cacheJson(PROPERTY_PATCHES_KEY, kept)
  notifyUnsentChange()
}

async function installServerState(
  id: string,
  serverState: Uint8Array,
  marked: boolean,
  serverEpoch?: number,
): Promise<{
  state: Uint8Array
  kept: PendingUpdate[]
  discardedKeys: string[]
  reset: boolean
}> {
  const storedEpoch = await readStoredEpoch(id)
  const resolvedEpoch = serverEpoch ?? storedEpoch
  const epochChanged = serverEpoch !== undefined && serverEpoch !== storedEpoch
  const allPending = await readPendingRaw(id)
  const kept: PendingUpdate[] = []
  const discardedKeys: string[] = []
  for (const entry of allPending) {
    if ((entry.epoch ?? 0) < resolvedEpoch) {
      discardedKeys.push(entry.key)
    } else {
      kept.push(entry)
    }
  }
  if (discardedKeys.length > 0) {
    await deleteRecords(PENDING, discardedKeys)
    notifyUnsentChange()
  }
  if (serverEpoch !== undefined && serverEpoch > 0) {
    discardStalePropertyPatches(id, serverEpoch)
  }
  const mustReplace = marked || epochChanged || discardedKeys.length > 0
  documentEpochs.set(id, resolvedEpoch)
  if (mustReplace) {
    dropStateMemory(id)
  }
  const { state, members, commenters, title, searchChunks } =
    await applyToLiveCrdt(
      id,
      serverState,
      kept.map((entry) => entry.update),
      true,
      searchIndexListeners.size > 0,
    )
  if (mustReplace) {
    await writeStateRaw(id, state, members, commenters, resolvedEpoch)
    setStateCacheEntry(id, state)
  } else {
    publishState(id, state, members, commenters)
  }
  notifySearchChunks(id, title, searchChunks)
  return { state, kept, discardedKeys, reset: mustReplace }
}

export function cacheDocumentInitial(
  id: string,
  serverState: Uint8Array,
  serverEpoch?: number,
): Promise<CachedInitial> {
  return withLock(id, async () => {
    const marked = (await rollbackMarker(id)) !== null
    const { state, kept, discardedKeys, reset } = await installServerState(
      id,
      serverState,
      marked,
      serverEpoch,
    )
    return { state, pending: kept, reset, discardedKeys }
  })
}

export function applyEpochReset(
  id: string,
  serverState: Uint8Array,
  serverEpoch: number,
): Promise<{
  state: Uint8Array
  pending: PendingUpdate[]
  discardedKeys: string[]
}> {
  return withLock(id, async () => {
    const { state, kept, discardedKeys } = await installServerState(
      id,
      serverState,
      true,
      serverEpoch,
    )
    return { state, pending: kept, discardedKeys }
  })
}

export function discardForRollback(
  id: string,
  floor: string,
): Promise<string[]> {
  return withLock(id, async () => {
    const db = await openDatabase()
    const removed = await new Promise<string[]>((resolve, reject) => {
      const transaction = db.transaction(
        [PENDING, DOCUMENTS, MENTIONS, COMMENTERS],
        'readwrite',
      )
      const documents = transaction.objectStore(DOCUMENTS)
      const pending = transaction.objectStore(PENDING)
      transaction.objectStore(MENTIONS).delete(id)
      transaction.objectStore(COMMENTERS).delete(id)
      const keys: string[] = []
      const current = documents.get(id)
      current.onsuccess = () => {
        const currentRecord = current.result as DocumentRecord | undefined
        const earlier = currentRecord?.rolledBackFrom
        const epoch = documentEpochs.get(id) ?? currentRecord?.epoch ?? 0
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
            epoch,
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
    notifySearchDeleted(id)
    if (removed.length > 0) notifyUnsentChange()
    return removed
  })
}

export function rollbackToConfirmed(
  id: string,
  floor: string,
  confirmed: Uint8Array,
): Promise<{ state: Uint8Array; removed: string[] }> {
  return withLock(id, async () => {
    await initWasm()
    const db = await openDatabase()
    const result = await new Promise<{ state: Uint8Array; removed: string[] }>(
      (resolve, reject) => {
        const transaction = db.transaction(
          [PENDING, DOCUMENTS, MENTIONS, COMMENTERS],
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
          const document = WasmYrsDoc.fromState(confirmed)
          try {
            for (const entry of entries) {
              if (entry.key.localeCompare(floor) >= 0) {
                removed.push(entry.key)
                pending.delete(entry.key)
              } else {
                document.applyUpdate(entry.update)
              }
            }
            state = document.encodeState()
          } finally {
            document.free()
          }
          const record: DocumentRecord = {
            id,
            state,
            updatedAt: Date.now(),
            epoch: documentEpochs.get(id) ?? 0,
          }
          transaction.objectStore(DOCUMENTS).put(record)
          replaceMentions(
            transaction.objectStore(MENTIONS),
            id,
            membersOfState(state),
          )
          replaceCommenters(
            transaction.objectStore(COMMENTERS),
            id,
            commentersOfState(state),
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
    setStateCacheEntry(id, result.state)
    if (searchIndexListeners.size > 0) {
      const searchMeta = extractSearchMetaFromState(result.state, id)
      notifySearchChunks(id, searchMeta.title, searchMeta.chunks)
    }
    if (result.removed.length > 0) notifyUnsentChange()
    return result
  })
}

export function rebuildDocumentState(
  id: string,
  serverState: Uint8Array,
): Promise<{ state: Uint8Array }> {
  return withLock(id, async () => {
    const { state } = await installServerState(id, serverState, true)
    return { state }
  })
}

export function cacheDocumentUpdate(
  id: string,
  update: Uint8Array,
): Promise<boolean> {
  return withLock(id, async () => {
    if ((await rollbackMarker(id)) !== null) return false
    const { members, commenters } = await applyIncrementalUpdateToLiveCrdt(
      id,
      update,
    )
    publishDirtyState(id, members, commenters)
    return true
  })
}

const pendingWrites = new Set<Promise<unknown>>()

export function pendingWritesSettled(): Promise<void> {
  return Promise.allSettled([...pendingWrites]).then(() => undefined)
}

export function cacheLocalUpdate(
  id: string,
  key: string,
  update: Uint8Array,
  requires?: readonly string[],
  epoch?: number,
): Promise<boolean> {
  if (areDeviceWritesStopped()) return Promise.reject(writesStoppedError())
  const write = withLock(id, async () => {
    const resolvedEpoch = epoch ?? (await readStoredEpoch(id))
    const marked = (await rollbackMarker(id)) !== null
    if (!marked) {
      const { members, commenters } = await applyIncrementalUpdateToLiveCrdt(
        id,
        update,
      )
      publishDirtyState(id, members, commenters)
    }
    const pending: PendingUpdate = {
      key,
      id,
      update,
      createdAt: Date.now(),
      epoch: resolvedEpoch,
      ...(requires && requires.length > 0 ? { requires: [...requires] } : {}),
    }
    await putRecord(PENDING, pending)
    return !marked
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

export function pendingDocumentUpdateCount(): Promise<number> {
  return openDatabase().then(
    (db) =>
      new Promise<number>((resolve, reject) => {
        const transaction = db.transaction(PENDING, 'readonly')
        const request = transaction.objectStore(PENDING).count()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () =>
          reject(request.error ?? new Error('Offline pending count failed'))
      }),
  )
}

export function removePendingUpdates(
  id: string,
  keys: string[],
): Promise<void> {
  return withLock(id, () => deleteRecords(PENDING, keys))
}

export function discardPendingFrom(id: string, key: string): Promise<string[]> {
  return withLock(id, async () => {
    const removed = (await readPendingRaw(id))
      .filter((entry) => entry.key.localeCompare(key) >= 0)
      .map((entry) => entry.key)
    await deleteRecords(PENDING, removed)
    return removed
  })
}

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

export function readOfflinePagePolicies(): Record<string, OfflinePagePolicy> {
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

export function readOfflineDocumentIds(): DocumentId[] | null {
  const stored = readJson<unknown>(OFFLINE_DOCUMENTS_KEY, null)
  const recentRaw = readJson<unknown>(OFFLINE_RECENT_KEY, null)
  const policies = readOfflinePagePolicies()
  const hasRotation = Array.isArray(recentRaw)
  const hasPolicies = Object.keys(policies).length > 0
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
  cacheJson(OFFLINE_DOCUMENTS_KEY, ids)
}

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
  cacheJson(OFFLINE_DEPENDENCIES_KEY, unique.slice(-OFFLINE_DEPENDENCY_LIMIT))
}

function recentDocumentEntry(value: unknown): RecentOfflineDocument | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (!isDocumentId(record.id)) return null
  const accessedAt =
    typeof record.accessedAt === 'number' && Number.isFinite(record.accessedAt)
      ? record.accessedAt
      : 0
  return { id: record.id, accessedAt }
}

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

export function touchRecentDocument(
  entries: readonly RecentOfflineDocument[],
  id: DocumentId,
  accessedAt = Date.now(),
): RecentOfflineDocument[] {
  return [...entries.filter((entry) => entry.id !== id), { id, accessedAt }]
}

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

export async function listCachedDocumentIds(): Promise<string[]> {
  const ids = new Set<string>(stateCache.keys())
  for (const id of dirtyLiveState) ids.add(id)
  if (typeof indexedDB === 'undefined') return [...ids]
  try {
    const db = await openDatabase()
    const stored = await new Promise<string[]>((resolve, reject) => {
      const transaction = db.transaction(DOCUMENTS, 'readonly')
      const request = transaction.objectStore(DOCUMENTS).getAllKeys()
      request.onsuccess = () =>
        resolve((request.result as IDBValidKey[]).map((key) => String(key)))
      request.onerror = () =>
        reject(request.error ?? new Error('Offline key read failed'))
    })
    for (const id of stored) ids.add(id)
  } catch {}
  return [...ids]
}

async function removeCachedDocument(
  id: string,
  keepPending: boolean,
): Promise<boolean> {
  const clearMemory = () => {
    dropStateMemory(id)
    documentEpochs.delete(id)
  }
  if (typeof indexedDB === 'undefined') {
    clearMemory()
    notifySearchDeleted(id)
    return true
  }
  try {
    return await withLock(id, async () => {
      const db = await openDatabase()
      const result = await new Promise<{ removed: boolean; unsent: boolean }>(
        (resolve, reject) => {
          const transaction = db.transaction(
            [DOCUMENTS, PENDING, MENTIONS, COMMENTERS, BLOBS],
            'readwrite',
          )
          let removed = false
          let unsent = false
          const pendingStore = transaction.objectStore(PENDING)
          const pendingKeysRequest = pendingStore
            .index('document')
            .getAllKeys(id)
          pendingKeysRequest.onsuccess = () => {
            const pendingKeys = pendingKeysRequest.result as IDBValidKey[]
            if (keepPending && pendingKeys.length > 0) {
              return
            }
            removed = true
            clearMemory()
            if (pendingKeys.length > 0) {
              unsent = true
              for (const key of pendingKeys) pendingStore.delete(key)
            }
            transaction.objectStore(DOCUMENTS).delete(id)
            transaction.objectStore(MENTIONS).delete(id)
            transaction.objectStore(COMMENTERS).delete(id)
            const cursorRequest = transaction.objectStore(BLOBS).openCursor()
            cursorRequest.onsuccess = () => {
              const cursor = cursorRequest.result
              if (!cursor) return
              const value = cursor.value as { document?: string } | undefined
              if (value?.document === id) {
                unsent = true
                cursor.delete()
              }
              cursor.continue()
            }
          }
          transaction.oncomplete = () => resolve({ removed, unsent })
          transaction.onerror = () =>
            reject(transaction.error ?? new Error('Offline delete failed'))
          transaction.onabort = () =>
            reject(transaction.error ?? new Error('Offline delete aborted'))
        },
      )
      if (!result.removed) return false
      if (result.unsent) notifyUnsentChange()
      notifySearchDeleted(id)
      return true
    })
  } catch {
    return false
  }
}

export async function forgetDocument(id: string): Promise<void> {
  await removeCachedDocument(id, false)
}

export function forgetSyncedDocument(id: string): Promise<boolean> {
  return removeCachedDocument(id, true)
}

export async function pruneOfflineDocuments(
  keep: ReadonlySet<string>,
): Promise<string[]> {
  const cached = await listCachedDocumentIds()
  const removed = cached.filter((id) => !keep.has(id))
  await Promise.all(removed.map((id) => forgetDocument(id)))
  return removed
}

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

export interface DocumentMutation {
  kind: 'create' | 'clone'
  id: DocumentId
  sourceId?: DocumentId
  properties: Record<string, unknown>
  batch?: string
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

export const DOCUMENT_MUTATIONS_STORAGE_KEY = jsonStorageKey(
  DOCUMENT_MUTATIONS_KEY,
)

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

export function setDocumentMutationContent(
  id: string,
  update: string,
): boolean {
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

export function isUnsyncedDocument(id: string): boolean {
  return unsyncedDocumentSet().has(id)
}

export function unsyncedDocumentIds(): string[] {
  return [...unsyncedDocumentSet()]
}

export function resetUnsyncedDocuments(): void {
  unsyncedDocuments = null
}

export interface TrashMutation {
  id: DocumentId
  action: 'delete' | 'restore'
  queuedAt: number
}

const TRASH_MUTATIONS_KEY = 'trashMutations'

export function readTrashMutations(): TrashMutation[] {
  return readJsonArray<TrashMutation>(TRASH_MUTATIONS_KEY)
}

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

let propertyPatchSeqCounter = 0

export function queuePropertyPatch(
  id: DocumentId,
  properties: Record<string, unknown>,
): void {
  const patches = readJsonArray<PropertyPatch>(PROPERTY_PATCHES_KEY)
  let maxSeq = propertyPatchSeqCounter
  for (const existing of patches) {
    if (typeof existing.seq === 'number' && existing.seq > maxSeq) {
      maxSeq = existing.seq
    }
  }
  propertyPatchSeqCounter = maxSeq + 1
  patches.push({
    id,
    properties,
    queuedAt: Date.now(),
    seq: propertyPatchSeqCounter,
    epoch: peekDocumentEpoch(id),
  })
  cacheJson(PROPERTY_PATCHES_KEY, patches)
  notifyUnsentChange()
}

export function readPropertyPatches(): PropertyPatch[] {
  return readJsonArray<PropertyPatch>(PROPERTY_PATCHES_KEY)
}

export function removePropertyPatch(patch: PropertyPatch): void {
  const patches = readPropertyPatches().filter((entry) => {
    if (patch.seq !== undefined && entry.seq !== undefined) {
      return entry.seq !== patch.seq
    }
    return !(entry.id === patch.id && entry.queuedAt === patch.queuedAt)
  })
  cacheJson(PROPERTY_PATCHES_KEY, patches)
  notifyUnsentChange()
}

export interface QueuedAppearancePatch {
  patch: UpdateAppearancePayload
  queuedAt: number
  revision: number
}

let appearanceRevisionCounter = 0

export function readAppearancePatch(): QueuedAppearancePatch | null {
  const stored = readJson<unknown>(APPEARANCE_PATCH_KEY, null)
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return null
  }
  const record = stored as {
    patch?: unknown
    queuedAt?: unknown
    revision?: unknown
  }
  if (
    !record.patch ||
    typeof record.patch !== 'object' ||
    Array.isArray(record.patch)
  ) {
    return null
  }
  const queuedAt =
    typeof record.queuedAt === 'number' && Number.isFinite(record.queuedAt)
      ? record.queuedAt
      : 0
  const revision =
    typeof record.revision === 'number' && Number.isFinite(record.revision)
      ? record.revision
      : queuedAt
  return {
    patch: record.patch as UpdateAppearancePayload,
    queuedAt,
    revision,
  }
}

export function mergeAppearancePayloads(
  base: UpdateAppearancePayload | null | undefined,
  incoming: UpdateAppearancePayload,
): UpdateAppearancePayload {
  const merged: Record<string, unknown> = base ? { ...base } : {}
  for (const key of Object.keys(incoming)) {
    if (!Object.hasOwn(incoming, key)) continue
    const value = (incoming as Record<string, unknown>)[key]
    if (value !== undefined) {
      merged[key] = value
    }
  }
  return merged as UpdateAppearancePayload
}

export function queueAppearancePatch(
  patch: UpdateAppearancePayload,
): QueuedAppearancePatch {
  const existing = readAppearancePatch()
  appearanceRevisionCounter =
    Math.max(appearanceRevisionCounter, existing?.revision ?? 0) + 1
  const next: QueuedAppearancePatch = {
    patch: mergeAppearancePayloads(existing?.patch, patch),
    queuedAt: Date.now(),
    revision: appearanceRevisionCounter,
  }
  cacheJson(APPEARANCE_PATCH_KEY, next)
  notifyUnsentChange()
  return next
}

export function clearAppearancePatch(): void {
  if (readAppearancePatch() === null) return
  removeJson(APPEARANCE_PATCH_KEY)
  notifyUnsentChange()
}

export function hasQueuedAppearancePatch(): boolean {
  return readAppearancePatch() !== null
}

export interface QueuedFavorites {
  items: UserFavoriteInput[]
  queuedAt: number
  revision: number
}

let favoritesRevisionCounter = 0

export function readQueuedFavorites(): QueuedFavorites | null {
  const stored = readJson<unknown>(FAVORITES_OUTBOX_KEY, null)
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return null
  }
  const record = stored as {
    items?: unknown
    queuedAt?: unknown
    revision?: unknown
  }
  if (!Array.isArray(record.items)) return null
  const items: UserFavoriteInput[] = []
  for (const entry of record.items) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    const target_type = obj.target_type
    const target_id = obj.target_id
    if (
      (target_type === 'document' ||
        target_type === 'folder' ||
        target_type === 'collection') &&
      typeof target_id === 'string' &&
      target_id.trim() !== ''
    ) {
      items.push({ target_type, target_id })
    }
  }
  const queuedAt =
    typeof record.queuedAt === 'number' && Number.isFinite(record.queuedAt)
      ? record.queuedAt
      : 0
  const revision =
    typeof record.revision === 'number' && Number.isFinite(record.revision)
      ? record.revision
      : queuedAt
  return { items, queuedAt, revision }
}

export function queueFavorites(
  items: readonly UserFavoriteInput[],
): QueuedFavorites {
  const existing = readQueuedFavorites()
  favoritesRevisionCounter =
    Math.max(favoritesRevisionCounter, existing?.revision ?? 0) + 1
  const next: QueuedFavorites = {
    items: items.map((item) => ({
      target_type: item.target_type,
      target_id: item.target_id,
    })),
    queuedAt: Date.now(),
    revision: favoritesRevisionCounter,
  }
  cacheJson(FAVORITES_OUTBOX_KEY, next)
  notifyUnsentChange()
  return next
}

export function clearQueuedFavorites(): void {
  if (readQueuedFavorites() === null) return
  removeJson(FAVORITES_OUTBOX_KEY)
  notifyUnsentChange()
}

export function hasQueuedFavorites(): boolean {
  return readQueuedFavorites() !== null
}

export interface QueuedViewPreferenceEntry {
  preference: UserViewPreference
  queuedAt: number
  revision: number
}

let viewPrefRevisionCounter = 0

export function readQueuedViewPreferences(): Record<
  string,
  QueuedViewPreferenceEntry
> {
  const stored = readJson<unknown>(VIEW_PREFERENCES_OUTBOX_KEY, null)
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return {}
  }
  const result: Record<string, QueuedViewPreferenceEntry> = {}
  for (const [scopeKey, value] of Object.entries(
    stored as Record<string, unknown>,
  )) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as {
      preference?: unknown
      queuedAt?: unknown
      revision?: unknown
    }
    if (
      !record.preference ||
      typeof record.preference !== 'object' ||
      Array.isArray(record.preference)
    ) {
      continue
    }
    const pref = record.preference as UserViewPreference
    if (typeof pref.scope_key !== 'string' || pref.scope_key.trim() === '') {
      continue
    }
    const queuedAt =
      typeof record.queuedAt === 'number' && Number.isFinite(record.queuedAt)
        ? record.queuedAt
        : 0
    const revision =
      typeof record.revision === 'number' && Number.isFinite(record.revision)
        ? record.revision
        : queuedAt
    result[scopeKey] = { preference: pref, queuedAt, revision }
  }
  return result
}

export function queueViewPreference(
  preference: UserViewPreference,
): QueuedViewPreferenceEntry {
  const existing = readQueuedViewPreferences()
  const maxExisting = Object.values(existing).reduce(
    (max, entry) => Math.max(max, entry.revision),
    0,
  )
  viewPrefRevisionCounter = Math.max(viewPrefRevisionCounter, maxExisting) + 1
  const entry: QueuedViewPreferenceEntry = {
    preference: { ...preference },
    queuedAt: Date.now(),
    revision: viewPrefRevisionCounter,
  }
  existing[preference.scope_key] = entry
  cacheJson(VIEW_PREFERENCES_OUTBOX_KEY, existing)
  notifyUnsentChange()
  return entry
}

export function removeQueuedViewPreference(
  scopeKey: string,
  expectedRevision?: number,
): void {
  const existing = readQueuedViewPreferences()
  const current = existing[scopeKey]
  if (!current) return
  if (expectedRevision !== undefined && current.revision !== expectedRevision) {
    return
  }
  delete existing[scopeKey]
  if (Object.keys(existing).length === 0) {
    removeJson(VIEW_PREFERENCES_OUTBOX_KEY)
  } else {
    cacheJson(VIEW_PREFERENCES_OUTBOX_KEY, existing)
  }
  notifyUnsentChange()
}

export function hasQueuedViewPreferences(): boolean {
  return Object.keys(readQueuedViewPreferences()).length > 0
}

export interface QueuedNotificationCursorEntry {
  cursor: NotificationReadCursor
  queuedAt: number
  revision: number
}

let notificationCursorRevisionCounter = 0

export function readCachedServerNotifications(): UserNotification[] {
  const raw = readJson<unknown>(NOTIFICATIONS_CACHE_KEY, [])
  if (!Array.isArray(raw)) return []
  return raw
    .map(parseServerNotification)
    .filter((item): item is UserNotification => item !== null)
    .slice(0, MAX_CACHED_NOTIFICATIONS)
}

export function cacheServerNotifications(
  items: readonly UserNotification[],
): void {
  cacheJson(NOTIFICATIONS_CACHE_KEY, items.slice(0, MAX_CACHED_NOTIFICATIONS))
}

export function readOfflineNotifications(): UserNotification[] {
  const raw = readJson<unknown>(OFFLINE_NOTIFICATIONS_KEY, [])
  if (!Array.isArray(raw)) return []
  return raw
    .map(parseServerNotification)
    .filter((item): item is UserNotification => item !== null)
    .map((item) => ({ ...item, source: 'offline' as const }))
    .slice(0, MAX_CACHED_NOTIFICATIONS)
}

export function cacheOfflineNotifications(
  items: readonly UserNotification[],
): void {
  cacheJson(OFFLINE_NOTIFICATIONS_KEY, items.slice(0, MAX_CACHED_NOTIFICATIONS))
}

export function readCachedNotificationCursor(): NotificationReadCursor | null {
  return parseReadCursor(readJson<unknown>(NOTIFICATION_READ_CURSOR_KEY, null))
}

export function readCachedNotificationReadIds(): string[] {
  const raw = readJson<unknown>(NOTIFICATION_READ_IDS_KEY, [])
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item): item is string => typeof item === 'string' && item !== '')
    .slice(-MAX_CACHED_NOTIFICATION_READ_IDS)
}

export function cacheNotificationReadIds(ids: Iterable<string>): void {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  cacheJson(
    NOTIFICATION_READ_IDS_KEY,
    unique.slice(-MAX_CACHED_NOTIFICATION_READ_IDS),
  )
}

export function cacheNotificationCursor(
  cursor: NotificationReadCursor | null,
): NotificationReadCursor | null {
  if (!cursor) return readCachedNotificationCursor()
  const merged = mergeReadCursors(readCachedNotificationCursor(), cursor)
  if (merged) cacheJson(NOTIFICATION_READ_CURSOR_KEY, merged)
  return merged
}

export function readQueuedNotificationCursor(): QueuedNotificationCursorEntry | null {
  const stored = readJson<unknown>(NOTIFICATION_CURSOR_OUTBOX_KEY, null)
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return null
  }
  const record = stored as {
    cursor?: unknown
    queuedAt?: unknown
    revision?: unknown
  }
  const cursor = parseReadCursor(record.cursor)
  if (!cursor) return null
  const queuedAt =
    typeof record.queuedAt === 'number' && Number.isFinite(record.queuedAt)
      ? record.queuedAt
      : 0
  const revision =
    typeof record.revision === 'number' && Number.isFinite(record.revision)
      ? record.revision
      : queuedAt
  return { cursor, queuedAt, revision }
}

export function queueNotificationCursor(
  cursor: NotificationReadCursor,
): QueuedNotificationCursorEntry {
  const existing = readQueuedNotificationCursor()
  const merged =
    mergeReadCursors(existing?.cursor ?? null, cursor) ?? { ...cursor }
  notificationCursorRevisionCounter =
    Math.max(notificationCursorRevisionCounter, existing?.revision ?? 0) + 1
  const entry: QueuedNotificationCursorEntry = {
    cursor: merged,
    queuedAt: Date.now(),
    revision: notificationCursorRevisionCounter,
  }
  cacheNotificationCursor(merged)
  cacheJson(NOTIFICATION_CURSOR_OUTBOX_KEY, entry)
  notifyUnsentChange()
  return entry
}

export function removeQueuedNotificationCursor(
  expectedRevision?: number,
): void {
  const existing = readQueuedNotificationCursor()
  if (!existing) return
  if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
    return
  }
  removeJson(NOTIFICATION_CURSOR_OUTBOX_KEY)
  notifyUnsentChange()
}

export function hasQueuedNotificationCursor(): boolean {
  return readQueuedNotificationCursor() !== null
}

export function readQueuedNotificationReads(): string[] {
  const raw = readJson<unknown>(NOTIFICATION_READS_OUTBOX_KEY, [])
  if (!Array.isArray(raw)) return []
  const unique: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    unique.push(trimmed)
  }
  return unique.slice(-MAX_CACHED_NOTIFICATION_READ_IDS)
}

export function queueNotificationRead(id: string): string[] {
  const trimmed = id.trim()
  const existing = readQueuedNotificationReads()
  if (!trimmed || existing.includes(trimmed)) return existing
  const next = [...existing, trimmed].slice(-MAX_CACHED_NOTIFICATION_READ_IDS)
  cacheJson(NOTIFICATION_READS_OUTBOX_KEY, next)
  notifyUnsentChange()
  return next
}

export function removeQueuedNotificationRead(id: string): void {
  const trimmed = id.trim()
  if (!trimmed) return
  const existing = readQueuedNotificationReads()
  const next = existing.filter((entry) => entry !== trimmed)
  if (next.length === existing.length) return
  if (next.length === 0) {
    removeJson(NOTIFICATION_READS_OUTBOX_KEY)
  } else {
    cacheJson(NOTIFICATION_READS_OUTBOX_KEY, next)
  }
  notifyUnsentChange()
}

export function hasQueuedNotificationReads(): boolean {
  return readQueuedNotificationReads().length > 0
}

export function queuedNotificationReadCount(): number {
  return readQueuedNotificationReads().length
}

function clearDocumentStoreMemory(): void {
  for (const timer of stateWriteTimers.values()) clearTimeout(timer)
  stateWriteTimers.clear()
  stateCache.clear()
  documentEpochs.clear()
  stateCacheBytes = 0
  clearAllLiveCrdts()
  resetUnsyncedDocuments()
}

onDeviceDataClear(clearDocumentStoreMemory)
onOfflineDatabaseReset(clearDocumentStoreMemory)
