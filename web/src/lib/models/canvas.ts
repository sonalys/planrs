import { tryDocumentId, type DocumentId } from './ids'
import { propertyEntry, propertyInputValue } from './properties'

/**
 * The canvas block's model (FR-CANVAS, DR-0029). An object of a canvas is a
 * document; what the canvas draws is read from that document's properties,
 * each of which is either a value of its own or a reference to a property of
 * another document.
 */

const CANVAS_SHAPES = [
  'rectangle',
  'diamond',
  'ellipse',
  'arrow',
  'text',
] as const
export type CanvasShape = (typeof CANVAS_SHAPES)[number]

export const CANVAS_PROPERTIES = [
  'shape',
  'x',
  'y',
  'width',
  'height',
  'text',
  'fill',
  'stroke',
  'stroke_width',
  'stroke_style',
  'corner',
  'text_align',
  'text_valign',
] as const
export type CanvasProperty = (typeof CANVAS_PROPERTIES)[number]

export interface CanvasValues {
  shape: CanvasShape
  x: number
  y: number
  width: number
  height: number
  text: string
  fill: string
  stroke: string
  stroke_width: number
  stroke_style: 'solid' | 'dashed' | 'dotted'
  corner: 'round' | 'sharp'
  text_align: 'left' | 'center' | 'right'
  text_valign: 'top' | 'middle' | 'bottom'
}

/** The values each canvas property with a fixed set of choices may take. */
export const CANVAS_CHOICES = {
  shape: CANVAS_SHAPES,
  stroke_style: ['solid', 'dashed', 'dotted'],
  corner: ['round', 'sharp'],
  text_align: ['left', 'center', 'right'],
  text_valign: ['top', 'middle', 'bottom'],
} as const satisfies Partial<Record<CanvasProperty, readonly string[]>>

export interface CanvasLink {
  $ref: DocumentId
  property: string
}

export interface CanvasObject extends CanvasValues {
  id: DocumentId
  /** The canvas properties that are read from another document. */
  links: Partial<Record<CanvasProperty, CanvasLink>>
  /** The canvas properties the viewer cannot change from the canvas. */
  locked: CanvasProperty[]
  /** An arrow: the objects it leaves and reaches, and the dots it passes. */
  start: DocumentId | null
  end: DocumentId | null
  points: Point[]
  /** FR-CANVAS-110: the group the object belongs to, if any. */
  group: string | null
  /**
   * FR-CANVAS-130: the typed value the text shows when it is linked to a
   * property that is not plain text, such as a list or a date. `text` then
   * holds a plain reading of it.
   */
  textValue?: unknown
}

/** New values for some canvas properties of one object. */
export interface CanvasChange {
  id: DocumentId
  /** `group: null` takes the object out of its group. */
  values: Partial<CanvasValues> & { points?: Point[]; group?: string | null }
}

/** What a new object starts with; an arrow also names its two objects. */
export type CanvasObjectInit = Partial<CanvasValues> & {
  start?: DocumentId
  end?: DocumentId
  points?: Point[]
}

export const CANVAS_PROPERTY_LABELS: Record<CanvasProperty, string> = {
  shape: 'Shape',
  x: 'X',
  y: 'Y',
  width: 'Width',
  height: 'Height',
  text: 'Text',
  fill: 'Background',
  stroke: 'Stroke',
  stroke_width: 'Stroke width',
  stroke_style: 'Stroke style',
  corner: 'Corners',
  text_align: 'Text align',
  text_valign: 'Vertical align',
}

export const CANVAS_STROKE_COLORS = [
  '#1e1e1e',
  '#e03131',
  '#2f9e44',
  '#1971c2',
  '#f08c00',
] as const

export const CANVAS_FILL_COLORS = [
  'transparent',
  '#ffc9c9',
  '#b2f2bb',
  '#a5d8ff',
  '#ffec99',
] as const

export const CANVAS_STROKE_WIDTHS = [1, 2, 4] as const

const CANVAS_MIN_SIZE = 8
export const CANVAS_DEFAULT_HEIGHT = 420
export const CANVAS_MIN_HEIGHT = 160
export const CANVAS_MAX_HEIGHT = 1600

export const CANVAS_DEFAULTS: CanvasValues = {
  shape: 'rectangle',
  x: 0,
  y: 0,
  width: 140,
  height: 80,
  text: '',
  fill: 'transparent',
  stroke: '#1e1e1e',
  stroke_width: 2,
  stroke_style: 'solid',
  corner: 'round',
  text_align: 'center',
  text_valign: 'middle',
}

const NUMERIC = new Set<CanvasProperty>([
  'x',
  'y',
  'width',
  'height',
  'stroke_width',
])

const COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

function isCanvasColor(value: unknown): value is string {
  return (
    typeof value === 'string' && (value === 'transparent' || COLOR.test(value))
  )
}

/** The reference a canvas property holds, if it is read from elsewhere. */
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

/** The value inside a typed property, whatever its type is called. */
function storedValue(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>
    if (typeof record.type === 'string' && 'value' in record) return record.value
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

/**
 * What a stored property value means for a canvas property, or null when it
 * holds nothing the canvas can draw with.
 */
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
  return isCanvasColor(value) ? (value as Value) : null
}

/** Whether a stored value is plain text, which the canvas edits in place. */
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

/**
 * A plain reading of any stored value, for the accessible name of an object
 * and wherever a value has to be one line of text: list items joined by
 * commas, dictionary entries as `key: value`, never JSON. A reference or a
 * user without anything to look its name up in reads as nothing.
 */
export function canvasPlainText(raw: unknown): string {
  const entry = propertyEntry(raw)
  const value = entry.value
  const item = (inner: unknown, type: string): string =>
    canvasPlainText(
      inner && typeof inner === 'object' && !Array.isArray(inner) && 'type' in inner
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

/** How a canvas property is stored in the object's own document. */
export function canvasStoredValue(
  property: CanvasProperty,
  value: CanvasValues[CanvasProperty],
): unknown {
  if (property === 'stroke_width') {
    return { type: 'integer', value: Math.round(Number(value)) }
  }
  if (NUMERIC.has(property)) return { type: 'float', value: Number(value) }
  // FR-CANVAS-080: colours are stored as the colour property type.
  if (property === 'fill' || property === 'stroke') {
    return { type: 'color', value: String(value) }
  }
  return { type: 'string', value: String(value) }
}

/**
 * How a canvas value is stored in the property another document already
 * holds, keeping that property's type. `undefined` when the property cannot
 * hold it, so the canvas leaves it alone.
 */
export function linkedStoredValue(
  property: CanvasProperty,
  value: CanvasValues[CanvasProperty],
  existing: unknown,
): unknown {
  if (existing === undefined || existing === null) {
    return canvasStoredValue(property, value)
  }
  const numeric = NUMERIC.has(property)
  const typed =
    typeof existing === 'object' &&
    !Array.isArray(existing) &&
    typeof (existing as { type?: unknown }).type === 'string'
  if (!typed) {
    if (typeof existing === 'string' && !numeric) return String(value)
    if (typeof existing === 'number' && numeric) return Number(value)
    return undefined
  }
  const type = (existing as { type: string }).type
  if (type === 'color' && (property === 'fill' || property === 'stroke')) {
    return { type: 'color', value: String(value) }
  }
  const entry = { type }
  if (entry.type === 'string' && !numeric) {
    return { type: 'string', value: String(value) }
  }
  if (entry.type === 'float' && numeric) {
    return { type: 'float', value: Number(value) }
  }
  if (entry.type === 'integer' && numeric) {
    return { type: 'integer', value: Math.round(Number(value)) }
  }
  return undefined
}

export interface CanvasLinkTarget {
  properties: Record<string, unknown>
  writable: boolean
}

/**
 * The object a canvas draws for a document. A property that is a reference
 * takes its value from the referenced document; a value that is missing or
 * not usable falls back to the default.
 */
export function resolveCanvasObject(
  id: DocumentId,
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
      if (!writable) locked.push(property)
      continue
    }
    links[property] = link
    const source = target(link.$ref)
    const linked = source?.properties[link.property]
    const value = readCanvasValue(property, linked)
    if (value !== null) values[property] = value
    if (property === 'text' && !isPlainTextValue(linked)) {
      // FR-CANVAS-130: shown and edited as the type it is.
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
  // A text reads from its corner unless it was aligned on purpose.
  if (values.shape === 'text') {
    if (properties.text_align === undefined) values.text_align = 'left'
    if (properties.text_valign === undefined) values.text_valign = 'top'
  }
  return {
    ...(values as unknown as CanvasValues),
    id,
    links,
    locked,
    start: readObjectRef(properties.start),
    end: readObjectRef(properties.end),
    points: readPoints(properties.points),
    group: readGroup(properties.group),
    ...(textValue !== undefined ? { textValue } : {}),
  }
}

function readGroup(raw: unknown): string | null {
  const value = storedValue(raw)
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * FR-CANVAS-110: a selection always holds whole groups. Adds to `ids` every
 * object that shares a group with one of them, in list order.
 */
export function withGroups<T extends { id: string; group: string | null }>(
  objects: readonly T[],
  ids: readonly string[],
): T['id'][] {
  const chosen = new Set(ids)
  const groups = new Set(
    objects
      .filter((object) => chosen.has(object.id) && object.group !== null)
      .map((object) => object.group),
  )
  return objects
    .filter(
      (object) =>
        chosen.has(object.id) ||
        (object.group !== null && groups.has(object.group)),
    )
    .map((object) => object.id)
}

function readObjectRef(raw: unknown): DocumentId | null {
  const value = storedValue(raw) as { $ref?: unknown } | null
  return value && typeof value === 'object' ? tryDocumentId(value.$ref) : null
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

/** How the dots of an arrow are stored: a flat list of x and y. */
export function pointsStoredValue(points: readonly Point[]): unknown {
  return {
    type: 'list',
    item_type: 'float',
    value: points.flatMap((point) => [
      roundCanvas(point.x),
      roundCanvas(point.y),
    ]),
  }
}

/**
 * FR-CANVAS-095: the ends of a copied arrow that have to be rewritten so it
 * joins the copies of its objects. Empty for anything that is not an arrow
 * between copied objects.
 */
export function remappedArrowEnds(
  properties: Record<string, unknown>,
  copyOf: (id: DocumentId) => DocumentId | undefined,
): Record<string, unknown> {
  const next: Record<string, unknown> = {}
  for (const end of ['start', 'end'] as const) {
    const id = readObjectRef(properties[end])
    const copy = id ? copyOf(id) : undefined
    if (copy) next[end] = objectRefStoredValue(copy)
  }
  return next
}

/** How the object at one end of an arrow is stored. */
export function objectRefStoredValue(id: DocumentId): unknown {
  return { type: 'reference', value: { $ref: id } }
}

// Geometry

export interface Point {
  x: number
  y: number
}

export interface Rect extends Point {
  width: number
  height: number
}

/** A point of the canvas is drawn at `point * zoom + (x, y)`. */
export interface Viewport {
  x: number
  y: number
  zoom: number
}

const CANVAS_MIN_ZOOM = 0.1
const CANVAS_MAX_ZOOM = 4

function clampZoom(zoom: number): number {
  return Math.min(CANVAS_MAX_ZOOM, Math.max(CANVAS_MIN_ZOOM, zoom))
}

export function toCanvasPoint(viewport: Viewport, screen: Point): Point {
  return {
    x: (screen.x - viewport.x) / viewport.zoom,
    y: (screen.y - viewport.y) / viewport.zoom,
  }
}

/** Change the zoom while the canvas point under `screen` stays under it. */
export function zoomAt(
  viewport: Viewport,
  screen: Point,
  zoom: number,
): Viewport {
  const next = clampZoom(zoom)
  const anchor = toCanvasPoint(viewport, screen)
  return {
    zoom: next,
    x: screen.x - anchor.x * next,
    y: screen.y - anchor.y * next,
  }
}

/**
 * FR-CANVAS-074: the viewport that keeps the point at the centre of a view
 * at its centre when the view changes size from `from` to `to`.
 */
export function recenter(
  viewport: Viewport,
  from: { width: number; height: number },
  to: { width: number; height: number },
): Viewport {
  return {
    ...viewport,
    x: viewport.x + (to.width - from.width) / 2,
    y: viewport.y + (to.height - from.height) / 2,
  }
}

/** The next zoom level a zoom button moves to, in steps of ten percent. */
export function stepZoom(zoom: number, direction: 1 | -1): number {
  const steps = Math.round(zoom * 10)
  return clampZoom((steps + direction) / 10)
}

export function rectFromPoints(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  }
}

export function rectContains(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

export function boundsOf(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const rect of rects) {
    left = Math.min(left, rect.x)
    top = Math.min(top, rect.y)
    right = Math.max(right, rect.x + rect.width)
    bottom = Math.max(bottom, rect.y + rect.height)
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

function shapeContains(
  object: Rect & { shape: CanvasShape },
  point: Point,
): boolean {
  const halfWidth = object.width / 2
  const halfHeight = object.height / 2
  const dx = point.x - (object.x + halfWidth)
  const dy = point.y - (object.y + halfHeight)
  if (Math.abs(dx) > halfWidth || Math.abs(dy) > halfHeight) return false
  if (object.shape === 'ellipse') {
    return (dx * dx) / (halfWidth * halfWidth) +
      (dy * dy) / (halfHeight * halfHeight) <=
      1
  }
  if (object.shape === 'diamond') {
    return Math.abs(dx) / halfWidth + Math.abs(dy) / halfHeight <= 1
  }
  return true
}

type Outline = Rect & { shape: CanvasShape }

/**
 * The topmost object under a point; objects are listed bottom to top. An
 * arrow is under the point when its path passes within `reach` of it.
 */
export function canvasObjectAt<T extends Outline & { id: string }>(
  objects: readonly T[],
  point: Point,
  paths: ReadonlyMap<string, readonly Point[]> = new Map(),
  reach = 6,
): T | null {
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]
    if (!object) continue
    if (object.shape === 'arrow') {
      const path = paths.get(object.id)
      if (path && distanceToPath(path, point) <= reach) return object
      continue
    }
    if (shapeContains(object, point)) return object
  }
  return null
}

function centerOf(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

/**
 * Where the line from the middle of an object towards a point leaves the
 * object's outline, pushed out by `gap`.
 */
export function outlinePoint(object: Outline, toward: Point, gap = 0): Point {
  const center = centerOf(object)
  const dx = toward.x - center.x
  const dy = toward.y - center.y
  const length = Math.hypot(dx, dy)
  if (length === 0) return center
  const halfWidth = Math.max(object.width / 2, 0.001)
  const halfHeight = Math.max(object.height / 2, 0.001)
  let scale: number
  if (object.shape === 'ellipse') {
    scale = 1 / Math.hypot(dx / halfWidth, dy / halfHeight)
  } else if (object.shape === 'diamond') {
    scale = 1 / (Math.abs(dx) / halfWidth + Math.abs(dy) / halfHeight)
  } else {
    scale = Math.min(
      dx === 0 ? Number.POSITIVE_INFINITY : halfWidth / Math.abs(dx),
      dy === 0 ? Number.POSITIVE_INFINITY : halfHeight / Math.abs(dy),
    )
  }
  const reach = scale + gap / length
  return { x: center.x + dx * reach, y: center.y + dy * reach }
}

export const CANVAS_ARROW_GAP = 4

/**
 * FR-CANVAS-090: the line an arrow draws: from the outline of its first
 * object, through its dots, to the outline of its second. Null while either
 * object is not on the canvas.
 */
export function arrowPath(
  arrow: { start: string | null; end: string | null; points: readonly Point[] },
  objects: ReadonlyMap<string, Outline>,
): Point[] | null {
  const start = arrow.start ? objects.get(arrow.start) : undefined
  const end = arrow.end ? objects.get(arrow.end) : undefined
  if (!start || !end || start.shape === 'arrow' || end.shape === 'arrow') {
    return null
  }
  const first = arrow.points[0] ?? centerOf(end)
  const last = arrow.points[arrow.points.length - 1] ?? centerOf(start)
  // Two objects on the same spot have no direction to draw a line in.
  if (arrow.points.length === 0) {
    const from = centerOf(start)
    if (from.x === first.x && from.y === first.y) return null
  }
  return [
    outlinePoint(start, first, CANVAS_ARROW_GAP),
    ...arrow.points,
    outlinePoint(end, last, CANVAS_ARROW_GAP),
  ]
}

function distanceToSegment(a: Point, b: Point, point: Point): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lengthSquared = dx * dx + dy * dy
  const along =
    lengthSquared === 0
      ? 0
      : Math.min(
          1,
          Math.max(
            0,
            ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared,
          ),
        )
  return Math.hypot(point.x - (a.x + dx * along), point.y - (a.y + dy * along))
}

export function distanceToPath(path: readonly Point[], point: Point): number {
  let nearest = Number.POSITIVE_INFINITY
  for (let index = 0; index + 1 < path.length; index += 1) {
    nearest = Math.min(
      nearest,
      distanceToSegment(path[index] as Point, path[index + 1] as Point, point),
    )
  }
  return nearest
}

/** One straight piece of a path, as a line to place and turn. */
export interface PathSegment extends Point {
  length: number
  /** Degrees, clockwise from pointing right. */
  angle: number
}

export function pathSegments(path: readonly Point[]): PathSegment[] {
  const segments: PathSegment[] = []
  for (let index = 0; index + 1 < path.length; index += 1) {
    const a = path[index] as Point
    const b = path[index + 1] as Point
    segments.push({
      x: a.x,
      y: a.y,
      length: Math.hypot(b.x - a.x, b.y - a.y),
      angle: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI,
    })
  }
  return segments
}

/** The two strokes of the head at the end of a path. */
export function arrowHead(
  path: readonly Point[],
  strokeWidth: number,
): PathSegment[] {
  const tip = path[path.length - 1]
  const before = path[path.length - 2]
  if (!tip || !before) return []
  const back = (Math.atan2(before.y - tip.y, before.x - tip.x) * 180) / Math.PI
  const length = 8 + strokeWidth * 2
  return [-26, 26].map((spread) => ({
    x: tip.x,
    y: tip.y,
    length,
    angle: back + spread,
  }))
}

export function pathBounds(path: readonly Point[]): Rect | null {
  return boundsOf(path.map((point) => ({ ...point, width: 0, height: 0 })))
}

/** The corners of a diamond of a size, clockwise from the top. */
export function diamondCorners(rect: Rect, inset = 0): Point[] {
  const a = rect.width / 2
  const b = rect.height / 2
  const side = Math.hypot(a, b)
  const x = a > 0 && b > 0 ? Math.min(a, (inset * side) / b) : 0
  const y = a > 0 && b > 0 ? Math.min(b, (inset * side) / a) : 0
  return [
    { x: rect.x + a, y: rect.y + y },
    { x: rect.x + rect.width - x, y: rect.y + b },
    { x: rect.x + a, y: rect.y + rect.height - y },
    { x: rect.x + x, y: rect.y + b },
  ]
}

/**
 * The CSS clip paths that draw a diamond of a size with an even stroke: the
 * band between the outline and the same outline moved in by the stroke
 * width, and what is left inside it. `fill` is null when the stroke leaves
 * nothing inside.
 */
export function diamondClipPaths(
  width: number,
  height: number,
  strokeWidth: number,
): { stroke: string; fill: string | null } {
  const a = width / 2
  const b = height / 2
  const point = (x: number, y: number) =>
    `${roundCanvas(x)}px ${roundCanvas(y)}px`
  const outline = (inset: { x: number; y: number }) => [
    point(a, inset.y),
    point(width - inset.x, b),
    point(a, height - inset.y),
    point(inset.x, b),
  ]
  const outer = outline({ x: 0, y: 0 })
  const side = Math.hypot(a, b)
  // Moving an edge in by the stroke width moves each corner along its axis.
  const inset =
    a > 0 && b > 0
      ? { x: (strokeWidth * side) / b, y: (strokeWidth * side) / a }
      : { x: a, y: b }
  if (strokeWidth <= 0) {
    return { stroke: 'polygon(0 0)', fill: `polygon(${outer.join(', ')})` }
  }
  if (inset.x >= a || inset.y >= b) {
    return { stroke: `polygon(${outer.join(', ')})`, fill: null }
  }
  const inner = outline(inset)
  return {
    stroke: `polygon(evenodd, ${[...outer, outer[0], ...inner, inner[0]].join(', ')})`,
    fill: `polygon(${inner.join(', ')})`,
  }
}

export const CANVAS_HANDLES = [
  'nw',
  'n',
  'ne',
  'e',
  'se',
  's',
  'sw',
  'w',
] as const
export type CanvasHandle = (typeof CANVAS_HANDLES)[number]

/**
 * Drag a resize handle of `rect` by a distance. The opposite edge stays
 * where it is and the rectangle never gets smaller than the minimum size.
 * With `keepAspect` a corner handle keeps the rectangle's proportions.
 */
export function resizeRect(
  rect: Rect,
  handle: CanvasHandle,
  dx: number,
  dy: number,
  keepAspect = false,
): Rect {
  let left = rect.x
  let top = rect.y
  let right = rect.x + rect.width
  let bottom = rect.y + rect.height
  if (handle.includes('w')) left = Math.min(left + dx, right - CANVAS_MIN_SIZE)
  if (handle.includes('e')) right = Math.max(right + dx, left + CANVAS_MIN_SIZE)
  if (handle.includes('n')) top = Math.min(top + dy, bottom - CANVAS_MIN_SIZE)
  if (handle.includes('s')) bottom = Math.max(bottom + dy, top + CANVAS_MIN_SIZE)
  if (keepAspect && handle.length === 2 && rect.width > 0 && rect.height > 0) {
    const scale = Math.max(
      (right - left) / rect.width,
      (bottom - top) / rect.height,
    )
    const width = rect.width * scale
    const height = rect.height * scale
    if (handle.includes('w')) left = right - width
    else right = left + width
    if (handle.includes('n')) top = bottom - height
    else bottom = top + height
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** Where `rect` lands when the box `from` around it is stretched to `to`. */
export function scaleRectInto(rect: Rect, from: Rect, to: Rect): Rect {
  const scaleX = from.width > 0 ? to.width / from.width : 1
  const scaleY = from.height > 0 ? to.height / from.height : 1
  return {
    x: to.x + (rect.x - from.x) * scaleX,
    y: to.y + (rect.y - from.y) * scaleY,
    width: Math.max(CANVAS_MIN_SIZE, rect.width * scaleX),
    height: Math.max(CANVAS_MIN_SIZE, rect.height * scaleY),
  }
}

export type CanvasLayerMove = 'back' | 'backward' | 'forward' | 'front'

/**
 * Move the selected objects in the stacking order, which is listed bottom to
 * top. The selected objects keep their order among themselves.
 */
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

/** A value rounded so a stored coordinate stays short. */
export function roundCanvas(value: number): number {
  return Math.round(value * 100) / 100
}

// The list of a canvas (DR-0031)

/**
 * The place of every object a canvas lists, bottom to top. The list stored
 * in the block gives each of its objects the place it has there; an entry
 * of the page document moves an object, adds one, or (null) takes one off.
 */
export function canvasOrders<T extends string>(
  base: ReadonlyArray<{ $ref: T }>,
  entries: Readonly<Record<string, number | null>> = {},
): Array<{ id: T; order: number }> {
  const orders = new Map<string, number>()
  base.forEach((object, index) => {
    if (!orders.has(object.$ref)) orders.set(object.$ref, index + 1)
  })
  for (const [id, order] of Object.entries(entries)) {
    if (order === null) orders.delete(id)
    else orders.set(id, order)
  }
  return [...orders]
    .map(([id, order]) => ({ id: id as T, order }))
    .sort(
      (left, right) =>
        left.order - right.order || (left.id < right.id ? -1 : 1),
    )
}

/**
 * The places to give the objects that were moved so that the canvas lists
 * `list`. Only the moved objects are written: each run of them is spread
 * between the places of the objects it now sits between.
 */
export function ordersForMove(
  list: readonly string[],
  moved: ReadonlySet<string>,
  orders: ReadonlyMap<string, number>,
): Record<string, number> {
  const next: Record<string, number> = {}
  let index = 0
  while (index < list.length) {
    if (!moved.has(list[index] as string)) {
      index += 1
      continue
    }
    let end = index
    while (end < list.length && moved.has(list[end] as string)) end += 1
    const below = index > 0 ? orders.get(list[index - 1] as string) : undefined
    const above = end < list.length ? orders.get(list[end] as string) : undefined
    const count = end - index
    for (let step = 0; step < count; step += 1) {
      next[list[index + step] as string] =
        below !== undefined && above !== undefined
          ? below + ((above - below) * (step + 1)) / (count + 1)
          : below !== undefined
            ? below + step + 1
            : above !== undefined
              ? above - (count - step)
              : step + 1
    }
    index = end
  }
  return next
}
