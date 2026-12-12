/**
 * Client-side WCAG 2.1 contrast calculator matching `crates/planrs-themes/src/contrast.rs`
 * for real-time accessibility feedback in Theme Studio (DR-0105, FR-THEME-004, FR-THEME-031).
 */
import type {
  ContrastIssue,
  ContrastLevel,
  ContrastReport,
  ThemeManifest,
  ThemeScheme,
} from './schema'

export interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

function compositeOver(fg: Rgba, backdrop: Rgba): Rgba {
  const inv = 1 - fg.a
  return {
    r: fg.r * fg.a + backdrop.r * inv,
    g: fg.g * fg.a + backdrop.g * inv,
    b: fg.b * fg.a + backdrop.b * inv,
    a: 1,
  }
}

function relativeLuminance(color: Rgba): number {
  const lin = (c: number) =>
    c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  return 0.2126 * lin(color.r) + 0.7152 * lin(color.g) + 0.0722 * lin(color.b)
}

export function contrastRatio(a: Rgba, b: Rgba): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

export function parseRgba(raw: string): Rgba | null {
  const s = raw.trim()
  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const n = (i: number) => parseInt(hex[i] + hex[i], 16) / 255
      const r = n(0)
      const g = n(1)
      const b = n(2)
      const a = hex.length === 4 ? n(3) : 1
      if ([r, g, b, a].some(Number.isNaN)) return null
      return { r, g, b, a }
    }
    if (hex.length === 6 || hex.length === 8) {
      const b = (i: number) => parseInt(hex.slice(i, i + 2), 16) / 255
      const r = b(0)
      const g = b(2)
      const bl = b(4)
      const a = hex.length === 8 ? b(6) : 1
      if ([r, g, bl, a].some(Number.isNaN)) return null
      return { r, g, b: bl, a }
    }
    return null
  }

  const m = /^rgba?\(([^)]+)\)$/i.exec(s)
  if (!m) return null
  const inner = m[1].trim()
  const [rgbPart, slashAlpha] = inner.split('/')
  const parts = rgbPart.includes(',')
    ? rgbPart.split(',').map((p) => p.trim())
    : rgbPart.trim().split(/\s+/)
  if (parts.length < 3 || parts.length > 4) return null

  const ch = (token: string): number | null => {
    if (token.endsWith('%')) {
      const v = Number(token.slice(0, -1))
      return Number.isFinite(v) ? Math.min(1, Math.max(0, v / 100)) : null
    }
    const v = Number(token)
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v / 255)) : null
  }
  const r = ch(parts[0])
  const g = ch(parts[1])
  const b = ch(parts[2])
  if (r === null || g === null || b === null) return null

  const alphaRaw = slashAlpha?.trim() ?? parts[3]
  let a = 1
  if (alphaRaw !== undefined) {
    if (alphaRaw.endsWith('%')) {
      const v = Number(alphaRaw.slice(0, -1))
      if (!Number.isFinite(v)) return null
      a = Math.min(1, Math.max(0, v / 100))
    } else {
      const v = Number(alphaRaw)
      if (!Number.isFinite(v)) return null
      a = Math.min(1, Math.max(0, v))
    }
  }
  return { r, g, b, a }
}

export function pickReadableForeground(backgroundColor: string): string {
  const parsed = parseRgba(backgroundColor)
  if (!parsed) return '#ffffff'
  const opaque = parsed.a < 1 ? compositeOver(parsed, { r: 1, g: 1, b: 1, a: 1 }) : parsed
  const white: Rgba = { r: 1, g: 1, b: 1, a: 1 }
  const dark: Rgba = { r: 0.06, g: 0.09, b: 0.16, a: 1 }
  return contrastRatio(white, opaque) >= contrastRatio(dark, opaque)
    ? '#ffffff'
    : '#0f172a'
}

const DEFAULT_LIGHT_PALETTE: Record<string, string> = {
  '--bg': '#f5f5f2',
  '--sidebar': '#f7f7f5',
  '--page': '#ffffff',
  '--surface': '#fafaf8',
  '--code': '#efefec',
  '--text': '#37352f',
  '--muted': '#676662',
  '--on-text': '#ffffff',
  '--accent': '#1a6fc7',
  '--on-accent': '#ffffff',
  '--good': '#0f7b4f',
  '--good-bg': '#e5f5ec',
  '--warn': '#8c580a',
  '--warn-bg': '#fdf1d8',
  '--bad': '#b42318',
  '--on-bad': '#ffffff',
  '--bad-bg': '#fde8e7',
}

const DEFAULT_DARK_PALETTE: Record<string, string> = {
  '--bg': '#171717',
  '--sidebar': '#1d1d1d',
  '--page': '#252525',
  '--surface': '#2b2b29',
  '--code': '#2f2f2d',
  '--text': '#e9e9e7',
  '--muted': '#a1a19e',
  '--on-text': '#171717',
  '--accent': '#6ea8ff',
  '--on-accent': '#0b1f3a',
  '--good': '#7cd8a7',
  '--good-bg': '#123226',
  '--warn': '#f0c374',
  '--warn-bg': '#35290f',
  '--bad': '#ff9b91',
  '--on-bad': '#3a0d08',
  '--bad-bg': '#3a1511',
}

function resolveColor(
  tokens: Record<string, string>,
  defaults: Record<string, string>,
  name: string,
  depth = 0,
): Rgba | null {
  if (depth > 4) return null
  const raw = (tokens[name] ?? defaults[name])?.trim()
  if (!raw) return null
  if (raw.startsWith('var(') && raw.endsWith(')')) {
    const target = raw.slice(4, -1).split(',')[0]?.trim()
    if (!target) return null
    return resolveColor(tokens, defaults, target, depth + 1)
  }
  return parseRgba(raw)
}

function auditTokensContrast(
  scheme: ThemeScheme,
  tokens: Record<string, string>,
): ContrastIssue[] {
  const defaults = scheme === 'light' ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE
  const fallbackBase: Rgba =
    scheme === 'light'
      ? { r: 0.96, g: 0.96, b: 0.95, a: 1 }
      : { r: 0.09, g: 0.09, b: 0.09, a: 1 }
  const shellBase = resolveColor(tokens, defaults, '--bg') ?? fallbackBase

  const pairs: ReadonlyArray<[string, string, string | null, number]> = [
    ['--text', '--page', null, 4.5],
    ['--text', '--main-bg', '--main-bg-opaque', 4.5],
    ['--text', '--sidebar-bg', '--sidebar-bg-opaque', 4.5],
    ['--text', '--card-bg', '--card-bg-opaque', 4.5],
    ['--text', '--popover-bg', '--popover-bg-opaque', 4.5],
    ['--text', '--dialog-bg', '--dialog-bg-opaque', 4.5],
    ['--muted', '--page', null, 4.5],
    ['--muted', '--surface', null, 4.5],
    ['--muted', '--sidebar', null, 4.5],
    ['--on-accent', '--accent', null, 4.5],
    ['--on-bad', '--bad', null, 4.5],
    ['--good', '--good-bg', null, 4.5],
    ['--warn', '--warn-bg', null, 4.5],
    ['--bad', '--bad-bg', null, 4.5],
  ]

  const schemeLabel = scheme === 'light' ? 'Light' : 'Dark'
  const issues: ContrastIssue[] = []
  for (const [fgName, bgName, opaqueName, minimum] of pairs) {
    const fgRaw = resolveColor(tokens, defaults, fgName)
    if (!fgRaw) {
      if (fgName in tokens) {
        issues.push({
          scheme,
          foreground_token: fgName,
          background_token: bgName,
          ratio: 0,
          minimum,
          level: 'warning',
          message: `${schemeLabel} ${fgName} uses a CSS color syntax that cannot be statically audited for WCAG contrast.`,
        })
      }
      continue
    }
    const bgRaw =
      resolveColor(tokens, defaults, bgName) ??
      (opaqueName ? resolveColor(tokens, defaults, opaqueName) : null) ??
      (bgName === '--main-bg' || bgName === '--popover-bg' || bgName === '--dialog-bg'
        ? resolveColor(tokens, defaults, '--page')
        : bgName === '--sidebar-bg'
          ? resolveColor(tokens, defaults, '--sidebar')
          : bgName === '--card-bg'
            ? resolveColor(tokens, defaults, '--surface')
            : null)
    if (!bgRaw) {
      if (bgName in tokens) {
        issues.push({
          scheme,
          foreground_token: fgName,
          background_token: bgName,
          ratio: 0,
          minimum,
          level: 'warning',
          message: `${schemeLabel} ${bgName} uses a CSS color syntax that cannot be statically audited for WCAG contrast.`,
        })
      }
      continue
    }
    const bgOpaque =
      bgRaw.a < 1
        ? compositeOver(
            bgRaw,
            compositeOver(
              (opaqueName ? resolveColor(tokens, defaults, opaqueName) : null) ??
                shellBase,
              shellBase,
            ),
          )
        : bgRaw
    const fgOpaque = fgRaw.a < 1 ? compositeOver(fgRaw, bgOpaque) : fgRaw
    const ratio = Math.round(contrastRatio(fgOpaque, bgOpaque) * 100) / 100
    if (ratio < minimum) {
      const level: ContrastLevel = 'fail'
      issues.push({
        scheme,
        foreground_token: fgName,
        background_token: bgName,
        ratio,
        minimum,
        level,
        message: `${schemeLabel} ${fgName} on ${bgName} contrast is ${ratio.toFixed(2)}:1 (minimum ${minimum.toFixed(1)}:1).`,
      })
    }
  }
  return issues
}

export function auditThemeContrast(manifest: ThemeManifest): ContrastReport {
  const issues: ContrastIssue[] = []
  if (manifest.schemes === 'both' || manifest.schemes === 'light') {
    issues.push(
      ...auditTokensContrast('light', manifest.variants?.light?.tokens ?? {}),
    )
  }
  if (manifest.schemes === 'both' || manifest.schemes === 'dark') {
    issues.push(
      ...auditTokensContrast('dark', manifest.variants?.dark?.tokens ?? {}),
    )
  }
  return {
    passed: !issues.some((i) => i.level === 'fail'),
    issues,
  }
}
