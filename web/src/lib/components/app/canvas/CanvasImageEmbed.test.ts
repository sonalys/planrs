import { fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectionState } from '@/lib/app/core/connection.svelte'
import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
import { canvasObjectId, documentId } from '@/lib/models/ids'
import CanvasImageEmbed from './CanvasImageEmbed.svelte'

const fake = vi.hoisted(() => ({
  fits: [] as Array<{ id: string; fit: string }>,
}))

vi.mock('@/lib/app/canvas/canvasMediaObjects', () => ({
  setCanvasImageFit: async (id: string, fit: string) => {
    fake.fits.push({ id, fit })
  },
}))

const BLOB = documentId('0190a000-0000-7000-8000-0000000000c1')
const OBJECT = canvasObjectId('0190a000-0000-7000-8000-0000000000b1')

function context(
  options: Partial<CanvasEmbedContext> = {},
): CanvasEmbedContext {
  return {
    sectionId: 'canvas',
    objectId: OBJECT,
    block: {
      type: 'image',
      image: { blob: BLOB, width: 640, height: 480, alt: 'Floor plan' },
    },
    text: '',
    canWrite: true,
    inView: false,
    width: 320,
    height: 212,
    zoom: 1,
    selected: false,
    ...options,
  }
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

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fake.fits = []
  connectionState.networkOnline = true
  fetchMock = vi.fn(
    async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Content-Length': '3' },
      }),
  )
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:test/1')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('CanvasImageEmbed', () => {
  it('loads the image without waiting for an intersection', async () => {
    const observe = vi.fn()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe = observe
        disconnect() {}
        unobserve() {}
      },
    )
    render(CanvasImageEmbed, { ctx: context() })
    await until(() =>
      expect(screen.getByRole('img', { name: 'Floor plan' }).tagName).toBe(
        'IMG',
      ),
    )
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`/api/blobs/${BLOB}`)
  })
  it('defers blob loading while off-viewport and downloads once on viewport', async () => {
    const { container, rerender } = render(CanvasImageEmbed, {
      ctx: context({ inViewport: false }),
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(
      container
        .querySelector('figure.image-block')
        ?.getAttribute('data-state'),
    ).toBe('idle')
    expect(container.querySelector('img')).toBeNull()

    await rerender({ ctx: context({ inViewport: true }) })
    await until(() =>
      expect(screen.getByRole('img', { name: 'Floor plan' }).tagName).toBe(
        'IMG',
      ),
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`/api/blobs/${BLOB}`)
  })
  it('downloads the blob and shows the image with its text alternative', async () => {
    const { container } = render(CanvasImageEmbed, { ctx: context() })
    await until(() =>
      expect(screen.getByRole('img', { name: 'Floor plan' }).tagName).toBe(
        'IMG',
      ),
    )
    expect(
      screen.getByRole('img', { name: 'Floor plan' }).getAttribute('src'),
    ).toBe('blob:test/1')
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`/api/blobs/${BLOB}`)
    expect(
      container
        .querySelector('[data-canvas-embed="image"] figure.image-block')
        ?.getAttribute('data-blob'),
    ).toBe(BLOB)
    expect(
      screen.getByRole('link', { name: 'Download Floor plan' }),
    ).toBeTruthy()
  })
  it('names an image without a text alternative by the object title', () => {
    const { container } = render(CanvasImageEmbed, {
      ctx: context({
        block: { type: 'image', image: { blob: BLOB } },
        text: 'Site photo',
      }),
    })
    expect(
      container.querySelector('figure.image-block')?.getAttribute('data-alt'),
    ).toBe('Site photo')
  })
  it('offers no page-column resize or layout, even to a writer', async () => {
    const { container } = render(CanvasImageEmbed, { ctx: context() })
    await until(() =>
      expect(screen.getByRole('img', { name: 'Floor plan' })).toBeTruthy(),
    )
    expect(container.querySelector('.image-block-resize')).toBeNull()
    expect(container.querySelector('.image-block-layout-toggle')).toBeNull()
  })
  it('shows the image fitted unless it is stored filled', async () => {
    const image = { blob: BLOB, alt: 'Floor plan' }
    const fitted = render(CanvasImageEmbed, { ctx: context() })
    const embed = () =>
      fitted.container.querySelector('[data-canvas-embed="image"]')
    expect(embed()?.getAttribute('data-fit')).toBe('fit')
    await fitted.rerender({
      ctx: context({ block: { type: 'image', image, fit: 'fill' } }),
    })
    expect(embed()?.getAttribute('data-fit')).toBe('fill')
  })
  it('lets a writer choose the fit on the image, storing a new choice once', async () => {
    render(CanvasImageEmbed, { ctx: context() })
    const group = screen.getByRole('group', { name: 'Image fit' })
    const fit = screen.getByRole('button', { name: 'Fit image' })
    const fill = screen.getByRole('button', { name: 'Fill with image' })
    expect(group.contains(fit) && group.contains(fill)).toBe(true)
    expect(fit.getAttribute('aria-pressed')).toBe('true')
    expect(fill.getAttribute('aria-pressed')).toBe('false')
    await fireEvent.click(fit)
    expect(fake.fits).toEqual([])
    await fireEvent.click(fill)
    expect(fake.fits).toEqual([{ id: OBJECT, fit: 'fill' }])
  })
  it('offers no fit choice to a reader or in a view of the canvas, and stays focusable for deep URLs', () => {
    const reader = render(CanvasImageEmbed, {
      ctx: context({ canWrite: false }),
    })
    expect(screen.queryByRole('group', { name: 'Image fit' })).toBeNull()
    expect(
      reader.container
        .querySelector('[data-canvas-embed="image"]')
        ?.getAttribute('tabindex'),
    ).toBe('-1')
    reader.unmount()
    render(CanvasImageEmbed, { ctx: context({ inView: true }) })
    expect(screen.queryByRole('group', { name: 'Image fit' })).toBeNull()
    expect(fake.fits).toEqual([])
  })
  it('sizes the inner image stage to the contained image in fit mode and keeps overlay actions inside it', async () => {
    const view = render(CanvasImageEmbed, {
      ctx: context({
        width: 360,
        height: 388,
        block: {
          type: 'image',
          image: { blob: BLOB, width: 500, height: 500, alt: 'Square' },
        },
      }),
    })
    await until(() =>
      expect(screen.getByRole('img', { name: 'Square' }).tagName).toBe('IMG'),
    )
    const stage = view.container.querySelector<HTMLElement>('.canvas-image-stage')
    expect(stage).not.toBeNull()
    expect(stage?.style.width).toBe('360px')
    expect(stage?.style.height).toBe('360px')
    expect(
      stage?.contains(screen.getByRole('link', { name: 'Download Square' })),
    ).toBe(true)
    expect(
      stage?.contains(screen.getByRole('group', { name: 'Image fit' })),
    ).toBe(true)

    await view.rerender({
      ctx: context({
        width: 360,
        height: 388,
        block: {
          type: 'image',
          image: { blob: BLOB, width: 500, height: 500, alt: 'Square' },
          fit: 'fill',
        },
      }),
    })
    expect(stage?.style.width).toBe('')
    expect(stage?.style.height).toBe('')
  })
  it('reports natural dimensions on load when stored dimensions are missing', async () => {
    const onImageNaturalSize = vi.fn()
    const view = render(CanvasImageEmbed, {
      ctx: context({
        width: 360,
        height: 388,
        block: {
          type: 'image',
          image: { blob: BLOB, alt: 'Unmeasured' },
        },
        onImageNaturalSize,
      }),
    })
    await until(() =>
      expect(screen.getByRole('img', { name: 'Unmeasured' }).tagName).toBe('IMG'),
    )
    const img = screen.getByRole('img', { name: 'Unmeasured' }) as HTMLImageElement
    Object.defineProperty(img, 'naturalWidth', { value: 600, configurable: true })
    Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true })
    await fireEvent.load(img)
    expect(onImageNaturalSize).toHaveBeenCalledWith(600, 600)
    const stage = view.container.querySelector<HTMLElement>('.canvas-image-stage')
    expect(stage?.style.width).toBe('360px')
    expect(stage?.style.height).toBe('360px')
  })
})
