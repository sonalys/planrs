/**
 * Conversions behind the colour picker's colour area and hue slider. Colours
 * are stored as hex text (see `normalizeColor`); the picker works in HSV so the
 * area can show saturation across and brightness down for one hue.
 */

/** Red, green, and blue from 0 to 255, and alpha from 0 to 1. */
export interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

/** Hue in degrees from 0 to 360, saturation and value from 0 to 1. */
export interface Hsv {
  h: number
  s: number
  v: number
}

/** Read `#rgb`, `#rgba`, `#rrggbb`, or `#rrggbbaa`; anything else is null. */
export function parseHexColor(text: string): Rgba | null {
  const match = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text.trim())
  if (!match) return null
  let digits = match[1]
  if (digits.length <= 4) {
    digits = [...digits].map((digit) => digit + digit).join('')
  }
  const channel = (index: number) =>
    Number.parseInt(digits.slice(index, index + 2), 16)
  return {
    r: channel(0),
    g: channel(2),
    b: channel(4),
    a: digits.length === 8 ? channel(6) / 255 : 1,
  }
}

/** Lowercase `#rrggbb`, or `#rrggbbaa` when the colour is not opaque. */
export function formatHexColor(color: Rgba): string {
  const hex = (value: number) =>
    Math.round(Math.min(255, Math.max(0, value)))
      .toString(16)
      .padStart(2, '0')
  const alpha = Math.min(1, Math.max(0, color.a))
  return `#${hex(color.r)}${hex(color.g)}${hex(color.b)}${
    alpha < 1 ? hex(alpha * 255) : ''
  }`
}

export function rgbToHsv(color: Pick<Rgba, 'r' | 'g' | 'b'>): Hsv {
  const r = color.r / 255
  const g = color.g / 255
  const b = color.b / 255
  const max = Math.max(r, g, b)
  const delta = max - Math.min(r, g, b)
  let h = 0
  if (delta > 0) {
    if (max === r) h = ((g - b) / delta) % 6
    else if (max === g) h = (b - r) / delta + 2
    else h = (r - g) / delta + 4
    h *= 60
    if (h < 0) h += 360
  }
  return { h, s: max === 0 ? 0 : delta / max, v: max }
}

export function hsvToRgb(color: Hsv): Pick<Rgba, 'r' | 'g' | 'b'> {
  const h = (((color.h % 360) + 360) % 360) / 60
  const s = Math.min(1, Math.max(0, color.s))
  const v = Math.min(1, Math.max(0, color.v))
  const chroma = v * s
  const x = chroma * (1 - Math.abs((h % 2) - 1))
  const [r, g, b] =
    h < 1
      ? [chroma, x, 0]
      : h < 2
        ? [x, chroma, 0]
        : h < 3
          ? [0, chroma, x]
          : h < 4
            ? [0, x, chroma]
            : h < 5
              ? [x, 0, chroma]
              : [chroma, 0, x]
  const m = v - chroma
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 }
}
