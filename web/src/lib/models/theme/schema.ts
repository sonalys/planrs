import { requireWasmBridge } from '@/lib/models/wasmBridge'

export const MAX_BOOT_CSS_BYTES = 16 * 1024

export type ThemeSchemes = 'both' | 'light' | 'dark'
export type ThemeScheme = 'light' | 'dark'
type ThemeOptionKind = 'choice' | 'color' | 'boolean' | 'hue'
export type ThemeSelection = 'default' | 'installed' | 'custom'
export type ContrastLevel = 'pass' | 'warning' | 'fail'

export interface ThemePreviewSwatches {
  shell: string
  sidebar: string
  page: string
  text: string
  accent: string
  border: string
}

export interface ThemePreview {
  light?: ThemePreviewSwatches | null
  dark?: ThemePreviewSwatches | null
}

interface ThemeVariant {
  tokens: Record<string, string>
}

interface ThemeVariants {
  light?: ThemeVariant | null
  dark?: ThemeVariant | null
}

interface ThemeOptionChoice {
  value: string
  label: string
  swatch?: string | null
  tokens?: Record<string, string>
  light_tokens?: Record<string, string>
  dark_tokens?: Record<string, string>
}

export interface ThemeOption {
  key: string
  label: string
  help?: string
  kind: ThemeOptionKind
  default: string | boolean
  choices?: ThemeOptionChoice[]
  target_tokens?: string[]
  true_tokens?: Record<string, string>
  false_tokens?: Record<string, string>
}

export interface ThemeManifest {
  schema: string
  id: string
  name: string
  version: string
  summary?: string
  publisher?: string
  homepage?: string
  license?: string
  public_key?: string
  icon?: string | null
  tags?: string[]
  schemes: ThemeSchemes
  variants: ThemeVariants
  options?: ThemeOption[]
}

export interface ThemeProblem {
  field: string
  message: string
}

export interface ContrastIssue {
  scheme: ThemeScheme
  foreground_token: string
  background_token: string
  ratio: number
  minimum: number
  level: ContrastLevel
  message: string
}

export interface ContrastReport {
  passed: boolean
  issues: ContrastIssue[]
}

export type ThemeOptionValues = Record<string, string | boolean>

export interface UserAppearance {
  theme_selection: ThemeSelection
  theme_installation_id: string | null
  theme_options: Record<string, ThemeOptionValues>
  custom_theme: ThemeManifest | null
}

export interface CatalogTheme {
  id: string
  name: string
  theme_id: string
  version: string
  summary: string
  publisher: string
  icon: string | null
  schemes: ThemeSchemes
  tags: string[]
  preview: ThemePreview
  is_workspace_default: boolean
  revision: number
  manifest: ThemeManifest
  contrast: ContrastReport
}

export interface ThemeCatalog {
  workspace_default_id: string | null
  themes: CatalogTheme[]
}

export interface ThemeInstallation {
  id: string
  name: string
  theme_name: string
  repository_id: string | null
  theme_id: string
  summary: string
  version: string
  sha256: string
  public_key: string | null
  public_key_fingerprint: string | null
  icon: string | null
  schemes: ThemeSchemes
  tags: string[]
  preview: ThemePreview
  enabled: boolean
  is_workspace_default: boolean
  revision: number
  manifest: ThemeManifest
  contrast: ContrastReport
  created_at: string
  updated_at: string
}

interface ThemeStoreVersion {
  version: string
  sha256: string
  size: number
  schema: string
  signature: string
}

interface ThemeStoreInstalledRef {
  id: string
  name: string
}

export interface ThemeStoreTheme {
  id: string
  name: string
  summary: string
  publisher: string
  homepage: string
  license: string
  public_key: string
  public_key_fingerprint: string
  icon: string | null
  schemes: ThemeSchemes
  tags: string[]
  preview: ThemePreview | null
  versions: ThemeStoreVersion[]
  installed: ThemeStoreInstalledRef[]
}

export interface ThemeStoreRepository {
  id: string
  url: string
  name: string
  description: string
  error: string | null
  themes: ThemeStoreTheme[]
}

export interface AvailableThemeUpdate {
  installation_id: string
  name: string
  theme_id: string
  current_version: string
  latest_version: string
  repository_id: string
  repository_name: string
  major_bump: boolean
  schema_changed: boolean
  schema_unsupported: boolean
  key_mismatch: boolean
}

export interface ThemeStoreResponse {
  repositories: ThemeStoreRepository[]
  updates: AvailableThemeUpdate[]
}

interface ThemeCompatibilityChange {
  severity: 'breaking' | 'warning' | 'info'
  category: 'version' | 'schema' | 'schemes' | 'options' | 'contrast'
  code: string
  subject: string
  message: string
}

interface ThemeCompatibilityReport {
  from_version: string
  to_version: string
  has_breaking: boolean
  changes: ThemeCompatibilityChange[]
}

export interface ThemeInspection {
  sha256: string
  public_key: string
  public_key_fingerprint: string
  signature_verified: boolean
  manifest: ThemeManifest | null
  preview?: ThemePreview | null
  contrast: ContrastReport | null
  problems: ThemeProblem[]
}

export interface ThemeUpdateInspection extends ThemeInspection {
  compatibility: ThemeCompatibilityReport | null
}

export function validateThemeColor(rawValue: string): string | null {
  return (
    requireWasmBridge('validateThemeColor').validateThemeColor(rawValue) ?? null
  )
}

export function parseHueOptionValue(rawValue: string): number | null {
  return (
    requireWasmBridge('parseHueOptionValue').parseHueOptionValue(rawValue) ??
    null
  )
}

export function validateThemeTokenValue(
  name: string,
  rawValue: string,
): string | null {
  return (
    requireWasmBridge('validateThemeTokenValue').validateThemeTokenValue(
      name,
      rawValue,
    ) ?? null
  )
}

export function validateThemeManifest(manifest: ThemeManifest): ThemeProblem[] {
  return JSON.parse(
    requireWasmBridge('validateThemeManifest').validateThemeManifest(
      JSON.stringify(manifest),
    ),
  ) as ThemeProblem[]
}

export function extractThemePreview(manifest: ThemeManifest): ThemePreview {
  const parsed = JSON.parse(
    requireWasmBridge('extractThemePreview').extractThemePreview(
      JSON.stringify(manifest),
    ),
  ) as ThemePreview
  return {
    light: parsed.light ?? null,
    dark: parsed.dark ?? null,
  }
}

export function parseThemeManifestJson(raw: string): {
  manifest: ThemeManifest | null
  problems: ThemeProblem[]
} {
  return JSON.parse(
    requireWasmBridge('parseThemeManifestJson').parseThemeManifestJson(raw),
  ) as { manifest: ThemeManifest | null; problems: ThemeProblem[] }
}
