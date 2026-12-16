import {
  CANVAS_INKS,
  type CanvasInk,
  canvasPlainText,
} from '@/lib/models/canvas/canvas'
import {
  type DocumentId,
  type MapObjectId,
  tryDocumentId,
  tryMapObjectId,
} from '@/lib/models/ids'
import {
  isColorValue,
  normalizeColor,
  propertyEntry,
} from '@/lib/models/page/properties'
import type { CoreBlock } from '@/lib/models/types'
import {
  clampLat,
  formatDecimalCoordinates,
  isValidLat,
  isValidLng,
  normalizeMapLabel,
  normalizeZero,
  parseLocationInput,
  roundCoordinate,
  wrapLng,
} from './mapGeometry'
import {
  builtinMapPinIconName,
  isCanvasInk,
  isLinkableMapProperty,
  MAP_DEFAULT_STYLE,
  MAP_INK_HEX,
  MAP_LINK_ARROWS,
  MAP_LINK_DEFAULTS,
  MAP_LINK_STROKE_STYLES,
  MAP_OBJECT_BLOCK_TYPE,
  MAP_PIN_DEFAULTS,
  type MapColor,
  type MapCoordinates,
  type MapLinkArrow,
  type MapLinkObject,
  type MapLinkStrokeStyle,
  type MapLinkableProperty,
  type MapObject,
  type MapPinCoordinatesStatus,
  type MapPinObject,
  type MapProperty,
  type MapPropertyLink,
  type MapStyle,
} from './mapTypes'

export function isMapObjectBlock(block: CoreBlock): boolean {
  return block.type === MAP_OBJECT_BLOCK_TYPE
}

function storedValue(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>
    if (typeof record.type === 'string' && 'value' in record)
      return record.value
  }
  return raw
}

export function mapPropertyLink(raw: unknown): MapPropertyLink | null {
  const entry = propertyEntry(raw)
  if (entry.type !== 'reference') return null
  const value = entry.value as { $ref?: unknown; property?: unknown } | null
  if (!value || typeof value !== 'object') return null
  const ref = tryDocumentId(value.$ref)
  if (!ref || typeof value.property !== 'string') return null
  const property = value.property.trim()
  if (property === '' || property.length > 256 || /\p{Cc}/u.test(property)) {
    return null
  }
  return { $ref: ref, property }
}

export function mapPropertyLinkValue(link: MapPropertyLink): unknown {
  return {
    type: 'reference',
    value: { $ref: link.$ref, property: link.property },
  }
}

export function readMapObjectRef(raw: unknown): MapObjectId | null {
  if (typeof raw === 'string') return tryMapObjectId(raw)
  const value = storedValue(raw)
  if (typeof value === 'string') return tryMapObjectId(value)
  return null
}

export function mapObjectRefStoredValue(id: MapObjectId): string {
  return id
}

export function remappedMapLinkEnds(
  fields: Record<string, unknown>,
  copyOf: (id: MapObjectId) => MapObjectId | undefined,
): Record<string, unknown> {
  const next: Record<string, unknown> = {}
  for (const end of ['start', 'end'] as const) {
    const id = readMapObjectRef(fields[end])
    const copy = id ? copyOf(id) : undefined
    if (copy) next[end] = mapObjectRefStoredValue(copy)
  }
  return next
}

const PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u
const GRAPHEME_SEGMENTER =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

function firstGrapheme(text: string): { grapheme: string; single: boolean } {
  if (GRAPHEME_SEGMENTER) {
    let first = ''
    let count = 0
    for (const part of GRAPHEME_SEGMENTER.segment(text)) {
      if (count === 0) first = part.segment
      count += 1
      if (count > 1) break
    }
    return {
      grapheme: first,
      single: count === 1,
    }
  }
  const chars = Array.from(text)
  return { grapheme: chars[0] ?? '', single: chars.length === 1 }
}

export function isEmojiPinIcon(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 32) return false
  const { grapheme, single } = firstGrapheme(trimmed)
  return single && PICTOGRAPHIC_RE.test(grapheme)
}

export function readMapIcon(raw: unknown): string | null {
  const value = storedValue(raw)
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  const lower = trimmed.toLowerCase()
  if (builtinMapPinIconName(lower) !== null) return lower
  if (isEmojiPinIcon(trimmed)) return trimmed
  return null
}

export function readMapColor(raw: unknown): MapColor | null {
  const value = storedValue(raw)
  if (typeof value !== 'string') return null
  const lower = value.trim().toLowerCase()
  if (isCanvasInk(lower)) return lower
  if (lower !== 'transparent' && isColorValue(lower)) {
    return normalizeColor(lower) as `#${string}`
  }
  return null
}

export function mapColorCss(color: MapColor): string {
  return isCanvasInk(color) ? `var(--ink-${color}-stroke)` : color
}

export function mapColorHex(color: MapColor): `#${string}` {
  return isCanvasInk(color) ? MAP_INK_HEX[color] : color
}

export function readMapCoordinates(raw: unknown): MapCoordinates | null {
  const value = storedValue(raw)
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as { lat?: unknown; lng?: unknown }
    if (
      typeof record.lat === 'number' &&
      isValidLat(record.lat) &&
      typeof record.lng === 'number' &&
      isValidLng(record.lng)
    ) {
      return {
        lat: normalizeZero(record.lat),
        lng: normalizeZero(record.lng),
      }
    }
    return null
  }
  if (typeof value === 'string') {
    const parsed = parseLocationInput(value)
    if (parsed) return { lat: parsed.lat, lng: parsed.lng }
  }
  return null
}

export function readMapName(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  const text = canvasPlainText(raw)
  if (text.trim() === '') return ''
  return normalizeMapLabel(text) ?? ''
}

function readMapStrokeStyle(raw: unknown): MapLinkStrokeStyle | null {
  const value = storedValue(raw)
  return (MAP_LINK_STROKE_STYLES as readonly unknown[]).includes(value)
    ? (value as MapLinkStrokeStyle)
    : null
}

function readMapArrow(raw: unknown): MapLinkArrow | null {
  const value = storedValue(raw)
  return (MAP_LINK_ARROWS as readonly unknown[]).includes(value)
    ? (value as MapLinkArrow)
    : null
}

export function isCompatibleMapPropertyType(
  property: MapProperty,
  fieldType: string,
  sampleValue?: string,
): boolean {
  if (!isLinkableMapProperty(property)) return false
  if (property === 'name') return true
  if (property === 'coordinates') {
    if (fieldType === 'coordinates') return true
    return (
      fieldType === 'string' &&
      typeof sampleValue === 'string' &&
      sampleValue.trim() !== '' &&
      parseLocationInput(sampleValue) !== null
    )
  }
  if (property === 'color') {
    return fieldType === 'color' || fieldType === 'string'
  }
  if (property === 'icon') {
    return fieldType === 'string'
  }
  return false
}

export function mapStoredValue(property: MapProperty, value: unknown): unknown {
  if (property === 'coordinates') {
    if (value === null || value === undefined) {
      return { type: 'coordinates', value: null }
    }
    const coords = value as MapCoordinates
    return {
      type: 'coordinates',
      value: {
        lat: roundCoordinate(clampLat(coords.lat)),
        lng: roundCoordinate(wrapLng(coords.lng)),
      },
    }
  }
  if (property === 'name') {
    return { type: 'string', value: normalizeMapLabel(value) ?? '' }
  }
  if (property === 'icon') {
    return {
      type: 'string',
      value: readMapIcon(value) ?? MAP_PIN_DEFAULTS.icon,
    }
  }
  if (property === 'color') {
    return {
      type: 'string',
      value: readMapColor(value) ?? MAP_PIN_DEFAULTS.color,
    }
  }
  if (property === 'stroke_style') {
    return {
      type: 'string',
      value: readMapStrokeStyle(value) ?? MAP_LINK_DEFAULTS.stroke_style,
    }
  }
  return {
    type: 'string',
    value: readMapArrow(value) ?? MAP_LINK_DEFAULTS.arrow,
  }
}

export function linkedMapStoredValue(
  property: MapLinkableProperty,
  value: unknown,
  existing: unknown,
  path?: string,
): unknown {
  if (path === 'title') {
    return property === 'name' ? (normalizeMapLabel(value) ?? '') : undefined
  }
  if (existing === undefined || existing === null) {
    return undefined
  }
  const typed =
    typeof existing === 'object' &&
    !Array.isArray(existing) &&
    typeof (existing as { type?: unknown }).type === 'string'

  if (!typed) {
    if (typeof existing !== 'string') return undefined
    if (property === 'coordinates') {
      const coords = value as MapCoordinates
      return formatDecimalCoordinates(coords.lat, coords.lng)
    }
    if (property === 'name') return normalizeMapLabel(value) ?? ''
    if (property === 'icon') return readMapIcon(value) ?? MAP_PIN_DEFAULTS.icon
    if (property === 'color')
      return readMapColor(value) ?? MAP_PIN_DEFAULTS.color
    return undefined
  }

  const type = (existing as { type: string }).type
  if (property === 'coordinates') {
    const coords = value as MapCoordinates
    if (type === 'coordinates') {
      return mapStoredValue('coordinates', coords)
    }
    if (type === 'string') {
      return {
        type: 'string',
        value: formatDecimalCoordinates(coords.lat, coords.lng),
      }
    }
    return undefined
  }
  if (property === 'color') {
    const color = readMapColor(value)
    if (!color) return undefined
    if (type === 'color') {
      return { type: 'color', value: mapColorHex(color) }
    }
    if (type === 'string') {
      return { type: 'string', value: color }
    }
    return undefined
  }
  if (property === 'name' || property === 'icon') {
    if (type === 'string') {
      return mapStoredValue(property, value)
    }
    return undefined
  }
  return undefined
}

export interface MapLinkTarget {
  properties: Record<string, unknown>
  writable: boolean
  redacted?: boolean
  offline?: boolean
}

export function leastUsedMapInk(objects: readonly MapObject[]): CanvasInk {
  const colours = CANVAS_INKS.map((ink) => ink.name).filter(
    (name) => name !== 'ink' && name !== 'grey',
  )
  const uses = new Map<CanvasInk, number>(colours.map((name) => [name, 0]))
  for (const object of objects) {
    if (object.kind !== 'pin') continue
    if (isCanvasInk(object.color)) {
      const count = uses.get(object.color)
      if (count !== undefined) uses.set(object.color, count + 1)
    }
  }
  let least = colours[0] as CanvasInk
  for (const name of colours) {
    if ((uses.get(name) ?? 0) < (uses.get(least) ?? 0)) least = name
  }
  return least
}

export function readMapStyle(raw: unknown): MapStyle {
  const stored =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  const pinIcon = readMapIcon(stored.pinIcon) ?? MAP_DEFAULT_STYLE.pinIcon
  const pinColor = isCanvasInk(stored.pinColor)
    ? stored.pinColor
    : MAP_DEFAULT_STYLE.pinColor
  const linkColor = isCanvasInk(stored.linkColor)
    ? stored.linkColor
    : MAP_DEFAULT_STYLE.linkColor
  const linkStrokeStyle =
    readMapStrokeStyle(stored.linkStrokeStyle) ??
    MAP_DEFAULT_STYLE.linkStrokeStyle
  const linkArrow =
    readMapArrow(stored.linkArrow) ?? MAP_DEFAULT_STYLE.linkArrow
  return {
    pinIcon,
    pinColor,
    linkColor,
    linkStrokeStyle,
    linkArrow,
  }
}

export function resolveMapPin(
  id: MapObjectId,
  fields: Record<string, unknown>,
  writable: boolean,
  target: (docId: DocumentId) => MapLinkTarget | undefined,
): MapPinObject {
  const links: Partial<Record<MapLinkableProperty, MapPropertyLink>> = {}
  const locked: MapLinkableProperty[] = []
  let coordinates: MapCoordinates | null = null
  let coordinatesStatus: MapPinCoordinatesStatus = 'invalid'
  const coordRaw = fields.coordinates
  const coordLink = mapPropertyLink(coordRaw)
  if (!coordLink) {
    coordinates = readMapCoordinates(coordRaw)
    coordinatesStatus = coordinates ? 'resolved' : 'invalid'
    if (!writable) locked.push('coordinates')
  } else {
    links.coordinates = coordLink
    const source = target(coordLink.$ref)
    if (source?.redacted) {
      coordinatesStatus = 'redacted'
      locked.push('coordinates')
    } else if (source?.offline) {
      coordinatesStatus = 'offline'
      locked.push('coordinates')
    } else if (!source) {
      coordinatesStatus = 'waiting'
      locked.push('coordinates')
    } else {
      const linked = source.properties[coordLink.property]
      coordinates = readMapCoordinates(linked)
      if (coordinates) {
        coordinatesStatus = 'resolved'
      } else {
        const inner = storedValue(linked)
        const isEmpty =
          linked === undefined ||
          linked === null ||
          linked === '' ||
          inner === undefined ||
          inner === null ||
          (typeof inner === 'string' && inner.trim() === '')
        coordinatesStatus = isEmpty ? 'waiting' : 'invalid'
      }
      if (
        !source.writable ||
        linkedMapStoredValue(
          'coordinates',
          coordinates ?? { lat: 0, lng: 0 },
          linked,
          coordLink.property,
        ) === undefined
      ) {
        locked.push('coordinates')
      }
    }
  }
  let name: string = MAP_PIN_DEFAULTS.name
  const nameLink = mapPropertyLink(fields.name)
  if (!nameLink) {
    name = readMapName(fields.name) ?? MAP_PIN_DEFAULTS.name
    if (!writable) locked.push('name')
  } else {
    links.name = nameLink
    const source = target(nameLink.$ref)
    const linked = source?.properties[nameLink.property]
    const resolved = readMapName(linked)
    if (resolved !== null) name = resolved
    if (
      !source?.writable ||
      linkedMapStoredValue('name', name, linked, nameLink.property) ===
        undefined
    ) {
      locked.push('name')
    }
  }
  let icon: string = MAP_PIN_DEFAULTS.icon
  const iconLink = mapPropertyLink(fields.icon)
  if (!iconLink) {
    icon = readMapIcon(fields.icon) ?? MAP_PIN_DEFAULTS.icon
    if (!writable) locked.push('icon')
  } else {
    links.icon = iconLink
    const source = target(iconLink.$ref)
    const linked = source?.properties[iconLink.property]
    const resolved = readMapIcon(linked)
    if (resolved !== null) icon = resolved
    if (
      !source?.writable ||
      linkedMapStoredValue('icon', icon, linked, iconLink.property) ===
        undefined
    ) {
      locked.push('icon')
    }
  }
  let color: MapColor = MAP_PIN_DEFAULTS.color
  const colorLink = mapPropertyLink(fields.color)
  if (!colorLink) {
    color = readMapColor(fields.color) ?? MAP_PIN_DEFAULTS.color
    if (!writable) locked.push('color')
  } else {
    links.color = colorLink
    const source = target(colorLink.$ref)
    const linked = source?.properties[colorLink.property]
    const resolved = readMapColor(linked)
    if (resolved !== null) color = resolved
    if (
      !source?.writable ||
      linkedMapStoredValue('color', color, linked, colorLink.property) ===
        undefined
    ) {
      locked.push('color')
    }
  }

  return {
    id,
    kind: 'pin',
    coordinates,
    coordinatesStatus,
    name,
    icon,
    color,
    links,
    locked,
  }
}

export function resolveMapLink(
  id: MapObjectId,
  fields: Record<string, unknown>,
  pinIds: ReadonlySet<MapObjectId>,
  writable: boolean,
  target: (docId: DocumentId) => MapLinkTarget | undefined,
): MapLinkObject | null {
  const start = readMapObjectRef(fields.start)
  const end = readMapObjectRef(fields.end)
  if (!start || !end || start === end) return null
  if (!pinIds.has(start) || !pinIds.has(end)) return null

  const links: Partial<Record<'name' | 'color', MapPropertyLink>> = {}
  const locked: Array<'name' | 'color'> = []

  let name: string = MAP_LINK_DEFAULTS.name
  const nameLink = mapPropertyLink(fields.name)
  if (!nameLink) {
    name = readMapName(fields.name) ?? MAP_LINK_DEFAULTS.name
    if (!writable) locked.push('name')
  } else {
    links.name = nameLink
    const source = target(nameLink.$ref)
    const linked = source?.properties[nameLink.property]
    const resolved = readMapName(linked)
    if (resolved !== null) name = resolved
    if (
      !source?.writable ||
      linkedMapStoredValue('name', name, linked, nameLink.property) ===
        undefined
    ) {
      locked.push('name')
    }
  }

  let color: MapColor = MAP_LINK_DEFAULTS.color
  const colorLink = mapPropertyLink(fields.color)
  if (!colorLink) {
    color = readMapColor(fields.color) ?? MAP_LINK_DEFAULTS.color
    if (!writable) locked.push('color')
  } else {
    links.color = colorLink
    const source = target(colorLink.$ref)
    const linked = source?.properties[colorLink.property]
    const resolved = readMapColor(linked)
    if (resolved !== null) color = resolved
    if (
      !source?.writable ||
      linkedMapStoredValue('color', color, linked, colorLink.property) ===
        undefined
    ) {
      locked.push('color')
    }
  }

  const stroke_style =
    readMapStrokeStyle(fields.stroke_style) ?? MAP_LINK_DEFAULTS.stroke_style
  const arrow = readMapArrow(fields.arrow) ?? MAP_LINK_DEFAULTS.arrow

  return {
    id,
    kind: 'link',
    start,
    end,
    name,
    color,
    stroke_style,
    arrow,
    links,
    locked,
  }
}

export function resolveMapObjects(
  blocks: readonly CoreBlock[],
  writable: boolean,
  target: (docId: DocumentId) => MapLinkTarget | undefined,
): MapObject[] {
  const pinBlocks: Array<{ id: MapObjectId; block: CoreBlock }> = []
  const linkBlocks: Array<{ id: MapObjectId; block: CoreBlock }> = []

  for (const block of blocks) {
    if (!isMapObjectBlock(block)) continue
    const id = tryMapObjectId(block.id)
    if (!id) continue
    const kind = storedValue(block.kind)
    if (kind === 'link') {
      linkBlocks.push({ id, block })
    } else if (kind === 'pin' || block.coordinates !== undefined) {
      pinBlocks.push({ id, block })
    }
  }

  const pins: MapPinObject[] = pinBlocks.map(({ id, block }) =>
    resolveMapPin(id, block, writable, target),
  )
  const pinIds = new Set<MapObjectId>(pins.map((pin) => pin.id))

  const links: MapLinkObject[] = []
  for (const { id, block } of linkBlocks) {
    const resolved = resolveMapLink(id, block, pinIds, writable, target)
    if (resolved) links.push(resolved)
  }

  return [...pins, ...links]
}
