import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import {
  type ClipboardContent,
  setClipboardAccess,
} from '@/lib/editor/clipboardCommands'
import {
  PAGE_CLIPBOARD_MIME,
  parsePageClipboard,
} from '@/lib/editor/pageClipboard'
import { documentId } from '@/lib/models/ids'
import LinkBlock from './LinkBlock.svelte'

/*
 * Requirements: a link block shows a card with its stored preview
 * (FR-LINK-010) or, without one, the link's host and the link
 * (FR-LINK-011); an image that fails is left out (FR-LINK-012); only the
 * thumbnail blob is loaded (FR-LINK-013); readers see the card only
 * (FR-LINK-014); a writer can show it as a link (FR-LINK-020) and ask again
 * for a missing preview while online (FR-LINK-022) from actions inside the
 * card (FR-LINK-024, FR-LINK-026), and choose among link and the card's
 * layouts (FR-LINK-016, FR-LINK-017, FR-LINK-040, FR-LINK-042–FR-LINK-045).
 */

const blob = documentId('0190a000-0000-7000-8000-0000000000c1')
const preview = {
  title: 'Example article',
  description: 'What the page says about itself.',
  site: 'Example',
  image: { blob },
}

describe('LinkBlock', () => {
  // FR-LINK-010, FR-LINK-013
  it('shows the stored preview as a card whose title opens the link', () => {
    const { container } = render(LinkBlock, {
      link: { href: 'https://example.com/a', preview },
    })
    const card = container.querySelector('article.link-card')
    expect(card).not.toBeNull()
    const title = screen.getByRole('link', { name: 'Example article' })
    expect(title.getAttribute('href')).toBe('https://example.com/a')
    expect(title.getAttribute('target')).toBe('_blank')
    expect(title.getAttribute('rel')).toBe('noopener noreferrer')
    expect(title.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(screen.getByText('What the page says about itself.')).toBeTruthy()
    expect(screen.getByText('Example')).toBeTruthy()
    // The only thing loaded is the thumbnail blob, never the site's image.
    const images = [...container.querySelectorAll('img')]
    expect(images.map((image) => image.getAttribute('src'))).toEqual([
      `/api/blobs/${blob}`,
    ])
    expect(images[0]?.getAttribute('alt')).toBe('')
  })

  // FR-LINK-011
  it('shows the host and the full link without a preview', () => {
    const { container } = render(LinkBlock, {
      link: { href: 'https://www.example.com/a/b?c=1' },
    })
    expect(screen.getByRole('link', { name: 'example.com' })).toBeTruthy()
    expect(screen.getByText('https://www.example.com/a/b?c=1')).toBeTruthy()
    expect(container.querySelector('img')).toBeNull()
  })

  // FR-LINK-012
  it('leaves out an image that cannot be loaded', async () => {
    const { container } = render(LinkBlock, {
      link: { href: 'https://example.com/a', preview },
    })
    const image = container.querySelector('img')
    if (!image) throw new Error('image missing')
    await fireEvent.error(image)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByRole('link', { name: 'Example article' })).toBeTruthy()
  })

  // DR-0047: a stored link that is not http or https is never a link.
  it('shows no link for a stored value that is not http or https', () => {
    const { container } = render(LinkBlock, {
      link: { href: 'javascript:alert(1)' },
    })
    expect(container.querySelector('a')).toBeNull()
    expect(screen.getByText('Link unavailable')).toBeTruthy()
  })

  // FR-LINK-014
  it('offers a reader nothing but Copy link', () => {
    render(LinkBlock, {
      link: { href: 'https://example.com/a' },
      canWrite: false,
      onShowAsLink: vi.fn(),
      onLoadPreview: vi.fn(),
      onLayoutChange: vi.fn(),
    })
    // More opens the action sheet where nothing can hover (FR-LINK-026).
    expect(
      screen.getAllByRole('button').map((button) => button.ariaLabel),
    ).toEqual(['More actions: example.com', 'Copy link'])
  })

  // FR-LINK-049, FR-LINK-031: Copy link comes first, set apart, and copies
  // the block with its preview and layout as well as its address.
  it('copies the block with its preview and layout from Copy link', async () => {
    const copied: ClipboardContent[] = []
    setClipboardAccess({
      canWrite: () => true,
      write: async (content) => {
        copied.push(content)
      },
    })
    try {
      const link = { href: 'https://example.com/a', preview, layout: 'stacked' as const }
      const { container } = render(LinkBlock, {
        link,
        canWrite: true,
        onShowAsLink: vi.fn(),
        onLayoutChange: vi.fn(),
      })
      const parts = [...(container.querySelector('.link-card-actions')?.children ?? [])]
      expect(parts.map((part) => part.ariaLabel ?? part.className)).toEqual([
        'More actions: Example article',
        'Copy link',
        'link-copy-status',
        'link-actions-divider',
        'Show Example article as',
      ])
      await fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
      await vi.waitFor(() => expect(copied).toHaveLength(1))
      const content = copied[0]
      if (!content) throw new Error('nothing copied')
      expect(content.getData('text/plain')).toBe('https://example.com/a')
      expect(content.getData('text/html')).toContain('href="https://example.com/a"')
      expect(parsePageClipboard(content.getData(PAGE_CLIPBOARD_MIME))).toEqual([
        { type: 'link', link },
      ])
      await vi.waitFor(() => expect(screen.getByRole('status').textContent).toBe('Copied'))
    } finally {
      setClipboardAccess(null)
    }
  })

  // FR-LINK-020, FR-LINK-022
  it('lets a writer show it as a link and ask again for a missing preview', async () => {
    const onShowAsLink = vi.fn()
    const onLoadPreview = vi.fn()
    render(LinkBlock, {
      link: { href: 'https://example.com/a' },
      canWrite: true,
      online: true,
      onShowAsLink,
      onLoadPreview,
    })
    const choices = screen.getByRole('group', { name: 'Show example.com as' })
    const asLink = screen.getByRole('button', { name: 'Show as link' })
    expect(choices.contains(asLink)).toBe(true)
    await fireEvent.click(asLink)
    expect(onShowAsLink).toHaveBeenCalledOnce()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Load preview: example.com' }),
    )
    expect(onLoadPreview).toHaveBeenCalledOnce()
  })

  // FR-LINK-024, FR-LINK-026: the actions are inside the card, after its
  // text.
  it('puts the actions inside the card', () => {
    const { container } = render(LinkBlock, {
      link: { href: 'https://example.com/a', preview },
      canWrite: true,
      onShowAsLink: vi.fn(),
      onLayoutChange: vi.fn(),
    })
    const actions = container.querySelector('article.link-card > footer')
    expect(actions).toHaveClass('link-card-actions')
    expect(actions?.contains(screen.getByRole('button', { name: /^Show as link/ }))).toBe(
      true,
    )
    expect(actions?.contains(screen.getByRole('button', { name: 'Image on top' }))).toBe(
      true,
    )
  })

  // FR-LINK-016, FR-LINK-017, FR-LINK-043, FR-LINK-045
  it('shows the stored layout, side unless it says stacked', () => {
    const side = render(LinkBlock, {
      link: { href: 'https://example.com/a', preview },
    })
    expect(side.container.querySelector('article')?.dataset.layout).toBe('side')
    side.unmount()
    const stacked = render(LinkBlock, {
      link: { href: 'https://example.com/a', preview, layout: 'stacked' },
    })
    expect(stacked.container.querySelector('article')?.dataset.layout).toBe(
      'stacked',
    )
    stacked.unmount()
    const unknown = render(LinkBlock, {
      link: { href: 'https://example.com/a', preview, layout: 'grid' as never },
    })
    expect(unknown.container.querySelector('article')?.dataset.layout).toBe('side')
  })

  // FR-LINK-040, FR-LINK-042
  it('offers the three choices and reports the layout in use', async () => {
    const onLayoutChange = vi.fn()
    const onShowAsLink = vi.fn()
    render(LinkBlock, {
      link: { href: 'https://example.com/a', preview },
      canWrite: true,
      onShowAsLink,
      onLayoutChange,
    })
    const group = screen.getByRole('group', { name: 'Show Example article as' })
    const buttons = [...group.querySelectorAll('button')]
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Show as link',
      'Image beside text',
      'Image on top',
    ])
    expect(buttons.map((button) => button.getAttribute('aria-pressed'))).toEqual([
      'false',
      'true',
      'false',
    ])
    // The layout in use is not chosen again.
    await fireEvent.click(screen.getByRole('button', { name: 'Image beside text' }))
    expect(onLayoutChange).not.toHaveBeenCalled()
    await fireEvent.click(screen.getByRole('button', { name: 'Image on top' }))
    expect(onLayoutChange).toHaveBeenCalledExactlyOnceWith('stacked')
    // The link choice is Show as link (FR-LINK-020).
    await fireEvent.click(screen.getByRole('button', { name: 'Show as link' }))
    expect(onShowAsLink).toHaveBeenCalledOnce()
    expect(onLayoutChange).toHaveBeenCalledOnce()
  })

  // FR-LINK-014, FR-LINK-042: a reader has no layout to choose.
  it('offers no layout to a reader', () => {
    render(LinkBlock, {
      link: { href: 'https://example.com/a', preview },
      canWrite: false,
      onLayoutChange: vi.fn(),
    })
    expect(screen.queryByRole('group')).toBeNull()
  })

  // FR-LINK-044: a card without an image, or without a preview, has a
  // layout to choose too, kept for when it has an image.
  it('offers the layout on a card without an image', async () => {
    const onLayoutChange = vi.fn()
    const withoutImage = { title: preview.title, site: preview.site }
    const textOnly = render(LinkBlock, {
      link: { href: 'https://example.com/a', preview: withoutImage, layout: 'stacked' },
      canWrite: true,
      onLayoutChange,
    })
    expect(
      screen.getByRole('button', { name: 'Image on top' }).getAttribute('aria-pressed'),
    ).toBe('true')
    await fireEvent.click(screen.getByRole('button', { name: 'Image beside text' }))
    expect(onLayoutChange).toHaveBeenCalledExactlyOnceWith('side')
    textOnly.unmount()
    render(LinkBlock, {
      link: { href: 'https://example.com/a' },
      canWrite: true,
      onLayoutChange,
    })
    expect(screen.getByRole('group', { name: 'Show example.com as' })).toBeTruthy()
  })

  // FR-LINK-022, FR-LINK-005
  it('offers Load preview only without a preview, online, and not loading', () => {
    const props = {
      canWrite: true,
      onShowAsLink: vi.fn(),
      onLoadPreview: vi.fn(),
    }
    const withPreview = render(LinkBlock, {
      ...props,
      link: { href: 'https://example.com/a', preview },
    })
    expect(screen.queryByRole('button', { name: /^Load preview/ })).toBeNull()
    withPreview.unmount()
    const offline = render(LinkBlock, {
      ...props,
      link: { href: 'https://example.com/a' },
      online: false,
    })
    expect(screen.queryByRole('button', { name: /^Load preview/ })).toBeNull()
    offline.unmount()
    const { container } = render(LinkBlock, {
      ...props,
      link: { href: 'https://example.com/a' },
      loading: true,
    })
    expect(screen.queryByRole('button', { name: /^Load preview/ })).toBeNull()
    expect(container.querySelector('article')?.getAttribute('aria-busy')).toBe(
      'true',
    )
    expect(screen.getByRole('button', { name: /^Show as link/ })).toBeTruthy()
  })
})

describe('LinkBlock alignment', () => {
  const link = { href: 'https://example.com/a', preview }

  function toggle(): HTMLElement {
    return screen.getByRole('button', { name: 'Alignment: Example article' })
  }

  function panel(container: HTMLElement): HTMLElement {
    const found = container.querySelector<HTMLElement>('.link-align-panel')
    if (!found) throw new Error('alignment panel missing')
    return found
  }

  function pressed(container: HTMLElement): string[] {
    return [...panel(container).querySelectorAll('button')]
      .filter((button) => button.getAttribute('aria-pressed') === 'true')
      .map((button) => button.getAttribute('aria-label') ?? '')
  }

  // FR-LINK-056, FR-LINK-014, FR-LINK-057: a reader sees the card where it
  // was aligned, with no way to change it.
  it('offers a reader no alignment button or panel', () => {
    const { container } = render(LinkBlock, {
      link: { ...link, align: 'center' },
      canWrite: false,
      onAlignChange: vi.fn(),
    })
    expect(screen.queryByRole('button', { name: /^Alignment/ })).toBeNull()
    expect(container.querySelector('.link-align-panel')).toBeNull()
  })

  // FR-LINK-057: a writer opens the panel from its button; the button
  // draws the alignment in force, which the panel shows pressed.
  it('opens the panel from its button with the alignment in force pressed', async () => {
    const { container } = render(LinkBlock, {
      link: { ...link, align: 'right' },
      canWrite: true,
      onAlignChange: vi.fn(),
    })
    const button = toggle()
    expect(container.querySelector('.link-card-actions')?.contains(button)).toBe(true)
    expect(button.querySelector('.align-glyph')?.getAttribute('data-align')).toBe('right')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('.link-align-panel')).toBeNull()

    await fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(panel(container)).not.toBeNull()
    expect(button.getAttribute('aria-controls')).toBe(panel(container).id)
    expect(
      screen.getByRole('group', { name: 'Align' }).querySelectorAll('button'),
    ).toHaveLength(3)
    expect(pressed(container)).toEqual(['Align right'])
    // The button closes it again.
    await fireEvent.click(button)
    expect(container.querySelector('.link-align-panel')).toBeNull()
  })

  // FR-LINK-058: only another alignment is reported; the panel stays open.
  it('reports only an alignment other than the one in force', async () => {
    const onAlignChange = vi.fn()
    const { container } = render(LinkBlock, {
      link,
      canWrite: true,
      onAlignChange,
    })
    await fireEvent.click(toggle())
    expect(pressed(container)).toEqual(['Align left'])
    await fireEvent.click(screen.getByRole('button', { name: 'Align left' }))
    expect(onAlignChange).not.toHaveBeenCalled()
    await fireEvent.click(screen.getByRole('button', { name: 'Align centre' }))
    expect(onAlignChange).toHaveBeenCalledExactlyOnceWith('center')
    await fireEvent.click(screen.getByRole('button', { name: 'Align right' }))
    expect(onAlignChange).toHaveBeenLastCalledWith('right')
    expect(container.querySelector('.link-align-panel')).not.toBeNull()
  })

  // FR-LINK-057, FR-ASSISTIVE-023: Escape closes the panel and gives focus back
  // to the button; so do a press outside the block and focus leaving it.
  it('closes on Escape, a press outside, and focus leaving the block', async () => {
    const outside = document.createElement('button')
    document.body.append(outside)
    try {
      const { container } = render(LinkBlock, {
        link,
        canWrite: true,
        onAlignChange: vi.fn(),
      })
      await fireEvent.click(toggle())
      const centre = screen.getByRole('button', { name: 'Align centre' })
      centre.focus()
      await fireEvent.keyDown(centre, { key: 'Escape' })
      expect(container.querySelector('.link-align-panel')).toBeNull()
      expect(document.activeElement).toBe(toggle())

      await fireEvent.click(toggle())
      const centre2 = screen.getByRole('button', { name: 'Align centre' })
      // A press inside the block keeps it open; one outside closes it.
      await fireEvent.pointerDown(centre2)
      expect(container.querySelector('.link-align-panel')).not.toBeNull()
      await fireEvent.pointerDown(outside)
      expect(container.querySelector('.link-align-panel')).toBeNull()

      await fireEvent.click(toggle())
      const centre3 = screen.getByRole('button', { name: 'Align centre' })
      centre3.focus()
      // Focus moving within the block keeps it open; leaving closes it.
      await fireEvent.focusOut(centre3, { relatedTarget: toggle() })
      expect(container.querySelector('.link-align-panel')).not.toBeNull()
      await fireEvent.focusOut(centre3, { relatedTarget: outside })
      expect(container.querySelector('.link-align-panel')).toBeNull()
    } finally {
      outside.remove()
    }
  })

  // FR-LINK-057: a canvas link object has no alignment to choose.
  it('offers no alignment without a way to store it', () => {
    render(LinkBlock, { link, canWrite: true, onLayoutChange: vi.fn() })
    expect(screen.queryByRole('button', { name: /^Alignment/ })).toBeNull()
  })

  // FR-LINK-049, FR-LINK-059: Copy link copies the alignment.
  it('copies the alignment with the block', async () => {
    const copied: ClipboardContent[] = []
    setClipboardAccess({
      canWrite: () => true,
      write: async (content) => {
        copied.push(content)
      },
    })
    try {
      render(LinkBlock, { link: { ...link, align: 'center' } })
      await fireEvent.click(screen.getByRole('button', { name: 'Copy link' }))
      await vi.waitFor(() => expect(copied).toHaveLength(1))
      expect(parsePageClipboard(copied[0]?.getData(PAGE_CLIPBOARD_MIME) ?? '')).toEqual([
        { type: 'link', link: { ...link, align: 'center' } },
      ])
    } finally {
      setClipboardAccess(null)
    }
  })
})
