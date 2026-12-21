import { dropQueuedUpload, QueueStorageError } from '@/lib/api/blobQueue'
import {
  ApiError,
  blobName,
  NetworkError,
  UnexpectedResponseError,
} from '@/lib/api/client'
import { isSessionEndedError } from '@/lib/api/sessionEnd'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import { workspace } from '@/lib/app/core/connection.svelte'
import { touchSelectedDocument } from '@/lib/app/core/documents.svelte'
import { showError } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { type DocumentId, newSectionId } from '@/lib/models/ids'
import {
  FILE_SIZE_LIMIT,
  type FileBlockConfig,
  isImageFile,
} from '@/lib/models/page/file'
import { imageDimension } from '@/lib/models/page/image'
import type { PageSectionEntry } from '@/lib/models/types'
import {
  findPageSection,
  forgetSectionState,
  insertPageSectionsAt,
  pageSectionIndex,
  pageSectionsState,
} from './pageSections.svelte'

const SIZE_READ_TIMEOUT = 10_000

const DEFAULT_FILE_NAME = 'Untitled file'
const DEFAULT_MEDIA_TYPE = 'application/octet-stream'

class FileUploadState {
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

function tooLarge(file: File): string {
  return sentence(
    `${fileLabel(file)} is larger than the 50 MiB limit for files.`,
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
    return `${failed}: you cannot add files to this page.`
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

interface StoredFileBlob {
  blob: DocumentId
  name: string

  rawName: string | null
  mediaType: string
  size: number
  sha256: string
  queued: boolean
}

async function storeFile(
  file: File,
  page: DocumentId,
): Promise<StoredFileBlob | string> {
  try {
    const stored = await workspace.uploadBlob(file, page)
    const rawName = blobName(stored.name ?? file.name) || null
    return {
      blob: stored.id,
      name: rawName ?? DEFAULT_FILE_NAME,
      rawName,
      mediaType: stored.media_type || file.type || DEFAULT_MEDIA_TYPE,
      size:
        Number.isFinite(stored.size) && stored.size >= 0
          ? stored.size
          : file.size,
      sha256: stored.sha256 ?? '',
      queued: stored.queued,
    }
  } catch (error) {
    return queueFailure(file, error)
  }
}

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
  if (file.size > FILE_SIZE_LIMIT) return tooLarge(file)
  fileUploadState.uploading += 1
  try {
    const [stored, dims] = await Promise.all([
      storeFile(file, page),
      naturalImageSize(file),
    ])
    if (typeof stored === 'string') return stored
    if (!stored.queued) {
      void workspace.rememberUploadedBlob?.({
        id: stored.blob,
        name: stored.rawName,
        media_type: stored.mediaType,
        size: stored.size,
        sha256: stored.sha256,
        created_at: new Date().toISOString(),
        owner: workspace.deviceOwner?.() ?? null,
        ...(dims ?? {}),
      })
    }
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

function pageFileBlobs(): Set<string> {
  const blobs = new Set<string>()
  for (const section of pageSectionsState.pageSections) {
    if (section.type === 'file' && typeof section.file?.blob === 'string') {
      blobs.add(section.file.blob)
    }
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

export interface UploadedFileBlock {
  file: File
  blob: DocumentId
  block: PageSectionEntry
  queued: boolean
}

export async function uploadFileEntries(
  files: readonly File[],
  page: DocumentId,
): Promise<{ uploaded: UploadedFileBlock[]; errors: string[] }> {
  const results = await Promise.all(
    files.map((file) => uploadOneFile(file, page)),
  )
  return {
    uploaded: results.filter(
      (result): result is UploadedFileEntry => typeof result !== 'string',
    ),
    errors: results.filter((result): result is string => typeof result === 'string'),
  }
}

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
    const { uploaded, errors } = await uploadFileEntries(files, page)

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
      if (queued.length > 0) {
        void workspace.flushDocumentMutations()
      }
    }

    if (errors.length > 0) showError(errors.join(' '))
  })()
}
