import { dropQueuedUpload } from '@/lib/api/blobQueue'
import { automationsShown } from '@/lib/app/automations/automations.svelte'
import {
  canvasObstacleRects,
  createCanvasBlockObject,
  mapObstacleRects,
  revealCanvasObjects,
} from '@/lib/app/canvas/canvas.svelte'
import type { MapRectConverter } from '@/lib/app/canvas/canvasBlocks'
import { canvasImageSize } from '@/lib/app/canvas/canvasMediaObjects'
import {
  accessState,
  canCreateFolderKey,
  canWriteLocally,
  canWriteReference,
} from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  documentsState,
  PAGE_CONTENT_TYPE,
  pageTitle,
} from '@/lib/app/core/documents.svelte'
import { setMobileSidebarOpen } from '@/lib/app/core/layout.svelte'
import { coreLifecycle } from '@/lib/app/core/lifecycle'
import {
  showError,
  showNotice,
  showWarning,
} from '@/lib/app/core/notices.svelte'
import { offlinePolicyFor } from '@/lib/app/core/offline.svelte'
import {
  openPageFocus,
  pushRoute,
  routingState,
  selectPage,
} from '@/lib/app/core/routing.svelte'
import { sessionState } from '@/lib/app/core/session.svelte'
import { exitArrangeMode } from '@/lib/app/page/arrange.svelte'
import { uploadFileEntries } from '@/lib/app/page/fileUpload.svelte'
import { uploadImageFiles } from '@/lib/app/page/imageUpload.svelte'
import {
  activePageCrdt,
  pageDocumentState,
} from '@/lib/app/page/pageDocument.svelte'
import {
  insertPageSectionsAt,
  isSectionContentEmpty,
  removeSection,
} from '@/lib/app/page/pageSectionMutations'
import { pageSectionsState } from '@/lib/app/page/pageSections.svelte'
import {
  type Point,
  shiftRectsAvoidingObstacles,
  tileRects,
} from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_DEFAULT_SIZE,
  type CanvasBlockValue,
} from '@/lib/models/canvas/canvasBlock'
import {
  type CanvasObjectId,
  type DocumentId,
  newSectionId,
} from '@/lib/models/ids'
import {
  DEFAULT_MAP_ZOOM,
  FIT_MAX_MAP_ZOOM,
  layoutMapTilePlacements,
  MAX_MAP_ZOOM,
  type MapCoordinates,
} from '@/lib/models/map/map'
import type { PageSectionEntry } from '@/lib/models/types'
import {
  findFolderById,
  flattenFolders,
  type ResolvedFolder,
} from '@/lib/models/workspace/folders'
import {
  buildFolderPathLabels,
  defaultNewPageTitle,
  type IncomingShareImagePlacement,
  type IncomingSharePlacementStage,
  type IncomingShareTargetMode,
  isShareImageItem,
  type ShareDestinationFolder,
  type ShareDestinationPage,
} from '@/lib/models/workspace/incomingShare'
import { isCollectionNode } from '@/lib/models/workspace/indexTree'
import {
  type AndroidIncomingShareBatch,
  type AndroidIncomingShareItem,
  type AndroidIncomingSharePreview,
  clearAndroidIncomingShare,
  getPendingAndroidIncomingShare,
  isAndroidNative,
  listenAndroidEvent,
  parseAndroidIncomingShare,
  readAndroidIncomingShareFile,
  readAndroidIncomingSharePreview,
} from '@/lib/utils/androidBridge'
import { extractExifGpsFromFile } from '@/lib/utils/exifGps'
import { isFavorited } from './favorites.svelte'
import { notificationsState } from './notifications.svelte'
import {
  initializeFolderPage,
  resolveDefaultWritableFolder,
} from './pageCreate.svelte'
import { settingsState } from './settings.svelte'
import { trashState } from './trash.svelte'
import { resolvePageTree, workspaceIndexState } from './workspaceIndex.svelte'
import { expandSidebarFolderPath } from './workspaceTree.svelte'

class IncomingShareState {
  pending = $state<AndroidIncomingShareBatch | null>(null)
  placementStage = $state<IncomingSharePlacementStage>('pick-destination')
  removedItemIds = $state<string[]>([])
  targetMode = $state<IncomingShareTargetMode>('existing-page')
  selectedPageId = $state<DocumentId | null>(null)
  selectedFolderId = $state<string | null>(null)
  imagePlacement = $state<IncomingShareImagePlacement>('image')
  newPageTitle = $state('')
  newPageTitleEdited = $state(false)
  query = $state('')
  placing = $state(false)
  progressText = $state('')
  error = $state<string | null>(null)
}

export const incomingShareState = new IncomingShareState()

let signInNoticeShareId: string | null = null

export function visibleIncomingShareItems(): AndroidIncomingShareItem[] {
  const batch = incomingShareState.pending
  if (!batch) return []
  if (incomingShareState.removedItemIds.length === 0) return batch.items
  const removed = new Set(incomingShareState.removedItemIds)
  return batch.items.filter((item) => !removed.has(item.id))
}

export function validIncomingShareItems(): AndroidIncomingShareItem[] {
  return visibleIncomingShareItems().filter((item) => !item.error)
}

export function isIncomingShareActive(): boolean {
  return (
    authState.session !== null &&
    !authState.booting &&
    !authState.setupRequired &&
    authState.invitationCode === null &&
    sessionState.otherAccount === null &&
    workspaceIndexState.indexReady &&
    incomingShareState.pending !== null &&
    incomingShareState.pending.items.length > 0
  )
}

export function isIncomingShareSlotPicking(): boolean {
  return (
    isIncomingShareActive() &&
    incomingShareState.placementStage === 'pick-slot' &&
    validIncomingShareItems().length > 0
  )
}

export function isIncomingShareSlotPickingOnPage(
  pageId: DocumentId | null = routingState.selectedId,
): boolean {
  if (!isIncomingShareSlotPicking()) return false
  if (!pageId || routingState.selectedId !== pageId) return false
  if (routingState.profileUserId !== null) return false
  if (
    settingsState.settingsOpen ||
    trashState.trashOpen ||
    notificationsState.pageOpen ||
    automationsShown()
  ) {
    return false
  }
  if (coreLifecycle.getViewingSnapshotId()) return false
  if (!pageDocumentState.initialLoaded || !pageSectionsState.isTemplatePage) {
    return false
  }
  return accessState.pageCanWrite
}

export function listShareDestinationPages(): ShareDestinationPage[] {
  const folderPaths = buildFolderPathLabels(workspaceIndexState.pageTree)
  const folderMap = workspaceIndexState.pageFolderMap
  const currentId = routingState.selectedId
  const offline = !connectionState.networkOnline
  const pages: ShareDestinationPage[] = []

  for (const doc of documentsState.sortedDocuments) {
    if (doc.deleted_at) continue
    if (doc.properties?.content_type !== PAGE_CONTENT_TYPE) continue
    if (
      typeof doc.properties?.parent === 'string' &&
      doc.properties.parent !== ''
    ) {
      continue
    }
    if (!canWriteReference(doc.id)) continue
    const folderId = folderMap[doc.id] ?? null
    const folderPath = folderId ? (folderPaths.get(folderId) ?? '') : ''
    const offlineExcluded = offline && offlinePolicyFor(doc.id) === 'excluded'
    pages.push({
      id: doc.id,
      title: pageTitle(doc.id),
      folderId,
      folderPath,
      isCurrent: doc.id === currentId,
      isFavorite: isFavorited('document', doc.id),
      updatedAt: doc.updated_at,
      ...(offlineExcluded ? { offlineExcluded: true } : {}),
    })
  }
  return pages
}

export function listShareDestinationFolders(): ShareDestinationFolder[] {
  const folderPaths = buildFolderPathLabels(workspaceIndexState.pageTree)
  const out: ShareDestinationFolder[] = []
  for (const folder of flattenFolders(workspaceIndexState.pageTree)) {
    if (isCollectionNode(folder)) continue
    const folderKey = folder.filter.folder
    if (typeof folderKey !== 'string' || folderKey === '') continue
    if (!canCreateFolderKey(folderKey)) continue
    out.push({
      id: folder.id,
      blockId: folder.blockId,
      name: folder.name,
      path: folderPaths.get(folder.id) ?? folder.name,
      depth: folder.depth,
      folderKey,
    })
  }
  return out
}

export function syncIncomingShareDefaults(): void {
  const batch = incomingShareState.pending
  if (!batch || batch.items.length === 0) return

  const pages = listShareDestinationPages()
  const folders = listShareDestinationFolders()
  const selectablePages = pages.filter((page) => !page.offlineExcluded)

  const selectedPageValid =
    incomingShareState.selectedPageId !== null &&
    selectablePages.some((page) => page.id === incomingShareState.selectedPageId)

  if (!selectedPageValid) {
    const current = selectablePages.find((page) => page.isCurrent)
    incomingShareState.selectedPageId =
      current?.id ?? selectablePages[0]?.id ?? null
  }

  const selectedFolderValid =
    incomingShareState.selectedFolderId !== null &&
    folders.some((folder) => folder.id === incomingShareState.selectedFolderId)

  if (!selectedFolderValid) {
    const defaultFolder = resolveDefaultWritableFolder()
    const matchingDefault = defaultFolder
      ? folders.find((folder) => folder.id === defaultFolder.id)
      : null
    incomingShareState.selectedFolderId =
      matchingDefault?.id ?? folders[0]?.id ?? null
  }

  if (
    incomingShareState.targetMode === 'existing-page' &&
    selectablePages.length === 0 &&
    folders.length > 0
  ) {
    incomingShareState.targetMode = 'new-page'
  }

  if (!incomingShareState.newPageTitleEdited) {
    incomingShareState.newPageTitle = defaultNewPageTitle(
      validIncomingShareItems(),
    )
  }
}

export function receiveIncomingShare(batch: AndroidIncomingShareBatch): void {
  if (incomingShareState.pending?.id === batch.id) return
  incomingShareState.pending = batch
  incomingShareState.placementStage = 'pick-destination'
  incomingShareState.removedItemIds = []
  incomingShareState.targetMode = 'existing-page'
  incomingShareState.selectedPageId = null
  incomingShareState.selectedFolderId = null
  incomingShareState.imagePlacement = 'image'
  incomingShareState.newPageTitleEdited = false
  incomingShareState.newPageTitle = defaultNewPageTitle(
    batch.items.filter((item) => !item.error),
  )
  incomingShareState.query = ''
  incomingShareState.placing = false
  incomingShareState.progressText = ''
  incomingShareState.error = null
  if (workspaceIndexState.indexReady && authState.session) {
    syncIncomingShareDefaults()
  }
}

export function consumeEmptyIncomingShareIfNeeded(): void {
  const batch = incomingShareState.pending
  if (!batch || batch.items.length > 0) return
  const message =
    batch.error?.trim() || 'Only images and files can be shared to planrs.'
  const id = batch.id
  incomingShareState.pending = null
  incomingShareState.placementStage = 'pick-destination'
  showWarning(message)
  void clearAndroidIncomingShare(id)
}

export function notifyIncomingShareRequiresSignIn(): void {
  const batch = incomingShareState.pending
  if (!batch || batch.items.length === 0) return
  if (signInNoticeShareId === batch.id) return
  signInNoticeShareId = batch.id
  showNotice('Sign in to choose where to place your shared files.')
}

export function removeIncomingShareItem(itemId: string): void {
  if (incomingShareState.placing) return
  if (incomingShareState.removedItemIds.includes(itemId)) return
  incomingShareState.removedItemIds = [
    ...incomingShareState.removedItemIds,
    itemId,
  ]
  if (visibleIncomingShareItems().length === 0) {
    dismissIncomingShare()
    return
  }
  incomingShareState.error = null
  if (!incomingShareState.newPageTitleEdited) {
    incomingShareState.newPageTitle = defaultNewPageTitle(
      validIncomingShareItems(),
    )
  }
}

export function setIncomingShareTargetMode(
  mode: IncomingShareTargetMode,
): void {
  if (incomingShareState.placing) return
  incomingShareState.targetMode = mode
  incomingShareState.query = ''
  incomingShareState.error = null
  syncIncomingShareDefaults()
}

export function setIncomingShareSelectedPage(id: DocumentId): void {
  if (incomingShareState.placing) return
  incomingShareState.selectedPageId = id
  incomingShareState.error = null
}

export function setIncomingShareSelectedFolder(id: string): void {
  if (incomingShareState.placing) return
  incomingShareState.selectedFolderId = id
  incomingShareState.error = null
}

export function setIncomingShareImagePlacement(
  placement: IncomingShareImagePlacement,
): void {
  if (incomingShareState.placing) return
  incomingShareState.imagePlacement = placement
}

export function setIncomingShareNewPageTitle(title: string): void {
  if (incomingShareState.placing) return
  incomingShareState.newPageTitle = title
  incomingShareState.newPageTitleEdited = true
  incomingShareState.error = null
}

export function setIncomingShareQuery(query: string): void {
  incomingShareState.query = query
}

export function clearIncomingShareError(): void {
  incomingShareState.error = null
}

export function returnToIncomingShareDestinationPicker(): void {
  if (incomingShareState.placing) return
  incomingShareState.placementStage = 'pick-destination'
  incomingShareState.error = null
  syncIncomingShareDefaults()
}

export function dismissIncomingShare(): void {
  if (incomingShareState.placing) return
  const id = incomingShareState.pending?.id
  incomingShareState.pending = null
  incomingShareState.placementStage = 'pick-destination'
  incomingShareState.removedItemIds = []
  incomingShareState.query = ''
  incomingShareState.error = null
  incomingShareState.progressText = ''
  signInNoticeShareId = null
  if (id) void clearAndroidIncomingShare(id)
}

export function readIncomingShareItemPreview(
  itemId: string,
): Promise<AndroidIncomingSharePreview | null> {
  const shareId = incomingShareState.pending?.id
  if (!shareId) return Promise.resolve(null)
  return readAndroidIncomingSharePreview(shareId, itemId)
}

function itemCountLabel(
  items: readonly AndroidIncomingShareItem[],
  placedCount: number,
): string {
  if (placedCount === 1 && items.length >= 1) {
    return `“${items[0].name}”`
  }
  const allImages = items.every(isShareImageItem)
  return allImages ? `${placedCount} images` : `${placedCount} files`
}

async function uploadSharedItemsForPage(
  shareId: string,
  items: readonly AndroidIncomingShareItem[],
  pageId: DocumentId,
  imagePlacement: IncomingShareImagePlacement,
): Promise<{
  blocks: PageSectionEntry[]
  queuedBlobs: DocumentId[]
  placedItems: AndroidIncomingShareItem[]
  errors: string[]
}> {
  const blocks: PageSectionEntry[] = []
  const queuedBlobs: DocumentId[] = []
  const placedItems: AndroidIncomingShareItem[] = []
  const errors: string[] = []
  const total = items.length

  for (let index = 0; index < total; index += 1) {
    const item = items[index]
    incomingShareState.progressText =
      total === 1
        ? `Uploading ${item.name}…`
        : `Uploading ${index + 1} of ${total}…`
    let file: File
    try {
      file = await readAndroidIncomingShareFile(shareId, item)
    } catch (error) {
      errors.push(
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : `Could not read “${item.name}”.`,
      )
      continue
    }

    if (imagePlacement === 'image' && isShareImageItem(item)) {
      const result = await uploadImageFiles([file], pageId)
      errors.push(...result.errors)
      const entry = result.uploaded[0]
      if (entry) {
        blocks.push({
          id: newSectionId(),
          type: 'image',
          image: entry.image,
        })
        if (entry.queued) queuedBlobs.push(entry.image.blob)
        placedItems.push(item)
      }
    } else {
      const result = await uploadFileEntries([file], pageId)
      errors.push(...result.errors)
      const entry = result.uploaded[0]
      if (entry) {
        blocks.push(entry.block)
        if (entry.queued) queuedBlobs.push(entry.blob)
        placedItems.push(item)
      }
    }
  }

  return { blocks, queuedBlobs, placedItems, errors }
}

interface UploadedCanvasShareItem {
  value: CanvasBlockValue
  size: { width: number; height: number }
  queuedBlob: DocumentId | null
  item: AndroidIncomingShareItem
  coordinates: MapCoordinates | null
}

async function uploadSharedItemsForCanvas(
  shareId: string,
  items: readonly AndroidIncomingShareItem[],
  pageId: DocumentId,
  imagePlacement: IncomingShareImagePlacement,
  extractCoordinates = false,
): Promise<{
  entries: UploadedCanvasShareItem[]
  errors: string[]
}> {
  const entries: UploadedCanvasShareItem[] = []
  const errors: string[] = []
  const total = items.length

  for (let index = 0; index < total; index += 1) {
    const item = items[index]
    incomingShareState.progressText =
      total === 1
        ? `Uploading ${item.name}…`
        : `Uploading ${index + 1} of ${total}…`
    let file: File
    try {
      file = await readAndroidIncomingShareFile(shareId, item)
    } catch (error) {
      errors.push(
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : `Could not read “${item.name}”.`,
      )
      continue
    }

    let coordinates: MapCoordinates | null = null
    if (extractCoordinates) {
      coordinates = item.coordinates ?? null
      if (!coordinates && isShareImageItem(item)) {
        coordinates = await extractExifGpsFromFile(file)
      }
    }

    if (imagePlacement === 'image' && isShareImageItem(item)) {
      const result = await uploadImageFiles([file], pageId)
      errors.push(...result.errors)
      const entry = result.uploaded[0]
      if (entry) {
        entries.push({
          value: { type: 'image', image: entry.image },
          size: canvasImageSize(entry.image),
          queuedBlob: entry.queued ? entry.image.blob : null,
          item,
          coordinates,
        })
      }
    } else {
      const result = await uploadFileEntries([file], pageId)
      errors.push(...result.errors)
      const entry = result.uploaded[0]
      if (entry && entry.block.type === 'file' && entry.block.file) {
        entries.push({
          value: { type: 'file', file: entry.block.file },
          size: CANVAS_BLOCK_DEFAULT_SIZE.file,
          queuedBlob: entry.queued ? entry.blob : null,
          item,
          coordinates,
        })
      }
    }
  }

  return { entries, errors }
}

async function dropBlobs(blobs: readonly DocumentId[]): Promise<void> {
  if (blobs.length === 0) return
  await Promise.all(blobs.map((blob) => dropQueuedUpload(blob)))
}

async function ensureTargetPageReady(pageId: DocumentId): Promise<boolean> {
  const folderId = workspaceIndexState.pageFolderMap[pageId] ?? null
  if (
    routingState.selectedId === pageId &&
    pageDocumentState.initialLoaded &&
    activePageCrdt() &&
    pageDocumentState.socket
  ) {
    coreLifecycle.closeSettings()
    coreLifecycle.closeTrash()
    coreLifecycle.closeNotifications()
    routingState.profileUserId = null
    routingState.profileReturnHash = null
    coreLifecycle.showAutomations(null)
    if (coreLifecycle.getViewingSnapshotId()) {
      await coreLifecycle.exitSnapshotView(false)
    }
    return canWriteLocally(pageId)
  }

  pushRoute(pageId, folderId)
  await selectPage(pageId)
  if (coreLifecycle.getViewingSnapshotId()) {
    await coreLifecycle.exitSnapshotView(false)
  }
  return (
    routingState.selectedId === pageId &&
    pageDocumentState.initialLoaded &&
    activePageCrdt() !== null &&
    pageDocumentState.socket !== null &&
    canWriteLocally(pageId)
  )
}

function finishPlacedShare(shareId: string): void {
  incomingShareState.pending = null
  incomingShareState.placementStage = 'pick-destination'
  incomingShareState.removedItemIds = []
  incomingShareState.query = ''
  incomingShareState.progressText = ''
  incomingShareState.error = null
  signInNoticeShareId = null
  void clearAndroidIncomingShare(shareId)
}

export async function beginIncomingShareSlotPicking(): Promise<boolean> {
  const share = incomingShareState.pending
  if (!share || incomingShareState.placing) return false
  if (!authState.session) {
    incomingShareState.error = 'Sign in to place shared files.'
    return false
  }
  const activeItems = validIncomingShareItems()
  if (activeItems.length === 0) {
    incomingShareState.error = 'There are no valid files to place.'
    return false
  }
  const targetPageId = incomingShareState.selectedPageId
  if (!targetPageId) {
    incomingShareState.error = 'Select a destination page first.'
    return false
  }
  if (!canWriteReference(targetPageId)) {
    incomingShareState.error =
      'You do not have write permission for the selected page.'
    return false
  }
  if (
    !connectionState.networkOnline &&
    offlinePolicyFor(targetPageId) === 'excluded'
  ) {
    incomingShareState.error =
      'That page is excluded from offline storage. Pick another page or reconnect.'
    return false
  }

  incomingShareState.placing = true
  incomingShareState.error = null
  incomingShareState.progressText = 'Opening page…'

  try {
    const ready = await ensureTargetPageReady(targetPageId)
    if (!ready || !pageSectionsState.isTemplatePage) {
      incomingShareState.error =
        'Could not open that page for editing. Try another destination.'
      return false
    }
    exitArrangeMode()
    setMobileSidebarOpen(false)
    incomingShareState.placementStage = 'pick-slot'
    incomingShareState.error = null
    return true
  } catch (error) {
    incomingShareState.error =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Could not open that page for editing.'
    return false
  } finally {
    incomingShareState.placing = false
    incomingShareState.progressText = ''
  }
}

export async function placeIncomingShareAtPageSlot(
  index: number,
): Promise<boolean> {
  const share = incomingShareState.pending
  if (!share || incomingShareState.placing) return false
  if (!authState.session) {
    incomingShareState.error = 'Sign in to place shared files.'
    return false
  }
  const activeItems = validIncomingShareItems()
  if (activeItems.length === 0) {
    incomingShareState.error = 'There are no valid files to place.'
    return false
  }
  const targetPageId = routingState.selectedId
  if (!targetPageId || !isIncomingShareSlotPickingOnPage(targetPageId)) {
    incomingShareState.error = 'Open a writable page to place your files.'
    return false
  }

  incomingShareState.placing = true
  incomingShareState.error = null
  incomingShareState.progressText = 'Preparing…'

  try {
    const uploaded = await uploadSharedItemsForPage(
      share.id,
      activeItems,
      targetPageId,
      incomingShareState.imagePlacement,
    )
    if (uploaded.blocks.length === 0) {
      incomingShareState.error =
        uploaded.errors.join(' ') || 'Could not upload the shared files.'
      return false
    }

    if (
      routingState.selectedId !== targetPageId ||
      !canWriteLocally(targetPageId)
    ) {
      await dropBlobs(uploaded.queuedBlobs)
      incomingShareState.error =
        'You left the page before the files finished uploading. Try again.'
      return false
    }

    incomingShareState.progressText = 'Placing on page…'
    const existingSections = pageSectionsState.pageSections
    const onlyEmptyTextSections =
      existingSections.length > 0 &&
      existingSections.every(
        (section) => section.type === 'text' && isSectionContentEmpty(section),
      )
        ? [...existingSections]
        : []

    const clampedIndex = Math.max(0, Math.min(index, existingSections.length))
    const place = onlyEmptyTextSections.length > 0 ? 0 : clampedIndex

    const inserted = await insertPageSectionsAt(place, uploaded.blocks)
    if (!inserted) {
      await dropBlobs(uploaded.queuedBlobs)
      incomingShareState.error = 'Could not add the shared files to that page.'
      return false
    }

    for (const emptySection of onlyEmptyTextSections) {
      await removeSection(emptySection)
    }

    if (uploaded.queuedBlobs.length > 0) {
      void workspace.flushDocumentMutations()
    }

    setMobileSidebarOpen(false)
    const firstBlockId = uploaded.blocks[0]?.id
    const targetTitle = pageTitle(targetPageId)
    finishPlacedShare(share.id)

    if (firstBlockId) {
      openPageFocus(firstBlockId, false)
    }

    const label = itemCountLabel(uploaded.placedItems, uploaded.blocks.length)
    if (uploaded.queuedBlobs.length > 0 && !connectionState.networkOnline) {
      showNotice(
        `Saved ${label} to ${targetTitle}. They will upload when you reconnect.`,
      )
    } else {
      showNotice(`Added ${label} to ${targetTitle}.`)
    }
    if (uploaded.errors.length > 0) {
      showError(uploaded.errors.join(' '))
    }
    return true
  } catch (error) {
    incomingShareState.error =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Could not place the shared files.'
    return false
  } finally {
    incomingShareState.placing = false
    incomingShareState.progressText = ''
  }
}

export async function placeIncomingShareInCanvas(
  sectionId: string,
  at: Point,
): Promise<boolean> {
  const share = incomingShareState.pending
  if (!share || incomingShareState.placing) return false
  if (!authState.session) {
    incomingShareState.error = 'Sign in to place shared files.'
    return false
  }
  const activeItems = validIncomingShareItems()
  if (activeItems.length === 0) {
    incomingShareState.error = 'There are no valid files to place.'
    return false
  }
  const targetPageId = routingState.selectedId
  if (!targetPageId || !isIncomingShareSlotPickingOnPage(targetPageId)) {
    incomingShareState.error = 'Open a writable page to place your files.'
    return false
  }
  const hasCanvas = pageSectionsState.pageSections.some(
    (section) => section.id === sectionId && section.type === 'canvas',
  )
  if (!hasCanvas) {
    incomingShareState.error = 'That canvas is no longer on this page.'
    return false
  }

  incomingShareState.placing = true
  incomingShareState.error = null
  incomingShareState.progressText = 'Preparing…'

  try {
    const uploaded = await uploadSharedItemsForCanvas(
      share.id,
      activeItems,
      targetPageId,
      incomingShareState.imagePlacement,
    )
    if (uploaded.entries.length === 0) {
      incomingShareState.error =
        uploaded.errors.join(' ') || 'Could not upload the shared files.'
      return false
    }

    const stillReady =
      routingState.selectedId === targetPageId &&
      canWriteLocally(targetPageId) &&
      pageSectionsState.pageSections.some(
        (section) => section.id === sectionId && section.type === 'canvas',
      )
    if (!stillReady) {
      await dropBlobs(
        uploaded.entries.flatMap((entry) =>
          entry.queuedBlob ? [entry.queuedBlob] : [],
        ),
      )
      incomingShareState.error =
        'You left the page before the files finished uploading. Try again.'
      return false
    }

    incomingShareState.progressText = 'Placing in canvas…'
    const createdIds: CanvasObjectId[] = []
    const placedItems: AndroidIncomingShareItem[] = []
    const keptQueuedBlobs: DocumentId[] = []
    const refusedQueuedBlobs: DocumentId[] = []
    let refusedCount = 0

    const rects = shiftRectsAvoidingObstacles(
      tileRects(
        at,
        uploaded.entries.map((entry) => entry.size),
      ),
      canvasObstacleRects(sectionId),
    )

    for (let index = 0; index < uploaded.entries.length; index += 1) {
      const entry = uploaded.entries[index]
      const rect = rects[index]
      if (!entry || !rect) continue
      const id = await createCanvasBlockObject(
        sectionId,
        entry.value,
        rect,
      ).catch(() => null)
      if (id) {
        createdIds.push(id)
        placedItems.push(entry.item)
        if (entry.queuedBlob) keptQueuedBlobs.push(entry.queuedBlob)
      } else {
        refusedCount += 1
        if (entry.queuedBlob) refusedQueuedBlobs.push(entry.queuedBlob)
      }
    }

    await dropBlobs(refusedQueuedBlobs)

    if (createdIds.length === 0) {
      incomingShareState.error = 'Could not add the shared files to that canvas.'
      return false
    }

    if (refusedCount > 0) {
      uploaded.errors.push(
        refusedCount === 1
          ? '1 item could not be added to the canvas.'
          : `${refusedCount} items could not be added to the canvas.`,
      )
    }

    revealCanvasObjects(sectionId, createdIds)

    if (keptQueuedBlobs.length > 0) {
      void workspace.flushDocumentMutations()
    }

    setMobileSidebarOpen(false)
    const targetTitle = pageTitle(targetPageId)
    finishPlacedShare(share.id)

    const label = itemCountLabel(placedItems, createdIds.length)
    if (keptQueuedBlobs.length > 0 && !connectionState.networkOnline) {
      showNotice(
        `Saved ${label} to canvas on ${targetTitle}. They will upload when you reconnect.`,
      )
    } else {
      showNotice(`Added ${label} to canvas on ${targetTitle}.`)
    }
    if (uploaded.errors.length > 0) {
      showError(uploaded.errors.join(' '))
    }
    return true
  } catch (error) {
    incomingShareState.error =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Could not place the shared files.'
    return false
  } finally {
    incomingShareState.placing = false
    incomingShareState.progressText = ''
  }
}

export async function placeIncomingShareInMap(
  sectionId: string,
  atScreen: Point,
  toStoredRect: MapRectConverter,
  zoom = DEFAULT_MAP_ZOOM,
): Promise<boolean> {
  const share = incomingShareState.pending
  if (!share || incomingShareState.placing) return false
  if (!authState.session) {
    incomingShareState.error = 'Sign in to place shared files.'
    return false
  }
  const activeItems = validIncomingShareItems()
  if (activeItems.length === 0) {
    incomingShareState.error = 'There are no valid files to place.'
    return false
  }
  const targetPageId = routingState.selectedId
  if (!targetPageId || !isIncomingShareSlotPickingOnPage(targetPageId)) {
    incomingShareState.error = 'Open a writable page to place your files.'
    return false
  }
  const hasMap = pageSectionsState.pageSections.some(
    (section) => section.id === sectionId && section.type === 'map',
  )
  if (!hasMap) {
    incomingShareState.error = 'That map is no longer on this page.'
    return false
  }

  incomingShareState.placing = true
  incomingShareState.error = null
  incomingShareState.progressText = 'Preparing…'

  try {
    const uploaded = await uploadSharedItemsForCanvas(
      share.id,
      activeItems,
      targetPageId,
      incomingShareState.imagePlacement,
      true,
    )
    if (uploaded.entries.length === 0) {
      incomingShareState.error =
        uploaded.errors.join(' ') || 'Could not upload the shared files.'
      return false
    }

    const stillReady =
      routingState.selectedId === targetPageId &&
      canWriteLocally(targetPageId) &&
      pageSectionsState.pageSections.some(
        (section) => section.id === sectionId && section.type === 'map',
      )
    if (!stillReady) {
      await dropBlobs(
        uploaded.entries.flatMap((entry) =>
          entry.queuedBlob ? [entry.queuedBlob] : [],
        ),
      )
      incomingShareState.error =
        'You left the page before the files finished uploading. Try again.'
      return false
    }

    incomingShareState.progressText = 'Placing on map…'
    const createdIds: CanvasObjectId[] = []
    const placedItems: AndroidIncomingShareItem[] = []
    const keptQueuedBlobs: DocumentId[] = []
    const refusedQueuedBlobs: DocumentId[] = []
    let refusedCount = 0
    let locatedCount = 0

    const gpsZoom = Number.isFinite(zoom)
      ? Math.min(MAX_MAP_ZOOM, Math.max(FIT_MAX_MAP_ZOOM, zoom))
      : FIT_MAX_MAP_ZOOM
    const hasUnlocated = uploaded.entries.some((entry) => !entry.coordinates)
    const fallbackAnchor = hasUnlocated
      ? toStoredRect({
          x: atScreen.x,
          y: atScreen.y,
          width: 0,
          height: 0,
        })
      : { x: 0.5, y: 0.5, width: 0, height: 0, ref_zoom: gpsZoom }
    const placements = layoutMapTilePlacements(
      uploaded.entries.map((entry) => ({
        width: entry.size.width,
        height: entry.size.height,
        coordinates: entry.coordinates,
      })),
      {
        refZoom: gpsZoom,
        fallbackCenterMercator: { mx: fallbackAnchor.x, my: fallbackAnchor.y },
        fallbackZoom: fallbackAnchor.ref_zoom,
        existingRects: mapObstacleRects(sectionId),
      },
    )

    for (let index = 0; index < uploaded.entries.length; index += 1) {
      const entry = uploaded.entries[index]
      const stored = placements[index]
      if (!entry || !stored) continue
      const id = await createCanvasBlockObject(
        sectionId,
        entry.value,
        {
          x: stored.x,
          y: stored.y,
          width: stored.width,
          height: stored.height,
        },
        { ref_zoom: stored.ref_zoom },
      ).catch(() => null)
      if (id) {
        createdIds.push(id)
        placedItems.push(entry.item)
        if (entry.coordinates) locatedCount += 1
        if (entry.queuedBlob) keptQueuedBlobs.push(entry.queuedBlob)
      } else {
        refusedCount += 1
        if (entry.queuedBlob) refusedQueuedBlobs.push(entry.queuedBlob)
      }
    }

    await dropBlobs(refusedQueuedBlobs)

    if (createdIds.length === 0) {
      incomingShareState.error = 'Could not add the shared files to that map.'
      return false
    }

    if (refusedCount > 0) {
      uploaded.errors.push(
        refusedCount === 1
          ? '1 item could not be added to the map.'
          : `${refusedCount} items could not be added to the map.`,
      )
    }

    revealCanvasObjects(sectionId, createdIds)

    if (keptQueuedBlobs.length > 0) {
      void workspace.flushDocumentMutations()
    }

    setMobileSidebarOpen(false)
    const targetTitle = pageTitle(targetPageId)
    finishPlacedShare(share.id)

    const label = itemCountLabel(placedItems, createdIds.length)
    const locationNote =
      locatedCount === 0
        ? ''
        : locatedCount === createdIds.length
          ? createdIds.length === 1
            ? ' at its photo location'
            : ' at their photo locations'
          : ` (${locatedCount} placed at photo location)`
    if (keptQueuedBlobs.length > 0 && !connectionState.networkOnline) {
      showNotice(
        `Saved ${label} to map on ${targetTitle}${locationNote}. They will upload when you reconnect.`,
      )
    } else {
      showNotice(`Added ${label} to map on ${targetTitle}${locationNote}.`)
    }
    if (uploaded.errors.length > 0) {
      showError(uploaded.errors.join(' '))
    }
    return true
  } catch (error) {
    incomingShareState.error =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Could not place the shared files.'
    return false
  } finally {
    incomingShareState.placing = false
    incomingShareState.progressText = ''
  }
}

export async function placeIncomingShare(): Promise<boolean> {
  const share = incomingShareState.pending
  if (!share || incomingShareState.placing) return false
  if (incomingShareState.targetMode === 'existing-page') {
    return beginIncomingShareSlotPicking()
  }
  if (!authState.session) {
    incomingShareState.error = 'Sign in to place shared files.'
    return false
  }

  const activeItems = validIncomingShareItems()
  if (activeItems.length === 0) {
    incomingShareState.error = 'There are no valid files to place.'
    return false
  }

  incomingShareState.placing = true
  incomingShareState.error = null
  incomingShareState.progressText = 'Preparing…'

  try {
    const folderId = incomingShareState.selectedFolderId
    const folder: ResolvedFolder | null = folderId
      ? findFolderById(workspaceIndexState.pageTree, folderId)
      : null
    if (!folder || isCollectionNode(folder) || !folder.filter.folder) {
      incomingShareState.error = 'Select a destination folder first.'
      return false
    }
    if (!canCreateFolderKey(folder.filter.folder)) {
      incomingShareState.error = `You do not have permission to create pages in ${folder.name}.`
      return false
    }

    const title =
      incomingShareState.newPageTitle.trim() || defaultNewPageTitle(activeItems)
    incomingShareState.progressText = 'Creating page…'

    const page = await workspace.createDocument({
      ...folder.filter,
      content_type: PAGE_CONTENT_TYPE,
    })

    const uploaded = await uploadSharedItemsForPage(
      share.id,
      activeItems,
      page.id,
      incomingShareState.imagePlacement,
    )
    if (uploaded.blocks.length === 0) {
      await workspace.deleteDocument(page.id).catch(() => undefined)
      incomingShareState.error =
        uploaded.errors.join(' ') || 'Could not upload the shared files.'
      return false
    }

    incomingShareState.progressText = 'Saving page…'
    try {
      await initializeFolderPage(page.id, folder, title, uploaded.blocks)
    } catch (error) {
      await dropBlobs(uploaded.queuedBlobs)
      incomingShareState.error =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : 'Could not finish creating the new page.'
      return false
    }

    if (uploaded.queuedBlobs.length > 0) {
      void workspace.flushDocumentMutations()
    }

    expandSidebarFolderPath(folder.id)
    await resolvePageTree(true)
    routingState.selectedFolderId = folder.id
    await selectPage(page.id)
    pushRoute(page.id, folder.id)
    setMobileSidebarOpen(false)

    finishPlacedShare(share.id)

    if (uploaded.queuedBlobs.length > 0 && !connectionState.networkOnline) {
      showNotice(
        `Created “${title}” in ${folder.name}. Files will upload when you reconnect.`,
      )
    } else {
      showNotice(`Created “${title}” in ${folder.name}.`)
    }
    if (uploaded.errors.length > 0) {
      showError(uploaded.errors.join(' '))
    }
    return true
  } catch (error) {
    incomingShareState.error =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Could not place the shared files.'
    return false
  } finally {
    incomingShareState.placing = false
    incomingShareState.progressText = ''
  }
}

export function startIncomingShareWatcher(): () => void {
  if (typeof window === 'undefined' || !isAndroidNative()) {
    return () => {}
  }
  const stopListener = listenAndroidEvent<unknown>('incomingShare', (raw) => {
    const parsed = parseAndroidIncomingShare(raw)
    if (parsed) receiveIncomingShare(parsed)
  })
  void getPendingAndroidIncomingShare().then((pending) => {
    if (pending) receiveIncomingShare(pending)
  })
  return () => {
    stopListener()
  }
}

export function clearIncomingShareOnSessionEnd(): void {
  incomingShareState.pending = null
  incomingShareState.placementStage = 'pick-destination'
  incomingShareState.removedItemIds = []
  incomingShareState.query = ''
  incomingShareState.error = null
  incomingShareState.placing = false
  incomingShareState.progressText = ''
  signInNoticeShareId = null
}

export function resetIncomingShareStateForTests(): void {
  clearIncomingShareOnSessionEnd()
  incomingShareState.targetMode = 'existing-page'
  incomingShareState.selectedPageId = null
  incomingShareState.selectedFolderId = null
  incomingShareState.imagePlacement = 'image'
  incomingShareState.newPageTitle = ''
  incomingShareState.newPageTitleEdited = false
}
