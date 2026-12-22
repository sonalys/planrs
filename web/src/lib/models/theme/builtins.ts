import { requireWasmBridge } from '@/lib/models/wasmBridge'
import type {
  ThemeManifest,
  ThemeOptionValues,
  ThemePreview,
} from './schema'

export const DEFAULT_THEME_ID = 'builtin.default'

let cachedDefaultManifest: ThemeManifest | null = null
let cachedDefaultLightTokens: Readonly<Record<string, string>> | null = null
let cachedDefaultDarkTokens: Readonly<Record<string, string>> | null = null

export function defaultThemeManifest(): ThemeManifest {
  if (!cachedDefaultManifest) {
    cachedDefaultManifest = JSON.parse(
      requireWasmBridge('defaultThemeManifest').defaultThemeManifest(),
    ) as ThemeManifest
  }
  return cachedDefaultManifest
}

export function defaultLightTokens(): Readonly<Record<string, string>> {
  if (!cachedDefaultLightTokens) {
    cachedDefaultLightTokens = JSON.parse(
      requireWasmBridge('defaultThemeTokens').defaultThemeTokens('light'),
    ) as Record<string, string>
  }
  return cachedDefaultLightTokens
}

export function defaultDarkTokens(): Readonly<Record<string, string>> {
  if (!cachedDefaultDarkTokens) {
    cachedDefaultDarkTokens = JSON.parse(
      requireWasmBridge('defaultThemeTokens').defaultThemeTokens('dark'),
    ) as Record<string, string>
  }
  return cachedDefaultDarkTokens
}

export function hasCustomDefaultOptions(
  options?: ThemeOptionValues | null,
): boolean {
  if (!options || Object.keys(options).length === 0) return false
  return requireWasmBridge('hasCustomDefaultOptions').hasCustomDefaultOptions(
    JSON.stringify(options),
  )
}

export function resolveDefaultPreview(
  options?: ThemeOptionValues | null,
): ThemePreview {
  const parsed = JSON.parse(
    requireWasmBridge('resolveDefaultPreview').resolveDefaultPreview(
      options ? JSON.stringify(options) : undefined,
    ),
  ) as ThemePreview
  return {
    light: parsed.light ?? null,
    dark: parsed.dark ?? null,
  }
}

export function createStarterCustomTheme(
  base?: ThemeManifest | null,
  defaultOptions?: ThemeOptionValues | null,
): ThemeManifest {
  return JSON.parse(
    requireWasmBridge('createStarterCustomTheme').createStarterCustomTheme(
      base ? JSON.stringify(base) : undefined,
      defaultOptions ? JSON.stringify(defaultOptions) : undefined,
    ),
  ) as ThemeManifest
}
