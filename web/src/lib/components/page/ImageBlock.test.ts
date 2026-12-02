import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it } from 'vitest'
import { documentId } from '@/lib/models/ids'
import ImageBlock from './ImageBlock.svelte'

/*
 * Requirements: an image block shows its image at its natural size with the
 * space reserved (FR-IMAGE-010), with a text alternative (FR-IMAGE-011), and
 * says the image is unavailable when it cannot be loaded (FR-IMAGE-012).
 */

const blob = documentId('0190a000-0000-7000-8000-0000000000c1')

describe('ImageBlock', () => {
  // FR-IMAGE-010, FR-IMAGE-011
  it('shows the blob with its natural size and text alternative', () => {
    render(ImageBlock, {
      image: { blob, width: 640, height: 480, alt: 'Floor plan' },
    })
    const image = screen.getByRole('img', { name: 'Floor plan' })
    expect(image.getAttribute('src')).toBe(`/api/blobs/${blob}`)
    expect(image.getAttribute('width')).toBe('640')
    expect(image.getAttribute('height')).toBe('480')
    expect(image.getAttribute('loading')).toBe('lazy')
    expect(image.getAttribute('decoding')).toBe('async')
    expect(image.hasAttribute('fetchpriority')).toBe(false)
    expect(image.closest('figure.image-block')).not.toBeNull()
  })

  // FR-IMAGE-011
  it('falls back to "Image" and reserves no size it does not know', () => {
    render(ImageBlock, { image: { blob, width: 640 } })
    const image = screen.getByRole('img', { name: 'Image' })
    expect(image.hasAttribute('width')).toBe(false)
    expect(image.hasAttribute('height')).toBe(false)
  })

  // FR-IMAGE-012
  it('says the image is unavailable instead of showing a broken image', async () => {
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Floor plan' },
    })
    await fireEvent.error(screen.getByRole('img', { name: 'Floor plan' }))
    expect(screen.getByText('Image unavailable')).toBeTruthy()
    expect(container.querySelector('img')).toBeNull()
  })

  // FR-IMAGE-012
  it('tries the image again when the browser is back online', async () => {
    const { container } = render(ImageBlock, {
      image: { blob, alt: 'Floor plan' },
    })
    await fireEvent.error(screen.getByRole('img', { name: 'Floor plan' }))
    expect(container.querySelector('img')).toBeNull()
    await fireEvent(window, new Event('online'))
    const image = screen.getByRole('img', { name: 'Floor plan' })
    expect(image.getAttribute('src')).toBe(`/api/blobs/${blob}`)
    expect(screen.queryByText('Image unavailable')).toBeNull()
  })

  // Never lazy-load what may be the largest image shown first: a block near
  // the top of the page loads its image at once.
  it('loads the image of a block near the top at once', () => {
    render(ImageBlock, { image: { blob, alt: 'Cover' }, eager: true })
    const image = screen.getByRole('img', { name: 'Cover' })
    expect(image.hasAttribute('loading')).toBe(false)
    expect(image.getAttribute('decoding')).toBe('async')
  })

  // FR-IMAGE-012
  it('does not request a blob id that is not one', () => {
    const { container } = render(ImageBlock, {
      image: { blob: '../users' as typeof blob },
    })
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('Image unavailable')).toBeTruthy()
  })
})
