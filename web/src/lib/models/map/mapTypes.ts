import { CANVAS_INKS, type CanvasInk } from '@/lib/models/canvas/canvas'
import type { DocumentId, MapObjectId } from '@/lib/models/ids'

/**
 * Pure domain types, constants, icon catalog, and ink palette for canvas-style
 * Map blocks (`map` + `map_object` child blocks, DR-0104).
 */

export const MAP_OBJECT_BLOCK_TYPE = 'map_object' as const

export interface MapCoordinates {
  lat: number
  lng: number
}

export interface ParsedLocation {
  lat: number
  lng: number
  zoom?: number
}

export const MAP_LINK_STROKE_STYLES = ['solid', 'dashed', 'dotted'] as const
export type MapLinkStrokeStyle = (typeof MAP_LINK_STROKE_STYLES)[number]

export const MAP_LINK_ARROWS = ['none', 'end', 'both'] as const
export type MapLinkArrow = (typeof MAP_LINK_ARROWS)[number]

const MAP_PROPERTIES = [
  'coordinates',
  'name',
  'icon',
  'color',
  'stroke_style',
  'arrow',
] as const
export type MapProperty = (typeof MAP_PROPERTIES)[number]

export const MAP_LINKABLE_PROPERTIES = [
  'coordinates',
  'name',
  'icon',
  'color',
] as const satisfies ReadonlyArray<MapProperty>
export type MapLinkableProperty = (typeof MAP_LINKABLE_PROPERTIES)[number]

export function isLinkableMapProperty(
  property: MapProperty,
): property is MapLinkableProperty {
  return (MAP_LINKABLE_PROPERTIES as readonly string[]).includes(property)
}

export const MAP_PROPERTY_LABELS: Record<MapProperty, string> = {
  coordinates: 'Location',
  name: 'Name',
  icon: 'Icon',
  color: 'Color',
  stroke_style: 'Line style',
  arrow: 'Arrow',
}

export interface MapPropertyLink {
  $ref: DocumentId
  property: string
}

/** Curated built-in vector pin icons (mapped to `pin-*` definitions in `icons/map.ts`). */
export const MAP_PIN_ICONS = [
  { id: 'pin', label: 'Pin', icon: 'pin-dot' },
  { id: 'star', label: 'Star', icon: 'pin-star' },
  { id: 'home', label: 'Home', icon: 'pin-home' },
  { id: 'flag', label: 'Flag', icon: 'pin-flag' },
  { id: 'heart', label: 'Heart', icon: 'pin-heart' },
  { id: 'coffee', label: 'Coffee', icon: 'pin-coffee' },
  { id: 'utensils', label: 'Food', icon: 'pin-utensils' },
  { id: 'building', label: 'Building', icon: 'pin-building' },
  { id: 'shop', label: 'Shop', icon: 'pin-shop' },
  { id: 'car', label: 'Car', icon: 'pin-car' },
  { id: 'plane', label: 'Airport', icon: 'pin-plane' },
  { id: 'mountain', label: 'Mountain', icon: 'pin-mountain' },
  { id: 'tree', label: 'Park', icon: 'pin-tree' },
  { id: 'camera', label: 'Photo', icon: 'pin-camera' },
  { id: 'music', label: 'Music', icon: 'pin-music' },
  { id: 'book', label: 'Book', icon: 'pin-book' },
  { id: 'info', label: 'Info', icon: 'pin-info' },
  { id: 'check', label: 'Check', icon: 'pin-check' },
] as const

export type BuiltinMapPinIconName = (typeof MAP_PIN_ICONS)[number]['icon']

const BUILTIN_PIN_ICON_MAP: ReadonlyMap<string, BuiltinMapPinIconName> =
  new Map(MAP_PIN_ICONS.map((entry) => [entry.id, entry.icon]))

export function builtinMapPinIconName(
  icon: string,
): BuiltinMapPinIconName | null {
  return BUILTIN_PIN_ICON_MAP.get(icon) ?? null
}

/** Named inks shared with Canvas (DR-0044), plus hex `#rrggbb` when linked. */
export const MAP_COLORS = CANVAS_INKS
export type MapInk = CanvasInk
export type MapColor = CanvasInk | `#${string}`

const CANVAS_INK_NAMES = new Set<string>(CANVAS_INKS.map((ink) => ink.name))

export function isCanvasInk(value: unknown): value is CanvasInk {
  return typeof value === 'string' && CANVAS_INK_NAMES.has(value)
}

/**
 * Light-scheme hex equivalents of `CANVAS_INKS` used when writing a named ink
 * back into a linked page `color` property (`#rrggbb`, FR-MAP-031).
 */
export const MAP_INK_HEX: Record<CanvasInk, `#${string}`> = {
  ink: '#1e1e1e',
  grey: '#495057',
  red: '#e03131',
  pink: '#c2255c',
  purple: '#9c36b5',
  violet: '#6741d9',
  indigo: '#3b5bdb',
  blue: '#1971c2',
  cyan: '#0c8599',
  teal: '#099268',
  green: '#2f9e44',
  lime: '#5c940d',
  yellow: '#d26900',
  orange: '#e8590c',
}

export type MapPinCoordinatesStatus =
  | 'resolved'
  | 'redacted'
  | 'offline'
  | 'waiting'
  | 'invalid'

export interface MapPinObject {
  id: MapObjectId
  kind: 'pin'
  coordinates: MapCoordinates | null
  coordinatesStatus: MapPinCoordinatesStatus
  name: string
  icon: string
  color: MapColor
  links: Partial<Record<MapLinkableProperty, MapPropertyLink>>
  locked: MapLinkableProperty[]
}

export interface MapLinkObject {
  id: MapObjectId
  kind: 'link'
  start: MapObjectId
  end: MapObjectId
  name: string
  color: MapColor
  stroke_style: MapLinkStrokeStyle
  arrow: MapLinkArrow
  links: Partial<Record<'name' | 'color', MapPropertyLink>>
  locked: Array<'name' | 'color'>
}

export type MapObject = MapPinObject | MapLinkObject

export interface MapChange {
  id: MapObjectId
  values: {
    coordinates?: MapCoordinates
    name?: string
    icon?: string
    color?: MapColor
    stroke_style?: MapLinkStrokeStyle
    arrow?: MapLinkArrow
    start?: MapObjectId
    end?: MapObjectId
  }
}

export interface MapPinInit {
  coordinates: MapCoordinates
  name?: string
  icon?: string
  color?: MapColor
}

export interface MapLinkInit {
  start: MapObjectId
  end: MapObjectId
  name?: string
  color?: MapColor
  stroke_style?: MapLinkStrokeStyle
  arrow?: MapLinkArrow
}

/** Style remembered on the device for new pins and links (never stored in page). */
export interface MapStyle {
  pinIcon: string
  pinColor: CanvasInk
  linkColor: CanvasInk
  linkStrokeStyle: MapLinkStrokeStyle
  linkArrow: MapLinkArrow
}

export const MAP_DEFAULT_STYLE: MapStyle = {
  pinIcon: 'pin',
  pinColor: 'blue',
  linkColor: 'blue',
  linkStrokeStyle: 'solid',
  linkArrow: 'end',
}

export const MAP_PIN_DEFAULTS = {
  name: '',
  icon: 'pin' as string,
  color: 'blue' as CanvasInk,
} as const

export const MAP_LINK_DEFAULTS = {
  name: '',
  color: 'blue' as CanvasInk,
  stroke_style: 'solid' as MapLinkStrokeStyle,
  arrow: 'end' as MapLinkArrow,
} as const

export const MIN_MAP_ZOOM = 1
export const MAX_MAP_ZOOM = 19
export const DEFAULT_MAP_ZOOM = 13
export const FIT_MAX_MAP_ZOOM = 15
export const MAP_DEFAULT_HEIGHT = 420
export const MAP_MIN_HEIGHT = 160
export const MAP_MAX_HEIGHT = 1600
export const MAX_MAP_LABEL_LENGTH = 200

export const EMPTY_MAP_VIEW = {
  lat: 20,
  lng: 0,
  zoom: 2,
} as const

/**
 * Monotonic display scale factors matching `CanvasBlock`'s `10%`–`400%` zoom
 * percentage UX (`FR-MAP-021`) for integer map zoom levels `1..19`, with
 * `DEFAULT_MAP_ZOOM` (`13`) anchored at `1.0` (`100%`).
 */
export const MAP_ZOOM_SCALES: readonly number[] = [
  0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.25, 1.5,
  2, 2.5, 3, 4,
]
