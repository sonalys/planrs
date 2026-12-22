import { SvelteMap, SvelteSet } from 'svelte/reactivity'
import { dropQueuedUpload } from '@/lib/api/blobQueue'
import { isUnsyncedDocument } from '@/lib/api/offline'
import {
  imageFilesOf,
  pickAnyFiles,
  pickImageFiles,
} from '@/lib/editor/imageFiles'
import {
  type Point,
  type Rect,
  shiftRectsAvoidingObstacles,
  tileRects,
} from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_DEFAULT_SIZE,
  CANVAS_BLOCK_MIN_SIZE,
  type CanvasBlockValue,
  type CanvasImageFit,
  type CanvasLinkConfig,
  type CreateCanvasBlock,
  canvasImageFit,
} from '@/lib/models/canvas/canvasBlock'
import { imageDimension } from '@/lib/models/page/image'
import {
  type CanvasObjectId,
  type DocumentId,
  tryDocumentId,
} from '@/lib/models/ids'
import {
  layoutMapTilePlacements,
  type MapStoredRect,
} from '@/lib/models/map/mapProjection'
import {
  type LinkCardLayout,
  type LinkPreview,
  linkHref,
} from '@/lib/models/page/link'
import type { ImageBlockConfig } from '@/lib/models/types'
import { accessState, requirePageWrite } from '@/lib/app/core/access.svelte'
import {
  canvasBlockObjects,
  canvasObstacleRects,
  mapObstacleRects,
  saveCanvasBlock,
} from './canvas.svelte'
import { requestCanvasSelection } from './canvasViewport'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  type UploadedFileBlock,
  uploadFileEntries,
} from '@/lib/app/page/fileUpload.svelte'
import {
  IMAGE_SHARE_WARNING,
  imagesNotAddedError,
  shareImagesWith,
  type UploadedImageFile,
  uploadImageFiles,
} from '@/lib/app/page/imageUpload.svelte'
import { fetchLinkPreview } from '@/lib/app/page/linkPreviews'
import { showError, showWarning } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

export const CANVAS_IMAGE_FIT = { width: 480, height: 360 } as const

function offline(): boolean {
  return (
    !connectionState.networkOnline ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  )
}

export function canvasImageSize(
  natural: { width?: unknown; height?: unknown } | null | undefined,
): { width: number; height: number } {
  const width = imageDimension(natural?.width)
  const height = imageDimension(natural?.height)
  if (width === undefined || height === undefined) {
    return { ...CANVAS_BLOCK_DEFAULT_SIZE.image }
  }
  const scale = Math.min(
    1,
    CANVAS_IMAGE_FIT.width / width,
    CANVAS_IMAGE_FIT.height / height,
  )
  return {
    width: Math.max(CANVAS_BLOCK_MIN_SIZE.width, Math.round(width * scale)),
    height: Math.max(CANVAS_BLOCK_MIN_SIZE.height, Math.round(height * scale)),
  }
}

export function pickCanvasImages(
  sectionId: string,
  at: Point,
  create: CreateCanvasBlock,
  toStoredRect?: (rect: Rect) => MapStoredRect,
): void {
  if (!requirePageWrite()) return
  pickImageFiles((files) => {
    void insertCanvasImages(sectionId, files, at, create, toStoredRect)
  })
}

export function pickCanvasFiles(
  sectionId: string,
  at: Point,
  create: CreateCanvasBlock,
  toStoredRect?: (rect: Rect) => MapStoredRect,
): void {
  if (!requirePageWrite()) return
  pickAnyFiles((files) => {
    void insertCanvasFiles(sectionId, files, at, create, toStoredRect)
  })
}

async function dropUnshownFiles(
  entries: readonly UploadedFileBlock[],
): Promise<void> {
  await Promise.all(
    entries
      .filter((entry) => entry.queued)
      .map((entry) => dropQueuedUpload(entry.blob).catch(() => undefined)),
  )
}

export async function insertCanvasFiles(
  sectionId: string,
  files: File[],
  at: Point,
  create: CreateCanvasBlock,
  toStoredRect?: (rect: Rect) => MapStoredRect,
): Promise<void> {
  if (files.length === 0) return
  if (!requirePageWrite()) return
  const page = routingState.selectedId
  if (!page) return
  const { uploaded, errors } = await uploadFileEntries(files, page)
  if (uploaded.length > 0) {
    let added: UploadedFileBlock[] = []
    if (routingState.selectedId !== page) {
      errors.push(
        uploaded.length === 1
          ? `“${uploaded[0].file.name}” was not added: you left the page before it finished uploading.`
          : 'Files were not added: you left the page before they finished uploading.',
      )
      await dropUnshownFiles(uploaded)
    } else {
      const refused: UploadedFileBlock[] = []
      const createdIds: CanvasObjectId[] = []
      const ready: Array<{
        entry: UploadedFileBlock
        config: Extract<CanvasBlockValue, { type: 'file' }>['file']
      }> = []
      for (const entry of uploaded) {
        const config = entry.block.type === 'file' ? entry.block.file : null
        if (!config) {
          refused.push(entry)
          continue
        }
        ready.push({ entry, config })
      }
      const placements = planBlockPlacements(
        sectionId,
        ready.map(() => CANVAS_BLOCK_DEFAULT_SIZE.file),
        at,
        toStoredRect,
      )
      for (const [index, { entry, config }] of ready.entries()) {
        const placement = placements[index]
        if (!placement) {
          refused.push(entry)
          continue
        }
        const id = await create(
          { type: 'file', file: config },
          placement.rect,
          placement.refZoom !== undefined
            ? { ref_zoom: placement.refZoom }
            : undefined,
        ).catch(() => null)
        if (id) {
          added.push(entry)
          createdIds.push(id)
        } else {
          refused.push(entry)
        }
      }
      if (createdIds.length > 1) {
        requestCanvasSelection(sectionId, createdIds)
      }
      if (refused.length > 0) {
        const target = toStoredRect ? 'the map' : 'the canvas'
        errors.push(
          refused.length === 1
            ? `“${refused[0].file.name}” was not added to ${target}.`
            : `Some files were not added to ${target}.`,
        )
        await dropUnshownFiles(refused)
      }
    }
    added = added.filter((entry) => entry.queued)
    if (added.length > 0 && !offline()) {
      void workspace.flushDocumentMutations()
    }
  }
  if (errors.length > 0) showError(errors.join(' '))
}

async function dropUnshown(
  images: readonly UploadedImageFile[],
): Promise<void> {
  await Promise.all(
    images
      .filter((image) => image.queued)
      .map((image) =>
        dropQueuedUpload(image.image.blob).catch(() => undefined),
      ),
  )
}

function planBlockPlacements(
  sectionId: string,
  sizes: readonly { width: number; height: number }[],
  at: Point,
  toStoredRect?: (rect: Rect) => MapStoredRect,
): Array<{ rect: Rect; refZoom?: number }> {
  if (toStoredRect) {
    const anchor = toStoredRect({ x: at.x, y: at.y, width: 0, height: 0 })
    const placed = layoutMapTilePlacements(sizes, {
      refZoom: anchor.ref_zoom,
      fallbackCenterMercator: { mx: anchor.x, my: anchor.y },
      fallbackZoom: anchor.ref_zoom,
      existingRects: mapObstacleRects(sectionId),
    })
    return placed.map((entry) => ({
      rect: {
        x: entry.x,
        y: entry.y,
        width: entry.width,
        height: entry.height,
      },
      refZoom: entry.ref_zoom,
    }))
  }
  return shiftRectsAvoidingObstacles(
    tileRects(at, sizes),
    canvasObstacleRects(sectionId),
  ).map((rect) => ({ rect }))
}

export async function insertCanvasImages(
  sectionId: string,
  files: File[],
  at: Point,
  create: CreateCanvasBlock,
  toStoredRect?: (rect: Rect) => MapStoredRect,
): Promise<void> {
  if (imageFilesOf(files).length === 0) return
  if (!requirePageWrite()) return
  const page = routingState.selectedId
  if (!page) return
  const { uploaded, errors } = await uploadImageFiles(files, page)
  if (uploaded.length > 0) {
    let added: UploadedImageFile[] = []
    if (routingState.selectedId !== page) {
      errors.push(
        imagesNotAddedError(
          uploaded.map((image) => image.file),
          'left',
        ),
      )
      await dropUnshown(uploaded)
    } else {
      const refused: UploadedImageFile[] = []
      const createdIds: CanvasObjectId[] = []
      const placements = planBlockPlacements(
        sectionId,
        uploaded.map((image) => canvasImageSize(image.image)),
        at,
        toStoredRect,
      )
      for (const [index, image] of uploaded.entries()) {
        const placement = placements[index]
        if (!placement) {
          refused.push(image)
          continue
        }
        const id = await create(
          { type: 'image', image: image.image },
          placement.rect,
          placement.refZoom !== undefined
            ? { ref_zoom: placement.refZoom }
            : undefined,
        ).catch(() => null)
        if (id) {
          added.push(image)
          createdIds.push(id)
        } else {
          refused.push(image)
        }
      }
      if (createdIds.length > 1) {
        requestCanvasSelection(sectionId, createdIds)
      }
      if (refused.length > 0) {
        errors.push(
          imagesNotAddedError(
            refused.map((image) => image.file),
            'refused',
            toStoredRect ? 'the map' : 'the canvas',
          ),
        )
        await dropUnshown(refused)
      }
    }
    added = added.filter((image) => image.queued)
    if (added.length > 0 && !offline()) {
      void workspace.flushDocumentMutations()
    }
  }
  if (errors.length > 0) showError(errors.join(' '))
}

export async function insertCanvasDroppedFiles(
  sectionId: string,
  files: File[],
  at: Point,
  create: CreateCanvasBlock,
  toStoredRect?: (rect: Rect) => MapStoredRect,
): Promise<void> {
  if (files.length === 0) return
  const tagged: Array<
    { kind: 'image'; file: File } | { kind: 'file'; file: File }
  > = []
  const imageFiles: File[] = []
  const otherFiles: File[] = []
  for (const file of files) {
    const normalized = imageFilesOf([file])[0]
    if (normalized) {
      tagged.push({ kind: 'image', file: normalized })
      imageFiles.push(normalized)
    } else {
      tagged.push({ kind: 'file', file })
      otherFiles.push(file)
    }
  }
  if (otherFiles.length === 0) {
    return insertCanvasImages(sectionId, imageFiles, at, create, toStoredRect)
  }
  if (imageFiles.length === 0) {
    return insertCanvasFiles(sectionId, otherFiles, at, create, toStoredRect)
  }
  if (!requirePageWrite()) return
  const page = routingState.selectedId
  if (!page) return
  const [imageResult, fileResult] = await Promise.all([
    uploadImageFiles(imageFiles, page),
    uploadFileEntries(otherFiles, page),
  ])
  const errors = [...imageResult.errors, ...fileResult.errors]
  const uploadedImages = imageResult.uploaded
  const uploadedFiles = fileResult.uploaded
  if (uploadedImages.length > 0 || uploadedFiles.length > 0) {
    if (routingState.selectedId !== page) {
      if (uploadedImages.length > 0) {
        errors.push(
          imagesNotAddedError(
            uploadedImages.map((image) => image.file),
            'left',
          ),
        )
        await dropUnshown(uploadedImages)
      }
      if (uploadedFiles.length > 0) {
        errors.push(
          uploadedFiles.length === 1
            ? `“${uploadedFiles[0].file.name}” was not added: you left the page before it finished uploading.`
            : 'Files were not added: you left the page before they finished uploading.',
        )
        await dropUnshownFiles(uploadedFiles)
      }
    } else {
      const imageQueue = [...uploadedImages]
      const fileQueue = [...uploadedFiles]
      const ready: Array<
        | { kind: 'image'; entry: UploadedImageFile; size: { width: number; height: number } }
        | {
            kind: 'file'
            entry: UploadedFileBlock
            config: Extract<CanvasBlockValue, { type: 'file' }>['file']
            size: { width: number; height: number }
          }
      > = []
      const refusedImages: UploadedImageFile[] = []
      const refusedFiles: UploadedFileBlock[] = []
      const takeImage = (file: File): UploadedImageFile | null => {
        const index = imageQueue.findIndex((entry) => entry.file === file)
        if (index < 0) return null
        return imageQueue.splice(index, 1)[0] ?? null
      }
      const takeFile = (file: File): UploadedFileBlock | null => {
        const index = fileQueue.findIndex((entry) => entry.file === file)
        if (index < 0) return null
        return fileQueue.splice(index, 1)[0] ?? null
      }
      for (const item of tagged) {
        if (item.kind === 'image') {
          const entry = takeImage(item.file)
          if (entry) {
            ready.push({
              kind: 'image',
              entry,
              size: canvasImageSize(entry.image),
            })
          }
          continue
        }
        const entry = takeFile(item.file)
        if (!entry) continue
        const config = entry.block.type === 'file' ? entry.block.file : null
        if (!config) {
          refusedFiles.push(entry)
          continue
        }
        ready.push({
          kind: 'file',
          entry,
          config,
          size: CANVAS_BLOCK_DEFAULT_SIZE.file,
        })
      }
      for (const entry of imageQueue) {
        ready.push({
          kind: 'image',
          entry,
          size: canvasImageSize(entry.image),
        })
      }
      for (const entry of fileQueue) {
        const config = entry.block.type === 'file' ? entry.block.file : null
        if (!config) {
          refusedFiles.push(entry)
          continue
        }
        ready.push({
          kind: 'file',
          entry,
          config,
          size: CANVAS_BLOCK_DEFAULT_SIZE.file,
        })
      }
      const placements = planBlockPlacements(
        sectionId,
        ready.map((item) => item.size),
        at,
        toStoredRect,
      )
      const createdIds: CanvasObjectId[] = []
      let queuedAdded = 0
      for (const [index, item] of ready.entries()) {
        const placement = placements[index]
        if (!placement) {
          if (item.kind === 'image') refusedImages.push(item.entry)
          else refusedFiles.push(item.entry)
          continue
        }
        const value: CanvasBlockValue =
          item.kind === 'image'
            ? { type: 'image', image: item.entry.image }
            : { type: 'file', file: item.config }
        const id = await create(
          value,
          placement.rect,
          placement.refZoom !== undefined
            ? { ref_zoom: placement.refZoom }
            : undefined,
        ).catch(() => null)
        if (id) {
          createdIds.push(id)
          if (item.entry.queued) queuedAdded += 1
        } else if (item.kind === 'image') {
          refusedImages.push(item.entry)
        } else {
          refusedFiles.push(item.entry)
        }
      }
      if (createdIds.length > 1) {
        requestCanvasSelection(sectionId, createdIds)
      }
      const target = toStoredRect ? 'the map' : 'the canvas'
      if (refusedImages.length > 0) {
        errors.push(
          imagesNotAddedError(
            refusedImages.map((image) => image.file),
            'refused',
            target,
          ),
        )
        await dropUnshown(refusedImages)
      }
      if (refusedFiles.length > 0) {
        errors.push(
          refusedFiles.length === 1
            ? `“${refusedFiles[0].file.name}” was not added to ${target}.`
            : `Some files were not added to ${target}.`,
        )
        await dropUnshownFiles(refusedFiles)
      }
      if (queuedAdded > 0 && !offline()) {
        void workspace.flushDocumentMutations()
      }
    }
  }
  if (errors.length > 0) showError(errors.join(' '))
}

export async function insertCanvasImageBlocks(
  sectionId: string,
  images: readonly ImageBlockConfig[],
  at: Point,
  create: CreateCanvasBlock,
  toStoredRect?: (rect: Rect) => MapStoredRect,
): Promise<void> {
  if (images.length === 0) return
  if (!requirePageWrite()) return
  const page = routingState.selectedId
  if (!page) return
  const placements = planBlockPlacements(
    sectionId,
    images.map((image) => canvasImageSize(image)),
    at,
    toStoredRect,
  )
  const createdIds: CanvasObjectId[] = []
  const createdBlobs: DocumentId[] = []
  for (const [index, image] of images.entries()) {
    const placement = placements[index]
    if (!placement) continue
    const id = await create(
      { type: 'image', image },
      placement.rect,
      placement.refZoom !== undefined
        ? { ref_zoom: placement.refZoom }
        : undefined,
    ).catch(() => null)
    if (id) {
      createdIds.push(id)
      const blob = tryDocumentId(image.blob)
      if (blob) createdBlobs.push(blob)
    }
  }
  if (createdIds.length > 1) {
    requestCanvasSelection(sectionId, createdIds)
  }
  if (createdBlobs.length > 0) {
    const shared = await shareImagesWith([], page, createdBlobs)
    if (!shared) showWarning(IMAGE_SHARE_WARNING)
  }
}

const loadingPreviews = new SvelteMap<CanvasObjectId, string>()

const awaitingPreviews = new SvelteSet<CanvasObjectId>()

export function canvasLinkLoading(objectId: CanvasObjectId): boolean {
  return loadingPreviews.has(objectId)
}

export function canvasLinkAwaitingPreview(objectId: CanvasObjectId): boolean {
  return awaitingPreviews.has(objectId)
}

function currentLink(objectId: CanvasObjectId): CanvasLinkConfig | null {
  const found = canvasBlockObjects().find(
    (entry) => entry.objectId === objectId,
  )
  return found?.block.type === 'link' ? found.block.link : null
}

function linkBlockValue(link: CanvasLinkConfig | null): CanvasBlockValue {
  return { type: 'link', link }
}

export async function requestCanvasLinkPreview(
  objectId: CanvasObjectId,
  href: string,
): Promise<boolean> {
  const page = routingState.selectedId
  if (!page || !accessState.pageCanWrite) return false
  if (loadingPreviews.get(objectId) === href) return false
  if (offline()) {
    awaitingPreviews.add(objectId)
    return false
  }
  loadingPreviews.set(objectId, href)

  const replaced = () => loadingPreviews.get(objectId) !== href
  try {
    if (isUnsyncedDocument(page)) {
      await workspace.flushDocumentMutations().catch(() => false)
      if (replaced()) return false
      if (isUnsyncedDocument(page)) {
        awaitingPreviews.add(objectId)
        return false
      }
    }
    let preview: LinkPreview | null
    try {
      preview = await fetchLinkPreview(href, page)
    } catch {
      preview = null
    }
    if (replaced()) return false
    if (!preview) {
      if (offline()) awaitingPreviews.add(objectId)
      else awaitingPreviews.delete(objectId)
      return false
    }
    awaitingPreviews.delete(objectId)
    if (routingState.selectedId !== page || !accessState.pageCanWrite) {
      return false
    }
    const link = currentLink(objectId)
    if (!link || linkHref(link.href) !== href) return false
    await saveCanvasBlock(objectId, linkBlockValue({ ...link, href, preview }))
    return true
  } catch {
    return false
  } finally {
    if (!replaced()) loadingPreviews.delete(objectId)
  }
}

export const CANVAS_LINK_ADDRESS_ERROR =
  'Not a valid link. Enter an address that starts with https:// or http://.'

export function canvasLinkAddress(text: string): string | null {
  const trimmed = text.trim()
  const href = linkHref(trimmed)
  if (href) return href
  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed)) return null
  if (!/^[^\s/?#.]+(\.[^\s/?#.]+)+([/?#]\S*)?$/.test(trimmed)) return null
  return linkHref(`https://${trimmed}`)
}

export async function setCanvasLinkAddress(
  objectId: CanvasObjectId,
  text: string,
): Promise<string | null> {
  const href = canvasLinkAddress(text)
  if (!href) return CANVAS_LINK_ADDRESS_ERROR
  if (!requirePageWrite()) return null
  const old = currentLink(objectId)
  if (old && linkHref(old.href) === href) return null
  await saveCanvasBlock(
    objectId,
    linkBlockValue({ href, ...(old?.layout ? { layout: old.layout } : {}) }),
  )
  void requestCanvasLinkPreview(objectId, href)
  return null
}

export async function setCanvasLinkLayout(
  objectId: CanvasObjectId,
  link: CanvasLinkConfig,
  layout: LinkCardLayout,
): Promise<void> {
  if (!requirePageWrite()) return
  if (link.layout === layout) return
  await saveCanvasBlock(objectId, linkBlockValue({ ...link, layout }))
}

export async function setCanvasImageFit(
  objectId: CanvasObjectId,
  fit: CanvasImageFit,
): Promise<void> {
  if (!requirePageWrite()) return
  const found = canvasBlockObjects().find(
    (entry) => entry.objectId === objectId,
  )
  if (found?.block.type !== 'image') return
  const { image } = found.block
  if (canvasImageFit(found.block) === fit) return
  await saveCanvasBlock(objectId, {
    type: 'image',
    image,
    ...(fit === 'fill' ? { fit: 'fill' as const } : {}),
  })
}

export async function insertCanvasLink(
  _sectionId: string,
  href: string | null,
  at: Point,
  create: CreateCanvasBlock,
): Promise<void> {
  const link = href === null ? null : linkHref(href)
  if (href !== null && link === null) return
  if (!requirePageWrite()) return
  const [rect] = tileRects(at, [CANVAS_BLOCK_DEFAULT_SIZE.link])
  if (!rect) return
  const id = await create(
    linkBlockValue(link ? { href: link } : null),
    rect,
  ).catch(() => null)
  if (id && link) void requestCanvasLinkPreview(id, link)
}
