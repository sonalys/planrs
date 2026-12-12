import {
  DEFAULT_MAP_ZOOM,
  EMPTY_MAP_VIEW,
  FIT_MAX_MAP_ZOOM,
  MAP_DEFAULT_HEIGHT,
  MAP_MAX_HEIGHT,
  MAP_MIN_HEIGHT,
  MAP_ZOOM_SCALES,
  MAX_MAP_LABEL_LENGTH,
  MAX_MAP_ZOOM,
  MIN_MAP_ZOOM,
  type MapCoordinates,
  type MapPinObject,
  type ParsedLocation,
} from './mapTypes'

/**
 * Coordinate validation, location/URL parsing, formatting, zoom percentage
 * mapping, and content-driven viewport bounds calculation (`FR-MAP-008`,
 * `FR-MAP-021`, `FR-MAP-032`).
 */

const SIGNED_NUMBER = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)'
const UNSIGNED_NUMBER = '(?:\\d+\\.?\\d*|\\.\\d+)'

const STRICT_NUMBER_RE = new RegExp(`^${SIGNED_NUMBER}$`)
const SIGNED_PAIR_RE = new RegExp(
  `^(${SIGNED_NUMBER})\\s*(?:,\\s*|\\s+)(${SIGNED_NUMBER})$`,
)
const CARDINAL_PAIR_RE = new RegExp(
  `^(${UNSIGNED_NUMBER})\\s*°?\\s*([NS])\\s*(?:,\\s*|\\s+)(${UNSIGNED_NUMBER})\\s*°?\\s*([EW])$`,
  'i',
)
const OSM_HASH_RE = new RegExp(
  `(?:^|[#&])map=(${UNSIGNED_NUMBER})\\/(${SIGNED_NUMBER})\\/(${SIGNED_NUMBER})(?:$|[^\\d.])`,
)
const GOOGLE_AT_RE = new RegExp(
  `@(${SIGNED_NUMBER}),(${SIGNED_NUMBER})(?:,(${UNSIGNED_NUMBER})z)?`,
  'i',
)
const GOOGLE_HOST_RE = /^(?:(?:www|maps)\.)?google\.[a-z]{2,}(?:\.[a-z]{2})?$/i

export function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

export function isValidLat(lat: number): boolean {
  return Number.isFinite(lat) && lat >= -90 && lat <= 90
}

export function isValidLng(lng: number): boolean {
  return Number.isFinite(lng) && lng >= -180 && lng <= 180
}

export function clampLat(lat: number): number {
  return Math.min(90, Math.max(-90, lat))
}

export function wrapLng(lng: number): number {
  if (lng >= -180 && lng <= 180) return lng
  const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180
  return wrapped === -180 && lng > 0 ? 180 : wrapped
}

/** Round a coordinate to 6 decimal places (~0.11 m) and clear -0. */
export function roundCoordinate(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000
  return normalizeZero(rounded)
}

/** Clamp a finite number to a valid integer map zoom level (1..19). */
export function clampMapZoom(zoom: number): number {
  return Math.min(MAX_MAP_ZOOM, Math.max(MIN_MAP_ZOOM, Math.round(zoom)))
}

/** Clamp a finite number to a valid map block pixel height (160..1600). */
export function clampMapHeight(height: number): number {
  if (!Number.isFinite(height)) return MAP_DEFAULT_HEIGHT
  return Math.min(MAP_MAX_HEIGHT, Math.max(MAP_MIN_HEIGHT, Math.round(height)))
}

/** Trim and bound an optional pin/link name to at most 200 Unicode characters. */
export function normalizeMapLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/\p{Cc}/gu, ' ').trim()
  if (cleaned === '') return undefined
  const bounded = Array.from(cleaned)
    .slice(0, MAX_MAP_LABEL_LENGTH)
    .join('')
    .trim()
  return bounded === '' ? undefined : bounded
}

/**
 * Map a continuous or integer MapLibre zoom level (`1..19`) onto a canvas-style
 * scale factor (`0.1..4.0`, where `1` renders as `100%` in `ZoomControl`),
 * linearly interpolating fractional wheel/pinch zoom between adjacent stops
 * (`FR-MAP-021`).
 */
export function mapZoomToScale(zoom: number): number {
  const safeZoom = Number.isFinite(zoom)
    ? Math.min(MAX_MAP_ZOOM, Math.max(MIN_MAP_ZOOM, zoom))
    : DEFAULT_MAP_ZOOM
  const offset = safeZoom - MIN_MAP_ZOOM
  const lowerIndex = Math.floor(offset)
  const upperIndex = Math.min(MAP_ZOOM_SCALES.length - 1, Math.ceil(offset))
  const lower = MAP_ZOOM_SCALES[lowerIndex] ?? 1
  const upper = MAP_ZOOM_SCALES[upperIndex] ?? lower
  const fraction = offset - lowerIndex
  return lower + (upper - lower) * fraction
}

function parseStrictNumber(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!STRICT_NUMBER_RE.test(trimmed)) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

function parseZoomString(raw: string | null | undefined): number | undefined {
  const num = parseStrictNumber(raw)
  return num === null ? undefined : clampMapZoom(num)
}

function buildLocation(
  lat: number,
  lng: number,
  zoom?: number,
): ParsedLocation | null {
  if (!isValidLat(lat) || !isValidLng(lng)) return null
  const loc: ParsedLocation = {
    lat: normalizeZero(lat),
    lng: normalizeZero(lng),
  }
  if (zoom !== undefined && Number.isFinite(zoom)) {
    loc.zoom = clampMapZoom(zoom)
  }
  return loc
}

function parseCoordinatePair(text: string): ParsedLocation | null {
  const trimmed = text.trim()
  const signed = SIGNED_PAIR_RE.exec(trimmed)
  if (signed) {
    return buildLocation(Number(signed[1]), Number(signed[2]))
  }

  const cardinal = CARDINAL_PAIR_RE.exec(trimmed)
  if (cardinal) {
    const rawLat = Number(cardinal[1])
    const latDir = cardinal[2]?.toUpperCase()
    const rawLng = Number(cardinal[3])
    const lngDir = cardinal[4]?.toUpperCase()
    const lat = latDir === 'S' ? -rawLat : rawLat
    const lng = lngDir === 'W' ? -rawLng : rawLng
    return buildLocation(lat, lng)
  }

  return null
}

function parseGeoUri(text: string): ParsedLocation | null {
  const rest = text.slice(4)
  const queryIndex = rest.indexOf('?')
  const body = queryIndex === -1 ? rest : rest.slice(0, queryIndex)
  const query = queryIndex === -1 ? '' : rest.slice(queryIndex + 1)

  const coordsPart = body.split(';')[0] ?? ''
  const parts = coordsPart.split(',')
  if (parts.length < 2 || parts.length > 3) return null

  const lat = parseStrictNumber(parts[0])
  const lng = parseStrictNumber(parts[1])
  if (lat === null || lng === null) return null
  if (parts.length === 3 && parseStrictNumber(parts[2]) === null) return null

  let zoom: number | undefined
  if (query !== '') {
    const params = new URLSearchParams(query)
    zoom = parseZoomString(params.get('z') ?? params.get('zoom'))
  }

  return buildLocation(lat, lng, zoom)
}

function isOsmHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'openstreetmap.org' || lower.endsWith('.openstreetmap.org')
}

function isGoogleMapsHostname(hostname: string): boolean {
  return GOOGLE_HOST_RE.test(hostname)
}

function parseMapUrl(url: URL): ParsedLocation | null {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null

  if (isOsmHostname(url.hostname)) {
    const hashMatch = OSM_HASH_RE.exec(url.hash)
    const hashZoom = hashMatch ? parseZoomString(hashMatch[1]) : undefined
    const mlat = parseStrictNumber(url.searchParams.get('mlat'))
    const mlon = parseStrictNumber(url.searchParams.get('mlon'))
    const queryZoom = parseZoomString(
      url.searchParams.get('zoom') ?? url.searchParams.get('z'),
    )

    if (mlat !== null && mlon !== null) {
      return buildLocation(mlat, mlon, hashZoom ?? queryZoom)
    }

    if (hashMatch) {
      return buildLocation(Number(hashMatch[2]), Number(hashMatch[3]), hashZoom)
    }

    return null
  }

  if (isGoogleMapsHostname(url.hostname)) {
    const atMatch = GOOGLE_AT_RE.exec(url.pathname + url.hash)
    const atZoom = atMatch ? parseZoomString(atMatch[3]) : undefined
    const queryZoom = parseZoomString(
      url.searchParams.get('z') ?? url.searchParams.get('zoom'),
    )

    const rawQ =
      url.searchParams.get('q') ??
      url.searchParams.get('query') ??
      url.searchParams.get('ll')
    if (rawQ !== null) {
      const stripped = rawQ.trim().replace(/^loc:/i, '')
      const fromQuery = parseCoordinatePair(stripped)
      if (fromQuery) {
        return buildLocation(fromQuery.lat, fromQuery.lng, queryZoom ?? atZoom)
      }
    }

    if (atMatch) {
      return buildLocation(
        Number(atMatch[1]),
        Number(atMatch[2]),
        atZoom ?? queryZoom,
      )
    }

    return null
  }

  return null
}

/**
 * Parse user-entered coordinates or map URLs (`FR-MAP-008`).
 */
export function parseLocationInput(text: string): ParsedLocation | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '') return null

  if (/^geo:/i.test(trimmed)) {
    return parseGeoUri(trimmed)
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return parseMapUrl(new URL(trimmed))
    } catch {
      return null
    }
  }

  return parseCoordinatePair(trimmed)
}

/**
 * Format coordinates with hemisphere indicators to 4 decimal places
 * (e.g. `52.3702° N, 4.8952° E`).
 */
export function formatCoordinates(lat: number, lng: number): string {
  const safeLat = isValidLat(lat) ? lat : 0
  const safeLng = isValidLng(lng) ? lng : 0
  const roundedLat = Math.round(safeLat * 10_000) / 10_000
  const roundedLng = Math.round(safeLng * 10_000) / 10_000
  const latHemisphere = roundedLat < 0 ? 'S' : 'N'
  const lngHemisphere = roundedLng < 0 ? 'W' : 'E'
  return `${Math.abs(roundedLat).toFixed(4)}° ${latHemisphere}, ${Math.abs(roundedLng).toFixed(4)}° ${lngHemisphere}`
}

/**
 * Format coordinates as a pasteable decimal pair (e.g. `52.3702, 4.8952`).
 */
export function formatDecimalCoordinates(lat: number, lng: number): string {
  const safeLat = isValidLat(lat) ? roundCoordinate(lat) : 0
  const safeLng = isValidLng(lng) ? roundCoordinate(lng) : 0
  return `${safeLat}, ${safeLng}`
}

/** Build an external OpenStreetMap URL with a pin marker and viewport zoom. */
export function osmExternalUrl(
  lat: number,
  lng: number,
  zoom?: number,
): string {
  const safeLat = isValidLat(lat) ? roundCoordinate(lat) : 0
  const safeLng = isValidLng(lng) ? roundCoordinate(lng) : 0
  const safeZoom =
    typeof zoom === 'number' && Number.isFinite(zoom)
      ? clampMapZoom(zoom)
      : DEFAULT_MAP_ZOOM
  return `https://www.openstreetmap.org/?mlat=${safeLat}&mlon=${safeLng}#map=${safeZoom}/${safeLat}/${safeLng}`
}

/** Content-driven viewport target containing all resolved child pins (`FR-MAP-032`). */
export type MapViewportFit =
  | { kind: 'empty'; center: [number, number]; zoom: number }
  | { kind: 'single'; center: [number, number]; zoom: number }
  | {
      kind: 'bounds'
      bounds: [[number, number], [number, number]]
      maxZoom: number
    }

/**
 * FR-MAP-032: compute the camera target that contains every resolved pin.
 * - 0 resolved pins → world overview (`EMPTY_MAP_VIEW`).
 * - 1 resolved pin (or multiple pins at the exact same location) → centered at
 *   `DEFAULT_MAP_ZOOM` (`13` / `100%`).
 * - 2+ spread pins → tight geographic bounding box `[[west, south], [east, north]]`
 *   with `maxZoom: FIT_MAX_MAP_ZOOM` (`15`), choosing the shorter wrap span if
 *   pins straddle the antimeridian.
 */
export function mapBoundsForPins(
  pins: ReadonlyArray<Pick<MapPinObject, 'coordinates'>>,
): MapViewportFit {
  const resolved: MapCoordinates[] = []
  for (const pin of pins) {
    if (
      pin.coordinates &&
      isValidLat(pin.coordinates.lat) &&
      isValidLng(pin.coordinates.lng)
    ) {
      resolved.push(pin.coordinates)
    }
  }
  if (resolved.length === 0) {
    return {
      kind: 'empty',
      center: [EMPTY_MAP_VIEW.lng, EMPTY_MAP_VIEW.lat],
      zoom: EMPTY_MAP_VIEW.zoom,
    }
  }
  let minLat = Infinity
  let maxLat = -Infinity
  let minLng = Infinity
  let maxLng = -Infinity
  for (const point of resolved) {
    if (point.lat < minLat) minLat = point.lat
    if (point.lat > maxLat) maxLat = point.lat
    if (point.lng < minLng) minLng = point.lng
    if (point.lng > maxLng) maxLng = point.lng
  }
  if (
    resolved.length === 1 ||
    (Math.abs(maxLat - minLat) < 1e-6 && Math.abs(maxLng - minLng) < 1e-6)
  ) {
    const first = resolved[0] as MapCoordinates
    return {
      kind: 'single',
      center: [first.lng, first.lat],
      zoom: DEFAULT_MAP_ZOOM,
    }
  }

  // Choose the smaller longitudinal span when points cross ±180°.
  let west = minLng
  let east = maxLng
  const normalSpan = maxLng - minLng
  if (normalSpan > 180) {
    const sortedLngs = resolved
      .map((point) => point.lng)
      .sort((a, b) => a - b)
    let largestGap = -1
    let gapStart = 0
    for (let index = 0; index < sortedLngs.length - 1; index += 1) {
      const gap = (sortedLngs[index + 1] ?? 0) - (sortedLngs[index] ?? 0)
      if (gap > largestGap) {
        largestGap = gap
        gapStart = index
      }
    }
    const wrappedSpan = 360 - largestGap
    if (wrappedSpan < normalSpan && wrappedSpan > 1e-6) {
      west = sortedLngs[gapStart + 1] ?? minLng
      east = (sortedLngs[gapStart] ?? maxLng) + 360
    }
  }

  return {
    kind: 'bounds',
    bounds: [
      [west, minLat],
      [east, maxLat],
    ],
    maxZoom: FIT_MAX_MAP_ZOOM,
  }
}

/** Slight coordinate offset when duplicating a pin with unlinked coordinates. */
export function offsetDuplicateCoordinates(
  coords: MapCoordinates,
): MapCoordinates {
  return {
    lat: roundCoordinate(clampLat(coords.lat + 0.002)),
    lng: roundCoordinate(wrapLng(coords.lng + 0.002)),
  }
}
