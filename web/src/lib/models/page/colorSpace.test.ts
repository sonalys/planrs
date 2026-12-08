import { describe, expect, it } from 'vitest'
import {
  formatHexColor,
  hsvToRgb,
  parseHexColor,
  rgbToHsv,
} from './colorSpace'

// FR-PROP-053: the colour area and hue slider work in HSV and save hex text.
describe('colour space', () => {
  it('reads every accepted hex form', () => {
    expect(parseHexColor('#f00')).toEqual({ r: 255, g: 0, b: 0, a: 1 })
    expect(parseHexColor('#F008')).toEqual({ r: 255, g: 0, b: 0, a: 136 / 255 })
    expect(parseHexColor('#1971c2')).toEqual({ r: 25, g: 113, b: 194, a: 1 })
    expect(parseHexColor('#1971c280')).toEqual({
      r: 25,
      g: 113,
      b: 194,
      a: 128 / 255,
    })
  })

  it('reads nothing that is not hex', () => {
    expect(parseHexColor('transparent')).toBeNull()
    expect(parseHexColor('')).toBeNull()
    expect(parseHexColor('#12345')).toBeNull()
    expect(parseHexColor('red')).toBeNull()
  })

  it('writes lowercase hex, with alpha only when it is not opaque', () => {
    expect(formatHexColor({ r: 255, g: 0, b: 0, a: 1 })).toBe('#ff0000')
    expect(formatHexColor({ r: 25, g: 113, b: 194, a: 128 / 255 })).toBe(
      '#1971c280',
    )
    expect(formatHexColor({ r: 300, g: -4, b: 0.4, a: 2 })).toBe('#ff0000')
  })

  it('converts between RGB and HSV both ways', () => {
    expect(rgbToHsv({ r: 255, g: 0, b: 0 })).toEqual({ h: 0, s: 1, v: 1 })
    expect(rgbToHsv({ r: 0, g: 255, b: 0 })).toEqual({ h: 120, s: 1, v: 1 })
    expect(rgbToHsv({ r: 0, g: 0, b: 0 })).toEqual({ h: 0, s: 0, v: 0 })
    for (const hex of ['#1971c2', '#e03131', '#2f9e44', '#ffec99', '#808080']) {
      const rgba = parseHexColor(hex)
      if (!rgba) throw new Error(hex)
      const back = { ...hsvToRgb(rgbToHsv(rgba)), a: 1 }
      expect(formatHexColor(back)).toBe(hex)
    }
  })

  it('wraps the hue and clamps saturation and value', () => {
    expect(formatHexColor({ ...hsvToRgb({ h: 360, s: 1, v: 1 }), a: 1 })).toBe(
      '#ff0000',
    )
    expect(formatHexColor({ ...hsvToRgb({ h: -120, s: 2, v: 1 }), a: 1 })).toBe(
      '#0000ff',
    )
  })
})
