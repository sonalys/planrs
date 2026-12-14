import { errorText } from '@/lib/api/wasm'
import type { DocumentSummary, UserViewPreference } from '@/lib/models/types'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import { workspace } from '@/lib/app/core/connection.svelte'

const PAGE_LIMIT = 100

class FolderQueryState {
  items = $state<DocumentSummary[]>([])
  nextCursor = $state<string | null>(null)
  loading = $state(false)
  loadingMore = $state(false)
  error = $state('')
  usingIndexedQuery = $state(false)
}

export const folderQueryState = new FolderQueryState()

let querySeq = 0
let activeController: AbortController | null = null
let lastQuerySignature = ''

export function resetFolderQuery(): void {
  querySeq += 1
  activeController?.abort()
  activeController = null
  lastQuerySignature = ''
  folderQueryState.items = []
  folderQueryState.nextCursor = null
  folderQueryState.loading = false
  folderQueryState.loadingMore = false
  folderQueryState.error = ''
  folderQueryState.usingIndexedQuery = false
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
): boolean {
  if (!folder) return false
  if (isCollectionNode(folder)) return true
  if (Object.keys(folder.filter).length === 0) return false
  return pref.sort_by !== 'manual' || pref.group_by !== 'none'
}

export async function runFolderQuery(
  folder: ResolvedFolder | null,
  pref: UserViewPreference,
): Promise<void> {
  const seq = ++querySeq
  activeController?.abort()
  activeController = null

  if (!folder) {
    lastQuerySignature = ''
    folderQueryState.items = []
    folderQueryState.nextCursor = null
    folderQueryState.loading = false
    folderQueryState.loadingMore = false
    folderQueryState.error = ''
    folderQueryState.usingIndexedQuery = false
    return
  }

  const isCollection = isCollectionNode(folder)
  if (!needsIndexedQuery(folder, pref)) {
    lastQuerySignature = ''
    folderQueryState.items = folder.pages
    folderQueryState.nextCursor = null
    folderQueryState.loading = false
    folderQueryState.loadingMore = false
    folderQueryState.error = ''
    folderQueryState.usingIndexedQuery = false
    return
  }

  if (isCollection && (folder.collectionFilter?.rules.length ?? 0) === 0) {
    lastQuerySignature = ''
    folderQueryState.items = []
    folderQueryState.nextCursor = null
    folderQueryState.loading = false
    folderQueryState.loadingMore = false
    folderQueryState.error = ''
    folderQueryState.usingIndexedQuery = true
    return
  }

  const signature = JSON.stringify([
    folder.blockId,
    isCollection
      ? (folder.collectionFilter ?? null)
      : (folder.filter.folder ?? null),
    pref.sort_by,
    pref.sort_dir,
    pref.group_by,
  ])
  if (signature !== lastQuerySignature) {
    folderQueryState.items = []
    folderQueryState.nextCursor = null
    lastQuerySignature = signature
  }

  const controller = new AbortController()
  activeController = controller
  folderQueryState.loading = true
  folderQueryState.loadingMore = false
  folderQueryState.error = ''
  folderQueryState.usingIndexedQuery = true

  try {
    const page = await workspace.queryDocuments({
      folder: isCollection ? null : (folder.filter.folder ?? null),
      filter: isCollection ? (folder.collectionFilter ?? null) : null,
      sortBy: pref.sort_by,
      sortDir: pref.sort_dir,
      groupBy: pref.group_by,
      limit: PAGE_LIMIT,
      signal: controller.signal,
    })
    if (seq !== querySeq) return
    folderQueryState.items = page.items
    folderQueryState.nextCursor = page.next_cursor
    folderQueryState.loading = false
  } catch (error) {
    if (seq !== querySeq || controller.signal.aborted) return
    folderQueryState.items = []
    folderQueryState.nextCursor = null
    folderQueryState.error = errorText(error)
    folderQueryState.loading = false
  }
}

export async function loadMoreFolderQuery(
  folder: ResolvedFolder | null,
  pref: UserViewPreference,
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
  folderQueryState.loadingMore = true
  folderQueryState.error = ''
  try {
    const page = await workspace.queryDocuments({
      folder: isCollection ? null : (folder.filter.folder ?? null),
      filter: isCollection ? (folder.collectionFilter ?? null) : null,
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
