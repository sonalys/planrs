import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CANVAS_INKS } from './canvas'

/**
 * The ink colours live only in `app.css` (DR-0044). These tests read them
 * from there: every named ink must have both variants in both schemes, and
 * the variants must read on the sheets (FR-CANVAS-143, FR-CANVAS-147).
 */

// Tests run from `web/`, as `src/test/setup.ts` assumes.
const css = readFileSync(resolve('src/app.css'), 'utf8')

/** The `--ink-*` declarations of the first `:root` block after `from`. */
function inkBlock(from: number): Map<string, string> {
  const open = css.indexOf(':root {', from)
  const close = css.indexOf('}', open)
  expect(open).toBeGreaterThan(-1)
  const colours = new Map<string, string>()
  for (const [, name, value] of css
    .slice(open, close)
    .matchAll(/(--ink-[a-z]+-(?:stroke|fill)):\s*(#[0-9a-f]{6});/g)) {
    colours.set(name as string, value as string)
  }
  return colours
}

const start = css.indexOf('/* Canvas inks')
const light = inkBlock(start)
const dark = inkBlock(css.indexOf('@media (prefers-color-scheme: dark)', start))
const SHEETS = { light: '#ffffff', dark: '#121212' } as const

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return ((high as number) + 0.05) / ((low as number) + 0.05)
}

describe('canvas inks', () => {
  // FR-CANVAS-143, FR-CANVAS-144
  it('gives every ink a stroke and a background colour in both schemes, and nothing else', () => {
    const expected = CANVAS_INKS.flatMap(({ name }) => [
      `--ink-${name}-stroke`,
      `--ink-${name}-fill`,
    ]).sort()
    expect([...light.keys()].sort()).toEqual(expected)
    expect([...dark.keys()].sort()).toEqual(expected)
    for (const name of expected) {
      expect(dark.get(name), name).not.toBe(light.get(name))
    }
  })

  // FR-CANVAS-147
  it('draws every stroke at least 3:1 against its sheet', () => {
    for (const [scheme, colours] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      for (const { name } of CANVAS_INKS) {
        const stroke = colours.get(`--ink-${name}-stroke`) as string
        expect(
          contrast(stroke, SHEETS[scheme]),
          `${name} stroke on the ${scheme} sheet`,
        ).toBeGreaterThanOrEqual(3)
      }
    }
  })

  // FR-CANVAS-147
  it('draws the Ink stroke at least 4.5:1 against every background', () => {
    for (const [scheme, colours] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      const ink = colours.get('--ink-ink-stroke') as string
      for (const { name } of CANVAS_INKS) {
        const fill = colours.get(`--ink-${name}-fill`) as string
        expect(
          contrast(ink, fill),
          `Ink on the ${scheme} ${name} background`,
        ).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})
