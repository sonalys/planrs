/**
 * Compiles a validated `planrs:theme@1` manifest + active scheme + option
 * overrides into a scoped `@layer theme { ... }` stylesheet and browser
 * `theme-color` (DR-0105, FR-THEME-002, FR-THEME-005, NFR-THEME-001).
 */
import { pickReadableForeground } from './contrast'
import {
  findTokenSpec,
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
function resolveThemeTokens(
  manifest: ThemeManifest,
  scheme: ThemeScheme,
  optionValues: ThemeOptionValues = {},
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

  const variant = scheme === 'light' ? manifest.variants?.light : manifest.variants?.dark
  applyMap(variant?.tokens)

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
): CompiledTheme {
  const effectiveScheme = resolveEffectiveScheme(manifest, userResolvedScheme)
  const { rootTokens, canvasTokens, themeColor } = resolveThemeTokens(
    manifest,
    effectiveScheme,
    optionValues,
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
