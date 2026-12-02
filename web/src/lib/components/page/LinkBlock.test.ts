import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import LinkBlock from './LinkBlock.svelte'

/*
 * Requirements: a link block shows a card with its stored preview
 * (FR-LINK-010) or, without one, the link's host and the link
 * (FR-LINK-011); an image that fails is left out (FR-LINK-012); only the
 * thumbnail blob is loaded (FR-LINK-013); readers see the card only
 * (FR-LINK-014); a writer can show it as a link (FR-LINK-020) and ask again
 * for a missing preview while online (FR-LINK-022).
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
  it('offers no actions to a reader', () => {
    render(LinkBlock, {
      link: { href: 'https://example.com/a' },
      canWrite: false,
      onShowAsLink: vi.fn(),
      onLoadPreview: vi.fn(),
    })
    expect(screen.queryByRole('button')).toBeNull()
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
    await fireEvent.click(
      screen.getByRole('button', { name: 'Show as link: example.com' }),
    )
    expect(onShowAsLink).toHaveBeenCalledOnce()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Load preview: example.com' }),
    )
    expect(onLoadPreview).toHaveBeenCalledOnce()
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
