import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { COLLAB_COLORS } from '@/lib/utils/avatar'

/**
 * Design tokens and contrast invariants for light and dark schemes
 * (FR-ASSISTIVE-011, FR-ASSISTIVE-013, FR-ASSISTIVE-014).
 */

const appCss = readFileSync(resolve('src/app.css'), 'utf8')
const indexHtml = readFileSync(resolve('index.html'), 'utf8')
const fieldDropdown = readFileSync(
  resolve('src/lib/forms/FieldDropdown.svelte'),
  'utf8',
)
const pluginFiles = [
  'src/lib/components/plugins/PluginsTab.svelte',
  'src/lib/components/plugins/PluginSettingsFields.svelte',
  'src/lib/components/plugins/PluginLogPanel.svelte',
  'src/lib/components/plugins/PluginConfigDialog.svelte',
].map((path) => ({ path, source: readFileSync(resolve(path), 'utf8') }))

function expandHex(raw: string): string {
  const hex = raw.trim().toLowerCase()
  if (/^#[0-9a-f]{3}$/.test(hex)) {
    return `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`
  }
  return hex
}

function luminance(hex: string): number {
  const full = expandHex(hex)
  const channel = (offset: number) => {
    const value = Number.parseInt(full.slice(offset, offset + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return ((high as number) + 0.05) / ((low as number) + 0.05)
}

function hexTokens(from: number, selector: string): Map<string, string> {
  const open = appCss.indexOf(selector, from)
  expect(open, `missing ${selector}`).toBeGreaterThan(-1)
  const close = appCss.indexOf('}', open)
  const tokens = new Map<string, string>()
  for (const [, name, value] of appCss
    .slice(open, close)
    .matchAll(/(--[a-z-]+):\s*(#[0-9a-fA-F]{3,6});/g)) {
    tokens.set(name as string, expandHex(value as string))
  }
  return tokens
}

const lightTokens = hexTokens(0, ':root {')
const darkMedia = appCss.indexOf('@media (prefers-color-scheme: dark)')
const darkTokens = hexTokens(darkMedia, ':root {')

const canvasLightStart = appCss.indexOf('.canvas-root {')
const canvasLightTokens = hexTokens(canvasLightStart, '.canvas-root {')
const canvasDarkMedia = appCss.indexOf(
  '@media (prefers-color-scheme: dark)',
  canvasLightStart,
)
const canvasDarkTokens = hexTokens(canvasDarkMedia, '.canvas-root {')

describe('design tokens and color contrast', () => {
  // FR-ASSISTIVE-011
  it('keeps default and destructive button labels at least 4.5:1 in both schemes', () => {
    for (const [scheme, tokens] of [
      ['light', lightTokens],
      ['dark', darkTokens],
    ] as const) {
      expect(
        contrast(
          tokens.get('--on-accent') as string,
          tokens.get('--accent') as string,
        ),
        `${scheme} primary button contrast`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrast(
          tokens.get('--on-bad') as string,
          tokens.get('--bad') as string,
        ),
        `${scheme} destructive button contrast`,
      ).toBeGreaterThanOrEqual(4.5)
    }
  })

  // FR-ASSISTIVE-013
  it('keeps muted, semantic, and canvas muted text at least 4.5:1 across surfaces', () => {
    for (const [scheme, tokens] of [
      ['light', lightTokens],
      ['dark', darkTokens],
    ] as const) {
      const muted = tokens.get('--muted') as string
      for (const surface of ['--page', '--surface', '--sidebar', '--bg', '--code']) {
        expect(
          contrast(muted, tokens.get(surface) as string),
          `${scheme} --muted on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5)
      }
      expect(
        contrast(tokens.get('--warn') as string, tokens.get('--warn-bg') as string),
        `${scheme} --warn on --warn-bg`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrast(tokens.get('--good') as string, tokens.get('--good-bg') as string),
        `${scheme} --good on --good-bg`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrast(tokens.get('--bad') as string, tokens.get('--bad-bg') as string),
        `${scheme} --bad on --bad-bg`,
      ).toBeGreaterThanOrEqual(4.5)
    }

    expect(
      contrast(
        canvasLightTokens.get('--canvas-muted') as string,
        canvasLightTokens.get('--canvas-paper') as string,
      ),
      'light --canvas-muted on --canvas-paper',
    ).toBeGreaterThanOrEqual(4.5)
    expect(
      contrast(
        canvasDarkTokens.get('--canvas-muted') as string,
        canvasDarkTokens.get('--canvas-paper') as string,
      ),
      'dark --canvas-muted on --canvas-paper',
    ).toBeGreaterThanOrEqual(4.5)
  })

  // FR-ASSISTIVE-013
  it('keeps generated avatar colors at least 4.5:1 against white initials', () => {
    for (const color of COLLAB_COLORS) {
      expect(
        contrast('#ffffff', color),
        `avatar color ${color}`,
      ).toBeGreaterThanOrEqual(4.5)
    }
  })

  // FR-ASSISTIVE-013
  it('avoids undefined tokens and light-only hex overrides in plugins and redacted links', () => {
    expect(appCss).not.toContain('#2563eb')
    for (const { path, source } of pluginFiles) {
      expect(source, `${path} should use --bad instead of --danger`).not.toContain(
        'var(--danger',
      )
      expect(source, `${path} should use --accent instead of --focus`).not.toContain(
        'var(--focus',
      )
      expect(source, `${path} should use --mono instead of --font-mono`).not.toContain(
        'var(--font-mono',
      )
    }
  })

  // FR-ASSISTIVE-014
  it('declares light and dark color schemes and global accent-color without forcing dark dropdowns', () => {
    expect(indexHtml).toMatch(/<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>/)
    const rootBlock = appCss.slice(0, appCss.indexOf('}'))
    expect(rootBlock).toContain('color-scheme: light dark;')
    expect(rootBlock).toContain('accent-color: var(--accent);')
    expect(fieldDropdown).not.toContain('color-scheme: dark')
  })
})
