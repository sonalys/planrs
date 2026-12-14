import {
  buildSidebarRows,
  filterFoldersForSearch,
  findFolderById,
  findWorkspaceRootFolder,
  SIDEBAR_ENTRY_LIMIT,
  type ResolvedFolder,
  type SidebarRow,
} from '@/lib/models/workspace/folders'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import type { DocumentId } from '@/lib/models/ids'
import { fuzzyScore } from '@/lib/navigation/search'
import {
  folderMenuAvailable,
  pageMenuAvailable,
} from '@/lib/models/workspace/sidebarMenus'
import {
  canCreateFolderKey,
  canReadReference,
  canWriteReference,
} from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { openContextMenu } from '@/lib/app/core/dialogs.svelte'
import { pageTitle } from '@/lib/app/core/documents.svelte'
import { layoutState } from '@/lib/app/core/layout.svelte'
import { requestFolderSearchFocus } from './folderQuery.svelte'
import { pageCreateState } from './pageCreate.svelte'
import { closeSelectedPage } from '@/lib/app/page/pageDocument.svelte'
import {
  openDocumentReference,
  pushRoute,
  routingState,
  selectPage,
} from '@/lib/app/core/routing.svelte'
import { workspaceIndexState } from './workspaceIndex.svelte'
import { folderViewSort } from './viewPreferences.svelte'
import { workspaceSortState } from './workspaceSort.svelte'
import { workspaceTreeState } from './workspaceTree.svelte'

const collapsedFolderIdSet = $derived(
  new Set(workspaceTreeState.sidebarCollapsedFolders),
)

class SidebarSelectionState {
  selectedPageIds = $state<DocumentId[]>([])
  selectionAnchorId = $state<DocumentId | null>(null)
  selectedFolderIds = $state<string[]>([])
  folderSelectionAnchorId = $state<string | null>(null)
  documentSearchQuery = $state('')
  searchActive = $derived(this.documentSearchQuery.trim() !== '')
  workspaceRootFolder = $derived(
    findWorkspaceRootFolder(workspaceIndexState.pageTree),
  )
  sidebarRenderRows = $derived(
    buildSidebarRows(
      this.searchActive
        ? filterFoldersForSearch(
            workspaceIndexState.pageTree,
            searchPageMatches,
          )
        : workspaceIndexState.pageTree,
      workspaceTreeState.creatingFolderParentId,
      !this.searchActive,
      this.searchActive ? undefined : collapsedFolderIdSet,
      true,
      workspaceTreeState.creatingCollectionParentId,
      {
        sortBy: workspaceSortState.current.sortBy,
        sortDir: workspaceSortState.current.sortDir,
        titleOf: pageTitle,
        viewSortOf: folderViewSort,
      },
      SIDEBAR_ENTRY_LIMIT,
      true,
    ),
  )
  sidebarRows = $derived(this.sidebarRenderRows.filter((row) => !row.hidden))
}

export const sidebarSelectionState = new SidebarSelectionState()

let searchPageMatches = $derived.by(() => {
  const query = sidebarSelectionState.documentSearchQuery.trim()
  const matched = new Set<string>()
  if (query === '') return matched
  const visit = (folders: ResolvedFolder[]) => {
    for (const folder of folders) {
      const folderKey =
        typeof folder.filter.folder === 'string' ? folder.filter.folder : ''
      const folderMatches =
        fuzzyScore(folder.name, query) !== null ||
        fuzzyScore(folderKey, query) !== null
      for (const page of folder.pages) {
        if (!canReadReference(page.id)) continue
        if (folderMatches || fuzzyScore(pageTitle(page.id), query) !== null) {
          matched.add(page.id)
        }
      }
      visit(folder.children)
    }
  }
  visit(workspaceIndexState.pageTree)
  return matched
})

export function clearDocumentSearch(): void {
  sidebarSelectionState.documentSearchQuery = ''
}

export function clearSelection(): void {
  sidebarSelectionState.selectedPageIds = []
  sidebarSelectionState.selectionAnchorId = null
  sidebarSelectionState.selectedFolderIds = []
  sidebarSelectionState.folderSelectionAnchorId = null
}

export function selectionCountLabel(): string {
  const parts: string[] = []
  if (sidebarSelectionState.selectedPageIds.length > 0) {
    parts.push(
      `${sidebarSelectionState.selectedPageIds.length} page${
        sidebarSelectionState.selectedPageIds.length === 1 ? '' : 's'
      }`,
    )
  }
  if (sidebarSelectionState.selectedFolderIds.length > 0) {
    parts.push(
      `${sidebarSelectionState.selectedFolderIds.length} folder${
        sidebarSelectionState.selectedFolderIds.length === 1 ? '' : 's'
      }`,
    )
  }
  return parts.join(', ')
}

function isOwnedPageRow(
  row: SidebarRow,
): row is Extract<SidebarRow, { kind: 'page' }> {
  return row.kind === 'page' && !row.fromCollection
}

function pageOrder(): DocumentId[] {
  return sidebarSelectionState.sidebarRows
    .filter(isOwnedPageRow)
    .map((row) => row.page.id)
}

export function folderOrder(): string[] {
  return sidebarSelectionState.sidebarRows
    .filter((row) => row.kind === 'folder')
    .map((row) => row.folder.id)
}

function toggleFolderSelection(id: string): void {
  sidebarSelectionState.selectedFolderIds =
    sidebarSelectionState.selectedFolderIds.includes(id)
      ? sidebarSelectionState.selectedFolderIds.filter(
          (folderId) => folderId !== id,
        )
      : [...sidebarSelectionState.selectedFolderIds, id]
  sidebarSelectionState.folderSelectionAnchorId = id
}

function togglePageSelection(id: DocumentId): void {
  sidebarSelectionState.selectedPageIds =
    sidebarSelectionState.selectedPageIds.includes(id)
      ? sidebarSelectionState.selectedPageIds.filter((pageId) => pageId !== id)
      : [...sidebarSelectionState.selectedPageIds, id]
  sidebarSelectionState.selectionAnchorId = id
}

function selectPageRange(targetId: DocumentId): void {
  const order = pageOrder()
  const anchor = sidebarSelectionState.selectionAnchorId ?? targetId
  const start = order.indexOf(anchor)
  const end = order.indexOf(targetId)
  if (start < 0 || end < 0) {
    sidebarSelectionState.selectedPageIds = [targetId]
    sidebarSelectionState.selectionAnchorId = targetId
    return
  }
  const [from, to] = start <= end ? [start, end] : [end, start]
  sidebarSelectionState.selectedPageIds = order.slice(from, to + 1)
}

function selectFolderRange(targetId: string): void {
  const order = folderOrder()
  const anchor = sidebarSelectionState.folderSelectionAnchorId ?? targetId
  const start = order.indexOf(anchor)
  const end = order.indexOf(targetId)
  if (start < 0 || end < 0) {
    sidebarSelectionState.selectedFolderIds = [targetId]
    sidebarSelectionState.folderSelectionAnchorId = targetId
    return
  }
  const [from, to] = start <= end ? [start, end] : [end, start]
  sidebarSelectionState.selectedFolderIds = order.slice(from, to + 1)
}

export function selectAllItems(): void {
  const rows = sidebarSelectionState.sidebarRows
  sidebarSelectionState.selectedPageIds = rows
    .filter(isOwnedPageRow)
    .map((row) => row.page.id)
  sidebarSelectionState.selectedFolderIds = rows
    .filter((row) => row.kind === 'folder')
    .map((row) => row.folder.id)
  sidebarSelectionState.selectionAnchorId =
    rows.find(isOwnedPageRow)?.page.id ?? null
  sidebarSelectionState.folderSelectionAnchorId =
    rows.find((row) => row.kind === 'folder')?.folder.id ?? null
}

export function handleSidebarKeydown(event: KeyboardEvent): void {
  if (!(event.metaKey || event.ctrlKey)) return
  if (event.key.toLowerCase() !== 'a') return
  const target = event.target as HTMLElement | null
  if (!target?.closest('.page-list')) return
  if (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.isContentEditable
  ) {
    return
  }
  event.preventDefault()
  selectAllItems()
}

export function handlePageClick(
  event: MouseEvent,
  pageId: DocumentId,
  folderId: string,
  fromCollection = false,
): void {
  if (fromCollection) {
    clearSelection()
    layoutState.mobileSidebarOpen = false
    void openDocumentReference(pageId)
    return
  }
  if (event.metaKey || event.ctrlKey) {
    event.preventDefault()
    togglePageSelection(pageId)
    return
  }
  if (event.shiftKey) {
    event.preventDefault()
    selectPageRange(pageId)
    return
  }
  clearSelection()
  sidebarSelectionState.selectionAnchorId = pageId
  routingState.selectedFolderId = folderId
  pushRoute(pageId, folderId)
  layoutState.mobileSidebarOpen = false
  void selectPage(pageId)
}

export function openFolder(folder: ResolvedFolder): void {
  if (routingState.selectedId) closeSelectedPage()
  clearSelection()
  routingState.selectedFolderId = folder.id
  sidebarSelectionState.folderSelectionAnchorId = folder.id
  pushRoute(null, folder.id)
  layoutState.mobileSidebarOpen = false
}

export function openFolderShowMore(folder: ResolvedFolder): void {
  const initialQuery = sidebarSelectionState.documentSearchQuery.trim()
  requestFolderSearchFocus(folder.blockId, initialQuery)
  openFolder(folder)
}

export function openBreadcrumbPage(pageId: DocumentId): void {
  void openDocumentReference(pageId)
}

export function handleFolderClick(
  event: MouseEvent | KeyboardEvent,
  folder: ResolvedFolder,
): void {
  if (folder.id !== sidebarSelectionState.workspaceRootFolder?.id) {
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault()
      toggleFolderSelection(folder.id)
      return
    }
    if (event.shiftKey) {
      event.preventDefault()
      selectFolderRange(folder.id)
      return
    }
  }
  openFolder(folder)
}

export function openFolderContextMenu(
  event: MouseEvent,
  folderId: string,
): void {
  if (
    sidebarSelectionState.selectedFolderIds.length > 1 &&
    sidebarSelectionState.selectedFolderIds.includes(folderId)
  ) {
    openContextMenu(event, {
      kind: 'folders',
      folderIds: [...sidebarSelectionState.selectedFolderIds],
    })
    return
  }
  if (!sidebarSelectionState.selectedFolderIds.includes(folderId))
    clearSelection()
  openContextMenu(event, { kind: 'folder', folderId })
}

export function pageMenuVisible(pageId: DocumentId, folderId: string): boolean {
  const folder = findFolderById(workspaceIndexState.pageTree, folderId)
  return pageMenuAvailable({
    writable: authState.isAdmin || canWriteReference(pageId),
    canCreatePage:
      !!folder &&
      !isCollectionNode(folder) &&
      canCreateFolderKey(folder.filter.folder) &&
      !pageCreateState.creatingPage,
    canFavorite: Boolean(authState.session),
  })
}

export function folderMenuVisible(folder: ResolvedFolder): boolean {
  return folderMenuAvailable({
    admin: authState.isAdmin,
    canCreatePage:
      !isCollectionNode(folder) &&
      canCreateFolderKey(folder.filter.folder) &&
      !pageCreateState.creatingPage,
    canFavorite: Boolean(authState.session),
  })
}

export function openPageContextMenu(
  event: MouseEvent,
  pageId: DocumentId,
  folderId: string,
): void {
  if (
    sidebarSelectionState.selectedPageIds.length > 1 &&
    sidebarSelectionState.selectedPageIds.includes(pageId)
  ) {
    openContextMenu(event, {
      kind: 'pages',
      pageIds: [...sidebarSelectionState.selectedPageIds],
    })
    return
  }
  if (!sidebarSelectionState.selectedPageIds.includes(pageId)) clearSelection()
  openContextMenu(event, { kind: 'page', pageId, folderId })
}
