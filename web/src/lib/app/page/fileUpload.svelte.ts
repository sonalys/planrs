import {
  cacheBlobData,
  dropQueuedUpload,
  QueueStorageError,
} from '@/lib/api/blobQueue'
import {
  ApiError,
  blobName,
  NetworkError,
  UnexpectedResponseError,
  uploadBlob,
} from '@/lib/api/client'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { touchSelectedDocument } from '@/lib/app/core/documents.svelte'
import { showError } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { shownPageBlocks } from '@/lib/collab/pageBlocks'
import { type DocumentId, newSectionId } from '@/lib/models/ids'
import {
  FILE_SIZE_LIMIT,
  type FileBlockConfig,
  isImageFile,
} from '@/lib/models/page/file'
import { imageDimension } from '@/lib/models/page/image'
import type { PageSectionEntry } from '@/lib/models/types'
import { pageDocumentState } from './pageDocument.svelte'
import {
  findPageSection,
  forgetSectionState,
  insertPageSectionsAt,
  pageSectionIndex,
  pageSectionsState,
} from './pageSections.svelte'

/** How long the browser may take to read an image file's natural dimensions. */
const SIZE_READ_TIMEOUT = 10_000

const DEFAULT_FILE_NAME = 'Untitled file'
const DEFAULT_MEDIA_TYPE = 'application/octet-stream'

class FileUploadState {
  /** FR-FILE-004: how many files are uploading right now. */
  uploading = $state(0)
}

export const fileUploadState = new FileUploadState()

type InsertBlocks = (
  sections: PageSectionEntry[],
  replaceEmpty: boolean,
) => { replaced: boolean } | null

interface UploadedFileEntry {
  file: File
  blob: DocumentId
  block: PageSectionEntry
  queued: boolean
}

let pickerInput: HTMLInputElement | null = null

/**
 * FR-FILE-001: open the system file picker accepting any file type and
 * multiple files. Cancelling it calls nothing and cleans up the hidden input.
 */
export function pickAnyFiles(onFiles: (files: File[]) => void): void {
  pickerInput?.remove()
  const input = document.createElement('input')
  input.type = 'file'
  input.multiple = true
  input.hidden = true
  input.dataset.filePicker = ''
  const finish = (): void => {
    input.remove()
    if (pickerInput === input) pickerInput = null
  }
  input.addEventListener(
    'change',
    () => {
      const files = input.files ? Array.from(input.files) : []
      finish()
      if (files.length > 0) onFiles(files)
    },
    { once: true },
  )
  input.addEventListener('cancel', finish, { once: true })
  document.body.append(input)
  pickerInput = input
  input.click()
}

function nameLabel(name: string): string {
  const trimmed = name.trim()
  return trimmed === '' ? 'a file' : `“${trimmed}”`
}

function fileLabel(file: File): string {
  return nameLabel(file.name)
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function fileLabels(files: readonly File[]): string {
  const labels = files.map(fileLabel)
  const last = labels.pop() ?? ''
  return labels.length === 0 ? last : `${labels.join(', ')} and ${last}`
}

function offline(): boolean {
  return (
    !connectionState.networkOnline ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  )
}

function tooLarge(file: File): string {
  return sentence(
    `${fileLabel(file)} is larger than the 50 MiB limit for files.`,
  )
}

/**
 * FR-FILE-004: human-readable upload error for refusals, server errors, or
 * unreadable answers.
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
  if (status === 403) return `${failed}: you cannot add files to this page.`
  if (status === 404) return `${failed}: the page was not found.`
  if (status >= 500) {
    return `${failed}: the server could not store it (error ${status}).`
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

interface StoredFileBlob {
  blob: DocumentId
  name: string
  mediaType: string
  size: number
  queued: boolean
}

/**
 * FR-FILE-002, FR-FILE-005: upload the file online (and populate the SHA-256
 * local blob cache), or fall back to queueing a pending blob document and
 * local bytes when offline or unreachable (`NetworkError`).
 */
async function storeFile(
  file: File,
  page: DocumentId,
): Promise<StoredFileBlob | string> {
  if (!offline()) {
    try {
      const uploaded = await uploadBlob(file, { document: page })
      void cacheBlobData(uploaded.id, file, {
        name: uploaded.name ?? file.name,
        mediaType: uploaded.media_type,
        owner: workspace.deviceOwner?.() ?? null,
      })
      return {
        blob: uploaded.id,
        name: blobName(uploaded.name ?? file.name) || DEFAULT_FILE_NAME,
        mediaType: uploaded.media_type || file.type || DEFAULT_MEDIA_TYPE,
        size:
          Number.isFinite(uploaded.size) && uploaded.size >= 0
            ? uploaded.size
            : file.size,
        queued: false,
      }
    } catch (error) {
      if (!(error instanceof NetworkError)) return uploadFailure(file, error)
    }
  }
  try {
    const blob = await workspace.queueBlobUpload(file, page)
    return {
      blob,
      name: blobName(file.name) || DEFAULT_FILE_NAME,
      mediaType: file.type || DEFAULT_MEDIA_TYPE,
      size: file.size,
      queued: true,
    }
  } catch (error) {
    return queueFailure(file, error)
  }
}

/**
 * Probe natural width and height for `image/*` files only, revoking the
 * temporary object URL as soon as the dimensions are read or timed out.
 */
function naturalImageSize(
  file: File,
): Promise<{ width: number; height: number } | null> {
  if (!isImageFile({ mediaType: file.type }) || typeof Image !== 'function') {
    return Promise.resolve(null)
  }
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

async function uploadOneFile(
  file: File,
  page: DocumentId,
): Promise<UploadedFileEntry | string> {
  // FR-FILE-003: never send or queue a file over the 50 MiB limit.
  if (file.size > FILE_SIZE_LIMIT) return tooLarge(file)
  fileUploadState.uploading += 1
  try {
    const [stored, dims] = await Promise.all([
      storeFile(file, page),
      naturalImageSize(file),
    ])
    if (typeof stored === 'string') return stored
    const config: FileBlockConfig = {
      blob: stored.blob,
      name: stored.name,
      mediaType: stored.mediaType,
      size: stored.size,
      ...(dims ?? {}),
    }
    const block: PageSectionEntry = {
      id: newSectionId(),
      type: 'file',
      file: config,
    }
    return {
      file,
      blob: stored.blob,
      queued: stored.queued,
      block,
    }
  } finally {
    fileUploadState.uploading -= 1
  }
}

/** Collect file-block blob ids currently present in the open page. */
function pageFileBlobs(): Set<string> {
  const blobs = new Set<string>()
  const doc = pageDocumentState.collabDoc
  const rawBlocks: unknown[] = doc
    ? shownPageBlocks(doc)
    : pageSectionsState.pageSections
  for (const entry of rawBlocks) {
    const block = entry as {
      type?: unknown
      file?: { blob?: unknown } | null
    }
    const blob = block.file?.blob
    if (block.type === 'file' && typeof blob === 'string') blobs.add(blob)
  }
  return blobs
}

async function placeFileBlocks(
  page: DocumentId,
  sectionId: string,
  entries: readonly UploadedFileEntry[],
  replaceEmpty: boolean,
  insert: InsertBlocks | null,
): Promise<string | null> {
  const files = entries.map((entry) => entry.file)
  const were = files.length === 1 ? 'was' : 'were'
  if (routingState.selectedId !== page) {
    const they = files.length === 1 ? 'it' : 'they'
    return sentence(
      `${fileLabels(files)} ${were} not added: you left the page before ${they} finished uploading.`,
    )
  }
  const blocks = entries.map((entry) => entry.block)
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

/**
 * FR-FILE-001–FR-FILE-005: upload or offline-queue arbitrary files and insert
 * their `file` blocks into the open page, preserving picker order.
 */
export function uploadFileBlocks(
  sectionId: string,
  files: readonly File[],
  replaceEmpty: boolean,
  insert: InsertBlocks | null,
): void {
  if (files.length === 0) return
  if (!requirePageWrite()) return
  const page = routingState.selectedId
  if (!page) return
  void (async () => {
    const results = await Promise.all(
      files.map((file) => uploadOneFile(file, page)),
    )
    const uploaded = results.filter(
      (result): result is UploadedFileEntry => typeof result !== 'string',
    )
    const errors = results.filter(
      (result): result is string => typeof result === 'string',
    )

    if (uploaded.length > 0) {
      const problem = await placeFileBlocks(
        page,
        sectionId,
        uploaded,
        replaceEmpty,
        insert,
      )
      let queued = uploaded.filter((entry) => entry.queued)
      if (problem) {
        errors.push(problem)
        const shown =
          routingState.selectedId === page ? pageFileBlobs() : new Set<string>()
        const dropped = queued.filter((entry) => !shown.has(entry.blob))
        await Promise.all(dropped.map((entry) => dropQueuedUpload(entry.blob)))
        queued = queued.filter((entry) => !dropped.includes(entry))
      }
      if (queued.length > 0 && !offline()) {
        void workspace.flushDocumentMutations()
      }
    }

    if (errors.length > 0) showError(errors.join(' '))
  })()
}
