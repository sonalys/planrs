import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api/client'
import { type DocumentId, documentId, newDocumentId, newSectionId } from '@/lib/models/ids'
import type { QueuedImageStatus } from '@/lib/models/page/image'
import type { Page, PageSectionEntry, UploadedBlobItem } from '@/lib/models/types'

/*
 * Requirements: FR-IMAGE-001, FR-IMAGE-066–FR-IMAGE-068, FR-FILE-001,
 * FR-FILE-016–FR-FILE-018. Verifies the uploaded-blob picker portal state
 * machine routed through `WorkspaceClient` GraphQL online and offline:
 * search debouncing, keyset pagination, live queue status updates,
 * existing-blob insertion + dimension caching + referrer registration,
 * new-file upload handoff, and boot warm-up.
 */

const fake = {
  canWrite: true,
  selectedId: documentId('0190a000-0000-7000-8000-0000000000e1') as DocumentId | null,
  networkOnline: true,
  deviceOwner: 'u-ada' as string | null,
}

const queryUploadedBlobs = vi.fn<(...args: unknown[]) => unknown>()
const rememberUploadedBlob = vi.fn<(...args: unknown[]) => Promise<void>>(async () => {})
const uploadedBlobDimensions = vi.fn<
  (id: DocumentId) => Promise<{ width: number; height: number } | null>
>(async () => null)
const warmUploadedBlobs = vi.fn(async () => {})
const queuedImageStatus = vi.fn<(id: DocumentId) => QueuedImageStatus | null>(() => 'waiting')
const queueListeners = new Set<
  (blob: DocumentId, event: 'uploading' | 'waiting' | 'sent' | 'dropped') => void
>()
const pasteImageFiles = vi.fn<(...args: unknown[]) => unknown>()
const uploadFileBlocks = vi.fn<(...args: unknown[]) => unknown>()
const shareImagesWith = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true)
const insertPageSectionsAt = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true)
const forgetSectionState = vi.fn<(...args: unknown[]) => void>()
const touchSelectedDocument = vi.fn()
const showError = vi.fn()
const showWarning = vi.fn()

vi.mock('@/lib/api/blobQueue', () => ({
  queuedImageStatus: (id: DocumentId) => queuedImageStatus(id),
  watchBlobQueue: (
    listener: (blob: DocumentId, event: 'uploading' | 'waiting' | 'sent' | 'dropped') => void,
  ) => {
    queueListeners.add(listener)
    return () => queueListeners.delete(listener)
  },
}))

vi.mock('@/lib/app/core/access.svelte', () => ({
  requirePageWrite: () => fake.canWrite,
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  connectionState: {
    get networkOnline() {
      return fake.networkOnline
    },
  },
  workspace: {
    deviceOwner: () => fake.deviceOwner,
    queryUploadedBlobs: (...args: unknown[]) => queryUploadedBlobs(...args),
    rememberUploadedBlob: (...args: unknown[]) => rememberUploadedBlob(...args),
    uploadedBlobDimensions: (id: DocumentId) => uploadedBlobDimensions(id),
    warmUploadedBlobs: () => warmUploadedBlobs(),
  },
}))

vi.mock('@/lib/app/core/documents.svelte', () => ({
  touchSelectedDocument: () => touchSelectedDocument(),
}))

vi.mock('@/lib/app/core/notices.svelte', () => ({
  showError: (message: string) => showError(message),
  showWarning: (message: string) => showWarning(message),
}))

vi.mock('@/lib/app/core/routing.svelte', () => ({
  routingState: {
    get selectedId() {
      return fake.selectedId
    },
  },
}))

vi.mock('./fileUpload.svelte', () => ({
  uploadFileBlocks: (...args: unknown[]) => uploadFileBlocks(...args),
}))

vi.mock('./imageUpload.svelte', () => ({
  IMAGE_SHARE_WARNING: 'Some images may not be visible to other readers of this page.',
  pasteImageFiles: (...args: unknown[]) => pasteImageFiles(...args),
  shareImagesWith: (...args: unknown[]) => shareImagesWith(...args),
}))

vi.mock('./pageSections.svelte', () => ({
  findPageSection: () => undefined,
  forgetSectionState: (...args: unknown[]) => forgetSectionState(...args),
  insertPageSectionsAt: (...args: unknown[]) => insertPageSectionsAt(...args),
  pageSectionIndex: () => 0,
  pageSectionsState: { pageSections: [] },
}))

const {
  blobPickerState,
  closeBlobPicker,
  loadMoreBlobs,
  openBlobPicker,
  selectExistingBlob,
  setBlobPickerQuery,
  uploadNewFromPicker,
  warmUserBlobCatalog,
} = await import('./blobPicker.svelte')

const PAGE = documentId('0190a000-0000-7000-8000-0000000000e1')

function blobItem(
  id: DocumentId,
  name: string | null,
  mediaType = 'image/png',
  queued = false,
): UploadedBlobItem {
  return {
    id,
    name,
    media_type: mediaType,
    size: 512,
    sha256: queued ? '' : 'ab'.repeat(32),
    created_at: '2026-06-01T12:00:00Z',
    queued,
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  fake.canWrite = true
  fake.selectedId = PAGE
  fake.networkOnline = true
  fake.deviceOwner = 'u-ada'
  queryUploadedBlobs.mockReset().mockResolvedValue({
    page: { items: [], next_cursor: null } satisfies Page<UploadedBlobItem>,
    fromServer: true,
  })
  rememberUploadedBlob.mockClear()
  uploadedBlobDimensions.mockReset().mockResolvedValue(null)
  warmUploadedBlobs.mockClear()
  queuedImageStatus.mockReset().mockReturnValue('waiting')
  queueListeners.clear()
  pasteImageFiles.mockReset()
  uploadFileBlocks.mockReset()
  shareImagesWith.mockReset().mockResolvedValue(true)
  insertPageSectionsAt.mockReset().mockResolvedValue(true)
  forgetSectionState.mockReset()
  touchSelectedDocument.mockReset()
  showError.mockReset()
  showWarning.mockReset()
})

afterEach(() => {
  closeBlobPicker()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('blobPicker GraphQL listing, pagination, and queue updates', () => {
  // FR-IMAGE-001, FR-IMAGE-067
  it('opens in image mode, routes through WorkspaceClient, tracks queue status, and paginates', async () => {
    const serverId = newDocumentId()
    const queuedId = newDocumentId()
    queryUploadedBlobs.mockResolvedValueOnce({
      page: {
        items: [
          blobItem(queuedId, 'Offline Photo.png', 'image/png', true),
          blobItem(serverId, 'Diagram.png', 'image/png', false),
        ],
        next_cursor: `2026-06-01T12:00:00Z|${serverId}`,
      },
      fromServer: true,
    })

    openBlobPicker('image', newSectionId(), true, null)
    await flushMicrotasks()

    expect(queryUploadedBlobs).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'image', q: '', before: null, limit: 24 }),
    )
    expect(blobPickerState.offlineMode).toBe(false)
    expect(blobPickerState.items.map((item) => [item.id, item.queued])).toEqual([
      [queuedId, true],
      [serverId, false],
    ])

    // Live queue transitions update item status in place.
    for (const listener of queueListeners) listener(queuedId, 'uploading')
    expect(blobPickerState.items[0]?.queueStatus).toBe('uploading')
    for (const listener of queueListeners) listener(queuedId, 'sent')
    expect(blobPickerState.items[0]?.queued).toBe(false)
    expect(blobPickerState.items[0]?.queueStatus).toBeNull()

    // Keyset pagination passes `before` and appends without duplicates.
    const olderId = newDocumentId()
    queryUploadedBlobs.mockResolvedValueOnce({
      page: {
        items: [
          blobItem(serverId, 'Diagram.png'),
          blobItem(olderId, 'Older.png'),
        ],
        next_cursor: null,
      },
      fromServer: true,
    })
    loadMoreBlobs()
    await flushMicrotasks()

    expect(queryUploadedBlobs).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'image',
        before: `2026-06-01T12:00:00Z|${serverId}`,
      }),
    )
    expect(blobPickerState.items.map((item) => item.id)).toEqual([
      queuedId,
      serverId,
      olderId,
    ])
    expect(blobPickerState.nextCursor).toBeNull()
  })

  // FR-IMAGE-067, FR-FILE-017: debounced search online and immediate flush on Enter.
  it('debounces online search queries and supports immediate submission', async () => {
    vi.useFakeTimers()
    openBlobPicker('file', newSectionId(), false, null)
    await flushMicrotasks()
    expect(queryUploadedBlobs).toHaveBeenCalledTimes(1)
    expect(queryUploadedBlobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'all' }),
    )

    setBlobPickerQuery('bud')
    setBlobPickerQuery('budget')
    expect(queryUploadedBlobs).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(180)
    await flushMicrotasks()
    expect(queryUploadedBlobs).toHaveBeenCalledTimes(2)
    expect(queryUploadedBlobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'all', q: 'budget' }),
    )

    setBlobPickerQuery('roadmap', true)
    await flushMicrotasks()
    expect(queryUploadedBlobs).toHaveBeenCalledTimes(3)
    expect(queryUploadedBlobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'all', q: 'roadmap' }),
    )
  })

  // FR-IMAGE-068, FR-FILE-018: reflects `fromServer: false` as offline mode
  // and surfaces GraphQL/API errors inline.
  it('sets offlineMode when WorkspaceClient answers locally and shows ApiError inline', async () => {
    const localId = newDocumentId()
    queryUploadedBlobs.mockResolvedValueOnce({
      page: {
        items: [blobItem(localId, 'Cached.pdf', 'application/pdf')],
        next_cursor: null,
      },
      fromServer: false,
    })

    openBlobPicker('file', newSectionId(), false, null)
    await flushMicrotasks()

    expect(blobPickerState.offlineMode).toBe(true)
    expect(blobPickerState.error).toBeNull()
    expect(blobPickerState.items.map((item) => item.id)).toEqual([localId])

    queryUploadedBlobs.mockRejectedValueOnce(new ApiError(500, 'boom', 'INTERNAL'))
    setBlobPickerQuery('fail', true)
    await flushMicrotasks()
    expect(blobPickerState.error).toContain('500')
  })

  // FR-IMAGE-001, FR-FILE-001: read-only pages never open the portal.
  it('refuses to open when the page is read-only', () => {
    fake.canWrite = false
    openBlobPicker('image', newSectionId(), true, null)
    expect(blobPickerState.open).toBeNull()
    expect(queryUploadedBlobs).not.toHaveBeenCalled()
  })
})

describe('blobPicker selecting existing uploads and uploading new files', () => {
  // FR-IMAGE-066
  it('inserts an existing image block, caches dimensions, registers referrer, and warns on refusal', async () => {
    const blob = newDocumentId()
    const inserted: PageSectionEntry[] = []
    const insert = vi.fn((sections: PageSectionEntry[]) => {
      inserted.push(...sections)
      return { replaced: true }
    })
    shareImagesWith.mockResolvedValueOnce(false)

    openBlobPicker('image', newSectionId(), true, insert)
    await flushMicrotasks()

    await selectExistingBlob(
      {
        ...blobItem(blob, 'Floor Plan.png', 'image/png'),
        queued: false,
        queueStatus: null,
      },
      { width: 640, height: 480 },
    )

    expect(blobPickerState.open).toBeNull()
    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({
      type: 'image',
      image: { blob, width: 640, height: 480, alt: 'Floor Plan' },
    })
    expect(rememberUploadedBlob).toHaveBeenCalledWith(
      expect.objectContaining({ id: blob, width: 640, height: 480, owner: 'u-ada' }),
    )
    expect(shareImagesWith).toHaveBeenCalledWith(inserted, PAGE)
    expect(showWarning).toHaveBeenCalledTimes(1)
    expect(touchSelectedDocument).toHaveBeenCalledTimes(1)
  })

  // FR-FILE-016
  it('inserts an existing file block with metadata fallback and registers referrer', async () => {
    const blob = newDocumentId()
    const inserted: PageSectionEntry[] = []
    const insert = vi.fn((sections: PageSectionEntry[]) => {
      inserted.push(...sections)
      return { replaced: false }
    })

    openBlobPicker('file', newSectionId(), false, insert)
    await flushMicrotasks()

    await selectExistingBlob({
      ...blobItem(blob, null, 'application/pdf'),
      size: 4096,
      queued: false,
      queueStatus: null,
    })

    expect(inserted[0]).toMatchObject({
      type: 'file',
      file: {
        blob,
        name: 'Untitled file',
        mediaType: 'application/pdf',
        size: 4096,
      },
    })
    expect(shareImagesWith).toHaveBeenCalledWith(inserted, PAGE)
    expect(showWarning).not.toHaveBeenCalled()
  })

  // FR-IMAGE-001, FR-FILE-001
  it('validates image uploads in image mode and forwards valid uploads to upload pipelines', async () => {
    const section = newSectionId()
    const insert = vi.fn(() => ({ replaced: true }))
    openBlobPicker('image', section, true, insert)
    await flushMicrotasks()

    uploadNewFromPicker([new File(['hi'], 'doc.pdf', { type: 'application/pdf' })])
    expect(blobPickerState.open).not.toBeNull()
    expect(blobPickerState.uploadError).toContain('image file')
    expect(blobPickerState.error).toBeNull()
    expect(pasteImageFiles).not.toHaveBeenCalled()

    const img = new File(['png'], 'pic.png', { type: 'image/png' })
    uploadNewFromPicker([img])
    expect(blobPickerState.open).toBeNull()
    expect(blobPickerState.items).toEqual([])
    expect(blobPickerState.query).toBe('')
    expect(blobPickerState.nextCursor).toBeNull()
    expect(blobPickerState.uploadError).toBeNull()
    expect(pasteImageFiles).toHaveBeenCalledWith(section, [img], true, insert)

    const pdf = new File(['pdf'], 'spec.pdf', { type: 'application/pdf' })
    openBlobPicker('file', section, false, insert)
    await flushMicrotasks()
    uploadNewFromPicker([pdf])
    expect(blobPickerState.open).toBeNull()
    expect(uploadFileBlocks).toHaveBeenCalledWith(section, [pdf], false, insert)
  })

  // FR-IMAGE-066, FR-IMAGE-067: guards loadMore during search debounce and
  // aborts selection if the user navigated away while resolving dimensions.
  it('blocks loadMore during search debounce and aborts selection after page navigation', async () => {
    const first = newDocumentId()
    queryUploadedBlobs.mockResolvedValueOnce({
      page: {
        items: [blobItem(first, 'One.png', 'image/png')],
        next_cursor: '2026-06-01T10:00:00Z|' + first,
      },
      fromServer: true,
    })

    const insert = vi.fn(() => ({ replaced: false }))
    openBlobPicker('image', newSectionId(), false, insert)
    await flushMicrotasks()
    expect(queryUploadedBlobs).toHaveBeenCalledTimes(1)

    // Typing starts the 180ms debounce timer; loadMore must not send the new
    // query with the old cursor while the timer is pending.
    setBlobPickerQuery('arch')
    loadMoreBlobs()
    expect(queryUploadedBlobs).toHaveBeenCalledTimes(1)

    // Navigating away while awaiting `uploadedBlobDimensions` must abort insert.
    let resolveDims: (dims: { width: number; height: number } | null) => void =
      () => {}
    uploadedBlobDimensions.mockImplementationOnce(
      () => new Promise((resolve) => (resolveDims = resolve)),
    )
    const pending = selectExistingBlob({
      ...blobItem(first, 'One.png', 'image/png'),
      queued: false,
      queueStatus: null,
    })
    fake.selectedId = newDocumentId()
    resolveDims({ width: 400, height: 300 })
    await pending

    expect(insert).not.toHaveBeenCalled()
    expect(showError).toHaveBeenCalledWith(
      'Could not insert that file: you left the page before choosing it.',
    )
  })

  // FR-IMAGE-068, FR-FILE-018: boot warm-up delegates to WorkspaceClient.
  it('delegates catalog warm-up to workspace.warmUploadedBlobs', async () => {
    await warmUserBlobCatalog()
    expect(warmUploadedBlobs).toHaveBeenCalledTimes(1)
  })
})
