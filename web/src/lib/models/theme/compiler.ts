/**
 * Compiles a validated `planrs:theme@1` manifest + active scheme + option
 * overrides into a scoped `@layer theme { ... }` stylesheet and browser
 * `theme-color` (DR-0105, FR-THEME-002, FR-THEME-005, NFR-THEME-001).
 */
import {
  contrastRatio,
  parseRgba,
  pickReadableForeground,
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
  effectiveScheme: ThemeScheme
  rootTokens: Record<string, string>
  canvasTokens: Record<string, string>
}

export const DEFAULT_LIGHT_THEME_COLOR = '#f5f5f2'
export const DEFAULT_DARK_THEME_COLOR = '#171717'

// Most restrictive light/dark surfaces (`--bg: #f5f5f2` in light, `--surface: #2b2b29`
// in dark) so every generated hue achieves WCAG 2.1 AA (>= 4.5:1) across --page,
// --surface, and --bg including tinted variants (FR-ASSISTIVE-011, FR-THEME-035).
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

/**
 * Generates a WCAG 2.1 AA (`>= 4.5:1`) scheme-adaptive accent token set for
 * any hue angle `0..=360` (`FR-THEME-035`, DR-0108).
 */
export function accentTokensForHue(
  hueDeg: number,
  scheme: ThemeScheme,
): Record<string, string> {
  const hue = ((Math.round(hueDeg) % 360) + 360) % 360
  const surfaceBg = scheme === 'dark' ? DARK_CONSTRAINING_BG : LIGHT_CONSTRAINING_BG
  const sat = scheme === 'dark' ? 0.84 : 0.78
  let l = scheme === 'dark' ? 0.68 : 0.44
  let rgb = hslToRgb(hue, sat, l)
  let hex = rgbToHex(rgb[0], rgb[1], rgb[2])
  let fg = pickReadableForeground(hex)

  const meetsContrast = (candidateHex: string, candidateFg: string): boolean => {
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
    l =
      scheme === 'dark'
        ? Math.min(0.9, l + 0.015)
        : Math.max(0.16, l - 0.015)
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

/**
 * Resolves the effective Light/Dark scheme for an active theme without mutating
 * the user's stored color-scheme preference (FR-THEME-005).
 */
export function resolveEffectiveScheme(
  manifest: ThemeManifest | null,
  userResolvedScheme: ThemeScheme,
): ThemeScheme {
  if (!manifest) return userResolvedScheme
  if (manifest.schemes === 'light') return 'light'
  if (manifest.schemes === 'dark') return 'dark'
  return userResolvedScheme
}

/**
 * Resolves base variant tokens + declarative option overrides for `scheme`,
 * filtering every entry through the strict token allowlist and syntax validator
 * before CSS emission (`NFR-THEME-001`).
 */
export function resolveThemeTokens(
  manifest: ThemeManifest,
  scheme: ThemeScheme,
  optionValues: ThemeOptionValues = {},
  optionsOnly = false,
): {
  rootTokens: Record<string, string>
  canvasTokens: Record<string, string>
  themeColor: string
} {
  const merged: Record<string, string> = {}

  const applyMap = (source?: Record<string, string> | null) => {
    if (!source) return
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== 'string') continue
      const trimmed = value.trim()
      if (validateThemeTokenValue(key, trimmed) === null) {
        merged[key] = trimmed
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
      applyMap(choice.tokens)
      applyMap(scheme === 'light' ? choice.light_tokens : choice.dark_tokens)
    } else if (opt.kind === 'hue') {
      const value = typeof raw === 'string' ? raw.trim() : String(opt.default)
      const preset = opt.choices?.find((entry) => entry.value === value)
      if (preset) {
        applyMap(preset.tokens)
        applyMap(scheme === 'light' ? preset.light_tokens : preset.dark_tokens)
      } else {
        const deg = parseHueOptionValue(value)
        if (deg !== null) {
          applyMap(accentTokensForHue(deg, scheme))
        } else {
          const fallbackPreset = opt.choices?.find(
            (entry) => entry.value === opt.default,
          )
          if (fallbackPreset) {
            applyMap(fallbackPreset.tokens)
            applyMap(
              scheme === 'light'
                ? fallbackPreset.light_tokens
                : fallbackPreset.dark_tokens,
            )
          } else if (typeof opt.default === 'string') {
            const fallbackDeg = parseHueOptionValue(opt.default)
            if (fallbackDeg !== null) {
              applyMap(accentTokensForHue(fallbackDeg, scheme))
            }
          }
        }
      }
    } else if (opt.kind === 'boolean') {
      const value = typeof raw === 'boolean' ? raw : Boolean(opt.default)
      applyMap(value ? opt.true_tokens : opt.false_tokens)
    } else if (opt.kind === 'color') {
      const color = typeof raw === 'string' ? raw.trim() : String(opt.default)
      const targets =
        opt.target_tokens && opt.target_tokens.length > 0
          ? opt.target_tokens
          : ['--accent']
      for (const target of targets) {
        if (validateThemeTokenValue(target, color) === null) {
          merged[target] = color
        }
      }
      if (targets.includes('--accent') && !targets.includes('--on-accent')) {
        merged['--on-accent'] = pickReadableForeground(color)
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

  const candidateColor =
    rootTokens['--topbar-bg-opaque'] ??
    rootTokens['--bg'] ??
    rootTokens['--page'] ??
    null
  const themeColor =
    candidateColor && /^#[0-9a-f]{3,8}$|^rgba?\(/i.test(candidateColor)
      ? candidateColor
      : scheme === 'dark'
        ? DEFAULT_DARK_THEME_COLOR
        : DEFAULT_LIGHT_THEME_COLOR

  return { rootTokens, canvasTokens, themeColor }
}

/**
 * Compiles `manifest` into `@layer theme { :root { ... } .canvas-root, .map-card { ... } }`.
 */
export function compileThemeCss(
  manifest: ThemeManifest,
  userResolvedScheme: ThemeScheme,
  optionValues: ThemeOptionValues = {},
  compileOptions: { optionsOnly?: boolean } = {},
): CompiledTheme {
  const effectiveScheme = resolveEffectiveScheme(manifest, userResolvedScheme)
  const optionsOnly =
    compileOptions.optionsOnly ?? manifest.id === 'builtin.default'
  const { rootTokens, canvasTokens, themeColor } = resolveThemeTokens(
    manifest,
    effectiveScheme,
    optionValues,
    optionsOnly,
  )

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
    effectiveScheme,
    rootTokens,
    canvasTokens,
  }
}
