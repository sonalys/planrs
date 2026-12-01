import { tryDocumentId, type DocumentId } from './ids'
import { propertyEntry, propertyInputValue } from './properties'

/**
 * The canvas block's model (FR-CANVAS, DR-0029). An object of a canvas is a
 * document; what the canvas draws is read from that document's properties,
 * each of which is either a value of its own or a reference to a property of
 * another document.
 */

const CANVAS_SHAPES = ['rectangle', 'diamond', 'ellipse', 'text'] as const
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
}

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
}

/** New values for some canvas properties of one object. */
export interface CanvasChange {
  id: DocumentId
  values: Partial<CanvasValues>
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
  const value = propertyEntry(raw).value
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
  if (property === 'shape') {
    return (CANVAS_SHAPES as readonly unknown[]).includes(value)
      ? (value as Value)
      : null
  }
  if (property === 'text') {
    if (raw === undefined || raw === null) return null
    return propertyInputValue(raw) as Value
  }
  return isCanvasColor(value) ? (value as Value) : null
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
  const entry = propertyEntry(existing)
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
    if (
      !source?.writable ||
      linkedStoredValue(property, values[property] as never, linked) ===
        undefined
    ) {
      locked.push(property)
    }
  }
  return { ...(values as unknown as CanvasValues), id, links, locked }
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

/** The topmost object under a point; objects are listed bottom to top. */
export function canvasObjectAt<T extends Rect & { shape: CanvasShape }>(
  objects: readonly T[],
  point: Point,
): T | null {
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]
    if (object && shapeContains(object, point)) return object
  }
  return null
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
