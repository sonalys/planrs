import { addBlobReference, ApiError, uploadBlob } from '@/lib/api/client'
import { imageFilesOf } from '@/lib/editor/imageFiles'
import { imageAltFromName, imageDimension } from '@/lib/models/image'
import { type DocumentId, newSectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { requirePageWrite } from './access.svelte'
import { touchSelectedDocument } from './documents.svelte'
import { showError, showWarning } from './notices.svelte'
import { findPageSection, forgetSectionState } from './pageSections.svelte'
import { routingState } from './routing.svelte'

/** FR-IMAGE-006: the blob upload limit, 50 MiB. */
export const IMAGE_SIZE_LIMIT = 50 * 1024 * 1024

class ImageUploadState {
  /** FR-IMAGE-008: how many images are uploading right now. */
  uploading = $state(0)
}

export const imageUploadState = new ImageUploadState()

/** Add blocks at the caret as one step of the page editor's history. */
type InsertBlocks = (
  sections: PageSectionEntry[],
  replaceEmpty: boolean,
) => { replaced: boolean } | null

function fileLabel(file: File): string {
  const name = file.name.trim()
  return name === '' ? 'the image' : `“${name}”`
}

function tooLarge(file: File): string {
  return `${fileLabel(file)} is larger than the 50 MiB limit for images.`
}

function uploadFailure(file: File, error: unknown): string {
  const status = error instanceof ApiError ? error.status : null
  if (status === 413) return tooLarge(file)
  if (status === 401 || status === 403) {
    return `Could not upload ${fileLabel(file)}: you cannot add images to this page.`
  }
  if (status === null || status === 502 || status === 503 || status === 504) {
    // FR-IMAGE-007: fetch rejects without a status when there is no
    // connection; uploads never wait offline.
    return `Could not upload ${fileLabel(file)}: no connection to the server.`
  }
  return `Could not upload ${fileLabel(file)}.`
}

/** The image's natural size, when the browser can decode it here. */
async function naturalSize(
  file: File,
): Promise<{ width: number; height: number } | null> {
  if (typeof createImageBitmap !== 'function') return null
  try {
    const bitmap = await createImageBitmap(file)
    try {
      const width = imageDimension(bitmap.width)
      const height = imageDimension(bitmap.height)
      return width !== undefined && height !== undefined
        ? { width, height }
        : null
    } finally {
      bitmap.close()
    }
  } catch {
    // An SVG, or a format this browser cannot decode: no size to reserve.
    return null
  }
}

async function uploadImage(
  file: File,
  page: DocumentId,
): Promise<PageSectionEntry | string> {
  // FR-IMAGE-006: a file over the limit is never sent.
  if (file.size > IMAGE_SIZE_LIMIT) return tooLarge(file)
  imageUploadState.uploading += 1
  try {
    // FR-IMAGE-005: the blob is uploaded for the page, so its readers see it.
    const [blob, size] = await Promise.all([
      uploadBlob(file, { document: page }),
      naturalSize(file),
    ])
    return {
      id: newSectionId(),
      type: 'image',
      image: {
        blob: blob.id,
        ...(size ?? {}),
        alt: imageAltFromName(file.name),
      },
    }
  } catch (error) {
    return uploadFailure(file, error)
  } finally {
    imageUploadState.uploading -= 1
  }
}

/**
 * Upload the image files among `files` for `page` and make one image block
 * for each image that uploaded, in the files' order (FR-IMAGE-002,
 * FR-IMAGE-003). Files that are not images are ignored (FR-IMAGE-004). One
 * error names every image that did not upload; the others are unaffected
 * (FR-IMAGE-007).
 */
export async function uploadImageBlocks(
  files: readonly File[],
  page: DocumentId,
): Promise<PageSectionEntry[]> {
  const results = await Promise.all(
    imageFilesOf(files).map((file) => uploadImage(file, page)),
  )
  const errors = results.filter((result) => typeof result === 'string')
  if (errors.length > 0) showError(errors.join(' '))
  return results.filter((result) => typeof result !== 'string')
}

/**
 * Paste, drop, or pick image files into the open page: upload them, then add
 * their blocks where the caret was, as pasted blocks are placed
 * (FR-SECTION-075). A block is added only once its image uploaded
 * (FR-IMAGE-009), and never on a page the writer has left meanwhile.
 */
export function pasteImageFiles(
  sectionId: string,
  files: readonly File[],
  replaceEmpty: boolean,
  insert: InsertBlocks,
): void {
  if (imageFilesOf(files).length === 0) return
  if (!requirePageWrite()) return
  const page = routingState.selectedId
  if (!page) return
  void (async () => {
    const blocks = await uploadImageBlocks(files, page)
    if (blocks.length === 0 || routingState.selectedId !== page) return
    const anchor = findPageSection(sectionId)
    const placed = insert(blocks, replaceEmpty)
    if (!placed) {
      showError('The page could not take the images.')
      return
    }
    if (placed.replaced && anchor) forgetSectionState(anchor)
    touchSelectedDocument()
  })()
}

/**
 * FR-IMAGE-022, FR-IMAGE-023: let the readers of `document` read the images
 * of blocks pasted or duplicated into it. Best effort: a failure only warns,
 * the blocks stay.
 */
export async function shareImagesWith(
  blocks: readonly PageSectionEntry[],
  document: DocumentId,
): Promise<void> {
  const blobs = new Set<DocumentId>()
  for (const block of blocks) {
    if (block.type === 'image' && block.image) blobs.add(block.image.blob)
  }
  if (blobs.size === 0) return
  const results = await Promise.allSettled(
    [...blobs].map((blob) => addBlobReference(blob, document)),
  )
  if (results.some((result) => result.status === 'rejected')) {
    showWarning(
      'Some images may not be visible to other readers of this page.',
    )
  }
}
