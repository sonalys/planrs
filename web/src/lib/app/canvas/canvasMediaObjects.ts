import { SvelteMap, SvelteSet } from 'svelte/reactivity'
import { dropQueuedUpload } from '@/lib/api/blobQueue'
import { isUnsyncedDocument } from '@/lib/api/offline'
import { imageFilesOf, pickImageFiles } from '@/lib/editor/imageFiles'
import { type Point, roundCanvas } from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_BAR_HEIGHT,
  CANVAS_BLOCK_DEFAULT_SIZE,
  CANVAS_BLOCK_MIN_SIZE,
  type CanvasBlockValue,
  type CanvasImageFit,
  type CanvasLinkConfig,
  type CreateCanvasBlock,
  canvasImageFit,
} from '@/lib/models/canvas/canvasBlock'
import { imageDimension } from '@/lib/models/page/image'
import type { CanvasObjectId } from '@/lib/models/ids'
import { type LinkCardLayout, type LinkPreview, linkHref } from '@/lib/models/page/link'
import { accessState, requirePageWrite } from '@/lib/app/core/access.svelte'
import { canvasBlockObjects, saveCanvasBlock } from './canvas.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  imagesNotAddedError,
  type UploadedImageFile,
  uploadImageFiles,
} from '@/lib/app/page/imageUpload.svelte'
import { fetchLinkPreview } from '@/lib/app/page/linkPreviews'
import { showError } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

/**
 * Image and link block objects on a canvas (FR-CANVAS-179, FR-CANVAS-180,
 * DR-0057). An image object holds an image block's value, its blob uploaded
 * for the open page as an image block's is (FR-IMAGE-005, FR-IMAGE-030). A
 * link object holds a link block's value, or null until a writer gives it an
 * address; its preview's thumbnail is a blob the open page refers to
 * (FR-CANVAS-237, FR-UNFURL-001).
 */

/** FR-CANVAS-179: a new image's content box fits within this, in canvas units. */
export const CANVAS_IMAGE_FIT = { width: 480, height: 360 } as const

/** FR-CANVAS-179: how far each next new object is moved from the one before. */
export const CANVAS_CASCADE_STEP = 32

type Rect = { x: number; y: number; width: number; height: number }

/** The server cannot be reached: images and previews wait on the device. */
function offline(): boolean {
  return (
    !connectionState.networkOnline ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  )
}

/**
 * FR-CANVAS-179: the size of a new image object: the image's natural size,
 * scaled down to fit within 480 by 360 canvas units, plus the top bar, and
 * never below the smallest block object. Without a natural size, the image
 * kind's default size.
 */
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
    height: Math.max(
      CANVAS_BLOCK_MIN_SIZE.height,
      Math.round(height * scale) + CANVAS_BLOCK_BAR_HEIGHT,
    ),
  }
}

/**
 * FR-CANVAS-179: where the `index`th of `count` new objects goes: each a step
 * down and to the right of the one before, the cascade centred on `at`, so
 * none lies exactly on another.
 */
export function cascadeRect(
  at: Point,
  size: { width: number; height: number },
  index = 0,
  count = 1,
): Rect {
  const offset = (index - (count - 1) / 2) * CANVAS_CASCADE_STEP
  return {
    x: roundCanvas(at.x + offset - size.width / 2),
    y: roundCanvas(at.y + offset - size.height / 2),
    width: size.width,
    height: size.height,
  }
}

/**
 * FR-CANVAS-179: Insert → Image opens the file picker the Image command opens
 * (FR-IMAGE-001); each chosen image becomes an image object around `at`.
 * Call it while the key press or click is being handled.
 */
export function pickCanvasImages(
  sectionId: string,
  at: Point,
  create: CreateCanvasBlock,
): void {
  if (!requirePageWrite()) return
  pickImageFiles((files) => {
    void insertCanvasImages(sectionId, files, at, create)
  })
}

/**
 * The queued uploads of images no object shows: their bytes are not kept
 * for an upload (as for image blocks, FR-IMAGE-009).
 */
async function dropUnshown(images: readonly UploadedImageFile[]): Promise<void> {
  await Promise.all(
    images
      .filter((image) => image.queued)
      .map((image) => dropQueuedUpload(image.image.blob).catch(() => undefined)),
  )
}

/**
 * FR-CANVAS-179: image files pasted onto or dropped on a canvas, or picked,
 * at `at`. Files that are not images are ignored (FR-IMAGE-004). Each image
 * is uploaded for the open page, or kept on this device while the server
 * cannot be reached (FR-IMAGE-030), then becomes one image object, in the
 * files' order, cascaded around `at`. One error names every image that was
 * not uploaded or not added (FR-IMAGE-007).
 */
export async function insertCanvasImages(
  _sectionId: string,
  files: File[],
  at: Point,
  create: CreateCanvasBlock,
): Promise<void> {
  if (imageFilesOf(files).length === 0) return
  if (!requirePageWrite()) return
  const page = routingState.selectedId
  if (!page) return
  const { uploaded, errors } = await uploadImageFiles(files, page)
  if (uploaded.length > 0) {
    let added: UploadedImageFile[] = []
    if (routingState.selectedId !== page) {
      // FR-IMAGE-009: never on another page.
      errors.push(
        imagesNotAddedError(
          uploaded.map((image) => image.file),
          'left',
        ),
      )
      await dropUnshown(uploaded)
    } else {
      const refused: UploadedImageFile[] = []
      for (const [index, image] of uploaded.entries()) {
        const rect = cascadeRect(
          at,
          canvasImageSize(image.image),
          index,
          uploaded.length,
        )
        const id = await create({ type: 'image', image: image.image }, rect).catch(
          () => null,
        )
        if (id) added.push(image)
        else refused.push(image)
      }
      if (refused.length > 0) {
        errors.push(
          imagesNotAddedError(
            refused.map((image) => image.file),
            'refused',
            'the canvas',
          ),
        )
        await dropUnshown(refused)
      }
    }
    added = added.filter((image) => image.queued)
    if (added.length > 0 && !offline()) {
      // Only the upload failed: send it as soon as the documents allow.
      void workspace.flushDocumentMutations()
    }
  }
  if (errors.length > 0) showError(errors.join(' '))
}

/**
 * FR-CANVAS-180: link objects whose preview is being asked for and stored,
 * with the link it is asked for: a new address asks again (FR-CANVAS-192).
 */
const loadingPreviews = new SvelteMap<CanvasObjectId, string>()

/**
 * FR-CANVAS-180: link objects given their link on this device while their
 * preview could not be asked for (offline, or the page not yet on the
 * server); it is asked for when the connection is back.
 */
const awaitingPreviews = new SvelteSet<CanvasObjectId>()

/** FR-LINK-005: the writer who asked sees the object's card loading. */
export function canvasLinkLoading(objectId: CanvasObjectId): boolean {
  return loadingPreviews.has(objectId)
}

/** Whether the preview of link object `objectId` waits for the connection. */
export function canvasLinkAwaitingPreview(objectId: CanvasObjectId): boolean {
  return awaitingPreviews.has(objectId)
}

/** The link object `objectId`'s link, as the open page holds it now. */
function currentLink(objectId: CanvasObjectId): CanvasLinkConfig | null {
  const found = canvasBlockObjects().find((entry) => entry.objectId === objectId)
  return found?.block.type === 'link' ? found.block.link : null
}

/**
 * A link object's value. Unlike a page's link block it may store the side
 * layout too: without a layout its card follows its box's shape
 * (FR-CANVAS-180), so a chosen side layout has to be kept.
 */
function linkBlockValue(link: CanvasLinkConfig | null): CanvasBlockValue {
  return { type: 'link', link }
}

/**
 * FR-CANVAS-180, FR-CANVAS-237, FR-LINK-003, FR-LINK-004: ask for the preview
 * of link object `objectId`'s `href`, with the open page as the document its
 * thumbnail is a blob of, and store it in the object while the open page still
 * holds it with the same link. Only a writer asks. Offline, or while the page
 * is not on the server yet, nothing is asked and the preview waits for the
 * connection; a refused request stores nothing and shows no error. A request
 * for another link of the object replaces one still running (FR-CANVAS-192).
 * Resolves to whether a preview was stored.
 */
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
  /** A later request for another link of the object took over. */
  const replaced = () => loadingPreviews.get(objectId) !== href
  try {
    if (isUnsyncedDocument(page)) {
      // The endpoint needs a page document the server has (FR-UNFURL-003).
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
    // FR-LINK-041: the object keeps its layout.
    await saveCanvasBlock(objectId, linkBlockValue({ ...link, href, preview }))
    return true
  } catch {
    return false
  } finally {
    if (!replaced()) loadingPreviews.delete(objectId)
  }
}

/** FR-CANVAS-180: the error an address that is not a link gets. */
export const CANVAS_LINK_ADDRESS_ERROR =
  'Not a valid link. Enter an address that starts with https:// or http://.'

/**
 * The link a writer typed: an `http` or `https` URL, or a bare host such as
 * `example.com`, read as `https`. Null when it is neither.
 */
export function canvasLinkAddress(text: string): string | null {
  const trimmed = text.trim()
  const href = linkHref(trimmed)
  if (href) return href
  // No scheme, and a dotted host before any path: a web address.
  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed)) return null
  if (!/^[^\s/?#.]+(\.[^\s/?#.]+)+([/?#]\S*)?$/.test(trimmed)) return null
  return linkHref(`https://${trimmed}`)
}

/**
 * FR-CANVAS-180, FR-CANVAS-192: a writer gives link object `objectId` its
 * address, or a new one: the link is stored, as one step of the page's
 * history, and its preview asked for. A new address replaces the old link
 * and its preview; the card keeps a chosen layout (FR-LINK-041). The
 * address the object already holds changes nothing. Resolves to the error
 * to show for an address that is not a link, or null.
 */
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

/**
 * FR-CANVAS-180, FR-LINK-040: a writer chooses link object `objectId`'s card
 * layout, kept in the object so every reader sees it, as one step of the
 * page's history.
 */
export async function setCanvasLinkLayout(
  objectId: CanvasObjectId,
  link: CanvasLinkConfig,
  layout: LinkCardLayout,
): Promise<void> {
  if (!requirePageWrite()) return
  if (link.layout === layout) return
  await saveCanvasBlock(objectId, linkBlockValue({ ...link, layout }))
}

/**
 * FR-CANVAS-196: a writer chooses whether image object `objectId` shows its
 * image fitted (the default, stored as no fit) or filling its content, as
 * one step of the page's history. The fit it already has changes nothing.
 */
export async function setCanvasImageFit(
  objectId: CanvasObjectId,
  fit: CanvasImageFit,
): Promise<void> {
  if (!requirePageWrite()) return
  const found = canvasBlockObjects().find((entry) => entry.objectId === objectId)
  if (found?.block.type !== 'image') return
  const { image } = found.block
  if (canvasImageFit(found.block) === fit) return
  await saveCanvasBlock(objectId, {
    type: 'image',
    image,
    ...(fit === 'fill' ? { fit: 'fill' as const } : {}),
  })
}

/**
 * FR-CANVAS-180: a link object at `at`. With `href` null (Insert → Link) the
 * object asks a writer for an address; with a pasted link the object holds it
 * and its preview is asked for. Text that is not a link adds nothing.
 */
export async function insertCanvasLink(
  _sectionId: string,
  href: string | null,
  at: Point,
  create: CreateCanvasBlock,
): Promise<void> {
  const link = href === null ? null : linkHref(href)
  if (href !== null && link === null) return
  if (!requirePageWrite()) return
  const id = await create(
    linkBlockValue(link ? { href: link } : null),
    cascadeRect(at, CANVAS_BLOCK_DEFAULT_SIZE.link),
  ).catch(() => null)
  if (id && link) void requestCanvasLinkPreview(id, link)
}
