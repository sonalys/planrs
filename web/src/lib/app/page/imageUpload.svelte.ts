import {
  dropQueuedUpload,
  QueueStorageError,
  type RejectedBlob,
} from '@/lib/api/blobQueue'
import {
  ApiError,
  NetworkError,
  UnexpectedResponseError,
} from '@/lib/api/client'
import { isSessionEndedError } from '@/lib/api/sessionEnd'
import { imageFilesOf } from '@/lib/editor/imageFiles'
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
import { workspace } from '@/lib/app/core/connection.svelte'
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

export const IMAGE_SIZE_LIMIT = 50 * 1024 * 1024

export const IMAGE_SHARE_WARNING =
  'Some images may not be visible to other readers of this page.'

const SIZE_READ_TIMEOUT = 10_000

class ImageUploadState {
  uploading = $state(0)
}

export const imageUploadState = new ImageUploadState()

type InsertBlocks = (
  sections: PageSectionEntry[],
  replaceEmpty: boolean,
) => { replaced: boolean } | null

interface UploadedImage {
  file: File
  block: PageSectionEntry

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

function nameLabels(names: readonly string[]): string {
  const labels = names.map(nameLabel)
  const last = labels.pop() ?? ''
  return labels.length === 0 ? last : `${labels.join(', ')} and ${last}`
}

function fileLabels(files: readonly File[]): string {
  return nameLabels(files.map((file) => file.name))
}

function tooLarge(file: File): string {
  return sentence(
    `${fileLabel(file)} is larger than the 50 MiB limit for images.`,
  )
}

function uploadFailure(file: File, error: unknown): string {
  const failed = `Could not upload ${fileLabel(file)}`
  if (error instanceof NetworkError) {
    return `${failed}: no connection to the server.`
  }
  if (error instanceof UnexpectedResponseError) {
    return `${failed}: the server gave an answer the page cannot read.`
  }
  if (isSessionEndedError(error)) return `${failed}: you are signed out.`
  if (!(error instanceof ApiError)) return `${failed}.`
  const { status } = error
  if (status === 413) return tooLarge(file)
  if (error.acknowledged && status === 403) {
    return `${failed}: you cannot add images to this page.`
  }
  if (status === 404) return `${failed}: the page was not found.`
  if (status >= 500 || status === 401 || status === 403) {
    return `${failed}: no connection to the server.`
  }
  return `${failed}: the server refused it (error ${status}).`
}

function queueFailure(file: File, error: unknown): string {
  if (error instanceof QueueStorageError) {
    return `Could not keep ${fileLabel(file)} on this device to upload later: its storage is full or unavailable.`
  }
  if (error instanceof ApiError && error.status < 400) {
    return `Could not upload ${fileLabel(file)}: the server refused it.`
  }
  return uploadFailure(file, error)
}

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
  try {
    const stored = await workspace.uploadBlob(file, page)
    if (!stored.queued) {
      return {
        blob: stored.id,
        queued: false,
        uploaded: {
          name: stored.name ?? file.name,
          mediaType: stored.media_type,
          size: stored.size,
          sha256: stored.sha256 ?? '',
        },
      }
    }
    return { blob: stored.id, queued: true }
  } catch (error) {
    return queueFailure(file, error)
  }
}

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
      finish(
        width !== undefined && height !== undefined ? { width, height } : null,
      )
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
  if (file.size > IMAGE_SIZE_LIMIT) return tooLarge(file)
  imageUploadState.uploading += 1
  try {
    const [stored, size] = await Promise.all([
      storeImage(file, page),
      naturalSize(file),
    ])
    if (typeof stored === 'string') return stored
    if (stored.uploaded) {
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

export interface UploadedImageFile {
  file: File

  image: ImageBlockConfig

  queued: boolean
}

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
        const shown =
          routingState.selectedId === page
            ? pageImageBlobs()
            : new Set<string>()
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
      if (queued.length > 0) {
        void workspace.flushDocumentMutations()
      }
    }
    if (errors.length > 0) showError(errors.join(' '))
  })()
}

async function shareImage(
  blob: DocumentId,
  document: DocumentId,
): Promise<boolean> {
  try {
    await workspace.addBlobReference(blob, document)
    return true
  } catch {
    return false
  }
}

function blockBlob(block: PageSectionEntry): DocumentId | null {
  if (block.type === 'image') return tryDocumentId(block.image?.blob)
  if (block.type === 'file') return tryDocumentId(block.file?.blob)
  if (block.type === 'link') return tryDocumentId(linkImageBlob(block.link))
  return null
}

export function canvasBlockBlobs(blocks: readonly CoreBlock[]): DocumentId[] {
  const blobs = new Set<DocumentId>()
  for (const block of blocks) {
    const canvasBlock = readCanvasBlock(block[CANVAS_BLOCK_PROPERTY])
    if (!canvasBlock) continue
    if (canvasBlock.type === 'image') {
      const id = tryDocumentId(canvasBlock.image.blob)
      if (id) blobs.add(id)
    } else if (canvasBlock.type === 'file') {
      const id = tryDocumentId(canvasBlock.file.blob)
      if (id) blobs.add(id)
    } else if (canvasBlock.type === 'link') {
      const id = tryDocumentId(linkImageBlob(canvasBlock.link))
      if (id) blobs.add(id)
    }
  }
  return [...blobs]
}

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
