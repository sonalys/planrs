import { ApiError } from '@/lib/api/client'
import { withPageSocket } from '@/lib/api/documentSockets'
import {
  cacheJson,
  isNetworkError,
  readJson,
  readJsonArray,
} from '@/lib/api/offline'
import { DocumentSocket } from '@/lib/api/socket'
import { errorText, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  findFolderById,
  firstFolderWithFilter,
  firstPageInTree,
  type ResolvedFolder,
  resolveFolderTree,
} from '@/lib/models/folders'
import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import {
  DEFAULT_INDEX_TREE_TEXT,
  type IndexTree,
  parseIndexTree,
  renameResolvedFolders,
  treeStructureKey,
} from '@/lib/models/indexTree'
import type { DocumentSummary, SectionType, Snapshot } from '@/lib/models/types'
import { cacheRoute } from '@/lib/navigation/router'
import { sameValue } from '@/lib/utils/equality'
import { authState } from './auth.svelte'
import { connectionState, workspace } from './connection.svelte'
import {
  documentsState,
  fetchAllPages,
  PAGE_CONTENT_TYPE,
  syncDocuments,
} from './documents.svelte'
import { showNotice } from './notices.svelte'
import { writeTemplateSection } from './pageCreate.svelte'
import { closeSelectedPage } from './pageDocument.svelte'
import { flushQueuedProperties } from './pageProperties.svelte'
import {
  applyRoute,
  currentRouteHash,
  routingState,
  selectPage,
} from './routing.svelte'
import { confirmAccountAfterReconnect, replayAllowed } from './session.svelte'
import { settingsState } from './settings.svelte'
import { sidebarSelectionState } from './sidebarSelection.svelte'
import { loadTrash } from './trash.svelte'

const INDEX_CONTENT_TYPE = 'workspace-index'

const INDEX_TEMPLATE_SECTIONS: Record<string, SectionType> = {
  title: 'string',
  tree: 'string',
  scratch: 'string',
}

class WorkspaceIndexState {
  indexId = $state<DocumentId | null>(
    tryDocumentId(readJson<string | null>('indexId', null)),
  )
  indexTitle = $state('planrs')
  indexError = $state('')
  indexReady = $state(false)
  /** FR-SEED-012: no index exists and this session may not create one. */
  indexMissing = $state(false)
  indexTree = $state<IndexTree>(readJson<IndexTree>('indexTree', { nodes: [] }))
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

/**
 * FR-SEED-012: the workspace has no index yet and the server refused to let
 * this session create it, so a member sees an empty workspace instead of an
 * error.
 */
export class WorkspaceIndexMissingError extends Error {
  constructor() {
    super('The workspace has no page index yet.')
    this.name = 'WorkspaceIndexMissingError'
  }
}

function isForbidden(error: unknown): boolean {
  return (
    error instanceof ApiError &&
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

  // The local core seeds from cached page metadata, not the index document,
  // so an offline list never returns the index. Reuse the cached id instead
  // of trying to create a new index without a connection.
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
  let index: DocumentSummary
  try {
    index = await workspace.createDocument({ content_type: INDEX_CONTENT_TYPE })
  } catch (error) {
    // A concurrent tab may have created the single workspace index first.
    const retry = await fetchAllPages({ content_type: INDEX_CONTENT_TYPE })
    if (retry.length === 0) {
      // The server decides who may create the index; a refusal means the
      // workspace is not set up yet, not that loading failed.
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

  await withPageSocket(
    index.id,
    (document, pageSocket) => {
      const shapeUpdate = document.defineShape(
        'workspace-index',
        JSON.stringify(INDEX_TEMPLATE_SECTIONS),
      )
      if (shapeUpdate.length > 0) pageSocket.sendUpdate(shapeUpdate)
      writeTemplateSection(document, pageSocket, 'title', 'planrs')
      writeTemplateSection(
        document,
        pageSocket,
        'tree',
        DEFAULT_INDEX_TREE_TEXT,
      )
      writeTemplateSection(document, pageSocket, 'scratch', '')
    },
    'tree',
  )
  documentsState.pageTitles = {
    ...documentsState.pageTitles,
    [index.id]: 'planrs',
  }
  return { id: index.id, created: true, pageCount: pages.length }
}

export async function connectIndex(id: DocumentId): Promise<void> {
  if (workspaceIndexState.indexResolveTimer) {
    clearTimeout(workspaceIndexState.indexResolveTimer)
    workspaceIndexState.indexResolveTimer = null
  }
  workspaceIndexState.indexSocket?.close()
  workspaceIndexState.indexSocket = null
  indexDocument = null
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
          // FR-SESSION-020: a transport back before anything confirmed the
          // account (an offline boot or sign-in) asks the server first.
          void (
            replayAllowed()
              ? Promise.resolve(true)
              : confirmAccountAfterReconnect()
          ).then((confirmed) => {
            if (confirmed) void flushQueuedProperties()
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
          if (refreshIndexSnapshot()) scheduleResolveTree()
        } catch (error) {
          workspaceIndexState.indexError = errorText(error)
        }
      },
      // FR-SYNC-037: a rollback replaces the index instead of merging.
      onReset(state) {
        if (
          workspaceIndexState.indexSocket !== metadataSocket ||
          !indexDocument
        )
          return
        try {
          const document = new WasmCrdtDocument()
          document.loadSnapshot(state)
          indexDocument = document
          if (refreshIndexSnapshot()) scheduleResolveTree()
        } catch (error) {
          workspaceIndexState.indexError = errorText(error)
        }
      },
    },
  )
  workspaceIndexState.indexSocket = metadataSocket
  metadataSocket.connect()

  try {
    const initial = await metadataSocket.waitForInitial(30_000)
    if (workspaceIndexState.indexSocket !== metadataSocket) return
    const document = new WasmCrdtDocument()
    document.loadSnapshot(initial)
    indexDocument = document
    refreshIndexSnapshot()
    await resolvePageTree(true)
  } catch (error) {
    if (workspaceIndexState.indexSocket !== metadataSocket) return
    const cachedTree = readJson<IndexTree | null>('indexTree', null)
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
  try {
    workspaceIndexState.indexSnapshot = parseSnapshot(indexDocument)
  } catch (error) {
    workspaceIndexState.indexError = errorText(error)
    return false
  }
  workspaceIndexState.indexTitle =
    typeof workspaceIndexState.indexSnapshot.sections.title === 'string' &&
    workspaceIndexState.indexSnapshot.sections.title.trim() !== ''
      ? workspaceIndexState.indexSnapshot.sections.title
      : 'planrs'
  const raw =
    typeof workspaceIndexState.indexSnapshot.sections.tree === 'string'
      ? workspaceIndexState.indexSnapshot.sections.tree
      : ''
  if (raw.trim() === '') {
    workspaceIndexState.indexReady = false
    workspaceIndexState.indexTree = { nodes: [] }
    lastIndexStructure = ''
    workspaceIndexState.treeError = 'The page index has no tree.'
    return false
  }
  try {
    const tree = parseIndexTree(raw)
    const structure = treeStructureKey(tree.nodes)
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
  } catch (error) {
    workspaceIndexState.indexReady = false
    workspaceIndexState.indexTree = { nodes: [] }
    lastIndexStructure = ''
    workspaceIndexState.treeError = errorText(error)
    return false
  }
}

function scheduleResolveTree(): void {
  if (workspaceIndexState.indexResolveTimer)
    clearTimeout(workspaceIndexState.indexResolveTimer)
  workspaceIndexState.indexResolveTimer = setTimeout(() => {
    workspaceIndexState.indexResolveTimer = null
    void resolvePageTree()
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
        // The page stays an orphan; the next cleanup tries it again.
      }
    }
    if (deleted.length === 0) return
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
    const all = await syncDocuments(refetch)
    if (token !== treeResolveToken) return
    const {
      folders,
      folderMap,
      resolvedPageIds: resolved,
    } = resolveFolderTree(workspaceIndexState.indexTree.nodes, all)
    workspaceIndexState.pageTree = folders
    workspaceIndexState.pageFolderMap = folderMap
    workspaceIndexState.resolvedPageIds = resolved
    if (token !== treeResolveToken) return
    if (!routingState.initialRouteDone) {
      routingState.initialRouteDone = true
      const route = routingState.pendingRoute
      routingState.pendingRoute = null
      if (await applyRoute(route)) {
        const hash = currentRouteHash()
        if (location.hash !== hash) {
          window.history.replaceState(null, '', hash)
        }
        routingState.lastAppliedHash = hash
        if (!settingsState.settingsOpen) cacheRoute(hash)
        return
      }
    }
    if (
      !routingState.profileUserId &&
      !findFolderById(folders, routingState.selectedFolderId)
    ) {
      routingState.selectedFolderId = firstFolderWithFilter(folders)?.id ?? null
    }
    if (!routingState.selectedId && !routingState.profileUserId) {
      const first = firstPageInTree(folders)
      if (first) {
        routingState.selectedFolderId =
          folderMap[first.id] ?? routingState.selectedFolderId
        await selectPage(first.id)
      }
    }
  } catch (error) {
    if (token === treeResolveToken)
      workspaceIndexState.treeError = errorText(error)
  } finally {
    if (token === treeResolveToken) workspaceIndexState.treeResolving = false
  }
}

export async function saveTree(tree: IndexTree): Promise<boolean> {
  if (!indexDocument || !workspaceIndexState.indexSocket) {
    workspaceIndexState.indexError = 'The page index is not connected'
    return false
  }
  try {
    const text = JSON.stringify(tree, null, 2)
    const validated = parseIndexTree(text)
    if (sameValue(validated, workspaceIndexState.indexTree)) return true
    const update = indexDocument.setSection(
      'tree',
      JSON.stringify(JSON.stringify(validated, null, 2)),
    )
    if (update.length > 0) workspaceIndexState.indexSocket.sendUpdate(update)
    const changed = refreshIndexSnapshot()
    if (changed) await resolvePageTree()
    return true
  } catch (error) {
    workspaceIndexState.treeError = errorText(error)
    return false
  }
}
