import {
  addBlobReference,
  ApiError,
  NetworkError,
  UnexpectedResponseError,
  uploadBlob,
} from '@/lib/api/client'
import { imageFilesOf } from '@/lib/editor/imageFiles'
import { imageAltFromName, imageDimension } from '@/lib/models/image'
import { type DocumentId, newSectionId, tryDocumentId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { requirePageWrite } from './access.svelte'
import { touchSelectedDocument } from './documents.svelte'
import { showError } from './notices.svelte'
import {
  findPageSection,
  forgetSectionState,
  insertPageSectionsAt,
  pageSectionIndex,
  pageSectionsState,
} from './pageSections.svelte'
import { routingState } from './routing.svelte'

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
}

function fileLabel(file: File): string {
  const name = file.name.trim()
  return name === '' ? 'an image' : `“${name}”`
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** The images' names as one phrase: “a.png”, “b.png” and “c.png”. */
function fileLabels(files: readonly File[]): string {
  const labels = files.map(fileLabel)
  const last = labels.pop() ?? ''
  return labels.length === 0 ? last : `${labels.join(', ')} and ${last}`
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
    const [blob, size] = await Promise.all([
      uploadBlob(file, { document: page }),
      naturalSize(file),
    ])
    return {
      file,
      block: {
        id: newSectionId(),
        type: 'image',
        image: {
          blob: blob.id,
          ...(size ?? {}),
          alt: imageAltFromName(file.name),
        },
      },
    }
  } catch (error) {
    return uploadFailure(file, error)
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
  const index = pageSectionIndex(sectionId)
  const added = await insertPageSectionsAt(
    index >= 0 ? index + 1 : pageSectionsState.pageSections.length,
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
      if (problem) errors.push(problem)
    }
    if (errors.length > 0) showError(errors.join(' '))
  })()
}

/**
 * FR-IMAGE-022, FR-IMAGE-023: let the readers of `document` read the images
 * of blocks pasted or duplicated into it. Best effort: resolves to false when
 * a reference could not be added, and the blocks stay either way. The blocks
 * come from the clipboard or a stored page, so a blob id that is not a UUID
 * is never sent.
 */
export async function shareImagesWith(
  blocks: readonly PageSectionEntry[],
  document: DocumentId,
): Promise<boolean> {
  const blobs = new Set<DocumentId>()
  for (const block of blocks) {
    const blob = block.type === 'image' ? tryDocumentId(block.image?.blob) : null
    if (blob) blobs.add(blob)
  }
  if (blobs.size === 0) return true
  const results = await Promise.allSettled(
    [...blobs].map((blob) => addBlobReference(blob, document)),
  )
  return results.every((result) => result.status === 'fulfilled')
}
