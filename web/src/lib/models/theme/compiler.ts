import { hasWasmBridge, requireWasmBridge } from '@/lib/models/wasmBridge'
import type { ThemeManifest, ThemeOptionValues, ThemeScheme } from './schema'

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

export function accentTokensForHue(
  hueDeg: number,
  scheme: ThemeScheme,
): Record<string, string> {
  return JSON.parse(
    requireWasmBridge('accentTokensForHue').accentTokensForHue(hueDeg, scheme),
  ) as Record<string, string>
}

export function resolveEffectiveScheme(
  manifest: ThemeManifest | null,
  userResolvedScheme: ThemeScheme,
): ThemeScheme {
  if (!manifest) return userResolvedScheme
  if (!hasWasmBridge()) {
    if (manifest.schemes === 'light' || manifest.schemes === 'dark') {
      return manifest.schemes
    }
    return userResolvedScheme
  }
  return requireWasmBridge('resolveEffectiveScheme').resolveEffectiveScheme(
    JSON.stringify(manifest),
    userResolvedScheme,
  ) as ThemeScheme
}

export function compileThemeCss(
  manifest: ThemeManifest,
  userResolvedScheme: ThemeScheme,
  optionValues: ThemeOptionValues = {},
  compileOptions: { optionsOnly?: boolean } = {},
): CompiledTheme {
  return JSON.parse(
    requireWasmBridge('compileThemeCss').compileThemeCss(
      JSON.stringify(manifest),
      userResolvedScheme,
      JSON.stringify(optionValues),
      compileOptions.optionsOnly,
    ),
  ) as CompiledTheme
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

export function resolveWidgetThemeColors(
  manifest: ThemeManifest | null,
  scheme: ThemeScheme,
  options: ThemeOptionValues = {},
): WidgetThemeColors {
  return JSON.parse(
    requireWasmBridge('resolveWidgetThemeColors').resolveWidgetThemeColors(
      manifest ? JSON.stringify(manifest) : undefined,
      scheme,
      JSON.stringify(options),
    ),
  ) as WidgetThemeColors
}
