import {
  CANVAS_BLOCK_LABELS,
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
  isFramelessCanvasBlock,
  readCanvasBlock,
} from './canvasBlock'
import {
  arrowLineStyle,
  CANVAS_CHOICES,
  CANVAS_DEFAULTS,
  CANVAS_MIN_SIZE,
  CANVAS_PROPERTIES,
  CANVAS_STROKE_WIDTHS,
  CANVAS_STYLE_PROPERTIES,
  type CanvasAnchor,
  type CanvasLayerMove,
  type CanvasLink,
  type CanvasObject,
  type CanvasProperty,
  type CanvasStyle,
  type CanvasValues,
  clampCanvasScale,
  isCanvasAnchor,
  isCanvasInk,
  isLinkableCanvasProperty,
  type Point,
  roundCanvas,
} from './canvasTypes'
import {
  tryCanvasObjectId,
  tryDocumentId,
  type CanvasObjectId,
  type DocumentId,
} from '@/lib/models/ids'
import {
  propertyEntry,
  propertyInputValue,
  propertyLabel,
} from '@/lib/models/page/properties'

export function readCanvasStyle(raw: unknown): CanvasStyle {
  const stored =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  const style: Record<string, unknown> = {}
  for (const property of CANVAS_STYLE_PROPERTIES) {
    const value = readCanvasValue(property, stored[property])
    const offered =
      property !== 'stroke_width' ||
      (CANVAS_STROKE_WIDTHS as readonly unknown[]).includes(value)
    style[property] =
      value !== null && offered ? value : CANVAS_DEFAULTS[property]
  }
  return style as CanvasStyle
}

const NUMERIC = new Set<CanvasProperty>([
  'x',
  'y',
  'width',
  'height',
  'stroke_width',
  'scale',
])

export function isCompatibleCanvasPropertyType(
  property: CanvasProperty,
  fieldType: string,
): boolean {
  if (!isLinkableCanvasProperty(property)) return false
  if (property === 'text') return true
  if (
    property === 'fill' ||
    property === 'stroke' ||
    property === 'text_color'
  ) {
    return fieldType === 'string' || fieldType === 'color'
  }
  return fieldType === 'string'
}

export function canvasLink(raw: unknown): CanvasLink | null {
  const entry = propertyEntry(raw)
  if (entry.type !== 'reference') return null
  const value = entry.value as { $ref?: unknown; property?: unknown } | null
  if (!value || typeof value !== 'object') return null
  const ref = tryDocumentId(value.$ref)
  if (!ref || typeof value.property !== 'string' || value.property === '') {
    return null
  }
  return { $ref: ref, property: value.property }
}

export function canvasLinkValue(link: CanvasLink): unknown {
  return {
    type: 'reference',
    value: { $ref: link.$ref, property: link.property },
  }
}

function storedValue(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>
    if (typeof record.type === 'string' && 'value' in record)
      return record.value
  }
  return raw
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function readCanvasValue<P extends CanvasProperty>(
  property: P,
  raw: unknown,
): CanvasValues[P] | null {
  type Value = CanvasValues[P]
  const value = storedValue(raw)
  if (NUMERIC.has(property)) {
    const number = readNumber(value)
    if (number === null) return null
    if (property === 'width' || property === 'height') {
      return Math.max(CANVAS_MIN_SIZE, number) as Value
    }
    if (property === 'stroke_width') {
      return Math.min(16, Math.max(0, Math.round(number))) as Value
    }
    if (property === 'scale') return clampCanvasScale(number) as Value
    return number as Value
  }
  if (property in CANVAS_CHOICES) {
    const choices: readonly unknown[] =
      CANVAS_CHOICES[property as keyof typeof CANVAS_CHOICES]
    return choices.includes(value) ? (value as Value) : null
  }
  if (property === 'text') {
    if (raw === undefined || raw === null) return null
    return canvasPlainText(raw) as Value
  }
  if (property === 'fill' && value === 'transparent') return value as Value
  return isCanvasInk(value) ? (value as Value) : null
}

export function isPlainTextValue(raw: unknown): boolean {
  if (raw === undefined || raw === null || typeof raw === 'string') return true
  if (typeof raw !== 'object' || Array.isArray(raw)) return false
  const record = raw as { type?: unknown; value?: unknown }
  return (
    record.type === 'string' &&
    (typeof record.value === 'string' ||
      record.value === undefined ||
      record.value === null)
  )
}

export function canvasPlainText(raw: unknown): string {
  const entry = propertyEntry(raw)
  const value = entry.value
  const item = (inner: unknown, type: string): string =>
    canvasPlainText(
      inner &&
        typeof inner === 'object' &&
        !Array.isArray(inner) &&
        'type' in inner
        ? inner
        : { type, value: inner },
    )
  switch (entry.type) {
    case 'list':
      return Array.isArray(value)
        ? value
            .map((inner) => item(inner, entry.itemType))
            .filter((text) => text !== '')
            .join(', ')
        : ''
    case 'dict':
      return value && typeof value === 'object' && !Array.isArray(value)
        ? Object.entries(value as Record<string, unknown>)
            .map(([key, inner]) => `${key}: ${item(inner, 'string')}`)
            .join('\n')
        : ''
    case 'reference':
    case 'user':
      return ''
    case 'boolean':
      return value === true ? 'Yes' : 'No'
    default:
      return propertyInputValue(raw)
  }
}

export function canvasStoredValue(
  property: CanvasProperty,
  value: CanvasValues[CanvasProperty],
): unknown {
  if (property === 'stroke_width') {
    return { type: 'integer', value: Math.round(Number(value)) }
  }
  if (property === 'scale') {
    return { type: 'float', value: clampCanvasScale(Number(value)) }
  }
  if (NUMERIC.has(property)) return { type: 'float', value: Number(value) }
  return { type: 'string', value: String(value) }
}

export function linkedStoredValue(
  property: CanvasProperty,
  value: CanvasValues[CanvasProperty],
  existing: unknown,
): unknown {
  if (existing === undefined || existing === null) {
    return canvasStoredValue(property, value)
  }
  const numeric = NUMERIC.has(property)
  const number =
    property === 'scale' ? clampCanvasScale(Number(value)) : Number(value)
  const typed =
    typeof existing === 'object' &&
    !Array.isArray(existing) &&
    typeof (existing as { type?: unknown }).type === 'string'
  if (!typed) {
    if (typeof existing === 'string' && !numeric) return String(value)
    if (typeof existing === 'number' && numeric) return number
    return undefined
  }
  const type = (existing as { type: string }).type
  const entry = { type }
  if (entry.type === 'string' && !numeric) {
    return { type: 'string', value: String(value) }
  }
  if (entry.type === 'float' && numeric) {
    return { type: 'float', value: number }
  }
  if (entry.type === 'integer' && numeric) {
    return { type: 'integer', value: Math.round(number) }
  }
  return undefined
}

export interface CanvasLinkTarget {
  properties: Record<string, unknown>
  writable: boolean
}

export function resolveCanvasObject(
  id: CanvasObjectId,
  properties: Record<string, unknown>,
  writable: boolean,
  target: (id: DocumentId) => CanvasLinkTarget | undefined,
): CanvasObject {
  const values: Record<string, unknown> = { ...CANVAS_DEFAULTS }
  const links: CanvasObject['links'] = {}
  const locked: CanvasProperty[] = []
  let textValue: unknown
  for (const property of CANVAS_PROPERTIES) {
    const raw = properties[property]
    const link = canvasLink(raw)
    if (!link) {
      const value = readCanvasValue(property, raw)
      if (value !== null) values[property] = value
      if (property === 'text' && isCollectionValue(raw)) textValue = raw
      if (!writable) locked.push(property)
      continue
    }
    links[property] = link
    const source = target(link.$ref)
    const linked = source?.properties[link.property]
    const value = readCanvasValue(property, linked)
    if (value !== null) values[property] = value
    if (property === 'text' && !isPlainTextValue(linked)) {
      textValue = linked
      if (!source?.writable) locked.push(property)
      continue
    }
    if (
      !source?.writable ||
      linkedStoredValue(property, values[property] as never, linked) ===
        undefined
    ) {
      locked.push(property)
    }
  }
  if (
    values.shape === 'text' &&
    properties.text_color === undefined &&
    properties.stroke !== undefined
  ) {
    values.text_color = values.stroke
  }
  if (values.shape === 'arrow') {
    values.stroke_style = arrowLineStyle(
      values.stroke_style as CanvasValues['stroke_style'],
    )
  }
  const block =
    values.shape === 'block'
      ? readCanvasBlock(properties[CANVAS_BLOCK_PROPERTY])
      : null
  if (values.shape === 'block' && !block) values.shape = 'rectangle'
  if (values.shape !== 'block') values.scale = 1
  if (isFramelessCanvasBlock(block)) {
    if (
      !links.stroke_style &&
      readCanvasValue('stroke_style', properties.stroke_style) === null
    ) {
      values.stroke_style = 'none'
    }
    if (!links.corner && readCanvasValue('corner', properties.corner) === null) {
      values.corner = 'sharp'
    }
  }
  const refZoom = readRefZoom(properties.ref_zoom)
  return {
    ...(values as unknown as CanvasValues),
    id,
    links,
    locked,
    start: readObjectRef(properties.start),
    end: readObjectRef(properties.end),
    start_anchor: readAnchor(properties.start_anchor),
    end_anchor: readAnchor(properties.end_anchor),
    points: readPoints(properties.points),
    group: readGroup(properties.group),
    ...(refZoom !== null ? { ref_zoom: refZoom } : {}),
    ...(textValue !== undefined ? { textValue } : {}),
    ...(block
      ? {
          block,
          title: typeof properties.title === 'string' ? properties.title : '',
        }
      : {}),
  }
}

export function canvasBlockNamedApart(block: CanvasBlockValue): boolean {
  return block.type === 'list' || block.type === 'dict'
}

export function canvasBlockTitle(
  object: Pick<CanvasObject, 'text' | 'title' | 'links'>,
  block: CanvasBlockValue,
  linkLabel: (link: CanvasLink) => string = (link) =>
    propertyLabel(link.property),
): string {
  if (canvasBlockNamedApart(block)) {
    const title = object.title ?? ''
    if (title.trim() !== '') return title
    return object.links.text
      ? linkLabel(object.links.text)
      : CANVAS_BLOCK_LABELS[block.type]
  }
  if (object.text.trim() !== '') return object.text
  if (block.type === 'file' && block.file.name.trim() !== '') {
    return block.file.name
  }
  return CANVAS_BLOCK_LABELS[block.type]
}

function isCollectionValue(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const type = (raw as { type?: unknown }).type
  return type === 'list' || type === 'dict'
}

export function readGroup(raw: unknown): string | null {
  const value = storedValue(raw)
  return typeof value === 'string' && value !== '' ? value : null
}

export function withGroups<T extends { id: string; group: string | null }>(
  objects: readonly T[],
  ids: readonly string[],
): T['id'][] {
  if (ids.length === 0) return []
  const chosen = new Set(ids)
  let groups: Set<string> | null = null
  for (const object of objects) {
    if (object.group !== null && chosen.has(object.id)) {
      if (!groups) groups = new Set<string>()
      groups.add(object.group)
    }
  }
  const result: T['id'][] = []
  for (const object of objects) {
    if (
      chosen.has(object.id) ||
      (groups !== null && object.group !== null && groups.has(object.group))
    ) {
      result.push(object.id)
    }
  }
  return result
}

export function readObjectRef(raw: unknown): CanvasObjectId | null {
  if (typeof raw === 'string') return tryCanvasObjectId(raw)
  const value = storedValue(raw)
  if (typeof value === 'string') return tryCanvasObjectId(value)
  if (value && typeof value === 'object') {
    return tryCanvasObjectId((value as { $ref?: unknown }).$ref)
  }
  return null
}

function readPoints(raw: unknown): Point[] {
  const value = storedValue(raw)
  if (!Array.isArray(value)) return []
  const points: Point[] = []
  for (let index = 0; index + 1 < value.length; index += 2) {
    const x = readNumber(value[index])
    const y = readNumber(value[index + 1])
    if (x === null || y === null) return []
    points.push({ x, y })
  }
  return points
}

export function pointsStoredValue(
  points: readonly Point[],
  round: (value: number) => number = roundCanvas,
): unknown {
  return {
    type: 'list',
    item_type: 'float',
    value: points.flatMap((point) => [round(point.x), round(point.y)]),
  }
}

export function remappedArrowEnds(
  properties: Record<string, unknown>,
  copyOf: (id: CanvasObjectId) => CanvasObjectId | undefined,
): Record<string, unknown> {
  const next: Record<string, unknown> = {}
  for (const end of ['start', 'end'] as const) {
    const id = readObjectRef(properties[end])
    const copy = id ? copyOf(id) : undefined
    if (copy) next[end] = objectRefStoredValue(copy)
  }
  return next
}

export function objectRefStoredValue(id: CanvasObjectId): unknown {
  return id
}

export function readRefZoom(raw: unknown): number | null {
  const number = readNumber(storedValue(raw))
  if (number === null || number < 0 || number > 24) return null
  return Math.round(number * 100) / 100
}

export function refZoomStoredValue(zoom: number): unknown {
  return { type: 'float', value: Math.round(zoom * 100) / 100 }
}

function readAnchor(raw: unknown): CanvasAnchor | null {
  const value = storedValue(raw)
  return isCanvasAnchor(value) ? value : null
}

export function anchorStoredValue(anchor: CanvasAnchor): unknown {
  return { type: 'string', value: anchor }
}

export function reorderCanvasObjects<T>(
  order: readonly T[],
  selected: ReadonlySet<T>,
  move: CanvasLayerMove,
): T[] {
  const picked = order.filter((id) => selected.has(id))
  const rest = order.filter((id) => !selected.has(id))
  if (picked.length === 0) return [...order]
  if (move === 'front') return [...rest, ...picked]
  if (move === 'back') return [...picked, ...rest]
  const next = [...order]
  if (move === 'forward') {
    for (let index = next.length - 2; index >= 0; index -= 1) {
      const current = next[index] as T
      const above = next[index + 1] as T
      if (selected.has(current) && !selected.has(above)) {
        next[index] = above
        next[index + 1] = current
      }
    }
    return next
  }
  for (let index = 1; index < next.length; index += 1) {
    const current = next[index] as T
    const below = next[index - 1] as T
    if (selected.has(current) && !selected.has(below)) {
      next[index] = below
      next[index - 1] = current
    }
  }
  return next
}
