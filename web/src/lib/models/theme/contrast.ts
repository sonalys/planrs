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
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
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
  if (s.toLowerCase() === 'transparent') {
    return { r: 0, g: 0, b: 0, a: 0 }
  }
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
  const opaque =
    parsed.a < 1 ? compositeOver(parsed, { r: 1, g: 1, b: 1, a: 1 }) : parsed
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

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearToSrgb(c: number): number {
  const clamped = Math.max(0, Math.min(1, c))
  return clamped <= 0.0031308
    ? clamped * 12.92
    : 1.055 * clamped ** (1 / 2.4) - 0.055
}

function rgbaToOklab(c: Rgba): [number, number, number] {
  const r = srgbToLinear(c.r)
  const g = srgbToLinear(c.g)
  const b = srgbToLinear(c.b)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

function oklabToRgba(L: number, a: number, b: number, alpha: number): Rgba {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.291485548 * b
  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_
  return {
    r: linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    a: Math.max(0, Math.min(1, alpha)),
  }
}

function rgbaToHex(c: Rgba): string {
  const byte = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v * 255)))
      .toString(16)
      .padStart(2, '0')
  return `#${byte(c.r)}${byte(c.g)}${byte(c.b)}`
}

function splitTopLevelCommas(input: string): string[] | null {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth -= 1
      if (depth < 0) return null
    } else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i).trim())
      start = i + 1
    }
  }
  if (depth !== 0) return null
  parts.push(input.slice(start).trim())
  return parts
}

function parseMixComponent(arg: string): [string, number | null] | null {
  const trimmed = arg.trim()
  if (!trimmed) return null
  let depth = 0
  let lastWs = -1
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth < 0) return null
    } else if (/\s/.test(ch) && depth === 0) {
      lastWs = i
    }
  }
  if (lastWs !== -1) {
    const tail = trimmed.slice(lastWs).trim()
    if (tail.endsWith('%')) {
      const pct = Number(tail.slice(0, -1))
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        return [trimmed.slice(0, lastWs).trim(), pct]
      }
    }
  }
  const firstWs = trimmed.search(/\s/)
  if (firstWs !== -1) {
    const head = trimmed.slice(0, firstWs).trim()
    if (head.endsWith('%')) {
      const pct = Number(head.slice(0, -1))
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        return [trimmed.slice(firstWs).trim(), pct]
      }
    }
  }
  return [trimmed, null]
}

function parseAlphaToken(alphaRaw: string | undefined): number | null {
  if (alphaRaw === undefined) return 1
  if (alphaRaw.endsWith('%')) {
    const v = Number(alphaRaw.slice(0, -1))
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v / 100)) : null
  }
  const v = Number(alphaRaw)
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null
}

function parseAngleDegrees(token: string): number | null {
  const lower = token.toLowerCase()
  if (lower.endsWith('deg')) {
    const v = Number(lower.slice(0, -3))
    return Number.isFinite(v) ? v : null
  }
  if (lower.endsWith('rad')) {
    const v = Number(lower.slice(0, -3))
    return Number.isFinite(v) ? (v * 180) / Math.PI : null
  }
  if (lower.endsWith('grad')) {
    const v = Number(lower.slice(0, -4))
    return Number.isFinite(v) ? v * 0.9 : null
  }
  if (lower.endsWith('turn')) {
    const v = Number(lower.slice(0, -4))
    return Number.isFinite(v) ? v * 360 : null
  }
  const v = Number(lower)
  return Number.isFinite(v) ? v : null
}

function parseExtendedRgba(raw: string): Rgba | null {
  const base = parseRgba(raw)
  if (base) return base
  const s = raw.trim()

  const hslMatch = /^hsla?\(([^)]+)\)$/i.exec(s)
  if (hslMatch) {
    const inner = hslMatch[1].trim()
    const [hslPart, slashAlpha] = inner.split('/')
    const parts = hslPart.includes(',')
      ? hslPart.split(',').map((p) => p.trim())
      : hslPart.trim().split(/\s+/)
    if (parts.length < 3 || parts.length > 4) return null
    const hDeg = parseAngleDegrees(parts[0])
    const sPct = parts[1].endsWith('%') ? Number(parts[1].slice(0, -1)) : NaN
    const lPct = parts[2].endsWith('%') ? Number(parts[2].slice(0, -1)) : NaN
    const a = parseAlphaToken(slashAlpha?.trim() ?? parts[3])
    if (
      hDeg === null ||
      !Number.isFinite(sPct) ||
      !Number.isFinite(lPct) ||
      a === null
    ) {
      return null
    }
    const hue = ((hDeg % 360) + 360) % 360
    const sat = Math.min(1, Math.max(0, sPct / 100))
    const lig = Math.min(1, Math.max(0, lPct / 100))
    const c = (1 - Math.abs(2 * lig - 1)) * sat
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1))
    const m = lig - c / 2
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
    return {
      r: Math.min(1, Math.max(0, r + m)),
      g: Math.min(1, Math.max(0, g + m)),
      b: Math.min(1, Math.max(0, b + m)),
      a,
    }
  }

  const oklabMatch = /^oklab\(([^)]+)\)$/i.exec(s)
  if (oklabMatch) {
    const [labPart, slashAlpha] = oklabMatch[1].trim().split('/')
    const parts = labPart.trim().split(/\s+/)
    if (parts.length !== 3) return null
    const l = parts[0].endsWith('%')
      ? Number(parts[0].slice(0, -1)) / 100
      : Number(parts[0])
    const aCh = parts[1].endsWith('%')
      ? (Number(parts[1].slice(0, -1)) / 100) * 0.4
      : Number(parts[1])
    const bCh = parts[2].endsWith('%')
      ? (Number(parts[2].slice(0, -1)) / 100) * 0.4
      : Number(parts[2])
    const alpha = parseAlphaToken(slashAlpha?.trim())
    if (
      !Number.isFinite(l) ||
      !Number.isFinite(aCh) ||
      !Number.isFinite(bCh) ||
      alpha === null
    ) {
      return null
    }
    return oklabToRgba(Math.min(1, Math.max(0, l)), aCh, bCh, alpha)
  }

  const oklchMatch = /^oklch\(([^)]+)\)$/i.exec(s)
  if (oklchMatch) {
    const [lchPart, slashAlpha] = oklchMatch[1].trim().split('/')
    const parts = lchPart.trim().split(/\s+/)
    if (parts.length !== 3) return null
    const l = parts[0].endsWith('%')
      ? Number(parts[0].slice(0, -1)) / 100
      : Number(parts[0])
    const c = parts[1].endsWith('%')
      ? (Number(parts[1].slice(0, -1)) / 100) * 0.4
      : Number(parts[1])
    const hDeg = parseAngleDegrees(parts[2])
    const alpha = parseAlphaToken(slashAlpha?.trim())
    if (
      !Number.isFinite(l) ||
      !Number.isFinite(c) ||
      hDeg === null ||
      alpha === null
    ) {
      return null
    }
    const rad = (hDeg * Math.PI) / 180
    return oklabToRgba(
      Math.min(1, Math.max(0, l)),
      c * Math.cos(rad),
      c * Math.sin(rad),
      alpha,
    )
  }

  return null
}

function resolveColorValue(
  raw: string,
  tokens: Record<string, string>,
  defaults: Record<string, string>,
  depth = 0,
  scheme: ThemeScheme | null = null,
  allowExtended = false,
): Rgba | null {
  if (depth > 8) return null
  const s = raw.trim()
  if (!s) return null
  if (s.startsWith('var(') && s.endsWith(')')) {
    const parts = splitTopLevelCommas(s.slice(4, -1))
    if (!parts || parts.length === 0) return null
    const target = parts[0]?.trim()
    if (target) {
      const resolved = resolveColor(
        tokens,
        defaults,
        target,
        depth + 1,
        scheme,
        allowExtended,
      )
      if (resolved) return resolved
    }
    if (parts.length > 1) {
      return resolveColorValue(
        parts[1],
        tokens,
        defaults,
        depth + 1,
        scheme,
        allowExtended,
      )
    }
    return null
  }
  if (
    allowExtended &&
    scheme &&
    s.toLowerCase().startsWith('light-dark(') &&
    s.endsWith(')')
  ) {
    const parts = splitTopLevelCommas(s.slice(11, -1))
    if (!parts || parts.length !== 2) return null
    return resolveColorValue(
      scheme === 'dark' ? parts[1] : parts[0],
      tokens,
      defaults,
      depth + 1,
      scheme,
      allowExtended,
    )
  }
  if (s.toLowerCase().startsWith('color-mix(') && s.endsWith(')')) {
    const parts = splitTopLevelCommas(s.slice(10, -1))
    if (!parts || parts.length !== 3) return null
    const space = parts[0].trim().toLowerCase().split(/\s+/)
    if (space.length < 2 || space[0] !== 'in') return null
    const comp1 = parseMixComponent(parts[1])
    const comp2 = parseMixComponent(parts[2])
    if (!comp1 || !comp2) return null
    const first = resolveColorValue(
      comp1[0],
      tokens,
      defaults,
      depth + 1,
      scheme,
      allowExtended,
    )
    const second = resolveColorValue(
      comp2[0],
      tokens,
      defaults,
      depth + 1,
      scheme,
      allowExtended,
    )
    if (!first || !second) return null
    const p1 = comp1[1] ?? (comp2[1] !== null ? 100 - comp2[1] : 50)
    const p2 = comp2[1] ?? (comp1[1] !== null ? 100 - comp1[1] : 50)
    const sum = p1 + p2
    if (sum <= 0) return null
    const alphaMult = sum < 100 ? sum / 100 : 1
    const w1 = p1 / sum
    const w2 = p2 / sum
    if (space[1] === 'srgb' && space.length === 2) {
      const a = first.a * w1 + second.a * w2
      if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 }
      return {
        r: Math.min(
          1,
          Math.max(0, (first.r * first.a * w1 + second.r * second.a * w2) / a),
        ),
        g: Math.min(
          1,
          Math.max(0, (first.g * first.a * w1 + second.g * second.a * w2) / a),
        ),
        b: Math.min(
          1,
          Math.max(0, (first.b * first.a * w1 + second.b * second.a * w2) / a),
        ),
        a: Math.min(1, Math.max(0, a * alphaMult)),
      }
    }
    if (space[1] === 'oklab' && space.length === 2) {
      const [L1, a1, b1] = rgbaToOklab(first)
      const [L2, a2, b2] = rgbaToOklab(second)
      return oklabToRgba(
        L1 * w1 + L2 * w2,
        a1 * w1 + a2 * w2,
        b1 * w1 + b2 * w2,
        (first.a * w1 + second.a * w2) * alphaMult,
      )
    }
    if (allowExtended && space[1] === 'oklch') {
      const [L1, a1, b1] = rgbaToOklab(first)
      const [L2, a2, b2] = rgbaToOklab(second)
      const c1 = Math.hypot(a1, b1)
      const c2 = Math.hypot(a2, b2)
      const h1 = (Math.atan2(b1, a1) * 180) / Math.PI
      const h2 = (Math.atan2(b2, a2) * 180) / Math.PI
      const L = L1 * w1 + L2 * w2
      const C = c1 * w1 + c2 * w2
      let h = h1
      if (c1 < 1e-6) {
        h = h2
      } else if (c2 >= 1e-6) {
        let diff = h2 - h1
        if (diff > 180) diff -= 360
        else if (diff < -180) diff += 360
        h = h1 + diff * w2
      }
      const rad = (h * Math.PI) / 180
      return oklabToRgba(
        L,
        C * Math.cos(rad),
        C * Math.sin(rad),
        (first.a * w1 + second.a * w2) * alphaMult,
      )
    }
    return null
  }
  return allowExtended ? parseExtendedRgba(s) : parseRgba(s)
}

function resolveColor(
  tokens: Record<string, string>,
  defaults: Record<string, string>,
  name: string,
  depth = 0,
  scheme: ThemeScheme | null = null,
  allowExtended = false,
): Rgba | null {
  if (depth > 8) return null
  const raw = (tokens[name] ?? defaults[name])?.trim()
  if (!raw) return null
  return resolveColorValue(raw, tokens, defaults, depth, scheme, allowExtended)
}

export function resolveThemeColor(
  tokens: Record<string, string>,
  scheme: ThemeScheme,
  name: string,
): Rgba | null {
  const defaults =
    scheme === 'light' ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE
  return resolveColor(tokens, defaults, name, 0)
}

export function resolveOpaqueThemeColorHex(
  tokens: Record<string, string>,
  scheme: ThemeScheme,
  preferredKeys: readonly string[],
  backdropKeys: readonly string[],
  fallbackHex: string,
): string {
  const defaults =
    scheme === 'light' ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE
  let candidate: Rgba | null = null
  for (const key of preferredKeys) {
    if (!(key in tokens)) continue
    const resolved = resolveColor(tokens, defaults, key, 0, scheme, true)
    if (resolved) {
      candidate = resolved
      break
    }
  }
  if (!candidate) return fallbackHex
  if (candidate.a >= 0.999) return rgbaToHex(candidate)

  const fallbackRgba: Rgba =
    parseRgba(fallbackHex) ??
    (scheme === 'dark'
      ? { r: 37 / 255, g: 37 / 255, b: 37 / 255, a: 1 }
      : { r: 1, g: 1, b: 1, a: 1 })
  let backdrop: Rgba = fallbackRgba
  for (const key of backdropKeys) {
    const resolved = resolveColor(tokens, defaults, key, 0, scheme, true)
    if (resolved) {
      backdrop =
        resolved.a >= 0.999 ? resolved : compositeOver(resolved, fallbackRgba)
      break
    }
  }
  return rgbaToHex(compositeOver(candidate, backdrop))
}

export function resolveStaticColorMixTokens(
  tokens: Record<string, string>,
  scheme: ThemeScheme,
): Record<string, string> {
  const defaults =
    scheme === 'light' ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE
  const out: Record<string, string> = { ...tokens }
  for (const [key, value] of Object.entries(tokens)) {
    if (!value.trim().toLowerCase().startsWith('color-mix(')) continue
    const resolved = resolveColorValue(value, tokens, defaults)
    if (resolved && resolved.a >= 0.999) {
      out[key] = rgbaToHex(resolved)
    }
  }
  return out
}

function auditTokensContrast(
  scheme: ThemeScheme,
  tokens: Record<string, string>,
): ContrastIssue[] {
  const defaults =
    scheme === 'light' ? DEFAULT_LIGHT_PALETTE : DEFAULT_DARK_PALETTE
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
      bgName in tokens
        ? resolveColor(tokens, defaults, bgName)
        : (resolveColor(tokens, defaults, bgName) ??
          (opaqueName ? resolveColor(tokens, defaults, opaqueName) : null) ??
          (bgName === '--main-bg' ||
          bgName === '--popover-bg' ||
          bgName === '--dialog-bg'
            ? resolveColor(tokens, defaults, '--page')
            : bgName === '--sidebar-bg'
              ? resolveColor(tokens, defaults, '--sidebar')
              : bgName === '--card-bg'
                ? resolveColor(tokens, defaults, '--surface')
                : null))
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
              (opaqueName
                ? resolveColor(tokens, defaults, opaqueName)
                : null) ?? shellBase,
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
