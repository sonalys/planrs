import { ApiError } from '@/lib/api/client'
import {
  cacheJson,
  isNetworkError,
  readJson,
  readJsonArray,
} from '@/lib/api/offline'
import { DocumentSocket } from '@/lib/api/socket'
import {
  errorText,
  initWasm,
  parseSnapshot,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { readIndex, seedIndex } from '@/lib/collab/indexDocument'
import { INDEX_CONTENT_TYPE } from '@/lib/models/documentShapes'
import {
  findFolderById,
  findNodeByBlockId,
  firstFolderWithFilter,
  firstPageInTree,
  type ResolvedFolder,
  resolveFolderTree,
} from '@/lib/models/workspace/folders'
import { parseCollectionFilterGroup } from '@/lib/models/workspace/collectionRules'
import {
  type DocumentId,
  isDocumentId,
  newDocumentId,
  tryDocumentId,
} from '@/lib/models/ids'
import {
  type IndexNode,
  type IndexTree,
  renameResolvedFolders,
  treeStructureKey,
} from '@/lib/models/workspace/indexTree'
import type { DocumentSummary, Snapshot } from '@/lib/models/types'
import { cacheRoute } from '@/lib/navigation/router'
import { authState } from '@/lib/app/core/auth.svelte'
import {
  connectionState,
  flushWorkspaceQueues,
  workspace,
} from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  fetchAllPages,
  PAGE_CONTENT_TYPE,
  syncDocuments,
} from '@/lib/app/core/documents.svelte'
import { showNotice } from '@/lib/app/core/notices.svelte'
import { closeSelectedPage } from '@/lib/app/page/pageDocument.svelte'
import {
  applyRoute,
  currentRouteHash,
  routingState,
  runRouteTransition,
  selectPage,
} from '@/lib/app/core/routing.svelte'
import {
  confirmAccountAfterReconnect,
  replayAllowed,
} from '@/lib/app/core/session.svelte'
import { removeRecurringScheduleForDocuments } from './notifications.svelte'
import { settingsState } from './settings.svelte'
import { sidebarSelectionState } from './sidebarSelection.svelte'
import { loadTrash } from './trash.svelte'

function emptyIndexTree(): IndexTree {
  return { nodes: [], pageOrder: [] }
}

function cachedNodesUsable(value: unknown): value is IndexNode[] {
  return (
    Array.isArray(value) &&
    value.every((node: unknown) => {
      if (!node || typeof node !== 'object') return false
      const { id, name, filter, children, kind, collectionFilter } =
        node as Record<string, unknown>
      if (
        typeof id !== 'string' ||
        id === '' ||
        typeof name !== 'string' ||
        name.trim() === '' ||
        !filter ||
        typeof filter !== 'object' ||
        Array.isArray(filter)
      ) {
        return false
      }
      if (kind !== undefined && kind !== 'folder' && kind !== 'collection') {
        return false
      }
      if (kind === 'collection') {
        return parseCollectionFilterGroup(collectionFilter) !== null
      }
      return children === undefined || cachedNodesUsable(children)
    })
  )
}

function normalizeCachedNodes(nodes: IndexNode[]): IndexNode[] {
  return nodes.map((node) => {
    if (node.kind === 'collection') {
      const parsed = parseCollectionFilterGroup(node.collectionFilter)
      return {
        id: node.id,
        name: node.name,
        kind: 'collection' as const,
        filter: {},
        collectionFilter: parsed ?? { match: 'all', rules: [] },
      }
    }
    return {
      id: node.id,
      name: node.name,
      filter: node.filter,
      ...(node.children
        ? { children: normalizeCachedNodes(node.children) }
        : {}),
    }
  })
}

function cachedIndexTree(): IndexTree | null {
  const cached = readJson<Partial<IndexTree> | null>('indexTree', null)
  if (!cached || !cachedNodesUsable(cached.nodes)) return null
  const pageOrder = Array.isArray(cached.pageOrder)
    ? cached.pageOrder.filter(isDocumentId)
    : []
  return { nodes: normalizeCachedNodes(cached.nodes), pageOrder }
}

class WorkspaceIndexState {
  indexId = $state<DocumentId | null>(
    tryDocumentId(readJson<string | null>('indexId', null)),
  )
  indexTitle = $state('planrs')
  indexError = $state('')
  indexReady = $state(false)
  indexMissing = $state(false)
  indexTree = $state<IndexTree>(cachedIndexTree() ?? emptyIndexTree())
  indexSocket: DocumentSocket | null = null
  indexSnapshot: Snapshot | null = null
  indexResolveTimer: ReturnType<typeof setTimeout> | null = null
  pageTree = $state<ResolvedFolder[]>([])
  pageFolderMap = $state<Record<DocumentId, string>>({})
  treeResolving = $state(false)
  treeError = $state('')
  resolvedPageIds = $state<DocumentId[]>([])
  workspaceTitle = $derived(this.indexTitle || 'planrs')
}

export const workspaceIndexState = new WorkspaceIndexState()

let indexDocument = $state.raw<WasmCrdtDocument | null>(null)

let lastIndexStructure = ''

let orphanRunning = $state(false)

let treeResolveToken = 0

export class WorkspaceIndexMissingError extends Error {
  constructor() {
    super('The workspace has no page index yet.')
    this.name = 'WorkspaceIndexMissingError'
  }
}

function isForbidden(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.acknowledged &&
    (error.status === 403 || error.message === 'Forbidden')
  )
}

export async function ensureIndexDocument(): Promise<{
  id: string
  created: boolean
  pageCount: number
}> {
  try {
    const info = await ensureIndexDocumentOnline()
    cacheJson('indexId', info.id)
    return info
  } catch (error) {
    if (!isNetworkError(error)) throw error
    const cached = readJson<string | null>('indexId', null)
    if (!cached) {
      throw new Error('The workspace has not been cached for offline use yet.')
    }
    return {
      id: cached,
      created: false,
      pageCount: readJsonArray<DocumentSummary>('documents').length,
    }
  }
}

async function ensureIndexDocumentOnline(): Promise<{
  id: string
  created: boolean
  pageCount: number
}> {
  const existing = await fetchAllPages({
    content_type: INDEX_CONTENT_TYPE,
  })
  if (existing.length > 0) {
    const primary = existing[0]
    documentsState.pageTitles = {
      ...documentsState.pageTitles,
      [primary.id]: 'planrs',
    }
    return { id: primary.id, created: false, pageCount: 0 }
  }

  const cachedIndex = readJson<string | null>('indexId', null)
  if (cachedIndex && !connectionState.networkOnline) {
    documentsState.pageTitles = {
      ...documentsState.pageTitles,
      [cachedIndex]: readJson<string>('indexTitle', 'planrs'),
    }
    return {
      id: cachedIndex,
      created: false,
      pageCount: readJsonArray<DocumentSummary>('documents').length,
    }
  }

  const pages = await fetchAllPages({ content_type: PAGE_CONTENT_TYPE })
  const id = newDocumentId()
  try {
    await workspace.applyDocumentBatch([
      {
        id,
        properties: { content_type: INDEX_CONTENT_TYPE },
        update: await seededIndexState(),
      },
    ])
  } catch (error) {
    const retry = await fetchAllPages({ content_type: INDEX_CONTENT_TYPE })
    if (retry.length === 0) {
      if (isForbidden(error)) throw new WorkspaceIndexMissingError()
      throw error
    }
    const primary = retry[0]
    documentsState.pageTitles = {
      ...documentsState.pageTitles,
      [primary.id]: 'planrs',
    }
    return { id: primary.id, created: false, pageCount: 0 }
  }

  documentsState.pageTitles = {
    ...documentsState.pageTitles,
    [id]: 'planrs',
  }
  return { id, created: true, pageCount: pages.length }
}

async function seededIndexState(): Promise<Uint8Array> {
  await initWasm()
  const document = new WasmCrdtDocument()
  try {
    seedIndex(document)
    return document.encodeState()
  } finally {
    document.free()
  }
}

function disposeIndexDocument(): void {
  const previous = indexDocument
  indexDocument = null
  if (previous && typeof previous.free === 'function') previous.free()
}

export async function connectIndex(id: DocumentId): Promise<void> {
  if (workspaceIndexState.indexResolveTimer) {
    clearTimeout(workspaceIndexState.indexResolveTimer)
    workspaceIndexState.indexResolveTimer = null
  }
  workspaceIndexState.indexSocket?.close()
  workspaceIndexState.indexSocket = null
  disposeIndexDocument()
  workspaceIndexState.indexSnapshot = null
  workspaceIndexState.indexReady = false
  workspaceIndexState.indexError = ''
  workspaceIndexState.indexId = id

  const metadataSocket = new DocumentSocket(
    id,
    { kind: 'stream' },
    {
      canWrite: () => authState.isAdmin,
      onStatus(status, detail) {
        if (status === 'error' && detail)
          workspaceIndexState.indexError = detail
        if (status === 'open') {
          connectionState.networkOnline = true
          void (
            replayAllowed()
              ? Promise.resolve(true)
              : confirmAccountAfterReconnect()
          ).then((confirmed) => {
            if (confirmed) void flushWorkspaceQueues()
          })
        }
      },
      onError(message) {
        workspaceIndexState.indexError = message
      },
      onUpdate(update) {
        if (
          workspaceIndexState.indexSocket !== metadataSocket ||
          !indexDocument
        )
          return
        try {
          indexDocument.applyUpdate(update)
          if (refreshIndexSnapshot()) scheduleResolveTree(true)
        } catch (error) {
          workspaceIndexState.indexError = errorText(error)
        }
      },
      onReset(state) {
        if (
          workspaceIndexState.indexSocket !== metadataSocket ||
          !indexDocument
        )
          return
        const document = new WasmCrdtDocument()
        try {
          document.loadSnapshot(state)
        } catch (error) {
          if (typeof document.free === 'function') document.free()
          workspaceIndexState.indexError = errorText(error)
          return
        }
        disposeIndexDocument()
        indexDocument = document
        if (refreshIndexSnapshot()) scheduleResolveTree(true)
      },
    },
  )
  workspaceIndexState.indexSocket = metadataSocket
  metadataSocket.connect()

  try {
    const initial = await metadataSocket.waitForInitial(30_000)
    if (workspaceIndexState.indexSocket !== metadataSocket) return
    const document = new WasmCrdtDocument()
    try {
      document.loadSnapshot(initial)
    } catch (error) {
      if (typeof document.free === 'function') document.free()
      throw error
    }
    disposeIndexDocument()
    indexDocument = document
    refreshIndexSnapshot()
    await resolvePageTree(true)
  } catch (error) {
    if (workspaceIndexState.indexSocket !== metadataSocket) return
    const cachedTree = cachedIndexTree()
    if (cachedTree && cachedTree.nodes.length > 0) {
      workspaceIndexState.indexTitle = readJson<string>('indexTitle', 'planrs')
      workspaceIndexState.indexTree = cachedTree
      workspaceIndexState.indexReady = true
      workspaceIndexState.treeError = ''
      workspaceIndexState.indexError = ''
      await resolvePageTree(true)
      return
    }
    workspaceIndexState.indexError = errorText(error)
  }
}

function refreshIndexSnapshot(): boolean {
  if (!indexDocument) return false
  let tree: IndexTree
  try {
    workspaceIndexState.indexSnapshot = parseSnapshot(indexDocument)
    tree = readIndex(indexDocument)
  } catch (error) {
    workspaceIndexState.indexError = errorText(error)
    return false
  }
  const title = workspaceIndexState.indexSnapshot.properties.title
  workspaceIndexState.indexTitle =
    typeof title === 'string' && title.trim() !== '' ? title : 'planrs'
  if (tree.nodes.length === 0) {
    workspaceIndexState.indexReady = false
    workspaceIndexState.indexTree = emptyIndexTree()
    lastIndexStructure = ''
    workspaceIndexState.treeError = 'The page index has no folder.'
    return false
  }
  const structure = treeStructureKey(tree)
  const changed = structure !== lastIndexStructure
  lastIndexStructure = structure
  workspaceIndexState.indexTree = tree
  workspaceIndexState.treeError = ''
  workspaceIndexState.indexReady = true
  if (!changed && workspaceIndexState.pageTree.length > 0) {
    workspaceIndexState.pageTree = renameResolvedFolders(
      tree.nodes,
      workspaceIndexState.pageTree,
    )
  }
  return changed
}

function scheduleResolveTree(refetch = false): void {
  if (workspaceIndexState.indexResolveTimer)
    clearTimeout(workspaceIndexState.indexResolveTimer)
  workspaceIndexState.indexResolveTimer = setTimeout(() => {
    workspaceIndexState.indexResolveTimer = null
    void resolvePageTree(refetch)
  }, 120)
}

export async function cleanupOrphanedPages(
  resolved: Set<string>,
  all?: DocumentSummary[],
): Promise<void> {
  if (!authState.isAdmin) return
  if (!connectionState.networkOnline) return
  if (
    !workspaceIndexState.indexReady ||
    workspaceIndexState.indexTree.nodes.length === 0
  )
    return
  if (orphanRunning) return
  orphanRunning = true
  try {
    const pages =
      all ?? (await fetchAllPages({ content_type: PAGE_CONTENT_TYPE }))
    const orphans = pages.filter(
      (page) =>
        !resolved.has(page.id) && typeof page.properties.parent !== 'string',
    )
    if (orphans.length === 0) return
    const deleted: DocumentId[] = []
    for (const page of orphans) {
      try {
        await workspace.deleteDocument(page.id)
        deleted.push(page.id)
      } catch {
      }
    }
    if (deleted.length === 0) return
    removeRecurringScheduleForDocuments(deleted)
    const deletedSet = new Set(deleted)
    documentsState.documents = documentsState.documents.filter(
      (document) => !deletedSet.has(document.id),
    )
    sidebarSelectionState.selectedPageIds =
      sidebarSelectionState.selectedPageIds.filter((id) => !deletedSet.has(id))
    if (sidebarSelectionState.selectedPageIds.length === 0)
      sidebarSelectionState.selectionAnchorId = null
    if (routingState.selectedId && deletedSet.has(routingState.selectedId)) {
      closeSelectedPage()
    }
    showNotice(
      `Moved ${deleted.length} orphaned page${
        deleted.length === 1 ? '' : 's'
      } to trash.`,
    )
    void loadTrash()
  } catch (error) {
    workspaceIndexState.treeError = errorText(error)
  } finally {
    orphanRunning = false
  }
}

export async function resolvePageTree(refetch = false): Promise<void> {
  if (
    !workspaceIndexState.indexReady ||
    workspaceIndexState.indexTree.nodes.length === 0
  ) {
    workspaceIndexState.pageTree = []
    workspaceIndexState.pageFolderMap = {}
    workspaceIndexState.resolvedPageIds = []
    return
  }
  const token = ++treeResolveToken
  workspaceIndexState.treeResolving = true
  workspaceIndexState.treeError = ''
  try {
    const prevSelectedFolder = findFolderById(
      workspaceIndexState.pageTree,
      routingState.selectedFolderId,
    )
    const prevBlockId = prevSelectedFolder?.blockId ?? null
    const all = await syncDocuments(refetch)
    if (token !== treeResolveToken) return
    const {
      folders,
      folderMap,
      resolvedPageIds: resolved,
    } = resolveFolderTree(
      workspaceIndexState.indexTree.nodes,
      all,
      workspaceIndexState.indexTree.pageOrder,
    )
    workspaceIndexState.pageTree = folders
    workspaceIndexState.pageFolderMap = folderMap
    workspaceIndexState.resolvedPageIds = resolved
    if (token !== treeResolveToken) return
    const commitRouteHash = () => {
      const hash = currentRouteHash()
      if (location.hash !== hash) {
        window.history.replaceState(null, '', hash)
      }
      routingState.lastAppliedHash = hash
      if (!settingsState.settingsOpen) cacheRoute(hash)
    }
    const applyFallback = async () => {
      const keptFolder = prevBlockId
        ? findNodeByBlockId(folders, prevBlockId)
        : findFolderById(folders, routingState.selectedFolderId)
      if (keptFolder) {
        routingState.selectedFolderId = keptFolder.id
      } else if (!routingState.profileUserId) {
        routingState.selectedFolderId =
          firstFolderWithFilter(folders)?.id ?? null
        if (prevBlockId && !routingState.selectedId) {
          commitRouteHash()
        }
      }
      if (
        !routingState.selectedId &&
        !routingState.profileUserId &&
        !keptFolder &&
        !prevBlockId
      ) {
        const first = firstPageInTree(folders)
        if (first) {
          routingState.selectedFolderId =
            folderMap[first.id] ?? routingState.selectedFolderId
          await selectPage(first.id)
        }
      }
    }
    if (!routingState.initialRouteDone) {
      routingState.initialRouteDone = true
      const route = routingState.pendingRoute
      routingState.pendingRoute = null
      await runRouteTransition(async () => {
        if (!(await applyRoute(route))) {
          await applyFallback()
        }
        commitRouteHash()
      })
      return
    }
    await applyFallback()
  } catch (error) {
    if (token === treeResolveToken)
      workspaceIndexState.treeError = errorText(error)
  } finally {
    if (token === treeResolveToken) workspaceIndexState.treeResolving = false
  }
}

export function indexConnected(): boolean {
  return indexDocument !== null && workspaceIndexState.indexSocket !== null
}

export async function writeIndex(
  operation: (document: WasmCrdtDocument) => Uint8Array[],
): Promise<boolean> {
  const socket = workspaceIndexState.indexSocket
  if (!indexDocument || !socket) {
    workspaceIndexState.indexError = 'The page index is not connected'
    return false
  }
  try {
    const updates = operation(indexDocument)
    for (const update of updates) socket.sendUpdate(update)
    if (updates.length === 0) return false
    const changed = refreshIndexSnapshot()
    if (changed) await resolvePageTree()
    return true
  } catch (error) {
    workspaceIndexState.treeError = errorText(error)
    return false
  }
}
