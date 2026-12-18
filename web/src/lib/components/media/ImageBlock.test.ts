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
import { documentId, type DocumentId } from '@/lib/models/ids'
import { REDACTED_REFERENCE } from '@/lib/models/page/references'
import ImageBlock from './ImageBlock.svelte'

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
    .filter(
      ([, init]) =>
        ((init as RequestInit | undefined)?.method ?? 'GET') === 'GET',
    )
    .map(([url]) => String(url))
}

const blobHelpers = {
  blobUrl,
  readQueuedImage,
  queuedImageStatus,
  watchBlobQueue,
}

beforeEach(async () => {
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
})

describe('showing the image', () => {
  it('downloads the blob and shows it with its natural size and text alternative', async () => {
    render(ImageBlock, {
      image: { blob, width: 640, height: 480, alt: 'Floor plan' },
      eager: true,
    })
    await until(() =>
      expect(screen.getByRole('img', { name: 'Floor plan' }).tagName).toBe(
        'IMG',
      ),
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
  it('offers the resize handle and Layout button to writers only', async () => {
    const reader = render(ImageBlock, {
      image: { blob, width: 640, height: 480, alt: 'Floor plan' },
      eager: true,
    })
    await until(() => expect(document.querySelector('img')).not.toBeNull())
    expect(reader.container.querySelector('.image-block-resize')).toBeNull()
    expect(
      reader.container.querySelector('.image-block-layout-toggle'),
    ).toBeNull()
    expect(reader.container.querySelector('.image-block-layout')).toBeNull()
    reader.unmount()

    const writer = render(ImageBlock, {
      image: {
        blob,
        width: 640,
        height: 480,
        alt: 'Floor plan',
        displayWidth: 320,
        align: 'right',
      },
      eager: true,
      canWrite: true,
      onlayout: () => true,
    })
    await until(() =>
      expect(writer.container.querySelector('img')).not.toBeNull(),
    )
    expect(
      writer.container.querySelector<HTMLElement>('img')?.style.inlineSize,
    ).toBe('320px')
    expect(
      writer.container.querySelector<HTMLElement>('.image-block-resize')
        ?.dataset.side,
    ).toBe('start')
    expect(
      screen
        .getByRole('button', { name: 'Layout of Floor plan' })
        .getAttribute('aria-expanded'),
    ).toBe('false')
  })
  it('falls back to "Image" and reserves no size it does not know', async () => {
    render(ImageBlock, { image: { blob, width: 640 }, eager: true })
    await until(() => expect(document.querySelector('img')).not.toBeNull())
    const image = screen.getByRole('img', { name: 'Image' })
    expect(image.hasAttribute('width')).toBe(false)
    expect(image.hasAttribute('height')).toBe(false)
  })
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
  it('shows a spinner when the size of the download is not known', async () => {
    fetchMock.mockReturnValue(new Promise(() => {}))
    render(ImageBlock, { image: { blob, alt: 'Plan' }, eager: true })
    await until(() =>
      expect(
        screen.getByRole('progressbar', { name: 'Downloading Plan' }),
      ).not.toHaveAttribute('value'),
    )
    const box = screen.getByRole('img', { name: 'Plan' })
    expect(box.style.inlineSize).toBe('')
    expect(box.classList.contains('sized')).toBe(false)
  })
  it('keeps focus on the block when the image replaces its box', async () => {
    let answer: (response: Response) => void = () => {}
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => (answer = resolve)),
    )
    render(ImageBlock, { image: { blob, alt: 'Plan' }, eager: true })
    await until(() => expect(fetchMock).toHaveBeenCalled())
    screen.getByRole('img', { name: 'Plan' }).focus()
    answer(bytes())
    await until(() => expect(document.activeElement?.tagName).toBe('IMG'))
    expect(
      document.activeElement?.classList.contains('image-block-focus'),
    ).toBe(true)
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
        constructor(
          callback: IntersectionObserverCallback,
          options?: IntersectionObserverInit,
        ) {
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
  it('downloads an image only once it comes near the screen', async () => {
    const { container } = render(ImageBlock, { image: { blob, alt: 'Plan' } })
    await until(() => expect(observers).toHaveLength(1))
    expect(observers[0]?.options?.rootMargin).toBe('100% 0px')
    await new Promise((resolve) => setImmediate(resolve))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(stateOf(container)).toBe('idle')
    expect(screen.getByRole('img', { name: 'Plan' })).toBeTruthy()

    observers[0]?.callback(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    )
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(observers[0]?.disconnected).toBe(true)
    expect(downloads()).toEqual([`/api/blobs/${blob}`])
  })
  it('downloads the image of a block near the top at once', async () => {
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Cover' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(observers).toEqual([])
  })
  it('defers loading while deferred, aborts mid-download if deferred again, and keeps an already-shown image', async () => {
    let resolveFetch: (response: Response) => void = () => {}
    const signals: AbortSignal[] = []
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal)
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve
      })
    })
    const { container, rerender } = render(ImageBlock, {
      image: { blob, alt: 'Canvas photo' },
      eager: true,
      deferred: true,
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(observers).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(stateOf(container)).toBe('idle')

    await rerender({
      image: { blob, alt: 'Canvas photo' },
      eager: true,
      deferred: false,
    })
    await until(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(stateOf(container)).toBe('loading')

    await rerender({
      image: { blob, alt: 'Canvas photo' },
      eager: true,
      deferred: true,
    })
    expect(signals[0]?.aborted).toBe(true)
    expect(stateOf(container)).toBe('idle')

    await rerender({
      image: { blob, alt: 'Canvas photo' },
      eager: true,
      deferred: false,
    })
    await until(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    resolveFetch(bytes())
    await until(() => expect(stateOf(container)).toBe('shown'))

    await rerender({
      image: { blob, alt: 'Canvas photo' },
      eager: true,
      deferred: true,
    })
    expect(stateOf(container)).toBe('shown')

    await rerender({
      image: { blob, alt: 'Canvas photo' },
      eager: true,
      deferred: false,
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(stateOf(container)).toBe('shown')
  })
  it('measures near the screen in the ancestor that scrolls, else the viewport', async () => {
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    const wrapper = document.createElement('div')
    wrapper.style.overflowY = 'auto'
    scroller.append(wrapper)
    document.body.append(scroller)
    const size = (
      element: HTMLElement,
      scrollHeight: number,
      clientHeight: number,
    ) => {
      Object.defineProperty(element, 'scrollHeight', {
        configurable: true,
        value: scrollHeight,
      })
      Object.defineProperty(element, 'clientHeight', {
        configurable: true,
        value: clientHeight,
      })
    }
    try {
      size(wrapper, 300, 300)
      size(scroller, 2_000, 600)
      render(ImageBlock, {
        target: wrapper,
        props: { image: { blob, alt: 'Plan' } },
      })
      await until(() => expect(observers).toHaveLength(1))
      expect(observers[0]?.options?.root).toBe(scroller)
      size(scroller, 600, 600)
      const other = document.createElement('div')
      wrapper.append(other)
      render(ImageBlock, {
        target: other,
        props: { image: { blob, alt: 'Other' } },
      })
      await until(() => expect(observers).toHaveLength(2))
      expect(observers[1]?.options?.root).toBeNull()
    } finally {
      scroller.remove()
    }
  })
})

describe('an image not shown', () => {
  it('says an image is still being uploaded and tries again later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fetchMock.mockImplementation(async () => bytes(409, { 'Retry-After': '5' }))
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('uploading'))
    expect(
      screen.getByRole('img', { name: 'Plan' }),
    ).toHaveAccessibleDescription('This image is still being uploaded.')
    expect(
      screen.getByRole('progressbar', { name: 'Plan is being uploaded' }),
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()

    await vi.advanceTimersByTimeAsync(4_999)
    expect(downloads()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => expect(downloads()).toHaveLength(2))
    fetchMock.mockImplementation(async () => bytes())
    await vi.advanceTimersByTimeAsync(9_999)
    expect(downloads()).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => expect(stateOf(container)).toBe('shown'))
  })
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
  it('asks again for a redacted image at growing intervals and shows it once readable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fetchMock.mockImplementation(async () => bytes(404))
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('redacted'))

    await vi.advanceTimersByTimeAsync(4_999)
    expect(downloads()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => expect(downloads()).toHaveLength(2))
    expect(stateOf(container)).toBe('redacted')

    fetchMock.mockImplementation(async () => bytes())
    await vi.advanceTimersByTimeAsync(9_999)
    expect(downloads()).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => expect(stateOf(container)).toBe('shown'))
  })
  it('asks again for a redacted image when the browser is back online', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fetchMock.mockImplementation(async () => bytes(404))
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('redacted'))
    fetchMock.mockImplementation(async () => bytes())

    await fireEvent(window, new Event('online'))
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(downloads()).toHaveLength(2)
  })
  it('asks once when the app and the browser both come back online', async () => {
    const signals: AbortSignal[] = []
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.signal) signals.push(init.signal)
      return bytes()
    })
    const { container, rerender } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
      networkOnline: false,
      ...blobHelpers,
    })
    await until(() => expect(stateOf(container)).toBe('offline'))

    await rerender({
      image: { blob, alt: 'Plan' },
      eager: true,
      networkOnline: true,
      ...blobHelpers,
    })
    window.dispatchEvent(new Event('online'))
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(downloads()).toHaveLength(1)
    expect(signals.some((signal) => signal.aborted)).toBe(false)
  })
  it('does not request a blob id that is not one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { container } = render(ImageBlock, {
      image: { blob: '../users' as DocumentId },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('redacted'))
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await fireEvent(window, new Event('online'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(figure(container).dataset.blob).toBeUndefined()
  })
  it('says the image could not be loaded and offers Retry', async () => {
    fetchMock.mockImplementationOnce(async () => bytes(500))
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('failed'))
    expect(
      screen.getByRole('img', { name: 'Plan' }),
    ).toHaveAccessibleDescription('This image could not be loaded.')
    await fireEvent.click(screen.getByRole('button', { name: 'Retry Plan' }))
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(downloads()).toHaveLength(2)
  })
  it('keeps focus on the image box when Retry is pressed', async () => {
    fetchMock.mockImplementationOnce(async () => bytes(500))
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('failed'))
    let answer: (response: Response) => void = () => {}
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (answer = resolve)),
    )
    const retry = screen.getByRole('button', { name: 'Retry Plan' })
    retry.focus()
    await fireEvent.click(retry)

    await until(() => expect(stateOf(container)).toBe('loading'))
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
    expect(document.activeElement).toBe(
      screen.getByRole('img', { name: 'Plan' }),
    )
    expect(
      document.activeElement?.classList.contains('image-block-focus'),
    ).toBe(true)

    answer(bytes())
    await until(() => expect(stateOf(container)).toBe('shown'))
    await until(() =>
      expect(document.activeElement).toBe(
        container.querySelector('img.image-block-focus'),
      ),
    )
  })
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
  it('says an image is not available offline and loads it back online', async () => {
    const { container, rerender } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
      networkOnline: false,
      ...blobHelpers,
    })
    await until(() => expect(stateOf(container)).toBe('offline'))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(
      screen.getByRole('img', { name: 'Plan' }),
    ).toHaveAccessibleDescription('This image is not available offline.')
    await rerender({
      image: { blob, alt: 'Plan' },
      eager: true,
      networkOnline: true,
      ...blobHelpers,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
  })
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
    await queueBlobUpload(
      new File([new Uint8Array([1, 2, 3])], 'Plan.png', { type: 'image/png' }),
      {
        blob,
        page: PAGE,
        owner: null,
        create: async () => {},
      },
    )
  }
  it('shows the image from the device with a label until it is uploaded', async () => {
    await queue()
    const { container, rerender } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
      networkOnline: false,
      ...blobHelpers,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByRole('img', { name: 'Plan' }).getAttribute('src')).toBe(
      'blob:test/1',
    )
    expect(screen.getByText('Waiting to upload')).toBeTruthy()

    await rerender({
      image: { blob, alt: 'Plan' },
      eager: true,
      networkOnline: true,
      ...blobHelpers,
    })
    let answer: (response: Response) => void = () => {}
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      init.method === 'POST'
        ? new Promise<Response>((resolve) => (answer = resolve))
        : Promise.resolve(bytes()),
    )
    const drained = drainBlobQueue({ owner: null })
    await until(() => expect(screen.getByText('Uploading…')).toBeTruthy())
    answer(
      new Response(
        JSON.stringify({
          id: blob,
          name: 'Plan.png',
          media_type: 'image/png',
          size: 3,
          sha256: 'ab',
        }),
        { status: 201 },
      ),
    )
    await drained
    await until(() => expect(screen.queryByText('Uploading…')).toBeNull())
    expect(screen.queryByText('Waiting to upload')).toBeNull()
    expect(downloads()).toEqual([])
    expect(stateOf(container)).toBe('shown')
  })
  it('asks the server again once the device drops its copy', async () => {
    await queue()
    const { container, rerender } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
      networkOnline: false,
      ...blobHelpers,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))

    await rerender({
      image: { blob, alt: 'Plan' },
      eager: true,
      networkOnline: true,
      ...blobHelpers,
    })
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === 'POST'
        ? new Response(
            JSON.stringify({
              planrs_error: true,
              code: 'FORBIDDEN',
              error: 'refused',
            }),
            {
              status: 403,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        : bytes(404),
    )
    await drainBlobQueue({ owner: null })

    await until(() => expect(stateOf(container)).toBe('redacted'))
    expect(downloads()).toEqual([`/api/blobs/${blob}`])
    expect(container.querySelector('img')).toBeNull()
    expect(screen.queryByText('Waiting to upload')).toBeNull()
  })
})

describe('downloading the image shown', () => {
  function image(type: string): Response {
    return new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'Content-Type': type, 'Content-Length': '3' },
    })
  }

  function link(): HTMLAnchorElement | null {
    return screen.queryByRole('link', {
      name: /^Download /,
    }) as HTMLAnchorElement | null
  }
  it('offers the shown bytes as a file named after the text alternative', async () => {
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Floor plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
    const download = screen.getByRole('link', { name: 'Download Floor plan' })
    expect(download.getAttribute('href')).toBe('blob:test/1')
    expect(download.getAttribute('download')).toBe('Floor plan.png')
    expect(download.getAttribute('draggable')).toBe('false')
    expect(downloads()).toEqual([`/api/blobs/${blob}`])
  })
  it.each([
    ['image/jpeg', 'Plan', 'Plan.jpg'],
    ['image/gif', 'Plan', 'Plan.gif'],
    ['image/webp', 'Plan', 'Plan.webp'],
    ['image/avif', 'Plan', 'Plan.avif'],
    ['image/svg+xml', 'Plan', 'Plan.svg'],
    ['application/octet-stream', 'Plan', 'Plan'],
    ['image/png', 'Plan.PNG', 'Plan.PNG'],
    ['image/jpeg', 'Plan.jpeg', 'Plan.jpeg'],
    ['image/png', '', 'Image.png'],
  ])(
    'saves %s with the text alternative "%s" as %s',
    async (type, alt, name) => {
      fetchMock.mockImplementation(async () => image(type))
      const { container } = render(ImageBlock, {
        image: { blob, alt },
        eager: true,
      })
      await until(() => expect(stateOf(container)).toBe('shown'))
      expect(link()?.getAttribute('download')).toBe(name)
    },
  )
  it('offers no download while the image is not shown', async () => {
    let answer: (response: Response) => void = () => {}
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (answer = resolve)),
    )
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(stateOf(container)).toBe('loading'))
    expect(link()).toBeNull()
    answer(bytes(404))
    await until(() => expect(stateOf(container)).toBe('redacted'))
    expect(link()).toBeNull()

    fetchMock.mockImplementation(async () => bytes(500))
    await fireEvent(window, new Event('online'))
    await until(() => expect(stateOf(container)).toBe('failed'))
    expect(link()).toBeNull()
  })
  it('offers an image queued on the device from its copy there', async () => {
    await queueBlobUpload(
      new File([new Uint8Array([1, 2, 3])], 'Plan.png', { type: 'image/png' }),
      { blob, page: PAGE, owner: null, create: async () => {} },
    )
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
      networkOnline: false,
      ...blobHelpers,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(link()?.getAttribute('href')).toBe('blob:test/1')
    expect(link()?.getAttribute('download')).toBe('Plan.png')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('the selection', () => {
  it('follows the selection for several blocks with one document listener', async () => {
    const added = vi.spyOn(document, 'addEventListener')
    const removed = vi.spyOn(document, 'removeEventListener')
    const selectionListeners = (spy: typeof added) =>
      spy.mock.calls.filter(([type]) => type === 'selectionchange')
    const first = render(ImageBlock, {
      image: { blob, alt: 'First' },
      eager: true,
    })
    const second = render(ImageBlock, {
      image: {
        blob: documentId('0190a000-0000-7000-8000-0000000000c2'),
        alt: 'Second',
      },
      eager: true,
    })
    await until(() => expect(stateOf(second.container)).toBe('shown'))
    expect(selectionListeners(added)).toHaveLength(1)
    const range = document.createRange()
    range.selectNode(figure(second.container))
    document.getSelection()?.removeAllRanges()
    document.getSelection()?.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
    await until(() =>
      expect(figure(second.container).dataset.selected).toBe(''),
    )
    expect(figure(second.container).dataset.inSelection).toBeUndefined()
    expect(figure(first.container).dataset.selected).toBeUndefined()
    const both = document.createRange()
    both.setStartBefore(figure(first.container))
    both.setEndAfter(figure(second.container))
    document.getSelection()?.removeAllRanges()
    document.getSelection()?.addRange(both)
    document.dispatchEvent(new Event('selectionchange'))
    await until(() =>
      expect(figure(first.container).dataset.inSelection).toBe(''),
    )
    expect(figure(second.container).dataset.inSelection).toBe('')
    expect(figure(first.container).dataset.selected).toBe('')
    document.getSelection()?.collapseToStart()
    document.dispatchEvent(new Event('selectionchange'))
    await until(() =>
      expect(figure(second.container).dataset.selected).toBeUndefined(),
    )
    expect(figure(first.container).dataset.inSelection).toBeUndefined()

    first.unmount()
    expect(selectionListeners(removed)).toHaveLength(0)
    second.unmount()
    expect(selectionListeners(removed)).toHaveLength(1)
  })
})

describe('object URLs and requests', () => {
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
      expect(
        screen.getByRole('img', { name: 'Other' }).getAttribute('src'),
      ).toBe('blob:test/2'),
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
    const { unmount } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
    })
    await until(() => expect(signal).toBeDefined())
    unmount()
    expect(signal?.aborted).toBe(true)
  })
})

describe('re-syncing cleaned-up blobs', () => {
  it('notifies onBlobDownloaded once an image finishes downloading', async () => {
    const onBlobDownloaded = vi.fn()
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
      onBlobDownloaded,
    })
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(onBlobDownloaded).toHaveBeenCalledTimes(1)
    expect(onBlobDownloaded.mock.calls[0]?.[0]).toBe(blob)
    expect(onBlobDownloaded.mock.calls[0]?.[1]).toBeInstanceOf(Blob)
  })
  it('reloads a redacted block immediately when its blob is restored via the queue', async () => {
    const listeners = new Set<
      (
        id: typeof blob,
        event: 'uploading' | 'waiting' | 'sent' | 'dropped',
      ) => void
    >()
    let calls = 0
    fetchMock.mockImplementation(async () => {
      calls += 1
      return calls === 1 ? bytes(404) : bytes(200)
    })
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
      watchBlobQueue: (fn) => {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
    })
    await until(() => expect(stateOf(container)).toBe('redacted'))
    for (const fn of listeners) fn(blob, 'sent')
    await until(() => expect(stateOf(container)).toBe('shown'))
    expect(calls).toBe(2)
  })
  it('restores a missing blob on 404 for writable blocks only', async () => {
    const restoreReader = vi.fn(async () => true)
    fetchMock.mockImplementation(async () => bytes(404))
    const reader = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
      canWrite: false,
      restoreMissingBlob: restoreReader,
    })
    await until(() => expect(stateOf(reader.container)).toBe('redacted'))
    expect(restoreReader).not.toHaveBeenCalled()
    reader.unmount()

    let restored = false
    const restoreWriter = vi.fn(async () => {
      restored = true
      return true
    })
    fetchMock.mockImplementation(async () =>
      restored ? bytes(200) : bytes(404),
    )
    const writer = render(ImageBlock, {
      image: { blob, alt: 'Plan' },
      eager: true,
      canWrite: true,
      restoreMissingBlob: restoreWriter,
    })
    await until(() => expect(stateOf(writer.container)).toBe('shown'))
    expect(restoreWriter).toHaveBeenCalledTimes(1)
    expect(restoreWriter).toHaveBeenCalledWith(blob)
  })
  it('displays an owner-verified cached image offline without fetching, and still fetches online', async () => {
    const readOfflineOwnedBlob = vi.fn(
      async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
    )
    const offlineView = render(ImageBlock, {
      image: { blob, alt: 'Owned photo' },
      eager: true,
      networkOnline: false,
      readOfflineOwnedBlob,
    })
    await until(() => expect(stateOf(offlineView.container)).toBe('shown'))
    expect(readOfflineOwnedBlob).toHaveBeenCalledWith(blob)
    expect(downloads()).toHaveLength(0)
    offlineView.unmount()
    const nonOwned = render(ImageBlock, {
      image: { blob, alt: 'Shared photo' },
      eager: true,
      networkOnline: false,
      readOfflineOwnedBlob: async () => null,
    })
    await until(() => expect(stateOf(nonOwned.container)).toBe('offline'))
    expect(downloads()).toHaveLength(0)
    nonOwned.unmount()
    readOfflineOwnedBlob.mockClear()
    const onlineView = render(ImageBlock, {
      image: { blob, alt: 'Owned online' },
      eager: true,
      networkOnline: true,
      readOfflineOwnedBlob,
    })
    await until(() => expect(stateOf(onlineView.container)).toBe('shown'))
    expect(downloads()).toHaveLength(1)
    expect(readOfflineOwnedBlob).not.toHaveBeenCalled()
  })
})
