import { fireEvent, render, screen } from '@testing-library/svelte'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasBlockValue, CanvasEmbedContext } from '@/lib/models/canvasBlock'
import { documentId } from '@/lib/models/ids'

/*
 * Requirements: a link object shows the link's preview card filling its box,
 * stacked in a tall box and side by side in a wide one unless a layout is
 * stored, with open and copy for everyone (FR-CANVAS-180); without a link a
 * writer gets an address field and a reader a short text (FR-CANVAS-180);
 * where the viewer cannot change the object, nothing in it changes it
 * (FR-CANVAS-188).
 */

const OBJECT = documentId('0190a000-0000-7000-8000-0000000000b1')
const ERROR = 'Not a valid link.'

const fake = vi.hoisted(() => ({
  awaiting: false,
  online: true,
  addresses: [] as Array<{ id: string; text: string }>,
  layouts: [] as Array<{ id: string; link: unknown; layout: string }>,
  requests: [] as Array<{ id: string; href: string }>,
}))

vi.mock('@/lib/app/connection.svelte', () => ({
  connectionState: {
    get networkOnline() {
      return fake.online
    },
  },
}))
vi.mock('@/lib/app/canvasMediaObjects.svelte', () => ({
  canvasLinkAddress: (text: string) =>
    text.startsWith('https://') ? text : null,
  canvasLinkAwaitingPreview: () => fake.awaiting,
  canvasLinkLoading: () => false,
  requestCanvasLinkPreview: async (id: string, href: string) => {
    fake.requests.push({ id, href })
    return false
  },
  setCanvasLinkAddress: async (id: string, text: string) => {
    fake.addresses.push({ id, text })
    return text.startsWith('https://') ? null : ERROR
  },
  setCanvasLinkLayout: async (id: string, link: unknown, layout: string) => {
    fake.layouts.push({ id, link, layout })
  },
}))

const { default: CanvasLinkEmbed } = await import('./CanvasLinkEmbed.svelte')

const preview = {
  title: 'Example article',
  description: 'What the page says about itself.',
  site: 'Example',
}

function context(
  block: CanvasBlockValue,
  options: Partial<CanvasEmbedContext> = {},
): CanvasEmbedContext {
  return {
    sectionId: 'canvas',
    objectId: OBJECT,
    block,
    text: '',
    canWrite: true,
    inView: false,
    width: 360,
    height: 140,
    zoom: 1,
    selected: false,
    ...options,
  }
}

beforeEach(() => {
  fake.awaiting = false
  fake.online = true
  fake.addresses = []
  fake.layouts = []
  fake.requests = []
})

describe('CanvasLinkEmbed', () => {
  // FR-CANVAS-180
  it('shows the preview card, whose title opens the link', () => {
    const { container } = render(CanvasLinkEmbed, {
      ctx: context({
        type: 'link',
        link: { href: 'https://example.com/a', preview },
      }),
    })
    const title = screen.getByRole('link', { name: 'Example article' })
    expect(title.getAttribute('href')).toBe('https://example.com/a')
    expect(title.getAttribute('target')).toBe('_blank')
    expect(container.querySelector('[data-canvas-embed="link"] article.link-card')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy()
  })

  // FR-CANVAS-180
  it('stacks the card in a tall box and lays it side by side in a wide one, unless a layout is stored', async () => {
    const link = { href: 'https://example.com/a', preview }
    const { container, rerender } = render(CanvasLinkEmbed, {
      ctx: context({ type: 'link', link }),
    })
    const layout = () =>
      container.querySelector<HTMLElement>('article.link-card')?.dataset.layout
    expect(layout()).toBe('side')
    await rerender({ ctx: context({ type: 'link', link }, { width: 300, height: 260 }) })
    expect(layout()).toBe('stacked')
    await rerender({
      ctx: context(
        { type: 'link', link: { ...link, layout: 'side' } },
        { width: 300, height: 260 },
      ),
    })
    expect(layout()).toBe('side')
    await rerender({ ctx: context({ type: 'link', link: { ...link, layout: 'stacked' } }) })
    expect(layout()).toBe('stacked')
  })

  // FR-CANVAS-180, FR-LINK-040
  it('lets a writer choose the layout', async () => {
    const link = { href: 'https://example.com/a', preview }
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link }) })
    await fireEvent.click(screen.getByRole('button', { name: 'Image on top' }))
    expect(fake.layouts).toEqual([{ id: OBJECT, link, layout: 'stacked' }])
  })

  // FR-CANVAS-188
  it('offers no layout to a reader or in a view, and the link still opens', () => {
    const link = { href: 'https://example.com/a', preview }
    for (const options of [{ canWrite: false }, { inView: true }]) {
      const { unmount } = render(CanvasLinkEmbed, {
        ctx: context({ type: 'link', link }, options),
      })
      expect(screen.queryByRole('button', { name: 'Image on top' })).toBeNull()
      expect(screen.getByRole('link', { name: 'Example article' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy()
      unmount()
    }
  })

  // FR-CANVAS-180
  it('gives a writer an address field that stores the link', async () => {
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link: null }) })
    const field = screen.getByRole('textbox', { name: 'Link address' })
    expect(field.getAttribute('type')).toBe('url')
    expect(field.getAttribute('aria-invalid')).toBe('false')
    await fireEvent.input(field, { target: { value: 'https://example.com/a' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await Promise.resolve()
    expect(fake.addresses).toEqual([{ id: OBJECT, text: 'https://example.com/a' }])
    expect(field.getAttribute('aria-invalid')).toBe('false')
  })

  // FR-CANVAS-180
  it('keeps the field with an error tied to it for an address that is not a link', async () => {
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link: null }) })
    const field = screen.getByRole('textbox', { name: 'Link address' })
    await fireEvent.input(field, { target: { value: 'nonsense' } })
    await fireEvent.submit(field.closest('form') as HTMLFormElement)
    await Promise.resolve()
    await Promise.resolve()
    expect(field.getAttribute('aria-invalid')).toBe('true')
    const described = field.getAttribute('aria-describedby') ?? ''
    const error = document.getElementById(described)
    expect(error?.textContent).toBe(ERROR)
    expect(error?.getAttribute('aria-live')).toBe('polite')
    expect(document.activeElement).toBe(field)
    // The error goes once the field holds a link.
    await fireEvent.input(field, { target: { value: 'https://example.com/' } })
    expect(field.getAttribute('aria-invalid')).toBe('false')
    expect(field.hasAttribute('aria-describedby')).toBe(false)
  })

  // FR-CANVAS-180, FR-CANVAS-188
  it('tells a reader, and a view, that there is no link yet', () => {
    for (const options of [{ canWrite: false }, { inView: true }]) {
      const { unmount } = render(CanvasLinkEmbed, {
        ctx: context({ type: 'link', link: null }, options),
      })
      expect(screen.getByText('No link yet')).toBeTruthy()
      expect(screen.queryByRole('textbox')).toBeNull()
      unmount()
    }
  })

  // FR-CANVAS-180
  it('asks for the preview of a link added offline once back online', () => {
    fake.awaiting = true
    fake.online = false
    const link = { href: 'https://example.com/a' }
    const offline = render(CanvasLinkEmbed, { ctx: context({ type: 'link', link }) })
    expect(fake.requests).toEqual([])
    offline.unmount()
    fake.online = true
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link }) })
    expect(fake.requests).toEqual([{ id: OBJECT, href: 'https://example.com/a' }])
  })
})
