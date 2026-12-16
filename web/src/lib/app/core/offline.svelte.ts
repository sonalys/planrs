import { loadedCopy } from '@/lib/api/pageDeclaration'
import {
  cacheJson,
  clampOfflineDocumentLimit,
  effectiveOfflineDocumentIds,
  forgetSyncedDocument,
  jsonStorageKey,
  listCachedDocumentIds,
  normalizeOfflinePagePolicy,
  type OfflineDocumentUsage,
  type OfflinePagePolicy,
  pruneSyncedOfflineDocuments,
  readCachedState,
  readJson,
  readOfflineDependencyIds,
  readOfflineDocumentLimit,
  readOfflineDocumentUsage,
  readOfflinePagePolicies,
  readRecentOfflineDocuments,
  type RecentOfflineDocument,
  touchRecentDocument,
  writeOfflineDependencyIds,
  writeOfflineDocumentIds,
  writeOfflinePagePolicies,
  writeRecentOfflineDocuments,
} from '@/lib/api/offline'
import { linkedDocumentIds } from '@/lib/api/offlineLinks'
import { DocumentSocket } from '@/lib/api/socket'
import { errorText, parseSnapshot } from '@/lib/api/wasm'
import {
  documentMeta,
  MAX_ANCESTORS,
  type DocumentMetaJson,
} from '@/lib/api/documentAccess'
import { type DocumentId, isDocumentId, tryDocumentId } from '@/lib/models/ids'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import { MEMBER_GROUP, sortGroups } from '@/lib/models/workspace/users'
import { createYieldBudget, type YieldBudget } from '@/lib/utils/yieldToMain'
import { accessState, rebuildAccessControl } from './access.svelte'
import { authState } from './auth.svelte'
import { connectionState } from './connection.svelte'
import { requestConfirm } from './dialogs.svelte'
import { documentsState, documentSummary, pageTitle } from './documents.svelte'
import { coreLifecycle } from './lifecycle'
import { showNotice } from './notices.svelte'
import {
  refreshStoragePersistence,
  requestPersistentStorage,
} from './pwa.svelte'
import { routingState } from './routing.svelte'
import { replayAllowed } from './session.svelte'

class OfflineState {
  offlineRecent = $state<RecentOfflineDocument[]>(readRecentOfflineDocuments())
  offlinePolicies = $state<Record<string, OfflinePagePolicy>>(
    readOfflinePagePolicies(),
  )
  offlineCacheConfigured = $state(
    readJson<unknown>('offlineRecent', null) !== null ||
      Object.keys(readOfflinePagePolicies()).length > 0,
  )
  offlineDocumentIds = $derived(
    effectiveOfflineDocumentIds(this.offlineRecent, this.offlinePolicies),
  )
  offlineDependencyIds = $state<DocumentId[]>(readOfflineDependencyIds())
  offlineLimit = $state(readOfflineDocumentLimit())
  offlineAccessMetas = $state<DocumentMetaJson[]>(
    readJson<{ documents?: DocumentMetaJson[] }>('offlineAccess', {})
      .documents ?? [],
  )
  offlineStorageLoading = $state(false)
  offlineStorageError = $state('')
  offlineStorageNotice = $state('')
  offlineStorageQuota = $state<{
    usage: number
    quota: number
  } | null>(null)
  offlineStorageBusy = $state<string | null>(null)
  selectedOffline = $derived(
    routingState.selectedId
      ? this.offlineDocumentIds.includes(routingState.selectedId)
      : false,
  )
  selectedOfflineStatus = $derived(
    selectedOfflinePolicy === 'excluded'
      ? 'idle'
      : routingState.selectedId
        ? (offlineStatus[routingState.selectedId] ??
          (this.selectedOffline ? 'cached' : 'idle'))
        : 'idle',
  )
  selectedOfflineLabel = $derived(
    selectedOfflinePolicy === 'excluded'
      ? 'Excluded from offline cache · Change offline options'
      : selectedOfflinePolicy === 'pinned'
        ? this.selectedOfflineStatus === 'caching'
          ? 'Saving pinned page for offline use…'
          : this.selectedOfflineStatus === 'error'
            ? 'Pinned page; offline copy failed and will retry when online'
            : 'Always available offline · Change offline options'
        : !this.selectedOffline
          ? connectionState.networkOnline
            ? 'Will be available offline after it loads'
            : 'Not cached for offline use'
          : this.selectedOfflineStatus === 'caching'
            ? 'Saving page for offline use…'
            : this.selectedOfflineStatus === 'error'
              ? 'Offline copy failed; open the page again when online'
              : authState.session
                ? 'Available offline · Change offline options'
                : 'Available offline',
  )
  offlineStorageRows = $derived.by(() => {
    const access = new Map<string, number>(
      this.offlineRecent.map((entry) => [entry.id, entry.accessedAt]),
    )
    const usage = new Map<string, OfflineDocumentUsage>(
      offlineStorage.map((entry) => [entry.id, entry]),
    )
    for (const [id, policy] of Object.entries(this.offlinePolicies)) {
      if (policy === 'auto' || !isDocumentId(id) || usage.has(id)) continue
      usage.set(id, {
        id,
        stateBytes: 0,
        pendingCount: 0,
        pendingBytes: 0,
        updatedAt: 0,
      })
    }
    const indexId = coreLifecycle.getIndexId()
    return [...usage.values()]
      .map((entry) => ({
        ...entry,
        accessedAt: access.get(entry.id) ?? entry.updatedAt,
        inRotation: access.has(entry.id),
        isIndex: entry.id === indexId,
        policy: normalizeOfflinePagePolicy(this.offlinePolicies[entry.id]),
        title:
          entry.id === indexId
            ? 'Workspace index'
            : isDocumentId(entry.id)
              ? pageTitle(entry.id)
              : entry.id,
      }))
      .filter(
        (entry) =>
          !entry.isIndex &&
          (entry.policy === 'pinned' || entry.policy === 'excluded'),
      )
      .sort((left, right) => right.accessedAt - left.accessedAt)
  })
  offlineStoragePageCount = $derived(
    offlineStorage.filter((entry) => entry.id !== coreLifecycle.getIndexId())
      .length,
  )
  offlineStorageBytes = $derived(
    offlineStorage.reduce(
      (total, entry) => total + entry.stateBytes + entry.pendingBytes,
      0,
    ),
  )
}

export const offlineState = new OfflineState()

let offlineStatus = $state<
  Record<DocumentId, 'idle' | 'caching' | 'cached' | 'error'>
>({})

let offlineStorage = $state<OfflineDocumentUsage[]>([])

let selectedOfflinePolicy = $derived<OfflinePagePolicy>(
  routingState.selectedId
    ? (offlineState.offlinePolicies[routingState.selectedId] ?? 'auto')
    : 'auto',
)

function offlineSettingsVisible(): boolean {
  return (
    coreLifecycle.isSettingsOpen() &&
    coreLifecycle.getSettingsTab() === 'offline'
  )
}

interface OfflineAccessSnapshot {
  userId: string
  groups: string[] | null
  relations: AccessRelation[]
  documents: DocumentMetaJson[]
  savedAt: number
}

function accessMetaFor(id: DocumentId): DocumentMetaJson | null {
  const summary = documentSummary(id)
  if (summary) return documentMeta(summary.id, summary.properties)
  return offlineState.offlineAccessMetas.find((meta) => meta.id === id) ?? null
}

function addAncestorIds(id: DocumentId, keep: Set<DocumentId>): void {
  let current = accessMetaFor(id)
  let depth = 0
  while (current && depth < MAX_ANCESTORS) {
    const parent = tryDocumentId(current.parent)
    if (!parent || keep.has(parent)) break
    keep.add(parent)
    current = accessMetaFor(parent)
    depth += 1
  }
}

const OFFLINE_ACCESS_STORAGE_KEY = jsonStorageKey('offlineAccess')
let lastPersistedOfflineAccess: OfflineAccessSnapshot | null = null

function sameStringArray(
  left: readonly string[] | null | undefined,
  right: readonly string[] | null | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function sameAccessRelationList(
  left: readonly AccessRelation[],
  right: readonly AccessRelation[],
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (
      !a ||
      !b ||
      a.subject_id !== b.subject_id ||
      a.object_type !== b.object_type ||
      a.object_id !== b.object_id ||
      a.relation !== b.relation
    ) {
      return false
    }
  }
  return true
}

function sameDocumentMetaList(
  left: readonly DocumentMetaJson[],
  right: readonly DocumentMetaJson[],
): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (
      !a ||
      !b ||
      a.id !== b.id ||
      a.content_type !== b.content_type ||
      a.folder !== b.folder ||
      a.parent !== b.parent ||
      !sameStringArray(a.referrers, b.referrers)
    ) {
      return false
    }
  }
  return true
}

function sameOfflineAccessPayload(
  existing: OfflineAccessSnapshot | null,
  subject: string,
  groups: readonly string[] | null,
  relations: readonly AccessRelation[],
  metas: readonly DocumentMetaJson[],
): boolean {
  if (!existing) return false
  return (
    existing.userId === subject &&
    sameStringArray(existing.groups, groups) &&
    sameAccessRelationList(existing.relations, relations) &&
    sameDocumentMetaList(existing.documents, metas)
  )
}

export function persistOfflineAccess(
  relations: AccessRelation[] = accessState.accessRelations,
): void {
  const subject =
    authState.session?.user_id ?? (authState.publicMode ? '*' : '')
  const keep = new Set<DocumentId>(offlineState.offlineDocumentIds)
  for (const id of offlineState.offlineDependencyIds) {
    if (offlinePolicyFor(id) !== 'excluded') keep.add(id)
  }
  if (
    !offlineState.offlineCacheConfigured &&
    offlineState.offlineRecent.length === 0 &&
    Object.keys(offlineState.offlinePolicies).length === 0
  ) {
    for (const document of documentsState.documents) keep.add(document.id)
  } else {
    for (const id of [...keep]) addAncestorIds(id, keep)
  }
  const metas: DocumentMetaJson[] = []
  for (const id of keep) {
    const meta = accessMetaFor(id)
    if (meta) metas.push(meta)
  }
  const sessionGroups = authState.session
    ? sortGroups(authState.session.groups ?? [])
    : null
  const resolvedGroups = authState.session
    ? sessionGroups && sessionGroups.length > 0
      ? sessionGroups
      : [MEMBER_GROUP]
    : authState.publicMode
      ? null
      : [MEMBER_GROUP]
  let hasStored = false
  try {
    hasStored =
      typeof localStorage !== 'undefined' &&
      localStorage.getItem(OFFLINE_ACCESS_STORAGE_KEY) !== null
  } catch {}
  if (!hasStored) {
    lastPersistedOfflineAccess = null
  }
  let existing = lastPersistedOfflineAccess
  if (!existing && hasStored) {
    existing = readJson<OfflineAccessSnapshot | null>('offlineAccess', null)
    lastPersistedOfflineAccess = existing
  }
  if (
    !sameOfflineAccessPayload(
      existing,
      subject,
      resolvedGroups,
      relations,
      metas,
    )
  ) {
    const snapshot: OfflineAccessSnapshot = {
      userId: subject,
      groups: resolvedGroups,
      relations,
      documents: metas,
      savedAt: Date.now(),
    }
    cacheJson('offlineAccess', snapshot)
    lastPersistedOfflineAccess = snapshot
  }
  offlineState.offlineAccessMetas = metas
}

export function applyOfflineAccessContext(): void {
  const snapshot = readJson<OfflineAccessSnapshot | null>('offlineAccess', null)
  if (!snapshot) return
  const subject =
    authState.session?.user_id ?? (authState.publicMode ? '*' : '')
  if (snapshot.userId !== subject) return
  accessState.accessRelations = snapshot.relations
  accessState.accessRelationsFetchedAt = Date.now()
  accessState.accessRelationsFetchedFor = subject
  offlineState.offlineAccessMetas = snapshot.documents
  rebuildAccessControl()
}

function addCachedAncestors(
  id: DocumentId,
  keep: Set<DocumentId>,
  cached: DocumentSummary[],
): void {
  let current =
    cached.find((document) => document.id === id) ?? documentSummary(id)
  let depth = 0
  while (current && depth < MAX_ANCESTORS) {
    const parent = tryDocumentId(current.properties.parent)
    if (!parent || keep.has(parent)) break
    keep.add(parent)
    current =
      cached.find((document) => document.id === parent) ??
      documentSummary(parent)
    depth += 1
  }
}

export function offlinePolicyFor(id: DocumentId): OfflinePagePolicy {
  return offlineState.offlinePolicies[id] ?? 'auto'
}

export function persistOfflineSet(): void {
  writeRecentOfflineDocuments(offlineState.offlineRecent)
  writeOfflineDocumentIds(offlineState.offlineDocumentIds)
  offlineState.offlineCacheConfigured = true
}

export function offlineFilteredDocuments(
  cached: DocumentSummary[],
): DocumentSummary[] {
  if (
    !offlineState.offlineCacheConfigured &&
    offlineState.offlineRecent.length === 0 &&
    Object.keys(offlineState.offlinePolicies).length === 0
  ) {
    return cached
  }
  const keep = new Set<DocumentId>(offlineState.offlineDocumentIds)
  for (const id of [...keep]) addCachedAncestors(id, keep, cached)
  return cached.filter((document) => keep.has(document.id))
}

function rememberOfflineDependencies(
  ids: readonly DocumentId[],
  prefetch = true,
): void {
  const known = new Set(offlineState.offlineDependencyIds)
  const added: DocumentId[] = []
  const indexId = coreLifecycle.getIndexId()
  for (const id of ids) {
    if (id === routingState.selectedId || id === indexId || known.has(id))
      continue
    if (offlinePolicyFor(id) === 'excluded') continue
    known.add(id)
    added.push(id)
  }
  if (added.length === 0) return
  offlineState.offlineDependencyIds = [
    ...offlineState.offlineDependencyIds,
    ...added,
  ]
  writeOfflineDependencyIds(offlineState.offlineDependencyIds)
  persistOfflineAccess()
  if (prefetch && connectionState.networkOnline)
    void prefetchOfflineDocuments(added)
}

function currentPageDependencies(): DocumentId[] {
  if (!routingState.selectedId) return []
  const inputs = coreLifecycle.getOfflinePageInputs()
  if (!inputs) return []
  return linkedDocumentIds(
    inputs.snapshot,
    inputs.richTextReferences,
    inputs.blockLinks,
    inputs.tableConfigs,
    inputs.viewTableConfigs,
  )
}

let offlineDependencyTimer: ReturnType<typeof setTimeout> | null = null

export function trackOfflineDependencies() {
  void coreLifecycle.getOfflinePageInputs()
  void routingState.selectedId
  if (offlineDependencyTimer) clearTimeout(offlineDependencyTimer)
  offlineDependencyTimer = setTimeout(() => {
    offlineDependencyTimer = null
    rememberOfflineDependencies(currentPageDependencies())
  }, 200)
  return () => {
    if (offlineDependencyTimer) {
      clearTimeout(offlineDependencyTimer)
      offlineDependencyTimer = null
    }
  }
}

export function recordOfflineAccess(id: DocumentId): void {
  if (offlinePolicyFor(id) === 'excluded') return
  offlineState.offlineRecent = touchRecentDocument(
    offlineState.offlineRecent,
    id,
  )
  persistOfflineSet()
  persistOfflineAccess()
  rememberOfflineDependencies(currentPageDependencies())
  void readCachedState(id)
    .then((state) => {
      offlineStatus = { ...offlineStatus, [id]: state ? 'cached' : 'error' }
    })
    .catch(() => {
      offlineStatus = { ...offlineStatus, [id]: 'error' }
    })
  void trimOfflineRotation()
}

export function setOfflinePolicy(pageId: string, value: string): void {
  if (!isDocumentId(pageId) || pageId === coreLifecycle.getIndexId()) return
  const policy = normalizeOfflinePagePolicy(value)
  const next = { ...offlineState.offlinePolicies }
  if (policy === 'auto') delete next[pageId]
  else next[pageId] = policy
  offlineState.offlinePolicies = next
  writeOfflinePagePolicies(next)

  if (policy === 'excluded') {
    offlineState.offlineRecent = offlineState.offlineRecent.filter(
      (entry) => entry.id !== pageId,
    )
    if (offlineState.offlineDependencyIds.includes(pageId)) {
      offlineState.offlineDependencyIds =
        offlineState.offlineDependencyIds.filter((id) => id !== pageId)
      writeOfflineDependencyIds(offlineState.offlineDependencyIds)
    }
    if (pageId === routingState.selectedId) {
      showNotice('Its cached copy will be removed when you navigate away.')
    } else {
      void forgetSyncedDocument(pageId).then((removed) => {
        if (!removed) {
          showNotice(
            'This page has unsynced edits; its offline copy stays until they sync.',
          )
        }
        if (offlineSettingsVisible()) {
          void loadOfflineStorage()
        }
      })
    }
  } else if (policy === 'auto') {
    offlineState.offlineRecent = touchRecentDocument(
      offlineState.offlineRecent,
      pageId,
    )
  }

  persistOfflineSet()
  persistOfflineAccess()
  if (policy === 'pinned') void requestPersistentStorage({ userGesture: true })
  void trimOfflineRotation()
  if (policy !== 'excluded') {
    if (connectionState.networkOnline) {
      void prefetchOfflineDocuments([pageId]).then(() => {
        if (offlineSettingsVisible()) {
          void loadOfflineStorage()
        }
      })
    } else if (policy === 'pinned') {
      showNotice('Pinned page will download when you reconnect.')
    }
  }
  if (offlineSettingsVisible()) {
    void loadOfflineStorage()
  }
}

export async function cleanupExcludedOfflinePages(): Promise<void> {
  let removed = false
  const keptDependencies = offlineState.offlineDependencyIds.filter(
    (id) => offlinePolicyFor(id) !== 'excluded',
  )
  if (keptDependencies.length !== offlineState.offlineDependencyIds.length) {
    offlineState.offlineDependencyIds = keptDependencies
    writeOfflineDependencyIds(offlineState.offlineDependencyIds)
    removed = true
  }
  for (const [id, policy] of Object.entries(offlineState.offlinePolicies)) {
    if (
      policy !== 'excluded' ||
      id === routingState.selectedId ||
      !isDocumentId(id)
    ) {
      continue
    }
    if (await forgetSyncedDocument(id)) removed = true
  }
  if (!removed) return
  persistOfflineAccess()
  if (offlineSettingsVisible()) {
    void loadOfflineStorage()
  }
}

let offlineTrimPromise: Promise<void> | null = null

let offlinePrefetchQueue: Promise<void> = Promise.resolve()

async function trimOfflineRotation(): Promise<void> {
  if (offlineTrimPromise) return offlineTrimPromise
  offlineTrimPromise = (async () => {
    const autoEntries = offlineState.offlineRecent.filter(
      (entry) => offlinePolicyFor(entry.id) === 'auto',
    )
    if (autoEntries.length <= offlineState.offlineLimit) return
    const candidates = autoEntries.toSorted(
      (left, right) => left.accessedAt - right.accessedAt,
    )
    const budget = createYieldBudget()
    let remaining = autoEntries.length
    const evictedIds = new Set<DocumentId>()
    for (const entry of candidates) {
      if (budget.shouldYield()) await budget.yield()
      if (remaining <= offlineState.offlineLimit) break
      if (
        entry.id === routingState.selectedId ||
        entry.id === coreLifecycle.getIndexId()
      )
        continue
      if (offlineState.offlineDependencyIds.includes(entry.id)) continue
      const current = offlineState.offlineRecent.find(
        (item) => item.id === entry.id,
      )
      if (offlinePolicyFor(entry.id) !== 'auto' || !current) {
        remaining -= 1
        continue
      }
      if (current.accessedAt !== entry.accessedAt) continue
      if (await forgetSyncedDocument(entry.id)) {
        evictedIds.add(entry.id)
        remaining -= 1
      }
    }
    if (evictedIds.size === 0) return
    offlineState.offlineRecent = offlineState.offlineRecent.filter(
      (entry) => !evictedIds.has(entry.id),
    )
    persistOfflineSet()
    const nextStatus = { ...offlineStatus }
    for (const id of evictedIds) delete nextStatus[id]
    offlineStatus = nextStatus
    persistOfflineAccess()
    if (offlineSettingsVisible()) {
      void loadOfflineStorage()
    }
  })().finally(() => {
    offlineTrimPromise = null
  })
  return offlineTrimPromise
}

export function setOfflineLimit(value: unknown): void {
  const next = clampOfflineDocumentLimit(value)
  offlineState.offlineLimit = next
  cacheJson('offlineLimit', next)
  void (async () => {
    await trimOfflineRotation()
    await trimOfflineRotation()
  })()
}

export async function warmOfflineCache(): Promise<void> {
  if (
    !connectionState.networkOnline ||
    !replayAllowed() ||
    (offlineState.offlineDocumentIds.length === 0 &&
      offlineState.offlineDependencyIds.length === 0)
  ) {
    return
  }
  const cached = new Set(await listCachedDocumentIds())
  const missing = [
    ...offlineState.offlineDocumentIds,
    ...offlineState.offlineDependencyIds,
  ].filter((id) => !cached.has(id))
  if (missing.length > 0) await prefetchOfflineDocuments(missing)
}

function prefetchOfflineDocuments(ids: DocumentId[]): Promise<void> {
  const next = offlinePrefetchQueue.then(() => prefetchOfflineDocumentsNow(ids))
  offlinePrefetchQueue = next.catch(() => undefined)
  return next
}

const OFFLINE_PREFETCH_LIMIT = 500

const OFFLINE_PREFETCH_BATCH = 256

async function prefetchOfflineDocumentsNow(ids: DocumentId[]): Promise<void> {
  if (!connectionState.networkOnline || ids.length === 0) return
  const budget = createYieldBudget()
  const seen = new Set<DocumentId>()
  let level = [...ids]
  while (level.length > 0 && seen.size < OFFLINE_PREFETCH_LIMIT) {
    const batch: DocumentId[] = []
    for (const id of level) {
      if (budget.shouldYield()) await budget.yield()
      if (seen.size >= OFFLINE_PREFETCH_LIMIT) break
      if (seen.has(id) || offlinePolicyFor(id) === 'excluded') continue
      seen.add(id)
      batch.push(id)
    }
    const next: DocumentId[] = []
    for (let start = 0; start < batch.length; start += OFFLINE_PREFETCH_BATCH) {
      const part = batch.slice(start, start + OFFLINE_PREFETCH_BATCH)
      for (const linked of await prefetchOfflineLevel(part, budget)) {
        if (budget.shouldYield()) await budget.yield()
        for (const dependency of linked) {
          if (!seen.has(dependency)) next.push(dependency)
        }
      }
    }
    level = next
  }
  persistOfflineAccess()
}

async function prefetchOfflineLevel(
  ids: readonly DocumentId[],
  budget: YieldBudget,
): Promise<DocumentId[][]> {
  const cachingStatus = { ...offlineStatus }
  for (const id of ids) cachingStatus[id] = 'caching'
  offlineStatus = cachingStatus
  const sockets = ids.map(
    (id) =>
      new DocumentSocket(
        id,
        { kind: 'stream' },
        {
          onError: () => {
            offlineStatus = { ...offlineStatus, [id]: 'error' }
          },
        },
      ),
  )
  const initials = await Promise.allSettled(
    sockets.map((socket) => {
      socket.connect()
      return socket.waitForInitial(20_000)
    }),
  )
  for (const socket of sockets) socket.close()
  const excluded: DocumentId[] = []
  const links: DocumentId[][] = []
  let statusBatch: Record<DocumentId, 'idle' | 'caching' | 'cached' | 'error'> =
    {}
  let hasStatusUpdates = false
  const flushStatus = () => {
    if (!hasStatusUpdates) return
    offlineStatus = { ...offlineStatus, ...statusBatch }
    statusBatch = {}
    hasStatusUpdates = false
  }
  for (let index = 0; index < ids.length; index += 1) {
    if (budget.shouldYield()) {
      flushStatus()
      await budget.yield()
    }
    const id = ids[index]
    const initial = initials[index]
    if (!id || !initial) continue
    if (initial.status === 'rejected') {
      statusBatch[id] = 'error'
      hasStatusUpdates = true
      links.push([])
      continue
    }
    if (offlinePolicyFor(id) === 'excluded') {
      excluded.push(id)
      links.push([])
      continue
    }
    try {
      statusBatch[id] = 'cached'
      hasStatusUpdates = true
      const document = loadedCopy(initial.value, id)
      try {
        links.push(linkedDocumentIds(parseSnapshot(document)))
      } finally {
        if (typeof document.free === 'function') document.free()
      }
    } catch {
      statusBatch[id] = 'error'
      hasStatusUpdates = true
      links.push([])
    }
  }
  flushStatus()
  for (const id of excluded) {
    if (budget.shouldYield()) await budget.yield()
    await forgetSyncedDocument(id)
    const nextStatus = { ...offlineStatus }
    delete nextStatus[id]
    offlineStatus = nextStatus
  }
  rememberOfflineDependencies(links.flat(), false)
  return links
}

export async function loadOfflineStorage(): Promise<void> {
  if (offlineState.offlineStorageLoading) return
  offlineState.offlineStorageLoading = true
  offlineState.offlineStorageError = ''
  try {
    offlineStorage = await readOfflineDocumentUsage()
    const manager = typeof navigator === 'undefined' ? null : navigator.storage
    if (manager?.estimate) {
      const estimate = await manager.estimate()
      offlineState.offlineStorageQuota = {
        usage: estimate.usage ?? 0,
        quota: estimate.quota ?? 0,
      }
    }
    await refreshStoragePersistence()
  } catch (error) {
    offlineState.offlineStorageError = errorText(error)
  } finally {
    offlineState.offlineStorageLoading = false
  }
}

export async function removeOfflinePage(id: string): Promise<void> {
  if (!isDocumentId(id) || id === coreLifecycle.getIndexId()) return
  offlineState.offlineStorageBusy = id
  offlineState.offlineStorageNotice = ''
  offlineState.offlineStorageError = ''
  try {
    if (!(await forgetSyncedDocument(id))) {
      offlineState.offlineStorageNotice =
        'That page has unsynced edits and stays cached until they sync.'
      return
    }
    offlineState.offlineRecent = offlineState.offlineRecent.filter(
      (entry) => entry.id !== id,
    )
    if (offlineState.offlineDependencyIds.includes(id)) {
      offlineState.offlineDependencyIds =
        offlineState.offlineDependencyIds.filter((entry) => entry !== id)
      writeOfflineDependencyIds(offlineState.offlineDependencyIds)
    }
    persistOfflineSet()
    const nextStatus = { ...offlineStatus }
    delete nextStatus[id]
    offlineStatus = nextStatus
    persistOfflineAccess()
    await loadOfflineStorage()
    offlineState.offlineStorageNotice =
      offlinePolicyFor(id) === 'pinned'
        ? 'Removed the copy. This page is pinned, so it will download again when online.'
        : 'Removed the offline copy.'
  } catch (error) {
    offlineState.offlineStorageError = errorText(error)
  } finally {
    offlineState.offlineStorageBusy = null
  }
}

export async function pruneUnusedOfflinePages(): Promise<void> {
  offlineState.offlineStorageBusy = 'prune'
  offlineState.offlineStorageNotice = ''
  offlineState.offlineStorageError = ''
  try {
    const keep = new Set<string>(offlineState.offlineDocumentIds)
    for (const id of offlineState.offlineDependencyIds) keep.add(id)
    const indexId = coreLifecycle.getIndexId()
    if (indexId) keep.add(indexId)
    const removed = await pruneSyncedOfflineDocuments(keep)
    await loadOfflineStorage()
    offlineState.offlineStorageNotice =
      removed.length > 0
        ? `Removed ${removed.length} unused offline ${
            removed.length === 1 ? 'copy' : 'copies'
          }.`
        : 'Every cached page is part of the rotation.'
  } catch (error) {
    offlineState.offlineStorageError = errorText(error)
  } finally {
    offlineState.offlineStorageBusy = null
  }
}

async function clearOfflinePages(): Promise<void> {
  offlineState.offlineStorageBusy = 'clear'
  offlineState.offlineStorageError = ''
  offlineState.offlineStorageNotice = ''
  try {
    const keep = new Set<string>()
    const indexId = coreLifecycle.getIndexId()
    if (indexId) keep.add(indexId)
    await pruneSyncedOfflineDocuments(keep)
    const cached = new Set(await listCachedDocumentIds())
    offlineState.offlineRecent = offlineState.offlineRecent.filter((entry) =>
      cached.has(entry.id),
    )
    offlineState.offlinePolicies = {}
    offlineState.offlineDependencyIds = []
    writeOfflineDependencyIds([])
    writeOfflinePagePolicies({})
    persistOfflineSet()
    offlineStatus = {}
    persistOfflineAccess()
    await loadOfflineStorage()
    const currentIndexId = coreLifecycle.getIndexId()
    const keptPages = [...cached].filter((id) => id !== currentIndexId).length
    offlineState.offlineStorageNotice =
      keptPages > 0
        ? `Cleared offline pages; kept ${keptPages} with unsynced edits.`
        : 'Offline pages cleared.'
  } catch (error) {
    offlineState.offlineStorageError = errorText(error)
  } finally {
    offlineState.offlineStorageBusy = null
  }
}

export function confirmClearOfflinePages(): void {
  requestConfirm({
    title: 'Clear offline pages?',
    message:
      'Cached page copies will be removed from this device. Pages with unsynced edits stay so no work is lost.',
    confirmLabel: 'Clear offline pages',
    action: clearOfflinePages,
  })
}
