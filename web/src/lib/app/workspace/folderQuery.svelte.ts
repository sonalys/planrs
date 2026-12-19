import { DocumentSocket } from '@/lib/api/socket'
import { isDocumentRefused } from '@/lib/api/socketReplay'
import { errorText } from '@/lib/api/wasm'
import type { DocumentId } from '@/lib/models/ids'
import type {
  CollectionFilterGroup,
  CollectionFilterRule,
  DocumentSummary,
  UserViewPreference,
} from '@/lib/models/types'
import {
  isCompleteFilterRule,
  MAX_COLLECTION_RULES,
} from '@/lib/models/workspace/collectionRules'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import { workspace } from '@/lib/app/core/connection.svelte'

const PAGE_LIMIT = 100

class FolderQueryState {
  items = $state<DocumentSummary[]>([])
  searchSnippets = $state<Record<string, string>>({})
  nextCursor = $state<string | null>(null)
  loading = $state(false)
  loadingMore = $state(false)
  error = $state('')
  usingIndexedQuery = $state(false)
  searchScopeBlockId = $state<string | null>(null)
  searchQuery = $state('')
  filterRules = $state<CollectionFilterRule[]>([])
  filterPanelOpen = $state(false)
  focusSearchTargetBlockId = $state<string | null>(null)
  focusSearchNonce = $state(0)
}

export const folderQueryState = new FolderQueryState()

let querySeq = 0
let activeController: AbortController | null = null
let lastQuerySignature = ''
let lastQueryScopeId = ''

export function syncFolderSearchScope(blockId: string | null): void {
  if (folderQueryState.searchScopeBlockId === blockId) return
  folderQueryState.searchScopeBlockId = blockId
  folderQueryState.searchQuery = ''
  folderQueryState.filterRules = []
  folderQueryState.filterPanelOpen = false
  if (folderQueryState.focusSearchTargetBlockId !== blockId) {
    folderQueryState.focusSearchTargetBlockId = null
  }
}

export function requestFolderSearchFocus(
  blockId: string,
  initialQuery = '',
): void {
  const scopeChanged = folderQueryState.searchScopeBlockId !== blockId
  folderQueryState.searchScopeBlockId = blockId
  if (scopeChanged) {
    folderQueryState.filterRules = []
    folderQueryState.filterPanelOpen = false
  }
  folderQueryState.searchQuery = initialQuery
  folderQueryState.focusSearchTargetBlockId = blockId
  folderQueryState.focusSearchNonce += 1
}

export function consumeFolderSearchFocus(blockId: string): void {
  if (folderQueryState.focusSearchTargetBlockId === blockId) {
    folderQueryState.focusSearchTargetBlockId = null
  }
}

export function setFolderSearchQuery(query: string): void {
  folderQueryState.searchQuery = query
}

export function setFolderFilterRules(rules: CollectionFilterRule[]): void {
  folderQueryState.filterRules = rules
}

export function setFolderFilterPanelOpen(open: boolean): void {
  folderQueryState.filterPanelOpen = open
}

export function clearFolderSearchAndFilters(): void {
  folderQueryState.searchQuery = ''
  folderQueryState.filterRules = []
}

export function activeTransientRules(
  filterRules: readonly CollectionFilterRule[],
): CollectionFilterRule[] {
  const out: CollectionFilterRule[] = []
  for (const rule of filterRules) {
    if (isCompleteFilterRule(rule)) {
      out.push(rule)
    }
  }
  return out
}

export function buildEffectiveQueryFilter(
  folder: ResolvedFolder,
  filterRules: readonly CollectionFilterRule[] = [],
): CollectionFilterGroup | null {
  const transient = activeTransientRules(filterRules)
  if (isCollectionNode(folder)) {
    const base = folder.collectionFilter ?? { match: 'all', rules: [] }
    if (base.rules.length === 0) return base
    if (transient.length === 0) return base
    const remainingBudget = Math.max(0, MAX_COLLECTION_RULES - base.rules.length)
    const refine = transient.slice(0, remainingBudget)
    return refine.length > 0 ? { ...base, refine } : base
  }
  if (transient.length === 0) return null
  return {
    match: 'all',
    rules: transient.slice(0, MAX_COLLECTION_RULES),
  }
}

export function resetFolderQuery(): void {
  stopFolderLiveWatch()
  querySeq += 1
  activeController?.abort()
  activeController = null
  lastQuerySignature = ''
  lastQueryScopeId = ''
  folderQueryState.items = []
  folderQueryState.searchSnippets = {}
  folderQueryState.nextCursor = null
  folderQueryState.loading = false
  folderQueryState.loadingMore = false
  folderQueryState.error = ''
  folderQueryState.usingIndexedQuery = false
  folderQueryState.searchScopeBlockId = null
  folderQueryState.searchQuery = ''
  folderQueryState.filterRules = []
  folderQueryState.filterPanelOpen = false
  folderQueryState.focusSearchTargetBlockId = null
  folderQueryState.focusSearchNonce = 0
}

export function abortFolderQuery(): void {
  if (!activeController) return
  querySeq += 1
  activeController.abort()
  activeController = null
  folderQueryState.loading = false
  folderQueryState.loadingMore = false
}

export function needsIndexedQuery(
  folder: ResolvedFolder | null,
  pref: UserViewPreference,
  searchQuery = '',
  filterRules: readonly CollectionFilterRule[] = [],
): boolean {
  if (!folder) return false
  if (isCollectionNode(folder)) return true
  if (Object.keys(folder.filter).length === 0) return false
  if (searchQuery.trim() !== '') return true
  if (activeTransientRules(filterRules).length > 0) return true
  return pref.sort_by !== 'manual' || pref.group_by !== 'none'
}

export async function runFolderQuery(
  folder: ResolvedFolder | null,
  pref: UserViewPreference,
  searchQuery = '',
  filterRules: readonly CollectionFilterRule[] = [],
): Promise<void> {
  const seq = ++querySeq
  activeController?.abort()
  activeController = null

  if (!folder) {
    lastQuerySignature = ''
    lastQueryScopeId = ''
    folderQueryState.items = []
    folderQueryState.searchSnippets = {}
    folderQueryState.nextCursor = null
    folderQueryState.loading = false
    folderQueryState.loadingMore = false
    folderQueryState.error = ''
    folderQueryState.usingIndexedQuery = false
    return
  }

  const isCollection = isCollectionNode(folder)
  if (!needsIndexedQuery(folder, pref, searchQuery, filterRules)) {
    lastQuerySignature = ''
    lastQueryScopeId = folder.blockId
    folderQueryState.items = folder.pages
    folderQueryState.searchSnippets = {}
    folderQueryState.nextCursor = null
    folderQueryState.loading = false
    folderQueryState.loadingMore = false
    folderQueryState.error = ''
    folderQueryState.usingIndexedQuery = false
    return
  }

  if (isCollection && (folder.collectionFilter?.rules.length ?? 0) === 0) {
    lastQuerySignature = ''
    lastQueryScopeId = folder.blockId
    folderQueryState.items = []
    folderQueryState.searchSnippets = {}
    folderQueryState.nextCursor = null
    folderQueryState.loading = false
    folderQueryState.loadingMore = false
    folderQueryState.error = ''
    folderQueryState.usingIndexedQuery = true
    return
  }

  const trimmedSearch = searchQuery.trim()
  const effectiveFilter = buildEffectiveQueryFilter(folder, filterRules)

  const signature = JSON.stringify([
    folder.blockId,
    isCollection ? null : (folder.filter.folder ?? null),
    trimmedSearch,
    effectiveFilter,
    pref.sort_by,
    pref.sort_dir,
    pref.group_by,
  ])
  const scopeChanged = folder.blockId !== lastQueryScopeId
  if (scopeChanged) {
    folderQueryState.items = []
    folderQueryState.searchSnippets = {}
    folderQueryState.nextCursor = null
  } else if (signature !== lastQuerySignature) {
    folderQueryState.nextCursor = null
  }
  lastQueryScopeId = folder.blockId
  lastQuerySignature = signature

  const controller = new AbortController()
  activeController = controller
  folderQueryState.loading = true
  folderQueryState.loadingMore = false
  folderQueryState.error = ''
  folderQueryState.usingIndexedQuery = true

  try {
    const page = await workspace.queryDocuments({
      folder: isCollection ? null : (folder.filter.folder ?? null),
      filter: effectiveFilter,
      search: trimmedSearch !== '' ? trimmedSearch : null,
      sortBy: pref.sort_by,
      sortDir: pref.sort_dir,
      groupBy: pref.group_by,
      limit: PAGE_LIMIT,
      signal: controller.signal,
    })
    if (seq !== querySeq) return
    folderQueryState.items = page.items
    folderQueryState.searchSnippets =
      trimmedSearch !== '' ? (page.snippets ?? {}) : {}
    folderQueryState.nextCursor = page.next_cursor
    folderQueryState.loading = false
  } catch (error) {
    if (seq !== querySeq || controller.signal.aborted) return
    folderQueryState.items = []
    folderQueryState.searchSnippets = {}
    folderQueryState.nextCursor = null
    folderQueryState.error = errorText(error)
    folderQueryState.loading = false
  }
}

const LIVE_SUBSCRIPTION_LIMIT = 100
const LIVE_REFRESH_INTERVAL_MS = 5_000

const folderLiveSockets = new Map<DocumentId, DocumentSocket>()
const folderLiveSeenInitial = new Set<DocumentId>()
let folderLiveTimer: ReturnType<typeof setInterval> | null = null
let folderLiveCleanupListeners: (() => void) | null = null

function stablePropsJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stablePropsJson).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0),
    )
    return `{${entries.map(([key, val]) => `${JSON.stringify(key)}:${stablePropsJson(val)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function applyFolderQueryDocumentProperties(
  id: DocumentId,
  properties: Record<string, unknown>,
  updatedAt?: string,
  activeFolderKey?: string | null,
): boolean {
  const index = folderQueryState.items.findIndex((doc) => doc.id === id)
  if (index === -1) return false
  const prev = folderQueryState.items[index]
  const merged: Record<string, unknown> = { ...properties }
  for (const key of ['content_type', 'folder', 'parent'] as const) {
    if (!(key in merged) && prev.properties[key] !== undefined) {
      merged[key] = prev.properties[key]
    }
  }
  if (
    activeFolderKey &&
    typeof merged.folder === 'string' &&
    merged.folder !== activeFolderKey
  ) {
    folderQueryState.items = folderQueryState.items.filter(
      (doc) => doc.id !== id,
    )
    return true
  }
  if (stablePropsJson(prev.properties) === stablePropsJson(merged)) {
    return false
  }
  const nextDoc: DocumentSummary = {
    ...prev,
    properties: merged,
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  }
  folderQueryState.items = folderQueryState.items.map((doc, idx) =>
    idx === index ? nextDoc : doc,
  )
  return true
}

export function removeFolderQueryDocument(id: DocumentId): void {
  if (!folderQueryState.items.some((doc) => doc.id === id)) return
  folderQueryState.items = folderQueryState.items.filter((doc) => doc.id !== id)
}

export function stopFolderLiveWatch(): void {
  if (folderLiveTimer !== null) {
    clearInterval(folderLiveTimer)
    folderLiveTimer = null
  }
  if (folderLiveCleanupListeners) {
    folderLiveCleanupListeners()
    folderLiveCleanupListeners = null
  }
  for (const socket of folderLiveSockets.values()) {
    socket.close()
  }
  folderLiveSockets.clear()
  folderLiveSeenInitial.clear()
}

export interface FolderLiveHandlers {
  activeFolderKey: string | null
  onProperties: (
    id: DocumentId,
    properties: Record<string, unknown>,
    updatedAt?: string,
    activeFolderKey?: string | null,
  ) => void
  onRemoved: (id: DocumentId) => void
  onRefresh: () => void
  isOnline: () => boolean
}

export function syncFolderLiveSubscriptions(
  ids: readonly DocumentId[],
  handlers: FolderLiveHandlers,
): void {
  const desired = new Set<DocumentId>()
  for (const id of ids) {
    desired.add(id)
    if (desired.size >= LIVE_SUBSCRIPTION_LIMIT) break
  }
  for (const [id, socket] of folderLiveSockets) {
    if (desired.has(id)) continue
    socket.close()
    folderLiveSockets.delete(id)
    folderLiveSeenInitial.delete(id)
  }
  for (const id of desired) {
    if (folderLiveSockets.has(id)) continue
    let socket: DocumentSocket | null = null
    socket = new DocumentSocket(
      id,
      { kind: 'sections', sections: ['properties'] },
      {
        canWrite: () => false,
        onSectionEvent(event) {
          if (event.section !== 'properties') return
          const properties =
            event.value &&
            typeof event.value === 'object' &&
            !Array.isArray(event.value)
              ? (event.value as Record<string, unknown>)
              : {}
          const seen = folderLiveSeenInitial.has(id)
          folderLiveSeenInitial.add(id)
          if (!seen) return
          handlers.onProperties(
            id,
            properties,
            new Date().toISOString(),
            handlers.activeFolderKey,
          )
        },
        onError(message) {
          if (!isDocumentRefused(message)) return
          if (folderLiveSockets.get(id) === socket) {
            socket?.close()
            folderLiveSockets.delete(id)
            folderLiveSeenInitial.delete(id)
          }
          handlers.onRemoved(id)
        },
      },
    )
    folderLiveSockets.set(id, socket)
    socket.connect()
  }
}

export function startFolderLivePolling(
  onRefresh: () => void,
  isOnline: () => boolean,
): () => void {
  if (folderLiveTimer !== null) {
    clearInterval(folderLiveTimer)
    folderLiveTimer = null
  }
  if (folderLiveCleanupListeners) {
    folderLiveCleanupListeners()
    folderLiveCleanupListeners = null
  }
  const trigger = () => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState !== 'visible'
    ) {
      return
    }
    if (!isOnline()) return
    onRefresh()
  }
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const onVisibility = () => trigger()
    const onFocus = () => trigger()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onFocus)
    folderLiveCleanupListeners = () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', onFocus)
    }
  }
  folderLiveTimer = setInterval(trigger, LIVE_REFRESH_INTERVAL_MS)
  return () => {
    stopFolderLiveWatch()
  }
}

export async function loadMoreFolderQuery(
  folder: ResolvedFolder | null,
  pref: UserViewPreference,
  searchQuery = '',
  filterRules: readonly CollectionFilterRule[] = [],
): Promise<void> {
  const cursor = folderQueryState.nextCursor
  if (
    !folder ||
    !cursor ||
    folderQueryState.loading ||
    folderQueryState.loadingMore
  ) {
    return
  }
  const seq = querySeq
  const isCollection = isCollectionNode(folder)
  const trimmedSearch = searchQuery.trim()
  const effectiveFilter = buildEffectiveQueryFilter(folder, filterRules)
  folderQueryState.loadingMore = true
  folderQueryState.error = ''
  try {
    const page = await workspace.queryDocuments({
      folder: isCollection ? null : (folder.filter.folder ?? null),
      filter: effectiveFilter,
      search: trimmedSearch !== '' ? trimmedSearch : null,
      sortBy: pref.sort_by,
      sortDir: pref.sort_dir,
      groupBy: pref.group_by,
      cursor,
      limit: PAGE_LIMIT,
    })
    if (seq !== querySeq) return
    const existing = new Set(folderQueryState.items.map((doc) => doc.id))
    const appended = page.items.filter((doc) => !existing.has(doc.id))
    folderQueryState.items = [...folderQueryState.items, ...appended]
    folderQueryState.nextCursor = page.next_cursor
    folderQueryState.loadingMore = false
  } catch (error) {
    if (seq !== querySeq) return
    folderQueryState.error = errorText(error)
    folderQueryState.loadingMore = false
  }
}
