import {
  contrastRatio,
  parseRgba,
  pickReadableForeground,
  resolveOpaqueThemeColorHex,
  type Rgba,
} from './contrast'
import {
  findTokenSpec,
  parseHueOptionValue,
  type ThemeManifest,
  type ThemeOptionValues,
  type ThemeScheme,
  validateThemeTokenValue,
} from './schema'

export interface CompiledTheme {
  css: string
  themeColor: string
  shellThemeColor: string
  effectiveScheme: ThemeScheme
  rootTokens: Record<string, string>
  canvasTokens: Record<string, string>
}

export const DEFAULT_LIGHT_THEME_COLOR = '#ffffff'
export const DEFAULT_DARK_THEME_COLOR = '#252525'
export const DEFAULT_LIGHT_SHELL_THEME_COLOR = '#f5f5f2'
export const DEFAULT_DARK_SHELL_THEME_COLOR = '#171717'
const LIGHT_CONSTRAINING_BG: Rgba = {
  r: 245 / 255,
  g: 245 / 255,
  b: 242 / 255,
  a: 1,
}
const DARK_CONSTRAINING_BG: Rgba = {
  r: 43 / 255,
  g: 43 / 255,
  b: 41 / 255,
  a: 1,
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 360) + 360) % 360
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1))
  const m = l - c / 2
  let r = 0
  let g = 0
  let b = 0
  if (hue < 60) {
    r = c
    g = x
  } else if (hue < 120) {
    r = x
    g = c
  } else if (hue < 180) {
    g = c
    b = x
  } else if (hue < 240) {
    g = x
    b = c
  } else if (hue < 300) {
    r = x
    b = c
  } else {
    r = c
    b = x
  }
  return [
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255),
  ]
}

function rgbToHex(r: number, g: number, b: number): string {
  const byte = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0')
  return `#${byte(r)}${byte(g)}${byte(b)}`
}

export function accentTokensForHue(
  hueDeg: number,
  scheme: ThemeScheme,
): Record<string, string> {
  const hue = ((Math.round(hueDeg) % 360) + 360) % 360
  const surfaceBg =
    scheme === 'dark' ? DARK_CONSTRAINING_BG : LIGHT_CONSTRAINING_BG
  const sat = scheme === 'dark' ? 0.84 : 0.78
  let l = scheme === 'dark' ? 0.68 : 0.44
  let rgb = hslToRgb(hue, sat, l)
  let hex = rgbToHex(rgb[0], rgb[1], rgb[2])
  let fg = pickReadableForeground(hex)

  const meetsContrast = (
    candidateHex: string,
    candidateFg: string,
  ): boolean => {
    const accentRgba = parseRgba(candidateHex)
    const fgRgba = parseRgba(candidateFg)
    if (!accentRgba || !fgRgba) return false
    return (
      contrastRatio(accentRgba, surfaceBg) >= 4.9 &&
      contrastRatio(accentRgba, fgRgba) >= 4.7
    )
  }

  for (let step = 0; step < 36; step += 1) {
    if (meetsContrast(hex, fg)) break
    l = scheme === 'dark' ? Math.min(0.9, l + 0.015) : Math.max(0.16, l - 0.015)
    rgb = hslToRgb(hue, sat, l)
    hex = rgbToHex(rgb[0], rgb[1], rgb[2])
    fg = pickReadableForeground(hex)
  }

  const [r, g, b] = rgb
  return {
    '--accent': hex,
    '--on-accent': fg,
    '--accent-soft': `rgba(${r}, ${g}, ${b}, ${scheme === 'dark' ? 0.18 : 0.11})`,
    '--btn-primary-bg': hex,
    '--btn-primary-border': hex,
    '--focus-ring-color': hex,
    '--canvas-chip': `rgba(${r}, ${g}, ${b}, ${scheme === 'dark' ? 0.2 : 0.12})`,
  }
}

export function resolveEffectiveScheme(
  manifest: ThemeManifest | null,
  userResolvedScheme: ThemeScheme,
): ThemeScheme {
  if (!manifest) return userResolvedScheme
  if (manifest.schemes === 'light') return 'light'
  if (manifest.schemes === 'dark') return 'dark'
  return userResolvedScheme
}

export function resolveThemeTokens(
  manifest: ThemeManifest,
  scheme: ThemeScheme,
  optionValues: ThemeOptionValues = {},
  optionsOnly = false,
): {
  rootTokens: Record<string, string>
  canvasTokens: Record<string, string>
  themeColor: string
  shellThemeColor: string
} {
  const merged: Record<string, string> = {}

  let accentSetByOption = false
  let topbarOpaqueSetAfterAccent = false
  let topbarBgSetAfterAccent = false

  const applyMap = (
    source?: Record<string, string> | null,
    fromOption = false,
  ) => {
    if (!source) return
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== 'string') continue
      const trimmed = value.trim()
      if (validateThemeTokenValue(key, trimmed) === null) {
        merged[key] = trimmed
        if (fromOption) {
          if (key === '--accent') {
            accentSetByOption = true
            topbarOpaqueSetAfterAccent = false
            topbarBgSetAfterAccent = false
          } else if (accentSetByOption && key === '--topbar-bg-opaque') {
            topbarOpaqueSetAfterAccent = true
          } else if (accentSetByOption && key === '--topbar-bg') {
            topbarBgSetAfterAccent = true
          }
        }
      }
    }
  }

  if (!optionsOnly) {
    const variant =
      scheme === 'light' ? manifest.variants?.light : manifest.variants?.dark
    applyMap(variant?.tokens)
  }

  for (const opt of manifest.options ?? []) {
    const raw = optionValues[opt.key] ?? opt.default
    if (opt.kind === 'choice') {
      const value = typeof raw === 'string' ? raw : String(opt.default)
      const choice =
        opt.choices?.find((entry) => entry.value === value) ??
        opt.choices?.find((entry) => entry.value === opt.default)
      if (!choice) continue
      applyMap(choice.tokens, true)
      applyMap(
        scheme === 'light' ? choice.light_tokens : choice.dark_tokens,
        true,
      )
    } else if (opt.kind === 'hue') {
      const value = typeof raw === 'string' ? raw.trim() : String(opt.default)
      const preset = opt.choices?.find((entry) => entry.value === value)
      if (preset) {
        applyMap(preset.tokens, true)
        applyMap(
          scheme === 'light' ? preset.light_tokens : preset.dark_tokens,
          true,
        )
      } else {
        const deg = parseHueOptionValue(value)
        if (deg !== null) {
          applyMap(accentTokensForHue(deg, scheme), true)
        } else {
          const fallbackPreset = opt.choices?.find(
            (entry) => entry.value === opt.default,
          )
          if (fallbackPreset) {
            applyMap(fallbackPreset.tokens, true)
            applyMap(
              scheme === 'light'
                ? fallbackPreset.light_tokens
                : fallbackPreset.dark_tokens,
              true,
            )
          } else if (typeof opt.default === 'string') {
            const fallbackDeg = parseHueOptionValue(opt.default)
            if (fallbackDeg !== null) {
              applyMap(accentTokensForHue(fallbackDeg, scheme), true)
            }
          }
        }
      }
    } else if (opt.kind === 'boolean') {
      const value = typeof raw === 'boolean' ? raw : Boolean(opt.default)
      applyMap(value ? opt.true_tokens : opt.false_tokens, true)
    } else if (opt.kind === 'color') {
      const color = typeof raw === 'string' ? raw.trim() : String(opt.default)
      const targets =
        opt.target_tokens && opt.target_tokens.length > 0
          ? opt.target_tokens
          : ['--accent']
      for (const target of targets) {
        if (validateThemeTokenValue(target, color) === null) {
          merged[target] = color
          if (target === '--accent') {
            accentSetByOption = true
            topbarOpaqueSetAfterAccent = false
            topbarBgSetAfterAccent = false
          } else if (accentSetByOption && target === '--topbar-bg-opaque') {
            topbarOpaqueSetAfterAccent = true
          } else if (accentSetByOption && target === '--topbar-bg') {
            topbarBgSetAfterAccent = true
          }
        }
      }
      if (targets.includes('--accent') && !targets.includes('--on-accent')) {
        merged['--on-accent'] = pickReadableForeground(color)
      }
    }
  }

  const defaultWorkspaceHex =
    scheme === 'dark' ? DEFAULT_DARK_THEME_COLOR : DEFAULT_LIGHT_THEME_COLOR
  const defaultShellHex =
    scheme === 'dark'
      ? DEFAULT_DARK_SHELL_THEME_COLOR
      : DEFAULT_LIGHT_SHELL_THEME_COLOR

  const hasExplicitTopbar = '--topbar-bg-opaque' in merged
  if (
    accentSetByOption &&
    !topbarOpaqueSetAfterAccent &&
    (optionsOnly || hasExplicitTopbar)
  ) {
    const tintPct = scheme === 'dark' ? 8 : 6
    const baseOpaque = merged['--topbar-bg-opaque'] ?? defaultWorkspaceHex
    if (!baseOpaque.includes('var(--accent)')) {
      const tintedOpaque = `color-mix(in oklab, var(--accent) ${tintPct}%, ${baseOpaque})`
      merged['--topbar-bg-opaque'] = tintedOpaque
      if (!topbarBgSetAfterAccent) {
        const existingTopbarBg = merged['--topbar-bg']
        if (!existingTopbarBg) {
          merged['--topbar-bg'] = tintedOpaque
        } else if (
          !existingTopbarBg.includes('var(--topbar-bg-opaque)') &&
          !existingTopbarBg.includes('var(--accent)')
        ) {
          merged['--topbar-bg'] = `color-mix(in oklab, var(--accent) ${tintPct}%, ${existingTopbarBg})`
        }
      }
    }
  }

  const rootTokens: Record<string, string> = {}
  const canvasTokens: Record<string, string> = {}
  for (const [key, value] of Object.entries(merged)) {
    const spec = findTokenSpec(key)
    if (!spec) continue
    if (spec.canvasScope) {
      canvasTokens[key] = value
    } else {
      rootTokens[key] = value
    }
  }
  const workspaceKeys = optionsOnly
    ? [
        '--topbar-bg-opaque',
        '--topbar-bg',
        '--page',
        '--main-bg-opaque',
        '--main-bg',
      ]
    : [
        '--topbar-bg-opaque',
        '--topbar-bg',
        '--page',
        '--main-bg-opaque',
        '--main-bg',
        '--shell-bg',
        '--bg',
      ]
  const themeColor = resolveOpaqueThemeColorHex(
    rootTokens,
    scheme,
    workspaceKeys,
    ['--main-bg-opaque', '--page', '--shell-bg', '--bg'],
    defaultWorkspaceHex,
  )
  const shellThemeColor = resolveOpaqueThemeColorHex(
    rootTokens,
    scheme,
    ['--shell-bg', '--bg'],
    ['--bg'],
    defaultShellHex,
  )

  return { rootTokens, canvasTokens, themeColor, shellThemeColor }
}

export function compileThemeCss(
  manifest: ThemeManifest,
  userResolvedScheme: ThemeScheme,
  optionValues: ThemeOptionValues = {},
  compileOptions: { optionsOnly?: boolean } = {},
): CompiledTheme {
  const effectiveScheme = resolveEffectiveScheme(manifest, userResolvedScheme)
  const optionsOnly =
    compileOptions.optionsOnly ?? manifest.id === 'builtin.default'
  const { rootTokens, canvasTokens, themeColor, shellThemeColor } =
    resolveThemeTokens(manifest, effectiveScheme, optionValues, optionsOnly)

  const formatCssValue = (key: string, value: string): string => {
    if (key === '--shell-bg-image' && value !== 'none') {
      return `url("${value}")`
    }
    if (findTokenSpec(key)?.kind === 'length' && /^0(?:\.0+)?$/.test(value)) {
      return '0px'
    }
    return value
  }

  const blocks: string[] = []
  const rootEntries = Object.entries(rootTokens)
  const hasThemedScrollbar =
    '--scrollbar-thumb' in rootTokens || '--scrollbar-track' in rootTokens
  if (rootEntries.length > 0) {
    const declarations = rootEntries.map(
      ([k, v]) => `    ${k}: ${formatCssValue(k, v)};`,
    )
    if (hasThemedScrollbar) {
      declarations.push(
        '    scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);',
      )
    }
    blocks.push(`  :root {\n${declarations.join('\n')}\n  }`)
  }
  if (hasThemedScrollbar) {
    blocks.push(
      [
        '  .main,',
        '  .main-scrollbar-proxy {',
        '    scrollbar-width: thin;',
        '    scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);',
        '  }',
        '  @supports not (scrollbar-color: auto) {',
        '    .main,',
        '    .main-scrollbar-proxy {',
        '      scrollbar-width: auto;',
        '    }',
        '    .main::-webkit-scrollbar,',
        '    .main-scrollbar-proxy::-webkit-scrollbar {',
        '      width: 8px;',
        '      height: 8px;',
        '    }',
        '    .main::-webkit-scrollbar-thumb,',
        '    .main-scrollbar-proxy::-webkit-scrollbar-thumb {',
        '      border-radius: 999px;',
        '      background: var(--scrollbar-thumb);',
        '    }',
        '    .main::-webkit-scrollbar-track,',
        '    .main-scrollbar-proxy::-webkit-scrollbar-track {',
        '      background: var(--scrollbar-track);',
        '    }',
        '  }',
      ].join('\n'),
    )
  }
  const canvasEntries = Object.entries(canvasTokens)
  if (canvasEntries.length > 0) {
    const body = canvasEntries
      .map(([k, v]) => `    ${k}: ${formatCssValue(k, v)};`)
      .join('\n')
    blocks.push(`  .canvas-root, .map-card {\n${body}\n  }`)
  }

  const css =
    blocks.length > 0
      ? `@layer tokens, theme;\n@layer theme {\n${blocks.join('\n')}\n}\n`
      : ''

  return {
    css,
    themeColor,
    shellThemeColor,
    effectiveScheme,
    rootTokens,
    canvasTokens,
  }
}

export interface WidgetThemeColors {
  surface: string
  rowSurface: string
  text: string
  muted: string
  border: string
  accent: string
  accentBg: string
  good: string
  goodBg: string
  warn: string
  warnBg: string
  bad: string
  badBg: string
}

const DEFAULT_WIDGET_LIGHT: WidgetThemeColors = {
  surface: '#ffffff',
  rowSurface: '#f6f6f3',
  text: '#37352f',
  muted: '#676662',
  border: '#e5e5e1',
  accent: '#1a6fc7',
  accentBg: '#e7f0fb',
  good: '#0f7b4f',
  goodBg: '#e5f5ec',
  warn: '#8c580a',
  warnBg: '#fdf1d8',
  bad: '#b42318',
  badBg: '#fde8e7',
}

const DEFAULT_WIDGET_DARK: WidgetThemeColors = {
  surface: '#252525',
  rowSurface: '#2b2b29',
  text: '#e9e9e7',
  muted: '#a1a19e',
  border: '#363633',
  accent: '#6ea8ff',
  accentBg: '#1f2d40',
  good: '#7cd8a7',
  goodBg: '#123226',
  warn: '#f0c374',
  warnBg: '#35290f',
  bad: '#ff9b91',
  badBg: '#3a1511',
}

export function resolveWidgetThemeColors(
  manifest: ThemeManifest | null,
  scheme: ThemeScheme,
  options: ThemeOptionValues = {},
): WidgetThemeColors {
  const effectiveScheme = resolveEffectiveScheme(manifest, scheme)
  const fallback =
    effectiveScheme === 'dark' ? DEFAULT_WIDGET_DARK : DEFAULT_WIDGET_LIGHT
  if (!manifest) return { ...fallback }
  const { rootTokens } = resolveThemeTokens(manifest, effectiveScheme, options)
  const surface = resolveOpaqueThemeColorHex(
    rootTokens,
    effectiveScheme,
    ['--main-bg-opaque', '--page', '--bg'],
    ['--page', '--bg'],
    fallback.surface,
  )
  const tokensWithSurface: Record<string, string> = {
    '--page': surface,
    ...rootTokens,
  }
  const backdrop = ['--page', '--bg'] as const
  return {
    surface,
    rowSurface: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--card-bg-opaque', '--surface', '--sidebar'],
      backdrop,
      fallback.rowSurface,
    ),
    text: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--text'],
      backdrop,
      fallback.text,
    ),
    muted: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--muted'],
      backdrop,
      fallback.muted,
    ),
    border: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--border'],
      backdrop,
      fallback.border,
    ),
    accent: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--accent'],
      backdrop,
      fallback.accent,
    ),
    accentBg: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--accent-soft'],
      backdrop,
      fallback.accentBg,
    ),
    good: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--good'],
      backdrop,
      fallback.good,
    ),
    goodBg: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--good-bg'],
      backdrop,
      fallback.goodBg,
    ),
    warn: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--warn'],
      backdrop,
      fallback.warn,
    ),
    warnBg: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--warn-bg'],
      backdrop,
      fallback.warnBg,
    ),
    bad: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--bad'],
      backdrop,
      fallback.bad,
    ),
    badBg: resolveOpaqueThemeColorHex(
      tokensWithSurface,
      effectiveScheme,
      ['--bad-bg'],
      backdrop,
      fallback.badBg,
    ),
  }
}
