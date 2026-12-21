import {
  isCanvasInk,
  MAP_INK_HEX,
  type MapColor,
  type MapInk,
} from './mapTypes'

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

function linearizeSrgbChannel(channel255: number): number {
  const s = channel255 / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function parseRgbChannels(raw: string): [number, number, number] | null {
  const trimmed = raw.trim()
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt((hex[0] ?? '') + (hex[0] ?? ''), 16)
      const g = Number.parseInt((hex[1] ?? '') + (hex[1] ?? ''), 16)
      const b = Number.parseInt((hex[2] ?? '') + (hex[2] ?? ''), 16)
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return [r, g, b]
      }
      return null
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16)
      const g = Number.parseInt(hex.slice(2, 4), 16)
      const b = Number.parseInt(hex.slice(4, 6), 16)
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        return [r, g, b]
      }
      return null
    }
    return null
  }
  const rgbMatch =
    /^rgba?\(\s*([\d.]+)(?:\s*,\s*|\s+)([\d.]+)(?:\s*,\s*|\s+)([\d.]+)/i.exec(
      trimmed,
    )
  if (rgbMatch) {
    const r = Number(rgbMatch[1])
    const g = Number(rgbMatch[2])
    const b = Number(rgbMatch[3])
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r, g, b]
    }
  }
  return null
}

export function contrastInkForColor(color: string): '#000000' | '#ffffff' {
  const rgb = parseRgbChannels(color)
  if (!rgb) return '#ffffff'
  const y =
    0.2126 * linearizeSrgbChannel(rgb[0]) +
    0.7152 * linearizeSrgbChannel(rgb[1]) +
    0.0722 * linearizeSrgbChannel(rgb[2])
  return y < WCAG_CONTRAST_Y_THRESHOLD ? '#ffffff' : '#000000'
}

export function resolvePinContrastInk(
  color: MapColor,
  element: Element | null,
  darkTheme: boolean,
  computedStyle?: CSSStyleDeclaration | null,
): '#000000' | '#ffffff' {
  if (!isCanvasInk(color)) {
    return contrastInkForColor(color)
  }
  const computed =
    computedStyle !== undefined
      ? computedStyle
      : element && typeof getComputedStyle === 'function'
        ? getComputedStyle(element)
        : null
  const raw = computed?.getPropertyValue(`--ink-${color}-stroke`).trim() ?? ''
  if (raw !== '') {
    const lightDark = splitLightDark(raw)
    const candidate = lightDark
      ? darkTheme
        ? lightDark[1]
        : lightDark[0]
      : raw
    if (parseRgbChannels(candidate)) {
      return contrastInkForColor(candidate)
    }
    const normalized = normalizeMapColor(candidate, element, darkTheme)
    if (normalized) {
      return contrastInkForColor(normalized)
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
