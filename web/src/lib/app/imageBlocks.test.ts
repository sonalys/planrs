import { describe, expect, it } from 'vitest'
import type { DocumentId } from '@/lib/models/ids'
import type { ImageBlockConfig } from '@/lib/models/types'
import { imageWithLayout } from './imageBlocks.svelte'

const image: ImageBlockConfig = {
  blob: '0194f3a2-7c1e-7b3a-9d2e-5f6a7b8c9d0e' as DocumentId,
  width: 1200,
  height: 800,
  alt: 'Photo',
}

describe('imageWithLayout', () => {
  // FR-IMAGE-044: the width is stored in whole pixels.
  it('stores a rounded display width and keeps the rest', () => {
    expect(imageWithLayout(image, { displayWidth: 401.6 })).toEqual({
      ...image,
      displayWidth: 402,
    })
  })

  // FR-IMAGE-047: Original size removes the stored width.
  it('removes the width for the natural size again', () => {
    const sized = { ...image, displayWidth: 300, align: 'right' as const }
    expect(imageWithLayout(sized, { displayWidth: null })).toEqual({
      ...image,
      align: 'right',
    })
  })

  // FR-IMAGE-046: left is the absence of an alignment.
  it('stores centre and right, and removes the alignment for left', () => {
    const centred = imageWithLayout(image, { align: 'center' })
    expect(centred).toEqual({ ...image, align: 'center' })
    expect(imageWithLayout(centred, { align: 'left' })).toEqual(image)
  })

  // FR-IMAGE-043: no narrower than 48 pixels.
  it('drops a width below the smallest', () => {
    expect(imageWithLayout(image, { displayWidth: 10 })).toEqual(image)
  })
})
