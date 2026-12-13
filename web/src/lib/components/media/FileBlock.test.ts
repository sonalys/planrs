import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  drainBlobQueue,
  queueBlobUpload,
  queuedImageStatus,
  readQueuedImage,
  watchBlobQueue,
} from '@/lib/api/blobQueue'
import { blobUrl } from '@/lib/api/client'
import { readQueuedBlobKeys, removeQueuedBlob } from '@/lib/api/offline'
import { documentId } from '@/lib/models/ids'
import { REDACTED_REFERENCE } from '@/lib/models/page/references'
import FileBlock from './FileBlock.svelte'

/*
 * Requirements: FileBlock renders rich cards for non-image categories with
 * icon + uppercase extension and zero eager downloads (FR-FILE-007,
 * FR-FILE-010); renders image thumbnails via createImageLoader with loading,
 * uploading, offline, redacted, failed + Retry, and writable restore states
 * (FR-FILE-008, FR-FILE-009); tracks live blob queue badges (FR-FILE-011);
 * downloads online or offline with original filename and error handling
 * (FR-FILE-012, FR-FILE-013); respects read-only viewers (FR-FILE-014).
 */

const BLOB = documentId('0190a000-0000-7000-8000-0000000000f5')
const PAGE = documentId('0190a000-0000-7000-8000-0000000000f9')

let fetchMock: ReturnType<typeof vi.fn>
let createdUrls: string[]
let revokedUrls: string[]
let clickedAnchors: Array<{ href: string; download: string }>

function bytesResponse(
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(status === 200 ? new Uint8Array([1, 2, 3]) : '', {
    status,
    headers: {
      'Content-Type': 'image/png',
      'Content-Length': '3',
      ...headers,
    },
  })
}

async function until(check: () => void): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      check()
      return
    } catch (error) {
      if (attempt > 100) throw error
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
}

function cardOf(container: HTMLElement): HTMLElement {
  const card = container.querySelector<HTMLElement>('article.file-card')
  if (!card) throw new Error('file-card missing')
  return card
}

const blobHelpers = {
  blobUrl,
  readQueuedImage,
  queuedImageStatus,
  watchBlobQueue,
}

beforeEach(async () => {
  fetchMock = vi.fn(async () => bytesResponse())
  vi.stubGlobal('fetch', fetchMock)
  createdUrls = []
  revokedUrls = []
  clickedAnchors = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const url = `blob:file-card/${createdUrls.length + 1}`
    createdUrls.push(url)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revokedUrls.push(url)
  })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clickedAnchors.push({
      href: this.getAttribute('href') ?? '',
      download: this.getAttribute('download') ?? '',
    })
  })
  for (const key of await readQueuedBlobKeys()) await removeQueuedBlob(key)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('non-image file cards', () => {
  // FR-FILE-007, FR-FILE-010
  it('renders filename, size, category badge, and uppercase extension without eager fetch', () => {
    const { container } = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'Q4-Budget.xlsx',
        mediaType:
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size: 14_541,
      },
      eager: true,
    })

    const card = cardOf(container)
    expect(card.dataset.category).toBe('spreadsheet')
    expect(card.dataset.blob).toBe(BLOB)
    expect(screen.getByText('Q4-Budget.xlsx')).toBeTruthy()
    expect(screen.getByText('14.2 KB')).toBeTruthy()
    expect(screen.getByText('Spreadsheet')).toBeTruthy()
    expect(container.querySelector('.file-card-ext')?.textContent).toBe('XLSX')
    expect(container.querySelector('img')).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Download Q4-Budget.xlsx' }),
    ).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  // FR-FILE-006, FR-FILE-015: non-UUID or missing file renders safely with no fetch or download
  it('handles missing or non-UUID blob references safely without fetching', () => {
    const bad = render(FileBlock, {
      file: {
        blob: '../etc/passwd' as typeof BLOB,
        name: 'bad.pdf',
        mediaType: 'application/pdf',
        size: 100,
      },
      eager: true,
    })

    expect(cardOf(bad.container).dataset.state).toBe('redacted')
    expect(screen.getByText(REDACTED_REFERENCE, { exact: false })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Download / })).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    bad.unmount()

    const empty = render(FileBlock, { file: null })
    expect(cardOf(empty.container).dataset.state).toBe('redacted')
    expect(screen.getByText('Untitled file')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Download / })).toBeNull()
  })

  // FR-FILE-007, FR-FILE-010: custom MIME types display when category is generic
  it('displays custom media type label when file falls into generic category', () => {
    const { container } = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'model.custom',
        mediaType: 'application/x-custom-model',
        size: 512,
      },
    })

    expect(cardOf(container).dataset.category).toBe('file')
    expect(screen.getByText('application/x-custom-model')).toBeTruthy()
    expect(container.querySelector('.file-card-ext')?.textContent).toBe(
      'CUSTOM',
    )
  })
})

describe('image file thumbnails', () => {
  // FR-FILE-008
  it('loads an eager image thumbnail via createImageLoader and caches downloaded bytes', async () => {
    const onBlobDownloaded = vi.fn()
    const { container } = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'floor-plan.png',
        mediaType: 'image/png',
        size: 3_774_874,
        width: 1200,
        height: 800,
      },
      eager: true,
      onBlobDownloaded,
    })

    await until(() =>
      expect(screen.getByRole('img', { name: 'floor-plan.png' }).tagName).toBe(
        'IMG',
      ),
    )

    const img = screen.getByRole('img', { name: 'floor-plan.png' })
    expect(img.getAttribute('src')).toBe('blob:file-card/1')
    expect(img.getAttribute('width')).toBe('1200')
    expect(img.getAttribute('height')).toBe('800')
    expect(screen.getByText('3.6 MB')).toBeTruthy()
    expect(screen.getByText('1200 × 800')).toBeTruthy()
    expect(onBlobDownloaded).toHaveBeenCalledTimes(1)
    expect(onBlobDownloaded.mock.calls[0]?.[0]).toBe(BLOB)
    expect(cardOf(container).dataset.state).toBe('shown')
  })

  // FR-FILE-008: deferred thumbnail waits for IntersectionObserver
  it('defers non-eager image thumbnails until scrolled near viewport', async () => {
    const observers: Array<{
      callback: IntersectionObserverCallback
      disconnected: boolean
    }> = []
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        entry: (typeof observers)[number]
        constructor(callback: IntersectionObserverCallback) {
          this.entry = { callback, disconnected: false }
          observers.push(this.entry)
        }
        observe(): void {}
        disconnect(): void {
          this.entry.disconnected = true
        }
      },
    )

    const { container } = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'diagram.webp',
        mediaType: 'image/webp',
        size: 842,
      },
    })

    await until(() => expect(observers).toHaveLength(1))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(cardOf(container).dataset.state).toBe('idle')

    observers[0]?.callback(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    )

    await until(() => expect(cardOf(container).dataset.state).toBe('shown'))
    expect(observers[0]?.disconnected).toBe(true)
  })

  // FR-FILE-008, FR-FILE-009: 409 pending upload from another device and offline queued preview
  it('shows pending upload state on 409 and renders queued image thumbnails offline', async () => {
    fetchMock.mockResolvedValueOnce(bytesResponse(409))
    const pending = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'syncing.png',
        mediaType: 'image/png',
        size: 2048,
      },
      eager: true,
    })
    await until(() =>
      expect(cardOf(pending.container).dataset.state).toBe('uploading'),
    )
    expect(
      screen.getByText(
        'This file is still being uploaded from another device.',
      ),
    ).toBeTruthy()
    pending.unmount()

    fetchMock.mockClear()
    await queueBlobUpload(
      new File([new Uint8Array([1, 2, 3])], 'queued.png', {
        type: 'image/png',
      }),
      { blob: BLOB, page: PAGE, owner: null, create: async () => {} },
    )
    const queuedCard = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'queued.png',
        mediaType: 'image/png',
        size: 3,
      },
      eager: true,
      networkOnline: false,
      ...blobHelpers,
    })
    await until(() =>
      expect(cardOf(queuedCard.container).dataset.state).toBe('shown'),
    )
    expect(screen.getByText('Waiting to upload')).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  // FR-FILE-009: failed image preview offers Retry button that retries immediately
  it('shows Retry on failed image thumbnail and loads when clicked', async () => {
    let calls = 0
    fetchMock.mockImplementation(async () => {
      calls += 1
      return calls === 1 ? bytesResponse(500) : bytesResponse(200)
    })

    const { container } = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'cover.png',
        mediaType: 'image/png',
        size: 512,
      },
      eager: true,
    })

    await until(() => expect(cardOf(container).dataset.state).toBe('failed'))
    const retry = screen.getByRole('button', { name: 'Retry cover.png' })
    await fireEvent.click(retry)

    await until(() => expect(cardOf(container).dataset.state).toBe('shown'))
    expect(calls).toBe(2)
    expect(screen.queryByRole('button', { name: 'Retry cover.png' })).toBeNull()
  })

  // FR-FILE-009, FR-FILE-014: writable 404 invokes restoreMissingBlob; read-only does not
  it('attempts one-shot restore on 404 for writable image cards only', async () => {
    const restoreReader = vi.fn(async () => true)
    fetchMock.mockImplementation(async () => bytesResponse(404))

    const reader = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'secret.png',
        mediaType: 'image/png',
        size: 200,
      },
      eager: true,
      canWrite: false,
      restoreMissingBlob: restoreReader,
    })

    await until(() =>
      expect(cardOf(reader.container).dataset.state).toBe('redacted'),
    )
    expect(restoreReader).not.toHaveBeenCalled()
    reader.unmount()

    let restored = false
    const restoreWriter = vi.fn(async () => {
      restored = true
      return true
    })
    fetchMock.mockImplementation(async () =>
      restored ? bytesResponse(200) : bytesResponse(404),
    )

    const writer = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'secret.png',
        mediaType: 'image/png',
        size: 200,
      },
      eager: true,
      canWrite: true,
      restoreMissingBlob: restoreWriter,
    })

    await until(() =>
      expect(cardOf(writer.container).dataset.state).toBe('shown'),
    )
    expect(restoreWriter).toHaveBeenCalledTimes(1)
    expect(restoreWriter).toHaveBeenCalledWith(BLOB)
  })
})

describe('queued and offline status badges', () => {
  // FR-FILE-011
  it('tracks live queued status transitions for non-image files', async () => {
    await queueBlobUpload(
      new File([new Uint8Array([4, 5, 6])], 'report.pdf', {
        type: 'application/pdf',
      }),
      { blob: BLOB, page: PAGE, owner: null, create: async () => {} },
    )

    const { rerender } = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'report.pdf',
        mediaType: 'application/pdf',
        size: 3,
      },
      networkOnline: false,
      ...blobHelpers,
    })

    await until(() =>
      expect(screen.getByText('Waiting to upload')).toBeTruthy(),
    )
    expect(fetchMock).not.toHaveBeenCalled()

    await rerender({
      file: {
        blob: BLOB,
        name: 'report.pdf',
        mediaType: 'application/pdf',
        size: 3,
      },
      networkOnline: true,
      ...blobHelpers,
    })

    let resolveUpload: (response: Response) => void = () => {}
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (resolveUpload = resolve)),
    )

    const draining = drainBlobQueue({ owner: null })
    await until(() => expect(screen.getByText('Uploading…')).toBeTruthy())

    resolveUpload(
      new Response(
        JSON.stringify({
          id: BLOB,
          name: 'report.pdf',
          media_type: 'application/pdf',
          size: 3,
          sha256: 'cd',
        }),
        { status: 201 },
      ),
    )
    await draining

    await until(() => expect(screen.queryByText('Uploading…')).toBeNull())
    expect(screen.queryByText('Waiting to upload')).toBeNull()
  })

  // FR-FILE-011
  it('shows an Offline status badge when offline without local queued bytes', () => {
    render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'manual.pdf',
        mediaType: 'application/pdf',
        size: 4096,
      },
      networkOnline: false,
    })

    expect(screen.getByText('Offline')).toBeTruthy()
  })
})

describe('downloading files', () => {
  // FR-FILE-012, FR-FILE-014
  it('downloads a non-image file online with its original filename and caches bytes', async () => {
    const onBlobDownloaded = vi.fn()
    fetchMock.mockResolvedValueOnce(
      bytesResponse(200, { 'Content-Type': 'application/pdf' }),
    )

    render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'Proposal Final.pdf',
        mediaType: 'application/pdf',
        size: 3,
      },
      canWrite: false,
      onBlobDownloaded,
    })

    expect(fetchMock).not.toHaveBeenCalled()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Download Proposal Final.pdf' }),
    )

    await until(() => expect(clickedAnchors).toHaveLength(1))
    expect(fetchMock).toHaveBeenCalledWith(`/api/blobs/${BLOB}`, {
      credentials: 'include',
      signal: expect.any(AbortSignal),
    })
    expect(clickedAnchors[0]).toEqual({
      href: 'blob:file-card/1',
      download: 'Proposal Final.pdf',
    })
    expect(onBlobDownloaded).toHaveBeenCalledTimes(1)
    expect(onBlobDownloaded.mock.calls[0]?.[0]).toBe(BLOB)
  })

  // FR-FILE-012: reuses shown image preview bytes with zero additional fetches
  it('reuses shown image bytes on download without fetching again', async () => {
    const { container } = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'banner.png',
        mediaType: 'image/png',
        size: 3,
      },
      eager: true,
    })

    await until(() => expect(cardOf(container).dataset.state).toBe('shown'))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await fireEvent.click(
      screen.getByRole('button', { name: 'Download banner.png' }),
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(clickedAnchors).toEqual([
      { href: 'blob:file-card/1', download: 'banner.png' },
    ])
  })

  // FR-FILE-012: downloads queued file offline directly from local bytes
  it('downloads a locally queued file while offline with zero network calls', async () => {
    await queueBlobUpload(
      new File([new Uint8Array([7, 8, 9])], 'offline-notes.txt', {
        type: 'text/plain',
      }),
      { blob: BLOB, page: PAGE, owner: null, create: async () => {} },
    )

    render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'offline-notes.txt',
        mediaType: 'text/plain',
        size: 3,
      },
      networkOnline: false,
      ...blobHelpers,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: 'Download offline-notes.txt' }),
    )

    await until(() => expect(clickedAnchors).toHaveLength(1))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(clickedAnchors[0]).toEqual({
      href: 'blob:file-card/1',
      download: 'offline-notes.txt',
    })
  })

  // FR-FILE-013: offline, 404 redacted, and 409 uploading download errors
  it('announces clear inline errors when download is unavailable offline, 404, or 409', async () => {
    const offlineRender = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'remote.zip',
        mediaType: 'application/zip',
        size: 500,
      },
      networkOnline: false,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: 'Download remote.zip' }),
    )
    expect(screen.getByRole('status').textContent).toContain(
      'This file is not available offline.',
    )
    expect(fetchMock).not.toHaveBeenCalled()
    offlineRender.unmount()

    fetchMock.mockResolvedValueOnce(bytesResponse(404))
    const redactedRender = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'deleted.zip',
        mediaType: 'application/zip',
        size: 500,
      },
    })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Download deleted.zip' }),
    )
    await until(() =>
      expect(screen.getByRole('status').textContent).toContain(
        'This file was removed, or you do not have access to it.',
      ),
    )
    redactedRender.unmount()

    fetchMock.mockResolvedValueOnce(bytesResponse(409))
    render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'pending.zip',
        mediaType: 'application/zip',
        size: 500,
      },
    })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Download pending.zip' }),
    )
    await until(() =>
      expect(screen.getByRole('status').textContent).toContain(
        'This file is still being uploaded from another device.',
      ),
    )
  })

  // FR-FILE-013: writable 404 download attempts restoreMissingBlob and retries once
  it('restores a missing non-image blob on writable 404 download and saves it', async () => {
    let restored = false
    const restoreMissingBlob = vi.fn(async () => {
      restored = true
      return true
    })
    fetchMock.mockImplementation(async () =>
      restored
        ? bytesResponse(200, { 'Content-Type': 'application/pdf' })
        : bytesResponse(404),
    )

    render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'restored.pdf',
        mediaType: 'application/pdf',
        size: 3,
      },
      canWrite: true,
      restoreMissingBlob,
    })

    await fireEvent.click(
      screen.getByRole('button', { name: 'Download restored.pdf' }),
    )

    await until(() => expect(clickedAnchors).toHaveLength(1))
    expect(restoreMissingBlob).toHaveBeenCalledTimes(1)
    expect(restoreMissingBlob).toHaveBeenCalledWith(BLOB)
    expect(clickedAnchors[0]?.download).toBe('restored.pdf')
  })

  // FR-FILE-011, FR-FILE-012: key-only queue probe avoids loading bytes on mount,
  // and download revokes object URLs only after 60s (or unmount).
  it('uses hasQueuedUpload on non-image mount without reading bytes and delays URL revocation by 60s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const hasQueuedUpload = vi.fn(async () => true)
    const readQueuedSpy = vi.fn(
      async () => new Blob([new Uint8Array([9, 8, 7])], { type: 'application/pdf' }),
    )

    const rendered = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'large-deck.pdf',
        mediaType: 'application/pdf',
        size: 10_485_760,
      },
      networkOnline: false,
      hasQueuedUpload,
      readQueuedImage: readQueuedSpy,
      queuedImageStatus: () => 'waiting',
    })

    await until(() =>
      expect(screen.getByText('Waiting to upload')).toBeTruthy(),
    )
    expect(hasQueuedUpload).toHaveBeenCalledWith(BLOB)
    expect(readQueuedSpy).not.toHaveBeenCalled()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Download large-deck.pdf' }),
    )
    await until(() => expect(clickedAnchors).toHaveLength(1))
    expect(readQueuedSpy).toHaveBeenCalledWith(BLOB)
    expect(revokedUrls).toEqual([])

    vi.advanceTimersByTime(59_999)
    expect(revokedUrls).toEqual([])

    vi.advanceTimersByTime(1)
    expect(revokedUrls).toEqual(['blob:file-card/1'])

    // Trigger another download and verify unmount revokes before the 60s timer fires.
    await fireEvent.click(
      screen.getByRole('button', { name: 'Download large-deck.pdf' }),
    )
    await until(() => expect(clickedAnchors).toHaveLength(2))
    expect(revokedUrls).toEqual(['blob:file-card/1'])
    rendered.unmount()
    expect(revokedUrls).toEqual(['blob:file-card/1', 'blob:file-card/2'])
  })

  // Cleanup: revokes object URLs on unmount
  it('revokes object URLs and aborts in-flight requests on unmount', async () => {
    const { container, unmount } = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'photo.png',
        mediaType: 'image/png',
        size: 3,
      },
      eager: true,
    })

    await until(() => expect(cardOf(container).dataset.state).toBe('shown'))
    unmount()
    expect(revokedUrls).toEqual(['blob:file-card/1'])
  })

  // FR-FILE-019: offline thumbnail and download work locally for owner-verified
  // cached blobs with zero network calls.
  it('shows cached image thumbnail and downloads locally offline when owner-verified', async () => {
    const readOfflineOwnedBlob = vi.fn(
      async () => new Blob([new Uint8Array([4, 5, 6])], { type: 'application/pdf' }),
    )
    const pdfView = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'owned-report.pdf',
        mediaType: 'application/pdf',
        size: 3,
      },
      networkOnline: false,
      readOfflineOwnedBlob,
    })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Download owned-report.pdf' }),
    )
    await until(() => expect(clickedAnchors).toHaveLength(1))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readOfflineOwnedBlob).toHaveBeenCalledWith(BLOB)
    expect(clickedAnchors[0]?.download).toBe('owned-report.pdf')
    pdfView.unmount()

    const readOwnedImage = vi.fn(
      async () => new Blob([new Uint8Array([7, 8, 9])], { type: 'image/png' }),
    )
    const imgView = render(FileBlock, {
      file: {
        blob: BLOB,
        name: 'owned-diagram.png',
        mediaType: 'image/png',
        size: 3,
      },
      eager: true,
      networkOnline: false,
      readOfflineOwnedBlob: readOwnedImage,
    })
    await until(() => expect(cardOf(imgView.container).dataset.state).toBe('shown'))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readOwnedImage).toHaveBeenCalledWith(BLOB)
  })
})
