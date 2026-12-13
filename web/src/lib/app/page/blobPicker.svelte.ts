import {
  queuedImageStatus,
  watchBlobQueue,
} from '@/lib/api/blobQueue'
import { ApiError } from '@/lib/api/client'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { touchSelectedDocument } from '@/lib/app/core/documents.svelte'
import { showError, showWarning } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { imageFilesOf } from '@/lib/editor/imageFiles'
import { type DocumentId, newSectionId } from '@/lib/models/ids'
import { isImageFile } from '@/lib/models/page/file'
import {
  imageAltFromName,
  imageDimension,
  type QueuedImageStatus,
} from '@/lib/models/page/image'
import type {
  BlobKindFilter,
  PageSectionEntry,
  UploadedBlobItem,
} from '@/lib/models/types'
import { uploadFileBlocks } from './fileUpload.svelte'
import {
  IMAGE_SHARE_WARNING,
  pasteImageFiles,
  shareImagesWith,
} from './imageUpload.svelte'
import {
  findPageSection,
  forgetSectionState,
  insertPageSectionsAt,
  pageSectionIndex,
  type PageSectionKey,
  pageSectionsState,
} from './pageSections.svelte'

export type BlobPickerMode = 'image' | 'file'

export interface BlobPickerItem {
  id: DocumentId
  name: string | null
  media_type: string
  size: number
  sha256: string
  created_at: string
  width?: number
  height?: number
  queued: boolean
  queueStatus: QueuedImageStatus | null
}

type InsertBlocks = (
  sections: PageSectionEntry[],
  replaceEmpty: boolean,
) => { replaced: boolean } | null

export interface BlobPickerTarget {
  mode: BlobPickerMode
  page: DocumentId
  sectionId: PageSectionKey
  replaceEmpty: boolean
  insert: InsertBlocks | null
}

const PAGE_SIZE = 24
const SEARCH_DEBOUNCE_MS = 180
const FILE_SHARE_WARNING =
  'Some files may not be visible to other readers of this page.'

class BlobPickerState {
  open = $state<BlobPickerTarget | null>(null)
  query = $state('')
  items = $state<BlobPickerItem[]>([])
  nextCursor = $state<string | null>(null)
  loading = $state(false)
  loadingMore = $state(false)
  offlineMode = $state(false)
  error = $state<string | null>(null)
  /** Upload validation message (e.g. dropping non-images in `/image` mode). */
  uploadError = $state<string | null>(null)
}

export const blobPickerState = new BlobPickerState()

let requestToken = 0
let activeController: AbortController | null = null
let searchTimer: ReturnType<typeof setTimeout> | null = null
let stopQueueWatch: (() => void) | null = null

function isOfflineNow(): boolean {
  return (
    !connectionState.networkOnline ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  )
}

function clearTimersAndRequests(): void {
  if (searchTimer !== null) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  activeController?.abort()
  activeController = null
  requestToken += 1
}

function stopWatchingQueue(): void {
  stopQueueWatch?.()
  stopQueueWatch = null
}

function kindForMode(mode: BlobPickerMode): BlobKindFilter {
  return mode === 'image' ? 'image' : 'all'
}

function listFailureMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.code === 'FORBIDDEN') {
      return 'You are signed out. Sign in to view your uploads.'
    }
    if (error.status >= 500 || error.code === 'INTERNAL') {
      return `Could not load your uploads (server error ${error.status}).`
    }
    return error.message || `Could not load your uploads (error ${error.status}).`
  }
  return 'Could not load your uploads. Try again.'
}

function toPickerItem(item: UploadedBlobItem): BlobPickerItem {
  const queued = item.queued === true
  return {
    id: item.id,
    name: item.name,
    media_type: item.media_type,
    size: item.size,
    sha256: item.sha256,
    created_at: item.created_at,
    ...(item.width !== undefined ? { width: item.width } : {}),
    ...(item.height !== undefined ? { height: item.height } : {}),
    queued,
    queueStatus: queued ? queuedImageStatus(item.id) : null,
  }
}

function appendDeduplicated(
  existing: readonly BlobPickerItem[],
  incoming: readonly BlobPickerItem[],
): BlobPickerItem[] {
  const seen = new Set(existing.map((item) => item.id))
  const next = existing.slice()
  for (const item of incoming) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    next.push(item)
  }
  return next
}

async function fetchPage(before: string | null): Promise<void> {
  const target = blobPickerState.open
  if (!target) return
  if (before !== null && (blobPickerState.loading || blobPickerState.loadingMore)) {
    return
  }

  if (before === null && searchTimer !== null) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller
  const token = ++requestToken
  const query = blobPickerState.query
  const kind = kindForMode(target.mode)

  if (before === null) {
    blobPickerState.loading = true
    blobPickerState.loadingMore = false
  } else {
    blobPickerState.loadingMore = true
  }
  blobPickerState.error = null

  try {
    const { page, fromServer } = await workspace.queryUploadedBlobs({
      q: query,
      kind,
      before,
      limit: PAGE_SIZE,
      signal: controller.signal,
    })
    if (token !== requestToken || blobPickerState.open === null) return

    const mapped = page.items.map(toPickerItem)
    blobPickerState.offlineMode = !fromServer
    blobPickerState.items =
      before === null
        ? mapped
        : appendDeduplicated(blobPickerState.items, mapped)
    blobPickerState.nextCursor = page.next_cursor
    blobPickerState.error = null
  } catch (error) {
    if (controller.signal.aborted || token !== requestToken) return
    blobPickerState.error = listFailureMessage(error)
  } finally {
    if (activeController === controller) activeController = null
    if (token === requestToken) {
      blobPickerState.loading = false
      blobPickerState.loadingMore = false
    }
  }
}

function handleQueueEvent(
  blob: DocumentId,
  event: 'uploading' | 'waiting' | 'sent' | 'dropped',
): void {
  if (!blobPickerState.open) return
  if (event === 'dropped') {
    blobPickerState.items = blobPickerState.items.filter(
      (item) => !(item.id === blob && item.queued),
    )
    return
  }
  blobPickerState.items = blobPickerState.items.map((item) => {
    if (item.id !== blob) return item
    if (event === 'sent') {
      return { ...item, queued: false, queueStatus: null }
    }
    return { ...item, queued: true, queueStatus: event }
  })
}

/**
 * FR-IMAGE-001, FR-FILE-001, FR-IMAGE-067, FR-FILE-017: open the uploaded-blob
 * picker portal for `/image` or `/file` at the captured insertion site.
 */
export function openBlobPicker(
  mode: BlobPickerMode,
  sectionId: PageSectionKey,
  replaceEmpty: boolean,
  insert: InsertBlocks | null,
): void {
  if (!requirePageWrite()) return
  const page = routingState.selectedId
  if (!page) return

  clearTimersAndRequests()
  stopWatchingQueue()

  blobPickerState.open = { mode, page, sectionId, replaceEmpty, insert }
  blobPickerState.query = ''
  blobPickerState.items = []
  blobPickerState.nextCursor = null
  blobPickerState.loading = true
  blobPickerState.loadingMore = false
  blobPickerState.offlineMode = isOfflineNow()
  blobPickerState.error = null
  blobPickerState.uploadError = null

  stopQueueWatch = watchBlobQueue(handleQueueEvent)
  void fetchPage(null)
}

/** Dismiss an upload validation error banner in the open portal. */
export function clearBlobPickerUploadError(): void {
  blobPickerState.uploadError = null
}

/** Close the picker portal without inserting anything. */
export function closeBlobPicker(): void {
  clearTimersAndRequests()
  stopWatchingQueue()
  blobPickerState.open = null
  blobPickerState.query = ''
  blobPickerState.items = []
  blobPickerState.nextCursor = null
  blobPickerState.loading = false
  blobPickerState.loadingMore = false
  blobPickerState.offlineMode = false
  blobPickerState.error = null
  blobPickerState.uploadError = null
}

/** Update the search query and fetch matching uploads (debounced online). */
export function setBlobPickerQuery(query: string, immediate = false): void {
  blobPickerState.query = query
  blobPickerState.uploadError = null
  if (!blobPickerState.open) return
  if (searchTimer !== null) {
    clearTimeout(searchTimer)
    searchTimer = null
  }
  if (immediate || isOfflineNow()) {
    void fetchPage(null)
    return
  }
  searchTimer = setTimeout(() => {
    searchTimer = null
    void fetchPage(null)
  }, SEARCH_DEBOUNCE_MS)
}

/** Load the next keyset-paginated batch of uploads. */
export function loadMoreBlobs(): void {
  if (
    !blobPickerState.open ||
    !blobPickerState.nextCursor ||
    searchTimer !== null
  ) {
    return
  }
  void fetchPage(blobPickerState.nextCursor)
}

/** Refresh from the first page (used on retry or reconnect). */
export function refreshBlobPicker(): void {
  if (!blobPickerState.open) return
  void fetchPage(null)
}

function normalizedDimensions(
  candidate: { width?: number; height?: number } | null | undefined,
): { width: number; height: number } | null {
  const width = imageDimension(candidate?.width)
  const height = imageDimension(candidate?.height)
  return width !== undefined && height !== undefined ? { width, height } : null
}

/**
 * FR-IMAGE-066, FR-FILE-016: insert an existing uploaded blob as an `image` or
 * `file` block without re-uploading bytes, and register the page as a referrer.
 */
export async function selectExistingBlob(
  item: BlobPickerItem,
  dimensions?: { width: number; height: number } | null,
): Promise<void> {
  const target = blobPickerState.open
  if (!target) return
  closeBlobPicker()

  if (routingState.selectedId !== target.page) {
    showError(
      'Could not insert that file: you left the page before choosing it.',
    )
    return
  }
  if (!requirePageWrite()) return

  const freshDims = normalizedDimensions(dimensions)
  const dims =
    freshDims ??
    normalizedDimensions(item) ??
    (isImageFile({ mediaType: item.media_type })
      ? normalizedDimensions(
          await workspace.uploadedBlobDimensions?.(item.id).catch(() => null),
        )
      : null)
  if (routingState.selectedId !== target.page) {
    showError(
      'Could not insert that file: you left the page before choosing it.',
    )
    return
  }
  if (
    freshDims &&
    !item.queued &&
    (item.width !== freshDims.width || item.height !== freshDims.height)
  ) {
    void workspace.rememberUploadedBlob?.({
      id: item.id,
      owner: workspace.deviceOwner?.() ?? null,
      name: item.name,
      media_type: item.media_type,
      size: item.size,
      sha256: item.sha256,
      created_at: item.created_at,
      width: freshDims.width,
      height: freshDims.height,
    })
  }

  const block: PageSectionEntry =
    target.mode === 'image'
      ? {
          id: newSectionId(),
          type: 'image',
          image: {
            blob: item.id,
            ...(dims ?? {}),
            alt: imageAltFromName(item.name ?? ''),
          },
        }
      : {
          id: newSectionId(),
          type: 'file',
          file: {
            blob: item.id,
            name: item.name?.trim() || 'Untitled file',
            mediaType: item.media_type || 'application/octet-stream',
            size: item.size,
            ...(isImageFile({ mediaType: item.media_type }) && dims ? dims : {}),
          },
        }

  const anchor = findPageSection(target.sectionId)
  const placed = target.insert?.([block], target.replaceEmpty) ?? null
  let inserted = false
  if (placed) {
    if (placed.replaced && anchor) forgetSectionState(anchor)
    touchSelectedDocument()
    inserted = true
  } else {
    inserted = await insertPageSectionsAt(
      pageSectionIndex(target.sectionId) >= 0
        ? { after: target.sectionId }
        : pageSectionsState.pageSections.length,
      [block],
    )
  }

  if (!inserted) {
    showError('Could not add that file to this page.')
    return
  }

  const shared = await shareImagesWith([block], target.page)
  if (!shared) {
    showWarning(
      target.mode === 'image' ? IMAGE_SHARE_WARNING : FILE_SHARE_WARNING,
    )
  }
}

/**
 * FR-IMAGE-001, FR-FILE-001: upload new files chosen inside or dropped onto
 * the picker portal through the existing online/offline upload pipelines.
 */
export function uploadNewFromPicker(files: readonly File[]): void {
  const target = blobPickerState.open
  if (!target || files.length === 0) return

  if (target.mode === 'image') {
    const images = imageFilesOf(files)
    if (images.length === 0) {
      blobPickerState.uploadError =
        'Choose an image file (PNG, JPEG, GIF, WebP, AVIF, or SVG).'
      return
    }
    closeBlobPicker()
    pasteImageFiles(target.sectionId, images, target.replaceEmpty, target.insert)
    return
  }

  closeBlobPicker()
  uploadFileBlocks(target.sectionId, files, target.replaceEmpty, target.insert)
}

/**
 * Best-effort background warm-up after workspace boot when online and signed
 * in so recent uploads are already mirrored in `WorkspaceCore` before going
 * offline (`FR-IMAGE-068`, `FR-FILE-018`).
 */
export function warmUserBlobCatalog(): Promise<void> {
  return workspace.warmUploadedBlobs()
}
