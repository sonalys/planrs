import type { StyleSpecification } from 'maplibre-gl'
import type { MapCoordinates } from './mapTypes'

/**
 * Pure domain types, tolerant normalizers, keyless style specifications, and
 * globe occlusion geometry for map display configuration (DR-0107,
 * FR-COLLAB-091, FR-MAP-041–FR-MAP-046).
 */

const MAP_BASEMAPS = [
  'standard',
  'minimal',
  'detailed',
  'satellite',
  'topo',
] as const
export type MapBasemap = (typeof MAP_BASEMAPS)[number]

const MAP_THEME_MODES = ['auto', 'light', 'dark'] as const
export type MapThemeMode = (typeof MAP_THEME_MODES)[number]

const MAP_PROJECTIONS = ['mercator', 'globe'] as const
export type MapProjection = (typeof MAP_PROJECTIONS)[number]

const MAP_SCALE_UNITS = ['none', 'metric', 'imperial'] as const
export type MapScaleUnit = (typeof MAP_SCALE_UNITS)[number]

/**
 * Routed CRDT field names stored in `map:fields` for a `map` block, matching
 * `MAP_DISPLAY_FIELDS` in `crates/planrs-crdt/src/blocks.rs` (FR-COLLAB-091).
 */
export const MAP_DISPLAY_FIELDS = [
  'basemap',
  'mapTheme',
  'projection',
  'labels',
  'buildings3d',
  'terrain',
  'tilt3d',
  'pinLabels',
  'scale',
] as const

export interface MapDisplayConfig {
  basemap: MapBasemap
  mapTheme: MapThemeMode
  projection: MapProjection
  labels: boolean
  buildings3d: boolean
  terrain: boolean
  tilt3d: boolean
  pinLabels: boolean
  scale: MapScaleUnit
}

export type MapDisplayFields = Partial<MapDisplayConfig>

export const DEFAULT_MAP_DISPLAY: Readonly<MapDisplayConfig> = {
  basemap: 'standard',
  mapTheme: 'auto',
  projection: 'mercator',
  labels: true,
  buildings3d: false,
  terrain: false,
  tilt3d: false,
  pinLabels: true,
  scale: 'none',
}

export const MAP_BASEMAP_OPTIONS: ReadonlyArray<{
  value: MapBasemap
  label: string
  description: string
}> = [
  { value: 'standard', label: 'Standard', description: 'Balanced street map' },
  { value: 'minimal', label: 'Minimal', description: 'Clean low-noise canvas' },
  { value: 'detailed', label: 'Detailed', description: 'Rich roads and landmarks' },
  { value: 'satellite', label: 'Satellite', description: 'Aerial imagery' },
  { value: 'topo', label: 'Topo', description: 'Contours and elevation' },
]

export const OPENFREEMAP_STYLES = {
  bright: 'https://tiles.openfreemap.org/styles/bright',
  fiord: 'https://tiles.openfreemap.org/styles/fiord',
  positron: 'https://tiles.openfreemap.org/styles/positron',
  dark: 'https://tiles.openfreemap.org/styles/dark',
  liberty: 'https://tiles.openfreemap.org/styles/liberty',
} as const

const ESRI_IMAGERY_TILE_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
const ESRI_LABELS_TILE_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'
const OPENTOPOMAP_TILE_URL =
  'https://tile.opentopomap.org/{z}/{x}/{y}.png'
export const TERRARIUM_DEM_TILE_URL =
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'

export const SATELLITE_LABELS_LAYER_ID = 'planrs-satellite-labels'
export const TERRARIUM_DEM_SOURCE_ID = 'planrs-terrain-dem'
export const TERRARIUM_HILLSHADE_LAYER_ID = 'planrs-terrain-hillshade'
export const BUILDINGS_3D_LAYER_ID = 'planrs-3d-buildings'

export const ESRI_ATTRIBUTION =
  'Powered by <a href="https://www.esri.com/" target="_blank" rel="noopener noreferrer">Esri</a> — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community'
export const OPENTOPOMAP_ATTRIBUTION =
  'Map data: © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors, SRTM | Map style: © <a href="https://opentopomap.org" target="_blank" rel="noopener noreferrer">OpenTopoMap</a> (CC-BY-SA)'
export const TERRARIUM_ATTRIBUTION =
  'Terrain data: <a href="https://registry.opendata.aws/terrain-tiles/" target="_blank" rel="noopener noreferrer">Mapzen / AWS Open Data</a>'

const BASEMAP_SET = new Set<string>(MAP_BASEMAPS)
const THEME_SET = new Set<string>(MAP_THEME_MODES)
const PROJECTION_SET = new Set<string>(MAP_PROJECTIONS)
const SCALE_SET = new Set<string>(MAP_SCALE_UNITS)

function isMapBasemap(value: unknown): value is MapBasemap {
  return typeof value === 'string' && BASEMAP_SET.has(value)
}

function isMapThemeMode(value: unknown): value is MapThemeMode {
  return typeof value === 'string' && THEME_SET.has(value)
}

function isMapProjection(value: unknown): value is MapProjection {
  return typeof value === 'string' && PROJECTION_SET.has(value)
}

function isMapScaleUnit(value: unknown): value is MapScaleUnit {
  return typeof value === 'string' && SCALE_SET.has(value)
}

/** Whether `basemap` is a raster tile layer without vector building polygons. */
export function isRasterBasemap(basemap: MapBasemap): boolean {
  return basemap === 'satellite' || basemap === 'topo'
}

/** Whether `basemap` has distinct light and dark vector styles. */
export function supportsMapThemeOverride(basemap: MapBasemap): boolean {
  return !isRasterBasemap(basemap)
}

/**
 * FR-MAP-046 (DR-0067): extract only valid map display fields from an untrusted
 * record, omitting unknown or wrong-typed entries without throwing.
 */
export function readMapDisplayFields(
  raw: object | null | undefined,
): MapDisplayFields {
  if (!raw || typeof raw !== 'object') return {}
  const record = raw as Record<string, unknown>
  const fields: MapDisplayFields = {}
  if (isMapBasemap(record.basemap)) fields.basemap = record.basemap
  if (isMapThemeMode(record.mapTheme)) fields.mapTheme = record.mapTheme
  if (isMapProjection(record.projection)) fields.projection = record.projection
  if (typeof record.labels === 'boolean') fields.labels = record.labels
  if (typeof record.buildings3d === 'boolean')
    fields.buildings3d = record.buildings3d
  if (typeof record.terrain === 'boolean') fields.terrain = record.terrain
  if (typeof record.tilt3d === 'boolean') fields.tilt3d = record.tilt3d
  if (typeof record.pinLabels === 'boolean') fields.pinLabels = record.pinLabels
  if (isMapScaleUnit(record.scale)) fields.scale = record.scale
  return fields
}

/**
 * FR-MAP-046: normalize stored or partial map display fields against defaults.
 */
export function normalizeMapDisplay(
  raw: object | null | undefined,
): MapDisplayConfig {
  return {
    ...DEFAULT_MAP_DISPLAY,
    ...readMapDisplayFields(raw),
  }
}

export function isDefaultMapDisplay(config: MapDisplayConfig): boolean {
  return (
    config.basemap === DEFAULT_MAP_DISPLAY.basemap &&
    config.mapTheme === DEFAULT_MAP_DISPLAY.mapTheme &&
    config.projection === DEFAULT_MAP_DISPLAY.projection &&
    config.labels === DEFAULT_MAP_DISPLAY.labels &&
    config.buildings3d === DEFAULT_MAP_DISPLAY.buildings3d &&
    config.terrain === DEFAULT_MAP_DISPLAY.terrain &&
    config.tilt3d === DEFAULT_MAP_DISPLAY.tilt3d &&
    config.pinLabels === DEFAULT_MAP_DISPLAY.pinLabels &&
    config.scale === DEFAULT_MAP_DISPLAY.scale
  )
}

export function mapDisplaysEqual(
  a: MapDisplayConfig,
  b: MapDisplayConfig,
): boolean {
  return (
    a.basemap === b.basemap &&
    a.mapTheme === b.mapTheme &&
    a.projection === b.projection &&
    a.labels === b.labels &&
    a.buildings3d === b.buildings3d &&
    a.terrain === b.terrain &&
    a.tilt3d === b.tilt3d &&
    a.pinLabels === b.pinLabels &&
    a.scale === b.scale
  )
}

/**
 * Convert a display config patch to `setBlockFields` entries: values matching
 * `DEFAULT_MAP_DISPLAY` serialize as `null` so default keys are cleared from
 * `map:fields` (FR-COLLAB-091, FR-MAP-041).
 */
export function mapDisplayPatchToCrdtFields(
  patch: Partial<MapDisplayConfig>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of MAP_DISPLAY_FIELDS) {
    if (!(key in patch)) continue
    const value = patch[key]
    if (value === undefined) continue
    out[key] = value === DEFAULT_MAP_DISPLAY[key] ? null : value
  }
  return out
}

export interface ResolvedMapStyle {
  /** Stable cache key identifying when `map.setStyle()` must be called. */
  key: string
  style: string | StyleSpecification
  isRaster: boolean
  isDark: boolean
}

function buildSatelliteStyle(showLabels: boolean): StyleSpecification {
  return {
    version: 8,
    sources: {
      'esri-imagery': {
        type: 'raster',
        tiles: [ESRI_IMAGERY_TILE_URL],
        tileSize: 256,
        maxzoom: 19,
        attribution: ESRI_ATTRIBUTION,
      },
      'esri-labels': {
        type: 'raster',
        tiles: [ESRI_LABELS_TILE_URL],
        tileSize: 256,
        maxzoom: 19,
      },
    },
    layers: [
      {
        id: 'esri-imagery-layer',
        type: 'raster',
        source: 'esri-imagery',
        minzoom: 0,
        maxzoom: 22,
      },
      {
        id: SATELLITE_LABELS_LAYER_ID,
        type: 'raster',
        source: 'esri-labels',
        minzoom: 0,
        maxzoom: 22,
        layout: {
          visibility: showLabels ? 'visible' : 'none',
        },
      },
    ],
  }
}

function buildTopoStyle(): StyleSpecification {
  return {
    version: 8,
    sources: {
      opentopomap: {
        type: 'raster',
        tiles: [OPENTOPOMAP_TILE_URL],
        tileSize: 256,
        maxzoom: 17,
        attribution: OPENTOPOMAP_ATTRIBUTION,
      },
    },
    layers: [
      {
        id: 'opentopomap-layer',
        type: 'raster',
        source: 'opentopomap',
        minzoom: 0,
        maxzoom: 22,
      },
    ],
  }
}

/**
 * FR-MAP-012, FR-MAP-042: resolve the MapLibre style URL or inline raster
 * specification for `display` and the current application color scheme.
 */
export function resolveMapStyleSpec(
  display: MapDisplayConfig,
  appDark: boolean,
): ResolvedMapStyle {
  const effectiveDark =
    display.mapTheme === 'dark'
      ? true
      : display.mapTheme === 'light'
        ? false
        : appDark

  switch (display.basemap) {
    case 'minimal': {
      const url = effectiveDark
        ? OPENFREEMAP_STYLES.dark
        : OPENFREEMAP_STYLES.positron
      return { key: url, style: url, isRaster: false, isDark: effectiveDark }
    }
    case 'detailed': {
      const url = effectiveDark
        ? OPENFREEMAP_STYLES.fiord
        : OPENFREEMAP_STYLES.liberty
      return { key: url, style: url, isRaster: false, isDark: effectiveDark }
    }
    case 'satellite':
      return {
        key: 'raster:satellite',
        style: buildSatelliteStyle(display.labels),
        isRaster: true,
        isDark: true,
      }
    case 'topo':
      return {
        key: 'raster:topo',
        style: buildTopoStyle(),
        isRaster: true,
        isDark: false,
      }
    default: {
      const url = effectiveDark
        ? OPENFREEMAP_STYLES.dark
        : OPENFREEMAP_STYLES.positron
      return { key: url, style: url, isRaster: false, isDark: effectiveDark }
    }
  }
}

/**
 * FR-MAP-043: test whether `point` lies on the occluded far hemisphere of a
 * globe centered at `center` (dot product below horizon limb threshold).
 */
export function isGlobePointOccluded(
  center: MapCoordinates,
  point: MapCoordinates,
): boolean {
  const toRad = Math.PI / 180
  const lat1 = center.lat * toRad
  const lat2 = point.lat * toRad
  const dLng = (point.lng - center.lng) * toRad
  const cosAngle =
    Math.sin(lat1) * Math.sin(lat2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.cos(dLng)
  return cosAngle < -0.02
}
