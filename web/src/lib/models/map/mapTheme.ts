import { isCanvasInk, MAP_INK_HEX, type MapInk } from './mapTypes'

const MAP_BASEMAP_STYLES = [
  'bright',
  'liberty',
  'positron',
  'dark',
  'fiord',
] as const

const WCAG_CONTRAST_Y_THRESHOLD = 0.17913

const MAP_INK_DARK_HEX: Record<MapInk, `#${string}`> = {
  ink: '#e3e3e8',
  grey: '#adb5bd',
  red: '#ff8787',
  pink: '#f783ac',
  purple: '#da77f2',
  violet: '#9775fa',
  indigo: '#748ffc',
  blue: '#4dabf7',
  cyan: '#3bc9db',
  teal: '#38d9a9',
  green: '#69db7c',
  lime: '#a9e34b',
  yellow: '#ffd43b',
  orange: '#ffa94d',
}

type MapBasemapStyle = (typeof MAP_BASEMAP_STYLES)[number]

export const MAP_STYLE_URLS: Record<MapBasemapStyle, string> = {
  bright: 'https://tiles.openfreemap.org/styles/bright',
  liberty: 'https://tiles.openfreemap.org/styles/liberty',
  positron: 'https://tiles.openfreemap.org/styles/positron',
  dark: 'https://tiles.openfreemap.org/styles/dark',
  fiord: 'https://tiles.openfreemap.org/styles/fiord',
}

export interface MapThemePalette {
  bg: string | null
  water: string | null
  park: string | null
  building: string | null
  road: string | null
  label: string | null
}

export interface ResolvedMapTheme {
  styleName: MapBasemapStyle
  styleUrl: string
  palette: MapThemePalette
}

export interface MapLibreStyleLayerLike {
  id: string
  type: string
  'source-layer'?: string
  layout?: Record<string, unknown>
  paint?: Record<string, unknown>
}

type MapThemePaintProperty =
  | 'background-color'
  | 'fill-color'
  | 'fill-outline-color'
  | 'fill-opacity'
  | 'line-color'
  | 'text-color'
  | 'text-halo-color'

export interface MapLibreStyleTarget {
  getStyle?: () =>
    | { layers?: ReadonlyArray<{ id: string; type: string }> }
    | undefined
  getPaintProperty?: (layerId: string, name: MapThemePaintProperty) => unknown
  setPaintProperty?: (
    layerId: string,
    name: MapThemePaintProperty,
    value: string & never,
  ) => unknown
}

export type OriginalLayerPaints = Map<string, Record<string, unknown>>

const PARK_LAYER_RE =
  /park|grass|wood|forest|green|meadow|garden|cemetery|recreation|nature/i
const NON_ROAD_LINE_RE =
  /casing|rail|ferry|path|footway|cycle|track|runway|taxiway|aerialway|steps/i
const SHIELD_LABEL_RE = /shield|highway_num|ref/i

const EMPTY_MAP_PALETTE: MapThemePalette = {
  bg: null,
  water: null,
  park: null,
  building: null,
  road: null,
  label: null,
}

const DEFAULT_LIGHT_MAP_PALETTE: MapThemePalette = {
  bg: '#f3f2ed',
  water: '#a4cce6',
  park: '#c4dec5',
  building: '#c0beb4',
  road: '#78756d',
  label: '#2e2c27',
}

const DEFAULT_DARK_MAP_PALETTE: MapThemePalette = {
  bg: '#1b1b1a',
  water: '#1e354f',
  park: '#1f3526',
  building: '#3c3c37',
  road: '#75756d',
  label: '#ecece8',
}

const MAPLIBRE_HEX_RE =
  /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const MAPLIBRE_FUNC_RE =
  /^(?:rgba?|hsla?|oklch|oklab)\([^()]*\)$|^color\(\s*display-p3\b[^()]*\)$/i
const CSS_NAMED_COLOR_RE = /^[a-z]+$/i
const CSS_SPECIAL_COLOR_KEYWORDS = new Set([
  'currentcolor',
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
])

function isMapLibreNativeColor(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '') return false
  if (MAPLIBRE_HEX_RE.test(trimmed) || MAPLIBRE_FUNC_RE.test(trimmed)) {
    return true
  }
  if (CSS_NAMED_COLOR_RE.test(trimmed)) {
    return !CSS_SPECIAL_COLOR_KEYWORDS.has(trimmed.toLowerCase())
  }
  return false
}

function splitLightDark(value: string): [string, string] | null {
  const trimmed = value.trim()
  if (!/^light-dark\(/i.test(trimmed) || !trimmed.endsWith(')')) return null
  const inner = trimmed.slice(trimmed.indexOf('(') + 1, -1)
  let depth = 0
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === ',' && depth === 0) {
      return [inner.slice(0, i).trim(), inner.slice(i + 1).trim()]
    }
  }
  return null
}

function normalizeMapColor(
  raw: string | null,
  element: Element | null,
  darkTheme: boolean,
  depth = 0,
): string | null {
  if (!raw || depth > 4) return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (isMapLibreNativeColor(trimmed)) return trimmed

  if (element?.ownerDocument && typeof getComputedStyle === 'function') {
    const probe = element.ownerDocument.createElement('span')
    probe.setAttribute('aria-hidden', 'true')
    probe.style.display = 'none'
    probe.style.colorScheme = darkTheme ? 'dark' : 'light'
    probe.style.color = trimmed
    if (probe.style.color !== '') {
      element.appendChild(probe)
      try {
        const computed = getComputedStyle(probe).color.trim()
        if (isMapLibreNativeColor(computed)) return computed
      } finally {
        probe.remove()
      }
    }
  }

  const lightDark = splitLightDark(trimmed)
  if (lightDark) {
    return normalizeMapColor(
      darkTheme ? lightDark[1] : lightDark[0],
      element,
      darkTheme,
      depth + 1,
    )
  }

  return null
}

function linearizeSrgbUnit(unit: number): number {
  const s = Math.max(0, Math.min(1, unit))
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function relativeLuminanceFromLinear(r: number, g: number, b: number): number {
  return (
    0.2126 * Math.max(0, Math.min(1, r)) +
    0.7152 * Math.max(0, Math.min(1, g)) +
    0.0722 * Math.max(0, Math.min(1, b))
  )
}

function parseRgbChannel(token: string): number | null {
  if (token.endsWith('%')) {
    const pct = Number(token.slice(0, -1))
    if (!Number.isFinite(pct)) return null
    return Math.max(0, Math.min(1, pct / 100))
  }
  const num = Number(token)
  if (!Number.isFinite(num)) return null
  return Math.max(0, Math.min(1, num / 255))
}

function parseUnitChannel(token: string, scale = 1): number | null {
  if (token.endsWith('%')) {
    const pct = Number(token.slice(0, -1))
    if (!Number.isFinite(pct)) return null
    return (pct / 100) * scale
  }
  const num = Number(token)
  if (!Number.isFinite(num)) return null
  return num
}

function parseAngleDegrees(token: string): number | null {
  const lower = token.toLowerCase()
  if (lower.endsWith('deg')) {
    const n = Number(lower.slice(0, -3))
    return Number.isFinite(n) ? n : null
  }
  if (lower.endsWith('rad')) {
    const n = Number(lower.slice(0, -3))
    return Number.isFinite(n) ? (n * 180) / Math.PI : null
  }
  if (lower.endsWith('grad')) {
    const n = Number(lower.slice(0, -4))
    return Number.isFinite(n) ? n * 0.9 : null
  }
  if (lower.endsWith('turn')) {
    const n = Number(lower.slice(0, -4))
    return Number.isFinite(n) ? n * 360 : null
  }
  const n = Number(lower)
  return Number.isFinite(n) ? n : null
}

function hslToSrgbUnits(
  hueDeg: number,
  satUnit: number,
  lightUnit: number,
): [number, number, number] {
  const h = ((hueDeg % 360) + 360) % 360
  const s = Math.max(0, Math.min(1, satUnit))
  const l = Math.max(0, Math.min(1, lightUnit))
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = l - c / 2
  let r = 0
  let g = 0
  let b = 0
  if (h < 60) {
    r = c
    g = x
  } else if (h < 120) {
    r = x
    g = c
  } else if (h < 180) {
    g = c
    b = x
  } else if (h < 240) {
    g = x
    b = c
  } else if (h < 300) {
    r = x
    b = c
  } else {
    r = c
    b = x
  }
  return [r + m, g + m, b + m]
}

function oklabToLinearLuminance(L: number, a: number, b: number): number {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.291485548 * b
  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_
  const rLin = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  return relativeLuminanceFromLinear(rLin, gLin, bLin)
}

function parseColorLuminance(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed.startsWith('#')) {
    if (!MAPLIBRE_HEX_RE.test(trimmed)) return null
    const hex = trimmed.slice(1)
    let r = 0
    let g = 0
    let b = 0
    if (hex.length === 3 || hex.length === 4) {
      r = Number.parseInt((hex[0] ?? '') + (hex[0] ?? ''), 16)
      g = Number.parseInt((hex[1] ?? '') + (hex[1] ?? ''), 16)
      b = Number.parseInt((hex[2] ?? '') + (hex[2] ?? ''), 16)
    } else {
      r = Number.parseInt(hex.slice(0, 2), 16)
      g = Number.parseInt(hex.slice(2, 4), 16)
      b = Number.parseInt(hex.slice(4, 6), 16)
    }
    return relativeLuminanceFromLinear(
      linearizeSrgbUnit(r / 255),
      linearizeSrgbUnit(g / 255),
      linearizeSrgbUnit(b / 255),
    )
  }

  const rgbMatch =
    /^rgba?\(\s*([+-]?(?:\d+\.?\d*|\.\d+)%?)(?:\s*,\s*|\s+)([+-]?(?:\d+\.?\d*|\.\d+)%?)(?:\s*,\s*|\s+)([+-]?(?:\d+\.?\d*|\.\d+)%?)(?:\s*[,/]\s*[^)]+)?\s*\)$/i.exec(
      trimmed,
    )
  if (rgbMatch) {
    const r = parseRgbChannel(rgbMatch[1] ?? '')
    const g = parseRgbChannel(rgbMatch[2] ?? '')
    const b = parseRgbChannel(rgbMatch[3] ?? '')
    if (r !== null && g !== null && b !== null) {
      return relativeLuminanceFromLinear(
        linearizeSrgbUnit(r),
        linearizeSrgbUnit(g),
        linearizeSrgbUnit(b),
      )
    }
    return null
  }

  const srgbMatch =
    /^color\(\s*srgb\s+([+-]?(?:\d+\.?\d*|\.\d+)%?)\s+([+-]?(?:\d+\.?\d*|\.\d+)%?)\s+([+-]?(?:\d+\.?\d*|\.\d+)%?)(?:\s*\/\s*[^)]+)?\s*\)$/i.exec(
      trimmed,
    )
  if (srgbMatch) {
    const r = parseUnitChannel(srgbMatch[1] ?? '')
    const g = parseUnitChannel(srgbMatch[2] ?? '')
    const b = parseUnitChannel(srgbMatch[3] ?? '')
    if (r !== null && g !== null && b !== null) {
      return relativeLuminanceFromLinear(
        linearizeSrgbUnit(r),
        linearizeSrgbUnit(g),
        linearizeSrgbUnit(b),
      )
    }
    return null
  }

  const hslMatch =
    /^hsla?\(\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:deg|rad|grad|turn)?)(?:\s*,\s*|\s+)([+-]?(?:\d+\.?\d*|\.\d+)%?)(?:\s*,\s*|\s+)([+-]?(?:\d+\.?\d*|\.\d+)%?)(?:\s*[,/]\s*[^)]+)?\s*\)$/i.exec(
      trimmed,
    )
  if (hslMatch) {
    const h = parseAngleDegrees(hslMatch[1] ?? '')
    const s = parseUnitChannel(hslMatch[2] ?? '', 1)
    const l = parseUnitChannel(hslMatch[3] ?? '', 1)
    if (h !== null && s !== null && l !== null) {
      const sUnit = (hslMatch[2] ?? '').endsWith('%') ? s : s / 100
      const lUnit = (hslMatch[3] ?? '').endsWith('%') ? l : l / 100
      const [r, g, b] = hslToSrgbUnits(h, sUnit, lUnit)
      return relativeLuminanceFromLinear(
        linearizeSrgbUnit(r),
        linearizeSrgbUnit(g),
        linearizeSrgbUnit(b),
      )
    }
    return null
  }

  const oklabMatch =
    /^oklab\(\s*([+-]?(?:\d+\.?\d*|\.\d+)%?)\s+([+-]?(?:\d+\.?\d*|\.\d+)%?)\s+([+-]?(?:\d+\.?\d*|\.\d+)%?)(?:\s*\/\s*[^)]+)?\s*\)$/i.exec(
      trimmed,
    )
  if (oklabMatch) {
    const L = parseUnitChannel(oklabMatch[1] ?? '', 1)
    const a = parseUnitChannel(oklabMatch[2] ?? '', 0.4)
    const b = parseUnitChannel(oklabMatch[3] ?? '', 0.4)
    if (L !== null && a !== null && b !== null) {
      return oklabToLinearLuminance(L, a, b)
    }
    return null
  }

  const oklchMatch =
    /^oklch\(\s*([+-]?(?:\d+\.?\d*|\.\d+)%?)\s+([+-]?(?:\d+\.?\d*|\.\d+)%?)\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:deg|rad|grad|turn)?)(?:\s*\/\s*[^)]+)?\s*\)$/i.exec(
      trimmed,
    )
  if (oklchMatch) {
    const L = parseUnitChannel(oklchMatch[1] ?? '', 1)
    const C = parseUnitChannel(oklchMatch[2] ?? '', 0.4)
    const H = parseAngleDegrees(oklchMatch[3] ?? '')
    if (L !== null && C !== null && H !== null) {
      const rad = (H * Math.PI) / 180
      return oklabToLinearLuminance(L, C * Math.cos(rad), C * Math.sin(rad))
    }
    return null
  }

  return null
}

function probeComputedLuminance(
  raw: string,
  element: Element | null,
  darkTheme: boolean,
  depth = 0,
): number | null {
  if (depth > 4) return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const direct = parseColorLuminance(trimmed)
  if (direct !== null) return direct

  const lightDark = splitLightDark(trimmed)
  if (lightDark) {
    return probeComputedLuminance(
      darkTheme ? lightDark[1] : lightDark[0],
      element,
      darkTheme,
      depth + 1,
    )
  }

  if (element?.ownerDocument && typeof getComputedStyle === 'function') {
    const probe = element.ownerDocument.createElement('span')
    probe.setAttribute('aria-hidden', 'true')
    probe.style.display = 'none'
    probe.style.colorScheme = darkTheme ? 'dark' : 'light'
    probe.style.color = trimmed
    if (probe.style.color !== '') {
      element.appendChild(probe)
      try {
        const computed = getComputedStyle(probe).color.trim()
        const parsed = parseColorLuminance(computed)
        if (parsed !== null) return parsed
      } finally {
        probe.remove()
      }
    }
  }

  return null
}

export function contrastInkForColor(color: string): '#000000' | '#ffffff' {
  const y = parseColorLuminance(color)
  if (y === null) return '#ffffff'
  return y < WCAG_CONTRAST_Y_THRESHOLD ? '#ffffff' : '#000000'
}

export function resolvePinContrastInk(
  color: string,
  element: Element | null,
  darkTheme: boolean,
  computedStyle?: CSSStyleDeclaration | null,
): '#000000' | '#ffffff' {
  if (!isCanvasInk(color)) {
    const y = probeComputedLuminance(color, element, darkTheme)
    return y !== null && y >= WCAG_CONTRAST_Y_THRESHOLD ? '#000000' : '#ffffff'
  }
  const computed =
    computedStyle !== undefined
      ? computedStyle
      : element && typeof getComputedStyle === 'function'
        ? getComputedStyle(element)
        : null
  const raw = computed?.getPropertyValue(`--ink-${color}-stroke`).trim() ?? ''
  if (raw !== '') {
    const y = probeComputedLuminance(raw, element, darkTheme)
    if (y !== null) {
      return y < WCAG_CONTRAST_Y_THRESHOLD ? '#ffffff' : '#000000'
    }
  }
  const fallback = darkTheme ? MAP_INK_DARK_HEX[color] : MAP_INK_HEX[color]
  return contrastInkForColor(fallback)
}

function isMapBasemapStyle(value: string): value is MapBasemapStyle {
  return (MAP_BASEMAP_STYLES as readonly string[]).includes(value)
}

export function resolveMapStyleName(
  styleToken: string | null | undefined,
  darkTheme: boolean,
): MapBasemapStyle {
  const normalized = styleToken?.trim().toLowerCase() ?? ''
  if (isMapBasemapStyle(normalized)) return normalized
  return darkTheme ? 'dark' : 'positron'
}

export function readMapThemeFromElement(
  element: Element | null,
  darkTheme: boolean,
): ResolvedMapTheme {
  const computed =
    element && typeof getComputedStyle === 'function'
      ? getComputedStyle(element)
      : null
  const read = (prop: string): string | null => {
    if (!computed) return null
    const raw = computed.getPropertyValue(prop).trim()
    return raw === '' ? null : raw
  }
  const readColor = (prop: string): string | null =>
    normalizeMapColor(read(prop), element, darkTheme)

  const rawStyle = read('--map-style')
  const hasExplicitStyle =
    rawStyle !== null && isMapBasemapStyle(rawStyle.toLowerCase())
  const styleName = resolveMapStyleName(rawStyle, darkTheme)
  const fallbackPalette = hasExplicitStyle
    ? EMPTY_MAP_PALETTE
    : darkTheme
      ? DEFAULT_DARK_MAP_PALETTE
      : DEFAULT_LIGHT_MAP_PALETTE
  return {
    styleName,
    styleUrl: MAP_STYLE_URLS[styleName],
    palette: {
      bg: readColor('--map-bg') ?? fallbackPalette.bg,
      water: readColor('--map-water') ?? fallbackPalette.water,
      park: readColor('--map-park') ?? fallbackPalette.park,
      building: readColor('--map-building') ?? fallbackPalette.building,
      road: readColor('--map-road') ?? fallbackPalette.road,
      label: readColor('--map-label') ?? fallbackPalette.label,
    },
  }
}

function hasMapPaletteOverrides(palette: MapThemePalette): boolean {
  return (
    palette.bg !== null ||
    palette.water !== null ||
    palette.park !== null ||
    palette.building !== null ||
    palette.road !== null ||
    palette.label !== null
  )
}

function setOrRestorePaint(
  map: MapLibreStyleTarget,
  originals: OriginalLayerPaints,
  layer: MapLibreStyleLayerLike,
  prop: MapThemePaintProperty,
  nextValue: string | number | null,
): void {
  if (typeof map.setPaintProperty !== 'function') return
  const saved = originals.get(layer.id)
  if (nextValue !== null) {
    if (!saved || !Object.hasOwn(saved, prop)) {
      const current =
        typeof map.getPaintProperty === 'function'
          ? map.getPaintProperty(layer.id, prop)
          : layer.paint?.[prop]
      const bucket = saved ?? {}
      bucket[prop] = current
      originals.set(layer.id, bucket)
    }
    try {
      map.setPaintProperty(layer.id, prop, nextValue as never)
    } catch {}
    return
  }

  if (saved && Object.hasOwn(saved, prop)) {
    try {
      map.setPaintProperty(layer.id, prop, saved[prop] as never)
    } catch {}
    delete saved[prop]
    if (Object.keys(saved).length === 0) {
      originals.delete(layer.id)
    }
  }
}

export function applyMapThemeToStyle(
  map: MapLibreStyleTarget,
  palette: MapThemePalette,
  originals: OriginalLayerPaints,
): void {
  if (!hasMapPaletteOverrides(palette) && originals.size === 0) return
  const layers = map.getStyle?.()?.layers
  if (!layers || layers.length === 0) return

  for (const rawLayer of layers) {
    const layer = rawLayer as MapLibreStyleLayerLike
    const sourceLayer = layer['source-layer'] ?? ''

    if (layer.type === 'background') {
      setOrRestorePaint(map, originals, layer, 'background-color', palette.bg)
      continue
    }

    if (sourceLayer === 'water' && layer.type === 'fill') {
      setOrRestorePaint(map, originals, layer, 'fill-color', palette.water)
      continue
    }

    if (sourceLayer === 'waterway' && layer.type === 'line') {
      setOrRestorePaint(map, originals, layer, 'line-color', palette.water)
      continue
    }

    if (
      layer.type === 'fill' &&
      (sourceLayer === 'park' ||
        ((sourceLayer === 'landcover' || sourceLayer === 'landuse') &&
          PARK_LAYER_RE.test(layer.id)))
    ) {
      setOrRestorePaint(map, originals, layer, 'fill-color', palette.park)
      continue
    }

    if (sourceLayer === 'building' && layer.type === 'fill') {
      setOrRestorePaint(map, originals, layer, 'fill-color', palette.building)
      setOrRestorePaint(
        map,
        originals,
        layer,
        'fill-outline-color',
        palette.building !== null ? palette.bg : null,
      )
      setOrRestorePaint(
        map,
        originals,
        layer,
        'fill-opacity',
        palette.building !== null ? 0.92 : null,
      )
      continue
    }

    if (
      sourceLayer === 'transportation' &&
      layer.type === 'line' &&
      !NON_ROAD_LINE_RE.test(layer.id)
    ) {
      setOrRestorePaint(map, originals, layer, 'line-color', palette.road)
      continue
    }

    if (
      layer.type === 'symbol' &&
      layer.layout &&
      'text-field' in layer.layout &&
      !SHIELD_LABEL_RE.test(layer.id)
    ) {
      setOrRestorePaint(map, originals, layer, 'text-color', palette.label)
      const hadHalo =
        (layer.paint && 'text-halo-color' in layer.paint) ||
        originals.get(layer.id)?.['text-halo-color'] !== undefined
      if (hadHalo) {
        setOrRestorePaint(
          map,
          originals,
          layer,
          'text-halo-color',
          palette.label !== null ? palette.bg : null,
        )
      }
    }
  }
}
