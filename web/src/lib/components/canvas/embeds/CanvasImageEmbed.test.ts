import { render, screen } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectionState } from '@/lib/app/connection.svelte'
import type { CanvasEmbedContext } from '@/lib/models/canvasBlock'
import { documentId } from '@/lib/models/ids'
import CanvasImageEmbed from './CanvasImageEmbed.svelte'

/*
 * Requirements: an image object shows its image, downloaded as an image
 * block's is, with its text alternative (FR-CANVAS-179); nothing in its
 * content changes the object (FR-CANVAS-188).
 */

const BLOB = documentId('0190a000-0000-7000-8000-0000000000c1')
const OBJECT = documentId('0190a000-0000-7000-8000-0000000000b1')

function context(options: Partial<CanvasEmbedContext> = {}): CanvasEmbedContext {
  return {
    sectionId: 'canvas',
    objectId: OBJECT,
    block: { type: 'image', image: { blob: BLOB, width: 640, height: 480, alt: 'Floor plan' } },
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
  // FR-CANVAS-179: the canvas scales and clips its objects, so the image
  // block's "near the screen" observer never reports one; the image must
  // load anyway instead of staying a placeholder.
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
      expect(screen.getByRole('img', { name: 'Floor plan' }).tagName).toBe('IMG'),
    )
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`/api/blobs/${BLOB}`)
  })

  // FR-CANVAS-179
  it('downloads the blob and shows the image with its text alternative', async () => {
    const { container } = render(CanvasImageEmbed, { ctx: context() })
    await until(() =>
      expect(screen.getByRole('img', { name: 'Floor plan' }).tagName).toBe('IMG'),
    )
    expect(screen.getByRole('img', { name: 'Floor plan' }).getAttribute('src')).toBe(
      'blob:test/1',
    )
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`/api/blobs/${BLOB}`)
    expect(
      container.querySelector('[data-canvas-embed="image"] figure.image-block')
        ?.getAttribute('data-blob'),
    ).toBe(BLOB)
    // FR-IMAGE-041: Download is there for everyone.
    expect(screen.getByRole('link', { name: 'Download Floor plan' })).toBeTruthy()
  })

  // FR-CANVAS-179
  it('names an image without a text alternative by the object title', () => {
    const { container } = render(CanvasImageEmbed, {
      ctx: context({
        block: { type: 'image', image: { blob: BLOB } },
        text: 'Site photo',
      }),
    })
    expect(container.querySelector('figure.image-block')?.getAttribute('data-alt')).toBe(
      'Site photo',
    )
  })

  // FR-CANVAS-179, FR-CANVAS-188
  it('offers no page-column resize or layout, even to a writer', async () => {
    const { container } = render(CanvasImageEmbed, { ctx: context() })
    await until(() => expect(screen.getByRole('img', { name: 'Floor plan' })).toBeTruthy())
    expect(container.querySelector('.image-block-resize')).toBeNull()
    expect(container.querySelector('.image-block-layout-toggle')).toBeNull()
  })
})
