import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  drainBlobQueue,
  queueBlobUpload,
} from '@/lib/api/blobQueue'
import { readQueuedBlobKeys, removeQueuedBlob } from '@/lib/api/offline'
import { connectionState } from '@/lib/app/connection.svelte'
import { documentId, type DocumentId } from '@/lib/models/ids'
import { REDACTED_REFERENCE } from '@/lib/models/references'
import ImageBlock from './ImageBlock.svelte'

/*
 * Requirements: an image block downloads its image itself and never shows a
 * broken image: until the image is shown it takes the image's box, named by
 * the image's text alternative, and says why (FR-IMAGE-010–FR-IMAGE-012):
 * loading, with how much arrived when the size is known, at once for the
 * first blocks and near the screen for the others (FR-IMAGE-036); still
 * being uploaded from another device, tried again at growing intervals
 * (FR-IMAGE-037); queued on this device, shown from it with a label
 * (FR-IMAGE-031, FR-IMAGE-038); not available offline, loaded when the
 * connection returns (FR-IMAGE-039); redacted when the server answers `404`,
 * and could not be loaded with Retry otherwise (FR-IMAGE-040).
 */

const blob = documentId('0190a000-0000-7000-8000-0000000000c1')
const PAGE = documentId('0190a000-0000-7000-8000-0000000000c9')

let fetchMock: ReturnType<typeof vi.fn>
let created: string[]
let revoked: string[]

function bytes(status = 200, headers: Record<string, string> = {}): Response {
  return new Response(status === 200 ? new Uint8Array([1, 2, 3]) : '', {
    status,
    headers: { 'Content-Type': 'image/png', 'Content-Length': '3', ...headers },
  })
}

/** Let the block's fetches, storage reads, and renders run. */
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

function figure(container: HTMLElement): HTMLElement {
  const found = container.querySelector<HTMLElement>('figure.image-block')
  if (!found) throw new Error('figure missing')
  return found
}

function stateOf(container: HTMLElement): string | undefined {
  return figure(container).dataset.state
}

function downloads(): string[] {
  return fetchMock.mock.calls
    .filter(([, init]) => ((init as RequestInit | undefined)?.method ?? 'GET') === 'GET')
    .map(([url]) => String(url))
}

beforeEach(async () => {
  connectionState.networkOnline = true
  fetchMock = vi.fn(async () => bytes())
  vi.stubGlobal('fetch', fetchMock)
  created = []
  revoked = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const url = `blob:test/${created.length + 1}`
    created.push(url)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revoked.push(url)
  })
  for (const key of await readQueuedBlobKeys()) await removeQueuedBlob(key)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  connectionState.networkOnline = true
})

describe('showing the image', () => {
  // FR-IMAGE-010, FR-IMAGE-011, FR-IMAGE-036
  it('downloads the blob and shows it with its natural size and text alternative', async () => {
    render(ImageBlock, {
      image: { blob, width: 640, height: 480, alt: 'Floor plan' },
      eager: true,
    })
    await until(() =>
      expect(screen.getByRole('img', { name: 'Floor plan' }).tagName).toBe('IMG'),
    )
    const image = screen.getByRole('img', { name: 'Floor plan' })
    expect(image.tagName).toBe('IMG')
    expect(image.getAttribute('src')).toBe('blob:test/1')
    expect(image.getAttribute('width')).toBe('640')
    expect(image.getAttribute('height')).toBe('480')
    expect(image.getAttribute('decoding')).toBe('async')
    expect(image.hasAttribute('loading')).toBe(false)
    expect(image.classList.contains('image-block-focus')).toBe(true)
    expect(image.getAttribute('tabindex')).toBe('-1')
    expect(fetchMock).toHaveBeenCalledWith(`/api/blobs/${blob}`, {
      credentials: 'include',
      signal: expect.any(AbortSignal),
    })
    const figureElement = image.closest<HTMLElement>('figure.image-block')
    expect(figureElement?.dataset.blob).toBe(blob)
    expect(figureElement?.dataset.alt).toBe('Floor plan')
  })

  // FR-IMAGE-011
  it('falls back to "Image" and reserves no size it does not know', async () => {
    render(ImageBlock, { image: { blob, width: 640 }, eager: true })
    await until(() => expect(document.querySelector('img')).not.toBeNull())
    const image = screen.getByRole('img', { name: 'Image' })
    expect(image.hasAttribute('width')).toBe(false)
    expect(image.hasAttribute('height')).toBe(false)
  })

  // FR-IMAGE-012, FR-IMAGE-036: the box of the image, named by its text
  // alternative, with how much has arrived.
  it('shows how much has arrived in the image box while it downloads', async () => {
    const chunks: Array<() => void> = []
    fetchMock.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            chunks.push(() => controller.enqueue(new Uint8Array([1, 2])))
            chunks.push(() => {
              controller.enqueue(new Uint8Array([3, 4]))
              controller.close()
            })
          },
        }),
        { headers: { 'Content-Type': 'image/png', 'Content-Length': '4' } },
      ),
    )
    const { container } = render(ImageBlock, {
      image: { blob, width: 640, height: 480, alt: 'Floor plan' },
      eager: true,
    })
    const next = (): void => chunks.shift()?.()
    await until(() => expect(fetchMock).toHaveBeenCalled())
    next()
    const progress = (): HTMLElement =>
      screen.getByRole('progressbar', { name: 'Downloading Floor plan' })
    await until(() => expect(progress().getAttribute('value')).toBe('2'))
    expect(progress().getAttribute('max')).toBe('4')
    const box = screen.getByRole('img', { name: 'Floor plan' })
    expect(box.classList.contains('image-block-placeholder')).toBe(true)
    expect(box.classList.contains('image-block-focus')).toBe(true)
    expect(box.style.inlineSize).toBe('640px')
    expect(box.style.aspectRatio).toBe('640 / 480')
    expect(box).toHaveAccessibleDescription('Loading image…')
    expect(container.querySelector('img')).toBeNull()

    next()
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  // FR-IMAGE-012, FR-IMAGE-036: without a size, a spinner in a default box.
  it('shows a spinner when the size of the download is not known', async () => {
    fetchMock.mockReturnValue(new Promise(() => {}))
    render(ImageBlock, { image: { blob, alt: 'Plan' }, eager: true })
    await until(() =>
      expect(screen.getByRole('progressbar', { name: 'Downloading Plan' })).not.toHaveAttribute(
        'value',
      ),
    )
    const box = screen.getByRole('img', { name: 'Plan' })
    expect(box.style.inlineSize).toBe('')
    expect(box.classList.contains('sized')).toBe(false)
  })

  // FR-IMAGE-028: focus stays on the block when its image appears.
  it('keeps focus on the block when the image replaces its box', async () => {
    let answer: (response: Response) => void = () => {}
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => (answer = resolve)))
    render(ImageBlock, { image: { blob, alt: 'Plan' }, eager: true })
    await until(() => expect(fetchMock).toHaveBeenCalled())
    screen.getByRole('img', { name: 'Plan' }).focus()
    answer(bytes())
    await until(() => expect(document.activeElement?.tagName).toBe('IMG'))
    expect(document.activeElement?.classList.contains('image-block-focus')).toBe(true)
  })
})

describe('loading near the screen', () => {
  let observers: Array<{
    callback: IntersectionObserverCallback
    options?: IntersectionObserverInit
    disconnected: boolean
  }>

  beforeEach(() => {
    observers = []
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        entry: (typeof observers)[number]
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          this.entry = { callback, options, disconnected: false }
          observers.push(this.entry)
        }
        observe(): void {}
        disconnect(): void {
          this.entry.disconnected = true
        }
      },
    )
  })

  // FR-IMAGE-036
  it('downloads an image only once it comes near the screen', async () => {
    const { container } = render(ImageBlock, { image: { blob, alt: 'Plan' } })
    await until(() => expect(observers).toHaveLength(1))
    expect(observers[0]?.options?.rootMargin).toBe('100% 0px')
    await new Promise((resolve) => setImmediate(resolve))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(stateOf(container)).toBe('idle')
    // Not loaded, yet the box keeps the text alternative.
    expect(screen.getByRole('img', { name: 'Plan' })).toBeTruthy()

    observers[0]?.callback(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    )
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(observers[0]?.disconnected).toBe(true)
    expect(downloads()).toEqual([`/api/blobs/${blob}`])
  })

  // FR-IMAGE-036: never lazy-load what may be the largest image shown first.
  it('downloads the image of a block near the top at once', async () => {
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Cover' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(observers).toEqual([])
  })
})

describe('an image not shown', () => {
  // FR-IMAGE-037: pending on the server; tried again at growing intervals.
  it('says an image is still being uploaded and tries again later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fetchMock.mockImplementation(async () => bytes(409, { 'Retry-After': '5' }))
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('uploading'))
    expect(screen.getByRole('img', { name: 'Plan' })).toHaveAccessibleDescription(
      'This image is still being uploaded.',
    )
    expect(screen.getByRole('progressbar', { name: 'Plan is being uploaded' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()

    await vi.advanceTimersByTimeAsync(4_999)
    expect(downloads()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => expect(downloads()).toHaveLength(2))
    // The second wait is longer.
    fetchMock.mockImplementation(async () => bytes())
    await vi.advanceTimersByTimeAsync(9_999)
    expect(downloads()).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => expect(stateOf(container)).toBe('shown'))
  })

  // FR-IMAGE-040: removed or unreadable looks the same: redacted.
  it('shows an image the server does not serve as redacted', async () => {
    fetchMock.mockImplementation(async () => bytes(404))
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan', width: 200, height: 100 },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('redacted'))
    expect(screen.getByText(REDACTED_REFERENCE)).toBeTruthy()
    const box = screen.getByRole('img', { name: 'Plan' })
    expect(box).toHaveAccessibleDescription(
      'This image was removed, or you do not have access to it.',
    )
    expect(box.style.inlineSize).toBe('200px')
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
    expect(container.querySelector('img')).toBeNull()
  })

  // FR-IMAGE-012, FR-IMAGE-040: a value that is not a blob id is never asked.
  it('does not request a blob id that is not one', async () => {
    const { container } = render(ImageBlock, {
      image: { blob: '../users' as DocumentId },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('redacted'))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(figure(container).dataset.blob).toBeUndefined()
  })

  // FR-IMAGE-040: a server error offers Retry.
  it('says the image could not be loaded and offers Retry', async () => {
    fetchMock.mockImplementationOnce(async () => bytes(500))
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('failed'))
    expect(screen.getByRole('img', { name: 'Plan' })).toHaveAccessibleDescription(
      'This image could not be loaded.',
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Retry Plan' }))
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(downloads()).toHaveLength(2)
  })

  // FR-IMAGE-040: and tries again at growing intervals, also after a
  // dropped connection.
  it('tries an image that could not be loaded again later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('failed'))
    await vi.advanceTimersByTimeAsync(5_000)
    await until(() => expect(stateOf(container)).toBe('shown'))
  })

  // FR-IMAGE-012, FR-IMAGE-040: bytes that are not an image are no broken image.
  it('says an image it cannot draw could not be loaded', async () => {
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
    await fireEvent.error(screen.getByRole('img', { name: 'Plan' }))
    expect(stateOf(container)).toBe('failed')
    expect(container.querySelector('img')).toBeNull()
  })

  // FR-IMAGE-039: offline, nothing is asked; it loads when back online.
  it('says an image is not available offline and loads it back online', async () => {
    connectionState.networkOnline = false
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('offline'))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByRole('img', { name: 'Plan' })).toHaveAccessibleDescription(
      'This image is not available offline.',
    )
    connectionState.networkOnline = true
    await until(() => expect(stateOf(container)).toBe('shown'))
  })

  // FR-IMAGE-039: a request without an answer while the browser is offline.
  it('takes a failed request while the browser is offline as offline', async () => {
    const onLine = vi.spyOn(window.navigator, 'onLine', 'get')
    fetchMock.mockImplementationOnce(async () => {
      onLine.mockReturnValue(false)
      throw new TypeError('Failed to fetch')
    })
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('offline'))
    onLine.mockReturnValue(true)
    await fireEvent(window, new Event('online'))
    await until(() => expect(stateOf(container)).toBe('shown'))
  })
})

describe('an image queued on this device', () => {
  async function queue(): Promise<void> {
    await queueBlobUpload(new File([new Uint8Array([1, 2, 3])], 'Plan.png', { type: 'image/png' }), {
      blob,
      page: PAGE,
      owner: null,
      create: async () => {},
    })
  }

  // FR-IMAGE-031, FR-IMAGE-038: shown from the device with its label, which
  // follows the upload and goes once the server has the image.
  it('shows the image from the device with a label until it is uploaded', async () => {
    await queue()
    connectionState.networkOnline = false
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByRole('img', { name: 'Plan' }).getAttribute('src')).toBe('blob:test/1')
    expect(screen.getByText('Waiting to upload')).toBeTruthy()

    connectionState.networkOnline = true
    let answer: (response: Response) => void = () => {}
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        init.method === 'POST'
          ? new Promise<Response>((resolve) => (answer = resolve))
          : Promise.resolve(bytes()),
    )
    const drained = drainBlobQueue({ owner: null })
    await until(() => expect(screen.getByText('Uploading…')).toBeTruthy())
    answer(
      new Response(
        JSON.stringify({ id: blob, name: 'Plan.png', media_type: 'image/png', size: 3, sha256: 'ab' }),
        { status: 201 },
      ),
    )
    await drained
    await until(() => expect(screen.queryByText('Uploading…')).toBeNull())
    expect(screen.queryByText('Waiting to upload')).toBeNull()
    // Still the device's copy: nothing was downloaded.
    expect(downloads()).toEqual([])
    expect(stateOf(container)).toBe('shown')
  })
})

describe('object URLs and requests', () => {
  // The bytes are not kept past the block, nor fetched for nothing.
  it('revokes the object URL when the block goes', async () => {
    const { container, unmount } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
    unmount()
    expect(revoked).toEqual(['blob:test/1'])
  })

  it('revokes the old object URL when the block shows another image', async () => {
    const other = documentId('0190a000-0000-7000-8000-0000000000c2')
    const { container, rerender } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
    await rerender({ image: { blob: other, alt: 'Other' }, eager: true })
    await until(() =>
      expect(screen.getByRole('img', { name: 'Other' }).getAttribute('src')).toBe(
        'blob:test/2',
      ),
    )
    expect(revoked).toEqual(['blob:test/1'])
    expect(downloads()).toEqual([`/api/blobs/${blob}`, `/api/blobs/${other}`])
  })

  it('stops the download when the block goes', async () => {
    let signal: AbortSignal | undefined
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined
      return new Promise(() => {})
    })
    const { unmount } = render(ImageBlock, { image: { blob, alt: 'Plan' }, eager: true })
    await until(() => expect(signal).toBeDefined())
    unmount()
    expect(signal?.aborted).toBe(true)
  })
})
