import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { COLLAB_COLORS } from '@/lib/utils/avatar'

/**
 * Design tokens and contrast invariants for light and dark schemes
 * (FR-ASSISTIVE-011, FR-ASSISTIVE-013, FR-ASSISTIVE-014, FR-ASSISTIVE-016).
 */

const appCss = readFileSync(resolve('src/app.css'), 'utf8')
const tokensCss = readFileSync(resolve('src/styles/tokens.css'), 'utf8')
const canvasCss = readFileSync(resolve('src/styles/canvas.css'), 'utf8')
const styleFiles = readdirSync(resolve('src/styles'))
  .filter((name) => name.endsWith('.css'))
  .sort()
  .map((name) => ({
    path: `src/styles/${name}`,
    source: readFileSync(resolve('src/styles', name), 'utf8'),
  }))
const indexHtml = readFileSync(resolve('index.html'), 'utf8')
const fieldDropdown = readFileSync(
  resolve('src/lib/components/forms/FieldDropdown.svelte'),
  'utf8',
)
const pluginFiles = [
  'src/lib/components/app/plugins/PluginsTab.svelte',
  'src/lib/components/app/plugins/PluginDetailView.svelte',
  'src/lib/components/app/plugins/PluginInstallView.svelte',
  'src/lib/components/app/plugins/PluginInlineSandbox.svelte',
  'src/lib/components/app/plugins/PluginInlineSettings.svelte',
  'src/lib/components/app/plugins/PluginApiExplorer.svelte',
  'src/lib/components/app/plugins/PluginSettingsFields.svelte',
  'src/lib/components/app/plugins/PluginLogPanel.svelte',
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

function hexTokens(
  source: string,
  from: number,
  selector: string,
): Map<string, string> {
  const open = source.indexOf(selector, from)
  expect(open, `missing ${selector}`).toBeGreaterThan(-1)
  const close = source.indexOf('}', open)
  const tokens = new Map<string, string>()
  for (const [, name, value] of source
    .slice(open, close)
    .matchAll(/(--[a-z-]+):\s*(#[0-9a-fA-F]{3,6});/g)) {
    tokens.set(name as string, expandHex(value as string))
  }
  return tokens
}

const lightTokens = hexTokens(tokensCss, 0, ':root {')
const darkMedia = tokensCss.indexOf('@media (prefers-color-scheme: dark)')
const darkTokens = hexTokens(tokensCss, darkMedia, ':root {')

const canvasLightStart = canvasCss.indexOf('.canvas-root {')
const canvasLightTokens = hexTokens(
  canvasCss,
  canvasLightStart,
  '.canvas-root {',
)
const canvasDarkMedia = canvasCss.indexOf(
  '@media (prefers-color-scheme: dark)',
  canvasLightStart,
)
const canvasDarkTokens = hexTokens(canvasCss, canvasDarkMedia, '.canvas-root {')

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
      for (const surface of [
        '--page',
        '--surface',
        '--sidebar',
        '--bg',
        '--code',
      ]) {
        expect(
          contrast(muted, tokens.get(surface) as string),
          `${scheme} --muted on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5)
      }
      expect(
        contrast(
          tokens.get('--warn') as string,
          tokens.get('--warn-bg') as string,
        ),
        `${scheme} --warn on --warn-bg`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrast(
          tokens.get('--good') as string,
          tokens.get('--good-bg') as string,
        ),
        `${scheme} --good on --good-bg`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrast(
          tokens.get('--bad') as string,
          tokens.get('--bad-bg') as string,
        ),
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
  it('avoids undefined tokens and light-only hex overrides in stylesheets, plugins, and redacted links', () => {
    expect(appCss).not.toContain('#2563eb')
    expect(styleFiles.length).toBeGreaterThan(0)
    for (const { path, source } of styleFiles) {
      expect(source, `${path} should not hardcode #2563eb`).not.toContain(
        '#2563eb',
      )
    }
    for (const { path, source } of pluginFiles) {
      expect(
        source,
        `${path} should use --bad instead of --danger`,
      ).not.toContain('var(--danger')
      expect(
        source,
        `${path} should use --accent instead of --focus`,
      ).not.toContain('var(--focus')
      expect(
        source,
        `${path} should use --mono instead of --font-mono`,
      ).not.toContain('var(--font-mono')
    }
    const settingsCss = styleFiles.find(
      ({ path }) => path === 'src/styles/settings.css',
    )?.source
    expect(settingsCss).toBeDefined()
    expect(
      settingsCss,
      'settings.css should wrap default input/select rules in :where() so component-scoped search inputs do not inherit double borders',
    ).toContain(
      '.settings-content :where(input:not([type="checkbox"], [type="radio"], .group-chip-input))',
    )
    for (const target of [
      'src/lib/components/app/plugins/PluginApiExplorer.svelte',
      'src/lib/components/app/plugins/PluginsTab.svelte',
    ]) {
      const source = pluginFiles.find(({ path }) => path === target)?.source
      expect(source).toMatch(
        /:has\(input:focus-visible\)\s*\{[^}]*outline:\s*2px solid var\(--accent\);/,
      )
    }
  })

  // FR-ASSISTIVE-014
  it('declares light and dark color schemes and global accent-color without forcing dark dropdowns', () => {
    expect(indexHtml).toMatch(
      /<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>/,
    )
    const rootBlock = tokensCss.slice(0, tokensCss.indexOf('}'))
    expect(rootBlock).toContain('color-scheme: light dark;')
    expect(rootBlock).toContain('accent-color: var(--accent);')
    expect(fieldDropdown).not.toContain('color-scheme: dark')
  })

  // FR-ASSISTIVE-016
  it('reflects explicit meta color-scheme overrides in tokens.css and canvas.css and defines semantic scales', () => {
    expect(tokensCss).toContain(
      ':root:has(> head > meta[name="color-scheme"][content="dark"])',
    )
    expect(tokensCss).toContain(
      ':root:has(> head > meta[name="color-scheme"][content="light"])',
    )
    expect(tokensCss).toMatch(
      /:root:has\(> head > meta\[name="color-scheme"\]\[content="dark"\]\)\s*\{[^}]*color-scheme:\s*dark;/,
    )
    expect(tokensCss).toMatch(
      /:root:has\(> head > meta\[name="color-scheme"\]\[content="light"\]\)\s*\{[^}]*color-scheme:\s*light;/,
    )
    expect(tokensCss).toContain('@supports (color: light-dark(white, black))')
    expect(canvasCss).toContain('@supports (color: light-dark(white, black))')
    expect(canvasCss).toContain(
      ':root:has(> head > meta[name="color-scheme"][content="dark"]) .canvas-root',
    )
    expect(canvasCss).toContain(
      ':root:has(> head > meta[name="color-scheme"][content="light"]) .canvas-root',
    )

    // Verify semantic rem typography & z-index tokens exist on :root.
    const rootBlock = tokensCss.slice(0, tokensCss.indexOf('}'))
    for (const token of [
      '--text-2xs',
      '--text-xs',
      '--text-sm',
      '--text-md',
      '--text-base',
      '--text-body',
      '--text-lg',
      '--text-xl',
      '--text-2xl',
      '--text-3xl',
      '--z-sticky',
      '--z-topbar',
      '--z-resizer',
      '--z-toolbar',
      '--z-menu',
      '--z-toc',
      '--z-drawer-backdrop',
      '--z-drawer',
      '--z-menu-mobile',
      '--z-popover',
      '--z-fullscreen',
      '--z-overlay',
      '--z-drag-preview',
    ]) {
      expect(rootBlock, `missing ${token} on :root`).toContain(`${token}:`)
    }
  })

  // FR-THEME-002, FR-ASSISTIVE-022
  it('declares cascade layers, decoupled surface tokens, and reduced-transparency / forced-colors safety fallbacks', () => {
    expect(tokensCss).toContain('@layer tokens, theme;')
    expect(tokensCss).toContain('@layer tokens {')
    expect(tokensCss).toContain('@media (prefers-reduced-transparency: reduce)')
    expect(tokensCss).toContain('@media (forced-colors: active)')
    expect(tokensCss).toMatch(
      /@media\s*\(prefers-contrast:\s*more\)\s*\{[^}]*--scrollbar-thumb:\s*var\(--text\);[^}]*--scrollbar-track:\s*var\(--page\);/,
    )

    // WCAG 1.4.11 Non-text Contrast (>= 3:1) for default themed scrollbar thumb tokens
    const blendRgbaOverHex = (rgba: string, bgHex: string): string => {
      const m = rgba.match(
        /rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([0-9.]+)\s*\)/i,
      )
      if (!m) throw new Error(`unexpected rgba: ${rgba}`)
      const [, r, g, b, a] = m
      const alpha = Number(a)
      const fullBg = expandHex(bgHex)
      const ch = (fg: number, offset: number) => {
        const bg = Number.parseInt(fullBg.slice(offset, offset + 2), 16)
        return Math.round(fg * alpha + bg * (1 - alpha))
          .toString(16)
          .padStart(2, '0')
      }
      return `#${ch(Number(r), 1)}${ch(Number(g), 3)}${ch(Number(b), 5)}`
    }
    const lightThumbMatch = tokensCss.match(
      /:root\s*\{[\s\S]*?--scrollbar-thumb:\s*(rgba\([^)]+\));/,
    )
    const darkThumbMatch = tokensCss
      .slice(darkMedia)
      .match(/--scrollbar-thumb:\s*(rgba\([^)]+\));/)
    expect(lightThumbMatch?.[1]).toBeDefined()
    expect(darkThumbMatch?.[1]).toBeDefined()
    for (const surface of ['--page', '--sidebar']) {
      const lightBg = lightTokens.get(surface) as string
      const darkBg = darkTokens.get(surface) as string
      expect(
        contrast(
          blendRgbaOverHex(lightThumbMatch?.[1] as string, lightBg),
          lightBg,
        ),
        `light --scrollbar-thumb on ${surface}`,
      ).toBeGreaterThanOrEqual(3)
      expect(
        contrast(
          blendRgbaOverHex(darkThumbMatch?.[1] as string, darkBg),
          darkBg,
        ),
        `dark --scrollbar-thumb on ${surface}`,
      ).toBeGreaterThanOrEqual(3)
    }
    const rootBlock = tokensCss.slice(
      tokensCss.indexOf(':root {'),
      tokensCss.indexOf('}'),
    )
    for (const token of [
      '--on-text',
      '--scrim',
      '--shadow-xs',
      '--shadow-sm',
      '--shadow-md',
      '--shadow-lg',
      '--shadow-island',
      '--shell-bg',
      '--shell-padding',
      '--shell-gap',
      '--shell-pane-radius',
      '--sidebar-bg',
      '--sidebar-bg-opaque',
      '--sidebar-backdrop',
      '--topbar-bg',
      '--topbar-bg-opaque',
      '--topbar-backdrop',
      '--main-bg',
      '--main-bg-opaque',
      '--card-bg',
      '--card-bg-opaque',
      '--popover-bg',
      '--popover-bg-opaque',
      '--dialog-bg',
      '--dialog-bg-opaque',
      '--input-bg',
      '--input-bg-opaque',
      '--pill-bg',
      '--pill-bg-opaque',
      '--focus-ring-color',
      '--scrollbar-thumb',
      '--font-display',
    ]) {
      expect(rootBlock, `missing ${token} on :root`).toContain(`${token}:`)
    }
  })

  // FR-THEME-036, FR-ASSISTIVE-025
  it('uses shared --popover-* material on hover action bars, floating table editors, and EmojiPicker without opaque --page overrides', () => {
    const linkBlockCss = readFileSync(
      resolve('src/styles/link-block.css'),
      'utf8',
    )
    const tableCss = readFileSync(resolve('src/styles/table.css'), 'utf8')
    const overlaysCss = readFileSync(resolve('src/styles/overlays.css'), 'utf8')

    expect(linkBlockCss).toMatch(
      /\.link-card-actions\s*\{[^}]*background:\s*var\(--popover-bg\);[^}]*backdrop-filter:\s*var\(--popover-backdrop\);/,
    )
    expect(tableCss).toMatch(
      /\.table-cell-editor\.floating\s*\{[^}]*background:\s*var\(--popover-bg\);[^}]*backdrop-filter:\s*var\(--popover-backdrop\);/,
    )
    expect(overlaysCss).toMatch(
      /\.emoji-picker-popover emoji-picker\s*\{[^}]*--background:\s*transparent;/,
    )
    expect(overlaysCss).toMatch(
      /\.emoji-picker-footer\s*\{[^}]*background:\s*transparent;/,
    )
    expect(canvasCss).not.toMatch(/^\.canvas-menu\s*\{/m)
  })

  // FR-ASSISTIVE-026
  it('defines concentric menu and toolbar end-radius tokens and applies inset focus rings on shared menus', () => {
    const dialogsMenusCss = readFileSync(
      resolve('src/styles/dialogs-menus.css'),
      'utf8',
    )
    expect(tokensCss).toContain('--radius-menu-end:')
    expect(tokensCss).toContain('--radius-menu-end-md:')
    expect(tokensCss).toContain('--radius-strip-end:')
    expect(dialogsMenusCss).toContain(
      'border-start-start-radius: var(--radius-menu-end);',
    )
    expect(dialogsMenusCss).toContain(
      'border-end-start-radius: var(--radius-menu-end);',
    )
    expect(dialogsMenusCss).toContain(
      'outline-offset: calc(-1 * var(--focus-ring-width));',
    )
  })

  // FR-THEME-037
  it('never places trailing -webkit-backdrop-filter after backdrop-filter so production LightningCSS preserves standard blur', () => {
    const walk = (dir: string): string[] => {
      const files: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name)
        if (entry.isDirectory()) {
          files.push(...walk(full))
        } else if (entry.name.endsWith('.css') || entry.name.endsWith('.svelte')) {
          files.push(full)
        }
      }
      return files
    }
    const violations: string[] = []
    for (const file of walk(resolve('src'))) {
      const source = readFileSync(file, 'utf8')
      const matches = [...source.matchAll(/-webkit-backdrop-filter\s*:/g)]
      if (matches.length > 0) {
        violations.push(`${file} (${matches.length})`)
      }
    }
    expect(violations).toEqual([])
  })

  // FR-CANVAS-255, FR-MAP-047
  it('centers canvas and map toolbars in layout without translateX(-50%) and omits the canvas tab underline', () => {
    const mapBlockCss = readFileSync(resolve('src/styles/map-block.css'), 'utf8')
    const canvasToolbarMatch = canvasCss.match(/\.canvas-toolbar\s*\{([^}]*)\}/)
    expect(canvasToolbarMatch?.[1]).toContain('inset-inline: 0;')
    expect(canvasToolbarMatch?.[1]).toContain('margin-inline: auto;')
    expect(canvasToolbarMatch?.[1]).not.toContain('translateX(-50%)')
    expect(canvasCss).not.toMatch(
      /\.canvas-panel\s+\.canvas-tabs\s+button\[aria-selected="true"\]::after/,
    )

    const mapToolbarMatch = mapBlockCss.match(/\.map-toolbar\s*\{([^}]*)\}/)
    expect(mapToolbarMatch?.[1]).toContain('inset-inline: 0;')
    expect(mapToolbarMatch?.[1]).toContain('margin-inline: auto;')
    expect(mapToolbarMatch?.[1]).not.toContain('translateX(-50%)')

    const mapUnplacedMatch = mapBlockCss.match(
      /\.map-unplaced-wrap\s*\{([^}]*)\}/,
    )
    expect(mapUnplacedMatch?.[1]).toContain('inset-inline: 0;')
    expect(mapUnplacedMatch?.[1]).toContain('margin-inline: auto;')
    expect(mapUnplacedMatch?.[1]).not.toContain('translateX(-50%)')
  })
})
