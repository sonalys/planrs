import { loadedCopy } from '@/lib/api/pageDeclaration'
import {
  cacheJson,
  clampOfflineDocumentLimit,
  effectiveOfflineDocumentIds,
  forgetSyncedDocument,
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
  type DocumentMetaJson,
} from '@/lib/api/documentAccess'
import { type DocumentId, isDocumentId, tryDocumentId } from '@/lib/models/ids'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import { createYieldBudget, type YieldBudget } from '@/lib/utils/yieldToMain'
import { accessState, rebuildAccessControl } from './access.svelte'
import { authState } from './auth.svelte'
import { connectionState } from './connection.svelte'
import { requestConfirm } from './dialogs.svelte'
import { documentsState, documentSummary, pageTitle } from './documents.svelte'
import { showNotice } from './notices.svelte'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { pageSectionsState } from '@/lib/app/page/pageSections.svelte'
import { referencesState } from '@/lib/app/page/references.svelte'
import { routingState } from './routing.svelte'
import { replayAllowed } from './session.svelte'
import { settingsState } from '@/lib/app/workspace/settings.svelte'
import { tableDataState } from '@/lib/app/page/tableData.svelte'
import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'

class OfflineState {
  // Pages rotate through the offline cache by access time. Per-page policies
  // can pin a page into the set or exclude it entirely. `offlineDocuments` is
  // still written from the effective set for the local workspace and WASM
  // core.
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
  // Linked pages (reference targets, view sources, checklist items, table
  // cells) kept cached and authorized alongside the rotation.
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
    // Page rules must stay visible even when the page has no cached state yet.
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
    return [...usage.values()]
      .map((entry) => ({
        ...entry,
        accessedAt: access.get(entry.id) ?? entry.updatedAt,
        inRotation: access.has(entry.id),
        isIndex: entry.id === workspaceIndexState.indexId,
        policy: normalizeOfflinePagePolicy(this.offlinePolicies[entry.id]),
        title:
          entry.id === workspaceIndexState.indexId
            ? 'Workspace index'
            : isDocumentId(entry.id)
              ? pageTitle(entry.id)
              : entry.id,
      }))
      .sort((left, right) => right.accessedAt - left.accessedAt)
  })
  offlineStoragePageCount = $derived(
    offlineStorage.filter((entry) => entry.id !== workspaceIndexState.indexId)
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

// The documents the page's blocks name: a view's source, so it stays
// available offline. The view objects of its canvases name them as blocks
// do (DR-0057); tables' rows come with the table configs. A checklist's
// entries are blocks of the page (FR-CHECK-089).
let blockLinks = $derived(
  pageSectionsState.pageAndCanvasSections.flatMap((section) => {
    // A view's source page, named by a bare reference: the block it shows
    // is not a section of that page.
    if (section.type === 'view' && section.view) {
      return [{ $ref: section.view.$ref }]
    }
    return []
  }),
)

interface OfflineAccessSnapshot {
  userId: string
  role: string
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
  while (current && depth < 16) {
    const parent = tryDocumentId(current.parent)
    if (!parent || keep.has(parent)) break
    keep.add(parent)
    current = accessMetaFor(parent)
    depth += 1
  }
}

/**
 * Persist the exact authorization context used for offline reads: the
 * authoritative relation list plus the document/ancestor metadata needed by
 * the WASM model. The effective offline set narrows this snapshot; until a
 * set is configured we keep every page that has already been cached.
 */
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
  const snapshot: OfflineAccessSnapshot = {
    userId: subject,
    role:
      authState.session?.role ?? (authState.publicMode ? 'public' : 'member'),
    relations,
    documents: metas,
    savedAt: Date.now(),
  }
  cacheJson('offlineAccess', snapshot)
  offlineState.offlineAccessMetas = metas
}

/** Load the saved offline authorization snapshot after a reload. */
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
  while (current && depth < 16) {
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

/** Persist the access order and the effective id-only offline set. */
export function persistOfflineSet(): void {
  writeRecentOfflineDocuments(offlineState.offlineRecent)
  writeOfflineDocumentIds(offlineState.offlineDocumentIds)
  offlineState.offlineCacheConfigured = true
}

/**
 * While disconnected, expose only the effective offline set (and the
 * ancestors needed to resolve inheritance). Until a set has been configured
 * for the first time, legacy behavior exposes everything already cached.
 */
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

/**
 * Remember the documents linked from the open page so their cached state
 * and authorization metadata survive for offline use.
 */
function rememberOfflineDependencies(
  ids: readonly DocumentId[],
  prefetch = true,
): void {
  const known = new Set(offlineState.offlineDependencyIds)
  const added: DocumentId[] = []
  for (const id of ids) {
    if (
      id === routingState.selectedId ||
      id === workspaceIndexState.indexId ||
      known.has(id)
    )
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
  return linkedDocumentIds(
    pageDocumentState.snapshot,
    Object.values(referencesState.richTextReferences),
    blockLinks,
    tableDataState.tableConfigs,
    tableDataState.viewTableConfigs,
  )
}

let offlineDependencyTimer: ReturnType<typeof setTimeout> | null = null

export function trackOfflineDependencies() {
  // Track every input that can reveal a new linked document.
  void pageDocumentState.snapshot
  void referencesState.richTextReferences
  void blockLinks
  void tableDataState.tableConfigs
  void tableDataState.viewTableConfigs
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

/**
 * Keep the last opened pages available offline. Opening a page moves it to
 * the newest end of the rotation; the oldest auto pages are evicted once the
 * configured limit is exceeded. Pinned and excluded pages are not counted.
 */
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
  if (!isDocumentId(pageId) || pageId === workspaceIndexState.indexId) return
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
        if (
          settingsState.settingsOpen &&
          settingsState.settingsTab === 'offline'
        ) {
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
  void trimOfflineRotation()
  if (policy !== 'excluded') {
    if (connectionState.networkOnline) {
      void prefetchOfflineDocuments([pageId]).then(() => {
        if (
          settingsState.settingsOpen &&
          settingsState.settingsTab === 'offline'
        ) {
          void loadOfflineStorage()
        }
      })
    } else if (policy === 'pinned') {
      showNotice('Pinned page will download when you reconnect.')
    }
  }
  if (settingsState.settingsOpen && settingsState.settingsTab === 'offline') {
    void loadOfflineStorage()
  }
}

/** Remove cached copies of pages the user excluded, once they are closed. */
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
  if (settingsState.settingsOpen && settingsState.settingsTab === 'offline') {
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
        entry.id === workspaceIndexState.indexId
      )
        continue
      // A page referenced by a kept page must stay cached for offline links.
      if (offlineState.offlineDependencyIds.includes(entry.id)) continue
      const current = offlineState.offlineRecent.find(
        (item) => item.id === entry.id,
      )
      // A page may have been pinned, excluded, or removed while this pass
      // was running; it no longer counts toward the auto-page limit.
      if (offlinePolicyFor(entry.id) !== 'auto' || !current) {
        remaining -= 1
        continue
      }
      // Skip pages that were touched again while older candidates were
      // being evicted.
      if (current.accessedAt !== entry.accessedAt) continue
      // Never drop a page with local edits that have not reached the server.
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
    if (settingsState.settingsOpen && settingsState.settingsTab === 'offline') {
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
    // If a pass was already running it used the old limit; run again once it
    // settles so lowering the limit always converges.
    await trimOfflineRotation()
    await trimOfflineRotation()
  })()
}

/**
 * Re-download recently opened pages that are missing from IndexedDB, for
 * example after the browser reclaimed storage or the user cleared site data.
 */
export async function warmOfflineCache(): Promise<void> {
  if (
    !connectionState.networkOnline ||
    // FR-SESSION-020: prefetch sockets would replay the owner's pending
    // updates; they wait until the server confirmed the account.
    !replayAllowed() ||
    (offlineState.offlineDocumentIds.length === 0 &&
      offlineState.offlineDependencyIds.length === 0)
  ) {
    return
  }
  const cached = new Set(await listCachedDocumentIds())
  // Pinned pages are in the set without necessarily appearing in the
  // rotation, and linked pages are needed by references, views, and
  // checklists even though they are not sidebar entries.
  const missing = [
    ...offlineState.offlineDocumentIds,
    ...offlineState.offlineDependencyIds,
  ].filter((id) => !cached.has(id))
  if (missing.length > 0) await prefetchOfflineDocuments(missing)
}

/**
 * Download pages into IndexedDB. Calls are serialized so a burst of full
 * state downloads cannot compete with the editor's own socket.
 */
function prefetchOfflineDocuments(ids: DocumentId[]): Promise<void> {
  const next = offlinePrefetchQueue.then(() => prefetchOfflineDocumentsNow(ids))
  offlinePrefetchQueue = next.catch(() => undefined)
  return next
}

/** At most this many documents are downloaded for one prefetch. */
const OFFLINE_PREFETCH_LIMIT = 500
/**
 * FR-SYNC-042: the most documents requested together, the number the
 * server answers as one batch (`MAX_SUBSCRIBE_BATCH`).
 */
const OFFLINE_PREFETCH_BATCH = 256

async function prefetchOfflineDocumentsNow(ids: DocumentId[]): Promise<void> {
  if (!connectionState.networkOnline || ids.length === 0) return
  const budget = createYieldBudget()
  const seen = new Set<DocumentId>()
  let level = [...ids]
  // Follow the link graph so a pinned or recently opened page also brings
  // its references, linked checklist items, view source, and table cells.
  // FR-SYNC-042: a level at a time, every document of a level at once, so a
  // page with many entries and rows costs a request per level, not per
  // document.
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
    // At most a server batch at a time, so a level of hundreds of large
    // pages does not hold them all in memory, or wait for all of them
    // against one timeout.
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

/**
 * FR-SYNC-042: download every document of `ids` together and return the
 * documents each one links to. The subscriptions open in one step and close
 * in one step, so each travels in one frame (FR-WS-013).
 */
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
      links.push(linkedDocumentIds(parseSnapshot(document)))
    } catch {
      statusBatch[id] = 'error'
      hasStatusUpdates = true
      links.push([])
    }
  }
  flushStatus()
  // A page excluded while it was downloading is deleted only now that its
  // socket is closed, so a late update cannot recreate the copy.
  for (const id of excluded) {
    if (budget.shouldYield()) await budget.yield()
    await forgetSyncedDocument(id)
    const nextStatus = { ...offlineStatus }
    delete nextStatus[id]
    offlineStatus = nextStatus
  }
  // One record of the level's links, in order, instead of one per document.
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
  } catch (error) {
    offlineState.offlineStorageError = errorText(error)
  } finally {
    offlineState.offlineStorageLoading = false
  }
}

export async function removeOfflinePage(id: string): Promise<void> {
  if (!isDocumentId(id) || id === workspaceIndexState.indexId) return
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

/** Drop cached documents that are no longer part of the rotation. */
export async function pruneUnusedOfflinePages(): Promise<void> {
  offlineState.offlineStorageBusy = 'prune'
  offlineState.offlineStorageNotice = ''
  offlineState.offlineStorageError = ''
  try {
    const keep = new Set<string>(offlineState.offlineDocumentIds)
    for (const id of offlineState.offlineDependencyIds) keep.add(id)
    if (workspaceIndexState.indexId) keep.add(workspaceIndexState.indexId)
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
    // The workspace index is not a page; keep its state for offline boot.
    if (workspaceIndexState.indexId) keep.add(workspaceIndexState.indexId)
    // Unsynced documents are retained by the safe prune.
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
    const keptPages = [...cached].filter(
      (id) => id !== workspaceIndexState.indexId,
    ).length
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
