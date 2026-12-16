import { fireEvent, render, screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CanvasBlockValue,
  CanvasEmbedContext,
} from '@/lib/models/canvas/canvasBlock'
import { canvasObjectId, documentId } from '@/lib/models/ids'

const OBJECT = canvasObjectId('0190a000-0000-7000-8000-0000000000b1')
const ERROR = 'Not a valid link.'

const fake = vi.hoisted(() => ({
  awaiting: false,
  online: true,
  addresses: [] as Array<{ id: string; text: string }>,
  layouts: [] as Array<{ id: string; link: unknown; layout: string }>,
  requests: [] as Array<{ id: string; href: string }>,
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  connectionState: {
    get networkOnline() {
      return fake.online
    },
  },
}))
vi.mock('@/lib/app/canvas/canvasMediaObjects', () => ({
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

function pressEscape(target: Element): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  })
  target.dispatchEvent(event)
  return event
}

async function openEdit(): Promise<HTMLInputElement> {
  await fireEvent.click(screen.getByRole('button', { name: 'Edit link' }))
  const field = (await screen.findByRole('textbox', {
    name: 'Link address',
  })) as HTMLInputElement
  await vi.waitFor(() => expect(document.activeElement).toBe(field))
  return field
}

async function closed(): Promise<void> {
  await vi.waitFor(() => {
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Edit link' }),
    )
  })
}

beforeEach(() => {
  fake.awaiting = false
  fake.online = true
  fake.addresses = []
  fake.layouts = []
  fake.requests = []
})

describe('CanvasLinkEmbed', () => {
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
    expect(
      container.querySelector('[data-canvas-embed="link"] article.link-card'),
    ).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy()
  })
  it('stacks the card in a tall box and lays it side by side in a wide one, unless a layout is stored', async () => {
    const link = { href: 'https://example.com/a', preview }
    const { container, rerender } = render(CanvasLinkEmbed, {
      ctx: context({ type: 'link', link }),
    })
    const layout = () =>
      container.querySelector<HTMLElement>('article.link-card')?.dataset.layout
    expect(layout()).toBe('side')
    await rerender({
      ctx: context({ type: 'link', link }, { width: 300, height: 260 }),
    })
    expect(layout()).toBe('stacked')
    await rerender({
      ctx: context(
        { type: 'link', link: { ...link, layout: 'side' } },
        { width: 300, height: 260 },
      ),
    })
    expect(layout()).toBe('side')
    await rerender({
      ctx: context({ type: 'link', link: { ...link, layout: 'stacked' } }),
    })
    expect(layout()).toBe('stacked')
  })
  it('lets a writer choose the layout', async () => {
    const link = { href: 'https://example.com/a', preview }
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link }) })
    await fireEvent.click(screen.getByRole('button', { name: 'Image on top' }))
    expect(fake.layouts).toEqual([{ id: OBJECT, link, layout: 'stacked' }])
  })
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
  it('gives a writer an address field that stores the link', async () => {
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link: null }) })
    const field = screen.getByRole('textbox', { name: 'Link address' })
    expect(field.getAttribute('type')).toBe('url')
    expect(field.getAttribute('aria-invalid')).toBe('false')
    await fireEvent.input(field, { target: { value: 'https://example.com/a' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await Promise.resolve()
    expect(fake.addresses).toEqual([
      { id: OBJECT, text: 'https://example.com/a' },
    ])
    expect(field.getAttribute('aria-invalid')).toBe('false')
  })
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
    await fireEvent.input(field, { target: { value: 'https://example.com/' } })
    expect(field.getAttribute('aria-invalid')).toBe('false')
    expect(field.hasAttribute('aria-describedby')).toBe(false)
  })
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
  it('lets a writer edit the link in the field, holding the current address selected', async () => {
    const link = { href: 'https://example.com/a', preview }
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link }) })
    const field = await openEdit()
    expect(field.value).toBe('https://example.com/a')
    expect(field.selectionStart).toBe(0)
    expect(field.selectionEnd).toBe(field.value.length)
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Example article' })).toBeNull()
  })
  it('stores a new address once, and closes the field', async () => {
    const link = { href: 'https://example.com/a', preview }
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link }) })
    const field = await openEdit()
    await fireEvent.input(field, { target: { value: 'https://example.com/b' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await closed()
    expect(fake.addresses).toEqual([
      { id: OBJECT, text: 'https://example.com/b' },
    ])
  })
  it('changes nothing for the same address, and closes the field', async () => {
    const link = { href: 'https://example.com/a', preview }
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link }) })
    const field = await openEdit()
    await fireEvent.submit(field.closest('form') as HTMLFormElement)
    await closed()
    expect(fake.addresses).toEqual([])
  })
  it('cancels with Cancel, and with an Escape the canvas does not take', async () => {
    const link = { href: 'https://example.com/a', preview }
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link }) })
    let field = await openEdit()
    await fireEvent.input(field, { target: { value: 'https://example.com/b' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await closed()
    field = await openEdit()
    expect(field.value).toBe('https://example.com/a')
    await fireEvent.input(field, { target: { value: 'https://example.com/c' } })
    expect(pressEscape(field).defaultPrevented).toBe(true)
    await closed()
    expect(fake.addresses).toEqual([])
  })
  it('keeps the field with its error for a new address that is not a link', async () => {
    const link = { href: 'https://example.com/a', preview }
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link }) })
    const field = await openEdit()
    await fireEvent.input(field, { target: { value: 'nonsense' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await vi.waitFor(() =>
      expect(field.getAttribute('aria-invalid')).toBe('true'),
    )
    const error = document.getElementById(
      field.getAttribute('aria-describedby') ?? '',
    )
    expect(error?.textContent).toBe(ERROR)
    expect(document.activeElement).toBe(field)
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })
  it('offers no Edit link to a reader or in a view', () => {
    const link = { href: 'https://example.com/a', preview }
    for (const options of [{ canWrite: false }, { inView: true }]) {
      const { unmount } = render(CanvasLinkEmbed, {
        ctx: context({ type: 'link', link }, options),
      })
      expect(screen.queryByRole('button', { name: 'Edit link' })).toBeNull()
      unmount()
    }
  })
  it('leaves an Escape in the empty field to the canvas and keeps the link form click-focusable', async () => {
    const { container } = render(CanvasLinkEmbed, {
      ctx: context({ type: 'link', link: null }),
    })
    expect(
      container
        .querySelector('form[data-canvas-embed="link"]')
        ?.getAttribute('tabindex'),
    ).toBe('-1')
    const field = screen.getByRole('textbox', { name: 'Link address' })
    expect(pressEscape(field).defaultPrevented).toBe(false)
    await tick()
    expect(screen.getByRole('textbox', { name: 'Link address' })).toBe(field)
  })
  it('asks for the preview of a link added offline once back online and keeps the embed focusable', () => {
    fake.awaiting = true
    fake.online = false
    const link = { href: 'https://example.com/a' }
    const offline = render(CanvasLinkEmbed, {
      ctx: context({ type: 'link', link }),
    })
    expect(
      offline.container
        .querySelector('[data-canvas-embed="link"]')
        ?.getAttribute('tabindex'),
    ).toBe('-1')
    expect(fake.requests).toEqual([])
    offline.unmount()
    fake.online = true
    render(CanvasLinkEmbed, { ctx: context({ type: 'link', link }) })
    expect(fake.requests).toEqual([
      { id: OBJECT, href: 'https://example.com/a' },
    ])
  })
  it('defers preview image loading and auto-preview fetches while off-viewport', async () => {
    const imageBlob = documentId('0190a000-0000-7000-8000-0000000000c8')
    const linkWithImage = {
      href: 'https://example.com/a',
      preview: { ...preview, image: { blob: imageBlob } },
    }
    const { container, rerender } = render(CanvasLinkEmbed, {
      ctx: context({ type: 'link', link: linkWithImage }, { inViewport: false }),
    })
    expect(container.querySelector('article.link-card img')).toBeNull()

    await rerender({
      ctx: context({ type: 'link', link: linkWithImage }, { inViewport: true }),
    })
    const img = container.querySelector<HTMLImageElement>(
      'article.link-card img',
    )
    expect(img?.getAttribute('src')).toBe(`/api/blobs/${imageBlob}`)

    fake.awaiting = true
    fake.online = true
    const pendingLink = { href: 'https://example.com/b' }
    await rerender({
      ctx: context({ type: 'link', link: pendingLink }, { inViewport: false }),
    })
    expect(fake.requests).toEqual([])
    await rerender({
      ctx: context({ type: 'link', link: pendingLink }, { inViewport: true }),
    })
    expect(fake.requests).toEqual([
      { id: OBJECT, href: 'https://example.com/b' },
    ])
  })
})
