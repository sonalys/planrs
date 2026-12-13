import {
  cacheBlobData,
  dropQueuedUpload,
  hasQueuedUpload,
  QueueStorageError,
  type RejectedBlob,
  restoreMissingBlob,
} from '@/lib/api/blobQueue'
import {
  addBlobReference,
  ApiError,
  NetworkError,
  UnexpectedResponseError,
  uploadBlob,
} from '@/lib/api/client'
import { isUnsyncedDocument } from '@/lib/api/offline'
import { imageFilesOf } from '@/lib/editor/imageFiles'
import { shownImage } from '@/lib/editor/shownImages'
import {
  CANVAS_BLOCK_PROPERTY,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import { imageAltFromName, imageDimension } from '@/lib/models/page/image'
import { type DocumentId, newSectionId, tryDocumentId } from '@/lib/models/ids'
import { linkImageBlob } from '@/lib/models/page/link'
import type {
  CoreBlock,
  ImageBlockConfig,
  PageSectionEntry,
} from '@/lib/models/types'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { touchSelectedDocument } from '@/lib/app/core/documents.svelte'
import { showError, showWarning } from '@/lib/app/core/notices.svelte'
import {
  findPageSection,
  forgetSectionState,
  insertPageSectionsAt,
  pageImageBlobs,
  pageSectionIndex,
  pageSectionsState,
} from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

/** FR-IMAGE-006: the blob upload limit, 50 MiB. */
export const IMAGE_SIZE_LIMIT = 50 * 1024 * 1024

/** FR-IMAGE-022: some pasted images may not be readable by the page's readers. */
export const IMAGE_SHARE_WARNING =
  'Some images may not be visible to other readers of this page.'

/** How long the browser may take to read an image's size, in milliseconds. */
const SIZE_READ_TIMEOUT = 10_000

class ImageUploadState {
  /** FR-IMAGE-008: how many images are uploading right now. */
  uploading = $state(0)
}

export const imageUploadState = new ImageUploadState()

/**
 * Add blocks as one step of the page editor's history, where the paste or
 * drop put them. Null when that editor cannot add them (it is gone).
 */
type InsertBlocks = (
  sections: PageSectionEntry[],
  replaceEmpty: boolean,
) => { replaced: boolean } | null

interface UploadedImage {
  file: File
  block: PageSectionEntry
  /** Kept on this device to upload later (FR-IMAGE-030). */
  queued: boolean
}

function nameLabel(name: string): string {
  const trimmed = name.trim()
  return trimmed === '' ? 'an image' : `“${trimmed}”`
}

function fileLabel(file: File): string {
  return nameLabel(file.name)
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** The images' names as one phrase: “a.png”, “b.png” and “c.png”. */
function nameLabels(names: readonly string[]): string {
  const labels = names.map(nameLabel)
  const last = labels.pop() ?? ''
  return labels.length === 0 ? last : `${labels.join(', ')} and ${last}`
}

function fileLabels(files: readonly File[]): string {
  return nameLabels(files.map((file) => file.name))
}

/** The server cannot be reached: images and references wait on the device. */
function offline(): boolean {
  return (
    !connectionState.networkOnline ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  )
}

function tooLarge(file: File): string {
  return sentence(`${fileLabel(file)} is larger than the 50 MiB limit for images.`)
}

/**
 * FR-IMAGE-007: why an upload failed, as the member can act on it: no
 * connection, an answer the page cannot read, or what the server refused.
 */
function uploadFailure(file: File, error: unknown): string {
  const failed = `Could not upload ${fileLabel(file)}`
  if (error instanceof NetworkError) {
    return `${failed}: no connection to the server.`
  }
  if (error instanceof UnexpectedResponseError) {
    return `${failed}: the server gave an answer the page cannot read.`
  }
  if (!(error instanceof ApiError)) return `${failed}.`
  const { status } = error
  if (status === 413) return tooLarge(file)
  if (status === 401) return `${failed}: you are signed out.`
  if (status === 403) return `${failed}: you cannot add images to this page.`
  if (status === 404) return `${failed}: the page was not found.`
  if (status >= 500) {
    return `${failed}: the server could not store it (error ${status}).`
  }
  return `${failed}: the server refused it (error ${status}).`
}

/**
 * Why an image could not be queued: the device could not keep it
 * (FR-IMAGE-035), or its pending blob document was not made, which is said
 * as for an upload (FR-IMAGE-007). A GraphQL refusal may come with status
 * 200.
 */
function queueFailure(file: File, error: unknown): string {
  if (error instanceof QueueStorageError) {
    return `Could not keep ${fileLabel(file)} on this device to upload later: its storage is full or unavailable.`
  }
  if (error instanceof ApiError && error.status < 400) {
    return `Could not upload ${fileLabel(file)}: the server refused it.`
  }
  return uploadFailure(file, error)
}

/**
 * The image's blob: uploaded now (FR-IMAGE-005), or, when the server cannot
 * be reached, kept on this device with its pending blob document made first
 * (FR-IMAGE-030). A string says why there is none.
 */
async function storeImage(
  file: File,
  page: DocumentId,
): Promise<
  | {
      blob: DocumentId
      queued: boolean
      uploaded?: {
        name: string
        mediaType: string
        size: number
        sha256: string
      }
    }
  | string
> {
  if (!offline()) {
    try {
      const uploaded = await uploadBlob(file, { document: page })
      // FR-IMAGE-061: keep a local hash-deduplicated copy for offline resync.
      void cacheBlobData(uploaded.id, file, {
        name: uploaded.name ?? file.name,
        mediaType: uploaded.media_type,
        owner: workspace.deviceOwner?.() ?? null,
      })
      return {
        blob: uploaded.id,
        queued: false,
        uploaded: {
          name: uploaded.name ?? file.name,
          mediaType: uploaded.media_type,
          size: uploaded.size,
          sha256: uploaded.sha256 ?? '',
        },
      }
    } catch (error) {
      // FR-IMAGE-007: only an upload that got no answer is queued.
      if (!(error instanceof NetworkError)) return uploadFailure(file, error)
    }
  }
  try {
    return { blob: await workspace.queueBlobUpload(file, page), queued: true }
  } catch (error) {
    return queueFailure(file, error)
  }
}

/**
 * The image's natural size, as the browser reads it while loading the file
 * without drawing it, so even a large image is not decoded into memory here.
 * None for an image without one (an SVG may have no intrinsic size) or one
 * this browser cannot read.
 */
function naturalSize(
  file: File,
): Promise<{ width: number; height: number } | null> {
  if (typeof Image !== 'function') return Promise.resolve(null)
  let url: string
  try {
    url = URL.createObjectURL(file)
  } catch {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    const image = new Image()
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = (size: { width: number; height: number } | null): void => {
      if (timer !== null) clearTimeout(timer)
      timer = null
      image.onload = null
      image.onerror = null
      URL.revokeObjectURL(url)
      resolve(size)
    }
    image.onload = () => {
      const width = imageDimension(image.naturalWidth)
      const height = imageDimension(image.naturalHeight)
      finish(width !== undefined && height !== undefined ? { width, height } : null)
    }
    image.onerror = () => finish(null)
    timer = setTimeout(() => finish(null), SIZE_READ_TIMEOUT)
    image.src = url
  })
}

async function uploadImage(
  file: File,
  page: DocumentId,
): Promise<UploadedImage | string> {
  // FR-IMAGE-006: a file over the limit is never sent.
  if (file.size > IMAGE_SIZE_LIMIT) return tooLarge(file)
  imageUploadState.uploading += 1
  try {
    // FR-IMAGE-005: the blob is uploaded for the page, so its readers see it.
    const [stored, size] = await Promise.all([
      storeImage(file, page),
      naturalSize(file),
    ])
    if (typeof stored === 'string') return stored
    if (stored.uploaded) {
      // FR-IMAGE-068: record the uploaded image in the local GraphQL catalog.
      void workspace.rememberUploadedBlob?.({
        id: stored.blob,
        name: stored.uploaded.name || null,
        media_type: stored.uploaded.mediaType,
        size: stored.uploaded.size,
        sha256: stored.uploaded.sha256,
        created_at: new Date().toISOString(),
        owner: workspace.deviceOwner?.() ?? null,
        ...(size ?? {}),
      })
    }
    return {
      file,
      queued: stored.queued,
      block: {
        id: newSectionId(),
        type: 'image',
        image: {
          blob: stored.blob,
          ...(size ?? {}),
          alt: imageAltFromName(file.name),
        },
      },
    }
  } finally {
    imageUploadState.uploading -= 1
  }
}

/**
 * Upload the image files among `files` for `page`, in the files' order
 * (FR-IMAGE-002, FR-IMAGE-003). Files that are not images are ignored
 * (FR-IMAGE-004); one that fails leaves the others unaffected (FR-IMAGE-007).
 */
async function uploadImages(
  files: readonly File[],
  page: DocumentId,
): Promise<{ uploaded: UploadedImage[]; errors: string[] }> {
  const results = await Promise.all(
    imageFilesOf(files).map((file) => uploadImage(file, page)),
  )
  return {
    uploaded: results.filter((result) => typeof result !== 'string'),
    errors: results.filter((result) => typeof result === 'string'),
  }
}

/** An uploaded image for a caller that places it itself (FR-CANVAS-179). */
export interface UploadedImageFile {
  file: File
  /** The image block's value: the blob, its natural size, and its alt. */
  image: ImageBlockConfig
  /** Kept on this device to upload later (FR-IMAGE-030). */
  queued: boolean
}

/**
 * FR-CANVAS-179: upload the image files among `files` for `page` as a paste
 * into the page does (FR-IMAGE-004–FR-IMAGE-008), kept on this device while
 * the server cannot be reached (FR-IMAGE-030), for a caller that places them
 * itself. `errors` say why the others were not uploaded.
 */
export async function uploadImageFiles(
  files: readonly File[],
  page: DocumentId,
): Promise<{ uploaded: UploadedImageFile[]; errors: string[] }> {
  const { uploaded, errors } = await uploadImages(files, page)
  return {
    uploaded: uploaded.flatMap(({ file, block, queued }) =>
      block.image ? [{ file, image: block.image, queued }] : [],
    ),
    errors,
  }
}

/**
 * FR-IMAGE-007, FR-IMAGE-009: the error naming uploaded images that were not
 * added: the member `left` the page before they finished uploading, or
 * `place` (the page, or a canvas on it) could not take them (`refused`).
 */
export function imagesNotAddedError(
  files: readonly File[],
  reason: 'left' | 'refused',
  place = 'the page',
): string {
  const were = files.length === 1 ? 'was' : 'were'
  const they = files.length === 1 ? 'it' : 'they'
  const them = files.length === 1 ? 'it' : 'them'
  return sentence(
    reason === 'left'
      ? `${fileLabels(files)} ${were} not added: you left the page before ${they} finished uploading.`
      : `${fileLabels(files)} ${were} not added: ${place} could not take ${them}.`,
  )
}

/**
 * FR-IMAGE-009: add the uploaded images to `page`. Through the page editor
 * when it still can, where the paste or drop put them; otherwise, when the
 * member left the page and came back, right after `sectionId` in the block
 * list. Returns the error naming the images that were not added, if any.
 */
async function placeImages(
  page: DocumentId,
  sectionId: string,
  images: readonly UploadedImage[],
  replaceEmpty: boolean,
  insert: InsertBlocks | null,
): Promise<string | null> {
  const files = images.map((image) => image.file)
  const were = files.length === 1 ? 'was' : 'were'
  if (routingState.selectedId !== page) {
    const they = files.length === 1 ? 'it' : 'they'
    return sentence(
      `${fileLabels(files)} ${were} not added: you left the page before ${they} finished uploading.`,
    )
  }
  const blocks = images.map((image) => image.block)
  const anchor = findPageSection(sectionId)
  const placed = insert?.(blocks, replaceEmpty) ?? null
  if (placed) {
    if (placed.replaced && anchor) forgetSectionState(anchor)
    touchSelectedDocument()
    return null
  }
  // All of them in one change of the block list, so one undo takes them back.
  // FR-SECTION-113: next to the block where it is when the write is made.
  const added = await insertPageSectionsAt(
    pageSectionIndex(sectionId) >= 0
      ? { after: sectionId }
      : pageSectionsState.pageSections.length,
    blocks,
  )
  return added
    ? null
    : sentence(
        `${fileLabels(files)} ${were} not added: the page could not take ${files.length === 1 ? 'it' : 'them'}.`,
      )
}

/**
 * Paste, drop, or pick image files into the open page: upload them, then add
 * their blocks after `sectionId` (FR-IMAGE-001–FR-IMAGE-003). `insert` adds
 * them through the page editor, at the place fixed when the files arrived;
 * without it they go right after `sectionId`. A block is added only once its
 * image uploaded, and never on another page (FR-IMAGE-009). One error names
 * every image that did not upload or was not added (FR-IMAGE-007).
 */
export function pasteImageFiles(
  sectionId: string,
  files: readonly File[],
  replaceEmpty: boolean,
  insert: InsertBlocks | null,
): void {
  if (imageFilesOf(files).length === 0) return
  if (!requirePageWrite()) return
  const page = routingState.selectedId
  if (!page) return
  void (async () => {
    const { uploaded, errors } = await uploadImages(files, page)
    if (uploaded.length > 0) {
      const problem = await placeImages(
        page,
        sectionId,
        uploaded,
        replaceEmpty,
        insert,
      )
      let queued = uploaded.filter((image) => image.queued)
      if (problem) {
        errors.push(problem)
        // The block list may have taken some after all (its change is kept
        // when a later step fails): only an image no block shows loses its
        // bytes, which are not kept for an upload.
        const shown =
          routingState.selectedId === page ? pageImageBlobs() : new Set<string>()
        const dropped = queued.filter(
          (image) => image.block.image && !shown.has(image.block.image.blob),
        )
        await Promise.all(
          dropped.flatMap((image) =>
            image.block.image ? [dropQueuedUpload(image.block.image.blob)] : [],
          ),
        )
        queued = queued.filter((image) => !dropped.includes(image))
      }
      if (queued.length > 0 && !offline()) {
        // Only the upload failed: send it as soon as the documents allow.
        void workspace.flushDocumentMutations()
      }
    }
    if (errors.length > 0) showError(errors.join(' '))
  })()
}

async function queueReference(
  blob: DocumentId,
  document: DocumentId,
): Promise<boolean> {
  try {
    await workspace.queueBlobReference(blob, document)
    return true
  } catch {
    return false
  }
}

/**
 * Add `document` as a referrer of `blob`. FR-IMAGE-033: the reference waits
 * on the device while the server cannot be reached, when the image's own
 * upload is still queued here, or when the server does not have `document`
 * yet; it is then sent after them.
 */
async function shareImage(
  blob: DocumentId,
  document: DocumentId,
): Promise<boolean> {
  if (
    offline() ||
    isUnsyncedDocument(document) ||
    (await hasQueuedUpload(blob))
  ) {
    return queueReference(blob, document)
  }
  try {
    await addBlobReference(blob, document)
    return true
  } catch (error) {
    if (error instanceof NetworkError) return queueReference(blob, document)
    if (error instanceof ApiError && error.status === 404) {
      // FR-IMAGE-062: if the blob was cleaned up on the server, re-upload it
      // under its original id when this device still has its bytes.
      return restoreMissingBlob(
        blob,
        document,
        workspace.deviceOwner?.() ?? null,
        shownImage,
      )
    }
    return false
  }
}

/** The blob a block shows: an image's, a file's, or a link preview's thumbnail. */
function blockBlob(block: PageSectionEntry): DocumentId | null {
  if (block.type === 'image') return tryDocumentId(block.image?.blob)
  if (block.type === 'file') return tryDocumentId(block.file?.blob)
  if (block.type === 'link') return tryDocumentId(linkImageBlob(block.link))
  return null
}

/**
 * FR-CANVAS-237: image and link preview thumbnail blob ids carried by canvas
 * block objects inside a page's `inside` blocks.
 */
export function canvasBlockBlobs(blocks: readonly CoreBlock[]): DocumentId[] {
  const blobs = new Set<DocumentId>()
  for (const block of blocks) {
    const canvasBlock = readCanvasBlock(block[CANVAS_BLOCK_PROPERTY])
    if (!canvasBlock) continue
    if (canvasBlock.type === 'image') {
      const id = tryDocumentId(canvasBlock.image.blob)
      if (id) blobs.add(id)
    } else if (canvasBlock.type === 'link') {
      const id = tryDocumentId(linkImageBlob(canvasBlock.link))
      if (id) blobs.add(id)
    }
  }
  return [...blobs]
}

/**
 * FR-IMAGE-022, FR-IMAGE-023, FR-LINK-032, FR-CANVAS-237: let the readers of
 * `document` read the images and link thumbnails of blocks (and any canvas
 * block objects via `extraBlobs`) pasted or duplicated into it. Best effort:
 * resolves to false when a reference was refused or could not be kept to send
 * later, and the blocks stay either way. The blocks come from the clipboard or
 * a stored page, so a blob id that is not a UUID is never sent.
 */
export async function shareImagesWith(
  blocks: readonly PageSectionEntry[],
  document: DocumentId,
  extraBlobs: readonly DocumentId[] = [],
): Promise<boolean> {
  const blobs = new Set<DocumentId>(extraBlobs)
  for (const block of blocks) {
    const blob = blockBlob(block)
    if (blob) blobs.add(blob)
  }
  if (blobs.size === 0) return true
  const results = await Promise.all(
    [...blobs].map((blob) => shareImage(blob, document)),
  )
  return results.every(Boolean)
}

/**
 * FR-IMAGE-032, FR-IMAGE-022: queued images and references the server
 * refused were dropped from the queue. One error names the images; a
 * refused reference adds the warning that some images may not be visible.
 */
export function reportRejectedImages(rejected: readonly RejectedBlob[]): void {
  const names = rejected
    .filter((record) => record.kind === 'upload')
    .map((record) => record.name)
  const references = rejected.some((record) => record.kind === 'reference')
  if (names.length === 0) {
    if (references) showWarning(IMAGE_SHARE_WARNING)
    return
  }
  const them = names.length === 1 ? 'it' : 'them'
  const refused = sentence(
    `${nameLabels(names)} added offline could not be uploaded: the server refused ${them}.`,
  )
  showError(references ? `${refused} ${IMAGE_SHARE_WARNING}` : refused)
}
