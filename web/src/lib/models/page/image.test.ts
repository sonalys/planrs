import { describe, expect, it } from 'vitest'
import { imageAlign, imageDisplayWidth, parseImageConfig } from './image'

const BLOB = '0194f3a2-7c1e-7b3a-9d2e-5f6a7b8c9d0e'

describe('image block layout values', () => {
  it('keeps only whole display widths in range', () => {
    expect(imageDisplayWidth(48)).toBe(48)
    expect(imageDisplayWidth(640)).toBe(640)
    expect(imageDisplayWidth(100_000)).toBe(100_000)
    expect(imageDisplayWidth(47)).toBeUndefined()
    expect(imageDisplayWidth(100_001)).toBeUndefined()
    expect(imageDisplayWidth(320.5)).toBeUndefined()
    expect(imageDisplayWidth('320')).toBeUndefined()
    expect(imageDisplayWidth(Number.NaN)).toBeUndefined()
    expect(imageDisplayWidth(undefined)).toBeUndefined()
  })
  it('keeps only centre and right alignments', () => {
    expect(imageAlign('center')).toBe('center')
    expect(imageAlign('right')).toBe('right')
    expect(imageAlign('left')).toBeUndefined()
    expect(imageAlign('justify')).toBeUndefined()
    expect(imageAlign(1)).toBeUndefined()
  })
  it('reads the layout of a pasted image block', () => {
    expect(
      parseImageConfig({
        blob: BLOB,
        width: 800,
        height: 600,
        alt: 'Chart',
        displayWidth: 400,
        align: 'center',
      }),
    ).toEqual({
      blob: BLOB,
      width: 800,
      height: 600,
      alt: 'Chart',
      displayWidth: 400,
      align: 'center',
    })
    expect(
      parseImageConfig({
        blob: BLOB,
        displayWidth: 12,
        align: '<script>',
      }),
    ).toEqual({ blob: BLOB })
  })
})
