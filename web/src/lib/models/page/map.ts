import { type DocumentId, tryDocumentId } from '@/lib/models/ids'

/**
 * Pure domain model, DR-0067 tolerant parser, location input parser, and
 * formatting helpers for Map card blocks (`map`, DR-0099).
 */

export interface MapLocationReference {
  $ref: DocumentId
  property: string
}

export interface MapBlockConfig {
  lat: number
  lng: number
  zoom?: number
  label?: string
  height?: number
  ref?: MapLocationReference
}

export interface ParsedLocation {
  lat: number
  lng: number
  zoom?: number
}

export const MIN_MAP_ZOOM = 1
export const MAX_MAP_ZOOM = 19
export const MIN_MAP_HEIGHT = 200
export const MAX_MAP_HEIGHT = 640
export const MAX_MAP_LABEL_LENGTH = 200

export const DEFAULT_MAP_CONFIG: MapBlockConfig = {
  lat: 52.3702,
  lng: 4.8952,
  zoom: 13,
  height: 320,
}

/**
 * Monotonic display scale factors matching `CanvasBlock`'s `10%`–`400%` zoom
 * percentage UX (`FR-MAP-021`) for integer map zoom levels `1..19`, with
 * `DEFAULT_MAP_CONFIG.zoom` (`13`) anchored at `1.0` (`100%`).
 */
export const MAP_ZOOM_SCALES: readonly number[] = [
  0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.25, 1.5,
  2, 2.5, 3, 4,
]

/**
 * Map a continuous or integer MapLibre zoom level (`1..19`) onto a canvas-style
 * scale factor (`0.1..4.0`, where `1` renders as `100%` in `ZoomControl`),
 * linearly interpolating fractional wheel/pinch zoom between adjacent stops
 * (`FR-MAP-021`).
 */
export function mapZoomToScale(zoom: number): number {
  const safeZoom = Number.isFinite(zoom)
    ? Math.min(MAX_MAP_ZOOM, Math.max(MIN_MAP_ZOOM, zoom))
    : (DEFAULT_MAP_CONFIG.zoom ?? 13)
  const offset = safeZoom - MIN_MAP_ZOOM
  const lowerIndex = Math.floor(offset)
  const upperIndex = Math.min(MAP_ZOOM_SCALES.length - 1, Math.ceil(offset))
  const lower = MAP_ZOOM_SCALES[lowerIndex] ?? 1
  const upper = MAP_ZOOM_SCALES[upperIndex] ?? lower
  const fraction = offset - lowerIndex
  return lower + (upper - lower) * fraction
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

function isValidLat(lat: number): boolean {
  return Number.isFinite(lat) && lat >= -90 && lat <= 90
}

function isValidLng(lng: number): boolean {
  return Number.isFinite(lng) && lng >= -180 && lng <= 180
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

/** Clamp a finite number to a valid map viewport pixel height (200..640). */
export function clampMapHeight(height: number): number {
  return Math.min(MAX_MAP_HEIGHT, Math.max(MIN_MAP_HEIGHT, Math.round(height)))
}

/** Trim and bound an optional place label to at most 200 Unicode characters. */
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

const MAX_MAP_REF_PROPERTY_LENGTH = 256

function parseMapLocationReference(
  raw: unknown,
): MapLocationReference | undefined {
  if (!isRecord(raw)) return undefined
  const id = tryDocumentId(raw.$ref)
  if (!id || typeof raw.property !== 'string') return undefined
  const property = raw.property.trim()
  if (
    property === '' ||
    property.length > MAX_MAP_REF_PROPERTY_LENGTH ||
    /\p{Cc}/u.test(property)
  ) {
    return undefined
  }
  return { $ref: id, property }
}

/**
 * DR-0067 tolerant map block config parser (`FR-MAP-003`, `FR-MAP-013`).
 *
 * Requires finite `lat` in `[-90, 90]` and finite `lng` in `[-180, 180]`, or a
 * valid `ref` (`{ $ref: DocumentId, property: string }`, falling back to
 * `DEFAULT_MAP_CONFIG` coordinates when `lat`/`lng` are absent). Clamps
 * optional finite `zoom` to an integer in `1..19`, trims and bounds optional
 * `label` to `<= 200` chars, and clamps optional finite `height` to `200..640`.
 * Never throws or mutates `raw`.
 */
export function parseMapConfig(raw: unknown): MapBlockConfig | undefined {
  if (!isRecord(raw)) return undefined
  const ref = parseMapLocationReference(raw.ref)
  const hasValidCoords =
    typeof raw.lat === 'number' &&
    isValidLat(raw.lat) &&
    typeof raw.lng === 'number' &&
    isValidLng(raw.lng)

  if (!hasValidCoords && !ref) return undefined

  const config: MapBlockConfig = {
    lat: hasValidCoords
      ? normalizeZero(raw.lat as number)
      : DEFAULT_MAP_CONFIG.lat,
    lng: hasValidCoords
      ? normalizeZero(raw.lng as number)
      : DEFAULT_MAP_CONFIG.lng,
  }

  if (typeof raw.zoom === 'number' && Number.isFinite(raw.zoom)) {
    config.zoom = clampMapZoom(raw.zoom)
  }

  const label = normalizeMapLabel(raw.label)
  if (label !== undefined) {
    config.label = label
  }

  if (typeof raw.height === 'number' && Number.isFinite(raw.height)) {
    config.height = clampMapHeight(raw.height)
  }

  if (ref) {
    config.ref = ref
  }

  return config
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
    const lat = Number(signed[1])
    const lng = Number(signed[2])
    return buildLocation(lat, lng)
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
      const lat = Number(hashMatch[2])
      const lng = Number(hashMatch[3])
      return buildLocation(lat, lng, hashZoom)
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
      const lat = Number(atMatch[1])
      const lng = Number(atMatch[2])
      return buildLocation(lat, lng, atZoom ?? queryZoom)
    }

    return null
  }

  return null
}

/**
 * Parse user-entered coordinates or map URLs (`FR-MAP-008`).
 *
 * Supports:
 * - `"lat, lng"` and `"lat lng"` (signed decimal or cardinal `N/S`/`E/W`)
 * - OpenStreetMap URLs (`#map=Z/LAT/LNG` and `?mlat=...&mlon=...`)
 * - Google Maps URLs (`@LAT,LNG,Zz` and `?q=LAT,LNG`)
 * - `geo:LAT,LNG` URIs (with optional altitude and `?z=Z`)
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
 * (e.g. `52.3702° N, 4.8952° E`, `FR-MAP-002`).
 */
export function formatCoordinates(lat: number, lng: number): string {
  const safeLat = isValidLat(lat) ? lat : DEFAULT_MAP_CONFIG.lat
  const safeLng = isValidLng(lng) ? lng : DEFAULT_MAP_CONFIG.lng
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
  const safeLat = isValidLat(lat)
    ? roundCoordinate(lat)
    : DEFAULT_MAP_CONFIG.lat
  const safeLng = isValidLng(lng)
    ? roundCoordinate(lng)
    : DEFAULT_MAP_CONFIG.lng
  return `${safeLat}, ${safeLng}`
}

/**
 * Build an external OpenStreetMap URL with a pin marker and viewport zoom
 * (`FR-MAP-002`).
 */
export function osmExternalUrl(
  lat: number,
  lng: number,
  zoom?: number,
): string {
  const safeLat = isValidLat(lat)
    ? roundCoordinate(lat)
    : DEFAULT_MAP_CONFIG.lat
  const safeLng = isValidLng(lng)
    ? roundCoordinate(lng)
    : DEFAULT_MAP_CONFIG.lng
  const safeZoom =
    typeof zoom === 'number' && Number.isFinite(zoom)
      ? clampMapZoom(zoom)
      : (DEFAULT_MAP_CONFIG.zoom ?? 13)
  return `https://www.openstreetmap.org/?mlat=${safeLat}&mlon=${safeLng}#map=${safeZoom}/${safeLat}/${safeLng}`
}
