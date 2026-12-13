/**
 * Pure `planrs:theme@1` manifest types, allowlisted CSS custom properties,
 * and client-side defensive validators (DR-0105, FR-THEME-003, NFR-THEME-001).
 *
 * Pure model layer — zero `@/lib/app`, `@/lib/api`, or component imports (DR-0083).
 */

const THEME_SCHEMA = 'planrs:theme@1'
const MAX_THEME_BYTES = 512 * 1024
const MAX_ICON_BYTES = 32 * 1024
const MAX_WALLPAPER_BYTES = 64 * 1024
const MAX_TOKEN_VALUE_BYTES = 1024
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

export interface ThemeIndex {
  id: string
  url: string
  name: string
  added_at: string
  last_error: string | null
}

export interface ThemeInstallation {
  id: string
  name: string
  theme_name: string
  index_id: string | null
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

export interface ThemeStoreIndex {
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
  index_id: string
  index_name: string
  major_bump: boolean
  schema_changed: boolean
  schema_unsupported: boolean
  key_mismatch: boolean
}

export interface ThemeStoreResponse {
  indexes: ThemeStoreIndex[]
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

const MAP_THEME_STYLES = [
  'bright',
  'liberty',
  'positron',
  'dark',
  'fiord',
] as const

type TokenKind =
  | 'color'
  | 'paint'
  | 'length'
  | 'shadow'
  | 'backdrop'
  | 'font-stack'
  | 'data-uri-image'
  | 'map-style'

interface TokenSpec {
  readonly name: string
  readonly kind: TokenKind
  readonly maxPx?: number
  readonly canvasScope?: boolean
}

const ALLOWED_THEME_TOKENS: readonly TokenSpec[] = [
  // Core semantic palette
  { name: '--bg', kind: 'color' },
  { name: '--sidebar', kind: 'color' },
  { name: '--page', kind: 'color' },
  { name: '--surface', kind: 'color' },
  { name: '--code', kind: 'color' },
  { name: '--text', kind: 'color' },
  { name: '--muted', kind: 'color' },
  { name: '--on-text', kind: 'color' },
  { name: '--border', kind: 'color' },
  { name: '--border-strong', kind: 'color' },
  { name: '--accent', kind: 'color' },
  { name: '--on-accent', kind: 'color' },
  { name: '--accent-soft', kind: 'color' },
  { name: '--hover', kind: 'color' },
  { name: '--good', kind: 'color' },
  { name: '--good-bg', kind: 'color' },
  { name: '--warn', kind: 'color' },
  { name: '--warn-bg', kind: 'color' },
  { name: '--bad', kind: 'color' },
  { name: '--on-bad', kind: 'color' },
  { name: '--bad-bg', kind: 'color' },
  { name: '--scrim', kind: 'color' },
  { name: '--skeleton', kind: 'color' },
  { name: '--skeleton-shine', kind: 'color' },
  // Shell & layout geometry
  { name: '--shell-bg', kind: 'paint' },
  { name: '--shell-bg-image', kind: 'data-uri-image' },
  { name: '--shell-padding', kind: 'length', maxPx: 20 },
  { name: '--shell-gap', kind: 'length', maxPx: 20 },
  { name: '--shell-pane-radius', kind: 'length', maxPx: 32 },
  // Sidebar material
  { name: '--sidebar-bg', kind: 'paint' },
  { name: '--sidebar-bg-opaque', kind: 'color' },
  { name: '--sidebar-border', kind: 'color' },
  { name: '--sidebar-backdrop', kind: 'backdrop' },
  { name: '--sidebar-shadow', kind: 'shadow' },
  { name: '--sidebar-radius', kind: 'length', maxPx: 32 },
  // Topbar material
  { name: '--topbar-bg', kind: 'paint' },
  { name: '--topbar-bg-opaque', kind: 'color' },
  { name: '--topbar-border', kind: 'color' },
  { name: '--topbar-backdrop', kind: 'backdrop' },
  { name: '--topbar-shadow', kind: 'shadow' },
  { name: '--topbar-radius', kind: 'length', maxPx: 32 },
  { name: '--topbar-margin', kind: 'length', maxPx: 16 },
  // Main reading sheet material
  { name: '--main-bg', kind: 'paint' },
  { name: '--main-bg-opaque', kind: 'color' },
  { name: '--main-border', kind: 'color' },
  { name: '--main-backdrop', kind: 'backdrop' },
  { name: '--main-shadow', kind: 'shadow' },
  { name: '--main-radius', kind: 'length', maxPx: 32 },
  // Card material
  { name: '--card-bg', kind: 'paint' },
  { name: '--card-bg-opaque', kind: 'color' },
  { name: '--card-border', kind: 'color' },
  { name: '--card-backdrop', kind: 'backdrop' },
  { name: '--card-shadow', kind: 'shadow' },
  // Popover / menu / notice / floating toolbar material
  { name: '--popover-bg', kind: 'paint' },
  { name: '--popover-bg-opaque', kind: 'color' },
  { name: '--popover-border', kind: 'color' },
  { name: '--popover-backdrop', kind: 'backdrop' },
  { name: '--popover-shadow', kind: 'shadow' },
  // Dialog material
  { name: '--dialog-bg', kind: 'paint' },
  { name: '--dialog-bg-opaque', kind: 'color' },
  { name: '--dialog-border', kind: 'color' },
  { name: '--dialog-backdrop', kind: 'backdrop' },
  { name: '--dialog-shadow', kind: 'shadow' },
  // Controls, inputs, buttons, pills
  { name: '--input-bg', kind: 'paint' },
  { name: '--input-bg-opaque', kind: 'color' },
  { name: '--input-border', kind: 'color' },
  { name: '--input-backdrop', kind: 'backdrop' },
  { name: '--btn-primary-bg', kind: 'paint' },
  { name: '--btn-primary-border', kind: 'color' },
  { name: '--btn-primary-shadow', kind: 'shadow' },
  { name: '--btn-secondary-bg', kind: 'paint' },
  { name: '--btn-secondary-border', kind: 'color' },
  { name: '--btn-secondary-backdrop', kind: 'backdrop' },
  { name: '--pill-bg', kind: 'paint' },
  { name: '--pill-bg-opaque', kind: 'color' },
  { name: '--pill-border', kind: 'color' },
  { name: '--pill-backdrop', kind: 'backdrop' },
  { name: '--pill-active-bg', kind: 'paint' },
  { name: '--pill-active-shadow', kind: 'shadow' },
  // Elevation, focus, radii, typography, scrollbars
  { name: '--shadow', kind: 'shadow' },
  { name: '--shadow-xs', kind: 'shadow' },
  { name: '--shadow-sm', kind: 'shadow' },
  { name: '--shadow-md', kind: 'shadow' },
  { name: '--shadow-lg', kind: 'shadow' },
  { name: '--shadow-island', kind: 'shadow' },
  { name: '--focus-ring-color', kind: 'color' },
  { name: '--focus-ring-width', kind: 'length', maxPx: 4 },
  { name: '--focus-ring-offset', kind: 'length', maxPx: 4 },
  { name: '--radius-xs', kind: 'length', maxPx: 16 },
  { name: '--radius-sm', kind: 'length', maxPx: 20 },
  { name: '--radius-md', kind: 'length', maxPx: 24 },
  { name: '--radius-lg', kind: 'length', maxPx: 28 },
  { name: '--radius-xl', kind: 'length', maxPx: 32 },
  { name: '--radius-pill', kind: 'length', maxPx: 999 },
  { name: '--radius-control', kind: 'length', maxPx: 24 },
  { name: '--radius-card', kind: 'length', maxPx: 32 },
  { name: '--radius-dialog', kind: 'length', maxPx: 32 },
  { name: '--sans', kind: 'font-stack' },
  { name: '--mono', kind: 'font-stack' },
  { name: '--font-display', kind: 'font-stack' },
  { name: '--scrollbar-thumb', kind: 'color' },
  { name: '--scrollbar-track', kind: 'color' },
  // Optional canvas & map chrome overrides
  { name: '--canvas-paper', kind: 'color', canvasScope: true },
  { name: '--canvas-ink', kind: 'color', canvasScope: true },
  { name: '--canvas-muted', kind: 'color', canvasScope: true },
  { name: '--canvas-line', kind: 'color', canvasScope: true },
  { name: '--canvas-island', kind: 'color', canvasScope: true },
  { name: '--canvas-chip', kind: 'color', canvasScope: true },
  { name: '--canvas-grid-line', kind: 'color', canvasScope: true },
  { name: '--canvas-island-shadow', kind: 'shadow', canvasScope: true },
  // Optional interactive map basemap & vector palette overrides (FR-THEME-034)
  { name: '--map-style', kind: 'map-style', canvasScope: true },
  { name: '--map-bg', kind: 'color', canvasScope: true },
  { name: '--map-water', kind: 'color', canvasScope: true },
  { name: '--map-park', kind: 'color', canvasScope: true },
  { name: '--map-building', kind: 'color', canvasScope: true },
  { name: '--map-road', kind: 'color', canvasScope: true },
  { name: '--map-label', kind: 'color', canvasScope: true },
  // Optional automation flow chrome overrides
  { name: '--flow-canvas-bg', kind: 'paint' },
  { name: '--flow-grid-dot', kind: 'color' },
  { name: '--flow-card-bg', kind: 'paint' },
  { name: '--flow-card-shadow', kind: 'shadow' },
  { name: '--flow-card-shadow-hover', kind: 'shadow' },
  { name: '--flow-port-bg', kind: 'color' },
] as const

const TOKEN_SPEC_MAP = new Map<string, TokenSpec>(
  ALLOWED_THEME_TOKENS.map((spec) => [spec.name, spec]),
)

export function findTokenSpec(name: string): TokenSpec | undefined {
  return TOKEN_SPEC_MAP.get(name)
}

const FORBIDDEN_NEEDLES = [
  '/*',
  '*/',
  '@import',
  '@charset',
  '@layer',
  'expression(',
  'javascript:',
  'url(',
  'image-set(',
  'image(',
  'src(',
  'cross-fade(',
  'element(',
  '-moz-binding',
  'behavior:',
] as const

const NON_FINITE_RE = /\b(?:nan|inf|infinity)\b/i

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isSingleFunctionCall(value: string): boolean {
  const openIdx = value.indexOf('(')
  if (openIdx <= 0 || !value.endsWith(')')) return false
  let depth = 0
  let quote: string | null = null
  for (let i = openIdx; i < value.length; i += 1) {
    const ch = value[i]
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth -= 1
      if (depth === 0 && i !== value.length - 1) return false
      if (depth < 0) return false
    }
  }
  return depth === 0 && quote === null
}

function hasBalancedParens(text: string): boolean {
  let depth = 0
  let quote: string | null = null
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      depth += 1
      if (depth > 6) return false
    } else if (ch === ')') {
      depth -= 1
      if (depth < 0) return false
    }
  }
  return depth === 0 && quote === null
}

function rejectDangerousCssSyntax(name: string, value: string): string | null {
  if (hasControlChars(value)) {
    return `\`${name}\` cannot contain control characters.`
  }
  for (const ch of [';', '{', '}', '\\', '<', '>']) {
    if (value.includes(ch)) {
      return `\`${name}\` contains disallowed CSS character \`${ch}\`.`
    }
  }
  const lower = value.toLowerCase()
  for (const needle of FORBIDDEN_NEEDLES) {
    if (lower.includes(needle)) {
      return `\`${name}\` contains disallowed CSS construct \`${needle}\`.`
    }
  }
  if (!hasBalancedParens(value)) {
    return `\`${name}\` has unbalanced parentheses.`
  }
  return null
}

const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const COLOR_FN_PREFIX_RE =
  /^(?:rgba?|hsla?|oklch|oklab|lab|lch|color-mix|light-dark|var)\(/i
const GRADIENT_FN_PREFIX_RE =
  /^(?:repeating-)?(?:linear|radial|conic)-gradient\(/i
const LENGTH_RE = /^(-?\d+(?:\.\d+)?)(px|rem|em)?$/i
const SAFE_DATA_URI_IMAGE_RE =
  /^data:image\/(svg\+xml|png|webp|jpeg);base64,[A-Za-z0-9+/=]+$/
const THEME_ID_RE = /^[a-z][a-z0-9._-]{1,94}[a-z0-9]$/
const STRICT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/

function validateSafeSvg(decoded: string): boolean {
  const lower = decoded.toLowerCase()
  if (
    /<\s*(?:[a-z0-9_-]+:)?(?:script|foreignobject|iframe|embed|object|style|animate|set|handler|use)\b/.test(
      lower,
    ) ||
    lower.includes('<!doctype') ||
    lower.includes('<!entity') ||
    lower.includes('<?xml-stylesheet') ||
    lower.includes('&#') ||
    lower.includes('javascript:') ||
    lower.includes('vbscript:') ||
    lower.includes('data:text/html') ||
    /\bon[a-z0-9_-]*\s*=/.test(lower)
  ) {
    return false
  }
  const hrefs = lower.matchAll(/\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)
  for (const m of hrefs) {
    const target = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (!target.startsWith('#')) return false
  }
  const urls = lower.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/g)
  for (const m of urls) {
    const target = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (!target.startsWith('#')) return false
  }
  const scrubbed = lower
    .replaceAll('http://www.w3.org/2000/svg', '')
    .replaceAll('https://www.w3.org/2000/svg', '')
    .replaceAll('http://www.w3.org/1999/xlink', '')
    .replaceAll('https://www.w3.org/1999/xlink', '')
  if (scrubbed.includes('http://') || scrubbed.includes('https://') || scrubbed.includes('//')) {
    return false
  }
  return true
}

function validateDataUriImage(
  name: string,
  raw: string,
  maxBytes: number,
): string | null {
  if (hasControlChars(raw)) {
    return `\`${name}\` cannot contain control characters.`
  }
  if (!SAFE_DATA_URI_IMAGE_RE.test(raw)) {
    return `\`${name}\` must be a base64 data-URI image (svg+xml, png, webp, or jpeg).`
  }
  const base64Part = raw.slice(raw.indexOf('base64,') + 7)
  let decodedBytes: string
  try {
    decodedBytes = atob(base64Part)
  } catch {
    return `\`${name}\` has invalid base64 data.`
  }
  if (decodedBytes.length > maxBytes) {
    return `\`${name}\` exceeds the ${Math.floor(maxBytes / 1024)} KiB limit.`
  }
  if (raw.startsWith('data:image/svg+xml;base64,')) {
    if (!validateSafeSvg(decodedBytes)) {
      return `\`${name}\` SVG contains disallowed active or external content.`
    }
  }
  return null
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(text.slice(start).trim())
  return parts
}

function validateColorVarRef(
  name: string,
  value: string,
  allowPaint: boolean,
  depth = 0,
): string | null {
  if (depth > 3) return `\`${name}\` var() nesting is too deep.`
  if (!isSingleFunctionCall(value)) return `\`${name}\` must be a single CSS function.`
  const inner = value.slice(4, -1)
  const parts = splitTopLevelCommas(inner)
  const refName = parts[0]?.trim() ?? ''
  const refSpec = TOKEN_SPEC_MAP.get(refName)
  if (!refSpec) return `\`${name}\` references unknown token \`${refName}\`.`
  const compatible = allowPaint
    ? refSpec.kind === 'color' || refSpec.kind === 'paint'
    : refSpec.kind === 'color'
  if (!compatible) {
    return `\`${name}\` references incompatible token \`${refName}\`.`
  }
  if (parts.length > 1) {
    const fallback = parts.slice(1).join(',').trim()
    if (!fallback) return `\`${name}\` has an empty var() fallback.`
    return allowPaint
      ? validateThemePaintValue(name, fallback, depth + 1)
      : validateThemeColorInternal(name, fallback, depth + 1)
  }
  return null
}

function validateThemeColorInternal(
  name: string,
  rawValue: string,
  depth = 0,
): string | null {
  if (hasControlChars(rawValue)) {
    return `\`${name}\` cannot contain control characters.`
  }
  const value = rawValue.trim()
  if (!value) return `\`${name}\` cannot be empty.`
  if (value.length > MAX_TOKEN_VALUE_BYTES) {
    return `\`${name}\` is longer than ${MAX_TOKEN_VALUE_BYTES} characters.`
  }
  const syntaxError = rejectDangerousCssSyntax(name, value)
  if (syntaxError) return syntaxError
  if (NON_FINITE_RE.test(value)) {
    return `\`${name}\` cannot contain non-finite numeric values.`
  }
  if (value === 'transparent' || value === 'currentColor' || HEX_RE.test(value)) {
    return null
  }
  if (value.toLowerCase().startsWith('var(')) {
    return validateColorVarRef(name, value, false, depth)
  }
  if (COLOR_FN_PREFIX_RE.test(value) && isSingleFunctionCall(value)) {
    return null
  }
  return `\`${name}\` must be a valid CSS color.`
}

function validateThemePaintValue(
  name: string,
  rawValue: string,
  depth = 0,
): string | null {
  if (rawValue.trim() === 'none') return null
  if (validateThemeColorInternal(name, rawValue, depth) === null) return null
  const value = rawValue.trim()
  if (value.toLowerCase().startsWith('var(')) {
    return validateColorVarRef(name, value, true, depth)
  }
  if (NON_FINITE_RE.test(value)) {
    return `\`${name}\` cannot contain non-finite numeric values.`
  }
  const layers = splitTopLevelCommas(value)
  if (
    layers.length > 0 &&
    layers.every(
      (layer) => GRADIENT_FN_PREFIX_RE.test(layer) && isSingleFunctionCall(layer),
    )
  ) {
    return null
  }
  return `\`${name}\` must be a valid CSS color or gradient.`
}

/** Validates a standalone CSS color value (e.g. swatch or color option value). */
export function validateThemeColor(rawValue: string): string | null {
  return validateThemeColorInternal('color', rawValue, 0)
}

/**
 * Parses a continuous hue option value (`"hue:<0..=360>"`, FR-THEME-035),
 * matching `parse_hue_option_value` in `crates/planrs-themes/src/manifest.rs`.
 */
export function parseHueOptionValue(rawValue: string): number | null {
  if (!rawValue.startsWith('hue:')) return null
  const rest = rawValue.slice(4)
  if (!/^(0|[1-9][0-9]{0,2})$/.test(rest)) return null
  const deg = Number(rest)
  return Number.isInteger(deg) && deg >= 0 && deg <= 360 ? deg : null
}

/**
 * Validates one CSS custom property name + value client-side before injecting
 * into `@layer theme` (`FR-THEME-003`, `NFR-THEME-001`).
 */
export function validateThemeTokenValue(
  name: string,
  rawValue: string,
): string | null {
  const spec = TOKEN_SPEC_MAP.get(name)
  if (!spec) return `\`${name}\` is not an allowlisted theme token.`
  if (hasControlChars(rawValue)) {
    return `\`${name}\` cannot contain control characters.`
  }
  const value = rawValue.trim()
  if (!value) return `\`${name}\` cannot be empty.`

  if (spec.kind === 'data-uri-image') {
    if (value === 'none') return null
    return validateDataUriImage(name, value, MAX_WALLPAPER_BYTES)
  }

  if (value.length > MAX_TOKEN_VALUE_BYTES) {
    return `\`${name}\` is longer than ${MAX_TOKEN_VALUE_BYTES} characters.`
  }
  const syntaxError = rejectDangerousCssSyntax(name, value)
  if (syntaxError) return syntaxError

  switch (spec.kind) {
    case 'color':
      return validateThemeColorInternal(name, value, 0)
    case 'paint':
      return validateThemePaintValue(name, value, 0)
    case 'length': {
      const m = LENGTH_RE.exec(value)
      if (!m) return `\`${name}\` must be a CSS length (px, rem, em, or 0).`
      const num = Number(m[1])
      const unit = (m[2] ?? '').toLowerCase()
      if (!Number.isFinite(num) || num < 0) return `\`${name}\` cannot be negative.`
      if (num === 0 && unit === '') return null
      if (!unit) return `\`${name}\` requires a unit (px, rem, or em).`
      const px = unit === 'px' ? num : num * 16
      if (spec.maxPx !== undefined && px > spec.maxPx) {
        return `\`${name}\` must be at most ${spec.maxPx}px.`
      }
      return null
    }
    case 'shadow': {
      if (value === 'none') return null
      if (NON_FINITE_RE.test(value)) {
        return `\`${name}\` cannot contain non-finite numeric values.`
      }
      if (/^[a-z0-9#(),.%+/\s-]+$/i.test(value)) return null
      return `\`${name}\` contains unsupported box-shadow characters.`
    }
    case 'backdrop': {
      if (value === 'none') return null
      const fns = value.match(/[a-z-]+\([^)]*\)/gi) ?? []
      if (fns.length === 0 || fns.join(' ').replace(/\s+/g, ' ') !== value.replace(/\s+/g, ' ')) {
        return `\`${name}\` must be \`none\` or backdrop-filter functions.`
      }
      for (const fn of fns) {
        const lower = fn.toLowerCase()
        if (lower.startsWith('blur(')) {
          const inner = lower.slice(5, -1).trim()
          const m = /^(\d+(?:\.\d+)?)px$/.exec(inner)
          if (!m || Number(m[1]) > 48) {
            return `\`${name}\` blur() must be between 0px and 48px.`
          }
        } else if (
          !/^(?:saturate|brightness|contrast|opacity)\(\d+(?:\.\d+)?%?\)$/.test(
            lower,
          )
        ) {
          return `\`${name}\` uses an unsupported backdrop-filter function.`
        }
      }
      return null
    }
    case 'font-stack': {
      if (/^[a-z0-9'",\s-]+$/i.test(value)) return null
      return `\`${name}\` must be a safe CSS font family stack.`
    }
    case 'map-style': {
      if ((MAP_THEME_STYLES as readonly string[]).includes(value)) return null
      return `\`${name}\` must be one of: ${MAP_THEME_STYLES.join(', ')}.`
    }
  }
}

const MAX_OPTION_CHOICES = 16

export function validateThemeManifest(manifest: ThemeManifest): ThemeProblem[] {
  const problems: ThemeProblem[] = []
  if (manifest.schema !== THEME_SCHEMA) {
    problems.push({
      field: 'schema',
      message: `Unsupported theme schema; expected ${THEME_SCHEMA}.`,
    })
  }
  if (!THEME_ID_RE.test(manifest.id ?? '')) {
    problems.push({
      field: 'id',
      message:
        'Theme ID must be 3–96 lowercase letters, digits, dots, underscores, or hyphens starting with a letter.',
    })
  }
  const name = manifest.name?.trim() ?? ''
  if (!name || name.length > 80 || hasControlChars(manifest.name ?? '')) {
    problems.push({
      field: 'name',
      message: 'Theme name must be 1–80 printable characters.',
    })
  }
  const version = manifest.version ?? ''
  if (version.length > 128 || !STRICT_SEMVER_RE.test(version)) {
    problems.push({
      field: 'version',
      message: 'Version must follow SemVer 2.0.0 (e.g. 1.0.0).',
    })
  }
  if (manifest.icon != null && manifest.icon !== '') {
    const iconErr = validateDataUriImage('icon', manifest.icon, MAX_ICON_BYTES)
    if (iconErr) {
      problems.push({ field: 'icon', message: iconErr })
    }
  }

  const checkVariant = (scheme: ThemeScheme, variant?: ThemeVariant | null) => {
    if (!variant) return
    for (const [token, value] of Object.entries(variant.tokens ?? {})) {
      const err = validateThemeTokenValue(token, value)
      if (err) {
        problems.push({ field: `variants.${scheme}.tokens.${token}`, message: err })
      }
    }
  }

  if (manifest.schemes === 'both' || manifest.schemes === 'light') {
    if (!manifest.variants?.light) {
      problems.push({ field: 'variants.light', message: 'Light variant is required.' })
    } else {
      checkVariant('light', manifest.variants.light)
    }
  }
  if (manifest.schemes === 'both' || manifest.schemes === 'dark') {
    if (!manifest.variants?.dark) {
      problems.push({ field: 'variants.dark', message: 'Dark variant is required.' })
    } else {
      checkVariant('dark', manifest.variants.dark)
    }
  }

  const seenKeys = new Set<string>()
  for (const [idx, opt] of (manifest.options ?? []).entries()) {
    if (!opt.key || seenKeys.has(opt.key)) {
      problems.push({
        field: `options[${idx}].key`,
        message: 'Each option needs a unique key.',
      })
    }
    seenKeys.add(opt.key)
    if (opt.kind === 'choice') {
      const choiceValues = new Set<string>()
      for (const choice of opt.choices ?? []) {
        choiceValues.add(choice.value)
        if (choice.swatch != null && choice.swatch !== '') {
          const swatchErr = validateThemeColorInternal(
            `options[${idx}].choices.${choice.value}.swatch`,
            choice.swatch,
          )
          if (swatchErr) {
            problems.push({
              field: `options[${idx}].choices.${choice.value}.swatch`,
              message: swatchErr,
            })
          }
        }
        for (const [bucket, map] of [
          ['tokens', choice.tokens],
          ['light_tokens', choice.light_tokens],
          ['dark_tokens', choice.dark_tokens],
        ] as const) {
          for (const [token, value] of Object.entries(map ?? {})) {
            const err = validateThemeTokenValue(token, value)
            if (err) {
              problems.push({
                field: `options[${idx}].choices.${choice.value}.${bucket}.${token}`,
                message: err,
              })
            }
          }
        }
      }
      if (typeof opt.default !== 'string' || !choiceValues.has(opt.default)) {
        problems.push({
          field: `options[${idx}].default`,
          message: 'Choice option default must match one of its choices.',
        })
      }
    } else if (opt.kind === 'color') {
      if (typeof opt.default !== 'string') {
        problems.push({
          field: `options[${idx}].default`,
          message: 'Color option default must be a CSS color string.',
        })
      } else {
        const defaultErr = validateThemeColorInternal(
          `options[${idx}].default`,
          opt.default,
        )
        if (defaultErr) {
          problems.push({ field: `options[${idx}].default`, message: defaultErr })
        }
      }
      for (const [tIdx, target] of (opt.target_tokens ?? []).entries()) {
        const spec = TOKEN_SPEC_MAP.get(target)
        if (!spec || (spec.kind !== 'color' && spec.kind !== 'paint')) {
          problems.push({
            field: `options[${idx}].target_tokens[${tIdx}]`,
            message: `\`${target}\` is not an allowlisted color or paint token.`,
          })
        }
      }
    } else if (opt.kind === 'boolean') {
      if (typeof opt.default !== 'boolean') {
        problems.push({
          field: `options[${idx}].default`,
          message: 'Boolean option default must be true or false.',
        })
      }
      for (const [bucket, map] of [
        ['true_tokens', opt.true_tokens],
        ['false_tokens', opt.false_tokens],
      ] as const) {
        for (const [token, value] of Object.entries(map ?? {})) {
          const err = validateThemeTokenValue(token, value)
          if (err) {
            problems.push({
              field: `options[${idx}].${bucket}.${token}`,
              message: err,
            })
          }
        }
      }
    } else if (opt.kind === 'hue') {
      const choices = opt.choices ?? []
      if (choices.length > MAX_OPTION_CHOICES) {
        problems.push({
          field: `options[${idx}].choices`,
          message: `Hue option may list at most ${MAX_OPTION_CHOICES} preset choices.`,
        })
      }
      const choiceValues = new Set<string>()
      for (const [cIdx, choice] of choices.entries()) {
        if (
          !choice.value ||
          choice.value.trim().length === 0 ||
          choice.value.length > 48 ||
          hasControlChars(choice.value)
        ) {
          problems.push({
            field: `options[${idx}].choices[${cIdx}].value`,
            message: 'Choice value must be 1..=48 printable characters.',
          })
        } else if (/^hue:/i.test(choice.value)) {
          problems.push({
            field: `options[${idx}].choices[${cIdx}].value`,
            message:
              'Hue preset choice values must not start with the reserved `hue:` prefix.',
          })
        } else if (choiceValues.has(choice.value)) {
          problems.push({
            field: `options[${idx}].choices[${cIdx}].value`,
            message: `Duplicate choice value \`${choice.value}\`.`,
          })
        } else {
          choiceValues.add(choice.value)
        }
        if (
          !choice.label ||
          choice.label.trim().length === 0 ||
          choice.label.length > 80 ||
          hasControlChars(choice.label)
        ) {
          problems.push({
            field: `options[${idx}].choices[${cIdx}].label`,
            message: 'Choice label must be 1..=80 printable characters.',
          })
        }
        if (choice.swatch) {
          const swErr = validateThemeColorInternal(
            `options[${idx}].choices[${cIdx}].swatch`,
            choice.swatch,
          )
          if (swErr) {
            problems.push({
              field: `options[${idx}].choices[${cIdx}].swatch`,
              message: swErr,
            })
          }
        }
        for (const [bucket, map] of [
          ['tokens', choice.tokens],
          ['light_tokens', choice.light_tokens],
          ['dark_tokens', choice.dark_tokens],
        ] as const) {
          for (const [token, value] of Object.entries(map ?? {})) {
            const err = validateThemeTokenValue(token, value)
            if (err) {
              problems.push({
                field: `options[${idx}].choices[${cIdx}].${bucket}.${token}`,
                message: err,
              })
            }
          }
        }
      }
      if ((opt.target_tokens ?? []).length > 0) {
        problems.push({
          field: `options[${idx}].target_tokens`,
          message:
            'Hue options compute accent palette tokens automatically and must not declare `target_tokens`.',
        })
      }
      const validDefault =
        typeof opt.default === 'string' &&
        (choiceValues.has(opt.default) ||
          parseHueOptionValue(opt.default) !== null)
      if (!validDefault) {
        problems.push({
          field: `options[${idx}].default`,
          message:
            'Hue option default must match a preset choice or `hue:<0..360>`.',
        })
      }
    }
  }
  return problems
}

export function extractThemePreview(manifest: ThemeManifest): ThemePreview {
  const swatches = (
    scheme: ThemeScheme,
    variant?: ThemeVariant | null,
  ): ThemePreviewSwatches | null => {
    if (!variant) return null
    const t = variant.tokens ?? {}
    const light = scheme === 'light'
    return {
      shell: t['--shell-bg'] ?? t['--bg'] ?? (light ? '#f5f5f2' : '#171717'),
      sidebar:
        t['--sidebar-bg-opaque'] ??
        t['--sidebar-bg'] ??
        t['--sidebar'] ??
        (light ? '#f7f7f5' : '#1d1d1d'),
      page:
        t['--main-bg-opaque'] ??
        t['--main-bg'] ??
        t['--page'] ??
        (light ? '#ffffff' : '#252525'),
      text: t['--text'] ?? (light ? '#37352f' : '#e9e9e7'),
      accent: t['--accent'] ?? (light ? '#1a6fc7' : '#6ea8ff'),
      border: t['--border'] ?? (light ? '#e5e5e1' : '#363633'),
    }
  }

  return {
    light:
      manifest.schemes === 'both' || manifest.schemes === 'light'
        ? swatches('light', manifest.variants?.light)
        : null,
    dark:
      manifest.schemes === 'both' || manifest.schemes === 'dark'
        ? swatches('dark', manifest.variants?.dark)
        : null,
  }
}

export function parseThemeManifestJson(raw: string): {
  manifest: ThemeManifest | null
  problems: ThemeProblem[]
} {
  if (new TextEncoder().encode(raw).length > MAX_THEME_BYTES) {
    return {
      manifest: null,
      problems: [
        {
          field: 'manifest',
          message: `Theme file exceeds the ${MAX_THEME_BYTES / 1024} KiB limit.`,
        },
      ],
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      manifest: null,
      problems: [
        {
          field: 'manifest',
          message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      manifest: null,
      problems: [{ field: 'manifest', message: 'Theme file must be a JSON object.' }],
    }
  }
  const manifest = parsed as ThemeManifest
  const problems = validateThemeManifest(manifest)
  return { manifest: problems.length === 0 ? manifest : null, problems }
}
