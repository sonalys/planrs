import {
  CANVAS_BLOCK_LABELS,
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
  readCanvasBlock,
} from './canvasBlock'
import { tryDocumentId, type DocumentId } from '@/lib/models/ids'
import { propertyEntry, propertyInputValue, propertyLabel } from '@/lib/models/page/properties'

/**
 * The canvas block's model (FR-CANVAS, DR-0029). An object of a canvas is a
 * document; what the canvas draws is read from that document's properties,
 * each of which is either a value of its own or a reference to a property of
 * another document.
 */

// `block` is a block object (FR-CANVAS-173, DR-0057): its content is in the
// document's `block` property. Its outline is a rectangle (FR-CANVAS-178).
const CANVAS_SHAPES = [
  'rectangle',
  'diamond',
  'ellipse',
  'arrow',
  'text',
  'block',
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
  'scale',
] as const
export type CanvasProperty = (typeof CANVAS_PROPERTIES)[number]

export interface CanvasValues {
  shape: CanvasShape
  x: number
  y: number
  width: number
  height: number
  text: string
  fill: CanvasInk | 'transparent'
  stroke: CanvasInk
  stroke_width: number
  /** FR-CANVAS-158: `none` draws no outline around a shape. */
  stroke_style: 'none' | 'solid' | 'dashed' | 'dotted'
  corner: 'round' | 'sharp'
  text_align: 'left' | 'center' | 'right'
  text_valign: 'top' | 'middle' | 'bottom'
  /**
   * FR-CANVAS-200: how much a block object's top bar and content are
   * enlarged in its box, between `CANVAS_MIN_SCALE` and `CANVAS_MAX_SCALE`.
   * Any other shape is drawn at 1.
   */
  scale: number
}

/** The values each canvas property with a fixed set of choices may take. */
const CANVAS_CHOICES = {
  shape: CANVAS_SHAPES,
  stroke_style: ['none', 'solid', 'dashed', 'dotted'],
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
  /**
   * FR-CANVAS-097: the connection point each end is attached at; null when
   * the end is attached to its object without a point.
   */
  start_anchor: CanvasAnchor | null
  end_anchor: CanvasAnchor | null
  points: Point[]
  /** FR-CANVAS-110: the group the object belongs to, if any. */
  group: string | null
  /**
   * FR-CANVAS-130: the typed value the text shows when it is linked to a
   * property that is not plain text, such as a list or a date, or when the
   * object's own text is a list or a dictionary (FR-CANVAS-184). `text` then
   * holds a plain reading of it.
   */
  textValue?: unknown
  /**
   * FR-CANVAS-175: a block object's kind and content. Present only when the
   * shape is `block`; an object whose value cannot be read is drawn as a
   * rectangle instead.
   */
  block?: CanvasBlockValue | null
  /**
   * FR-CANVAS-191: the name a block object is given in its top bar, kept in
   * its document's `title`. Present only on a block object; a list or a
   * dictionary is named by it, any other kind by its text.
   */
  title?: string
}

/** New values for some canvas properties of one object. */
export interface CanvasChange {
  id: DocumentId
  /**
   * `group: null` takes the object out of its group; an anchor of null
   * attaches that end of an arrow without a point.
   */
  values: Partial<CanvasValues> & {
    points?: Point[]
    group?: string | null
    start?: DocumentId
    end?: DocumentId
    start_anchor?: CanvasAnchor | null
    end_anchor?: CanvasAnchor | null
  }
}

/** What a new object starts with; an arrow also names its two objects. */
export type CanvasObjectInit = Partial<CanvasValues> & {
  start?: DocumentId
  end?: DocumentId
  start_anchor?: CanvasAnchor
  end_anchor?: CanvasAnchor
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
  scale: 'Scale',
}

/**
 * The named inks of the canvas (FR-CANVAS-144, DR-0044). An object stores an
 * ink's name, never a colour; each ink has a stroke and a background colour
 * for the light scheme and another pair for the dark one, kept in `app.css`
 * as `--ink-<name>-stroke` and `--ink-<name>-fill`.
 */
export const CANVAS_INKS = [
  { name: 'ink', label: 'Ink' },
  { name: 'grey', label: 'Grey' },
  { name: 'red', label: 'Red' },
  { name: 'pink', label: 'Pink' },
  { name: 'purple', label: 'Purple' },
  { name: 'violet', label: 'Violet' },
  { name: 'indigo', label: 'Indigo' },
  { name: 'blue', label: 'Blue' },
  { name: 'cyan', label: 'Cyan' },
  { name: 'teal', label: 'Teal' },
  { name: 'green', label: 'Green' },
  { name: 'lime', label: 'Lime' },
  { name: 'yellow', label: 'Yellow' },
  { name: 'orange', label: 'Orange' },
] as const
export type CanvasInk = (typeof CANVAS_INKS)[number]['name']

const INK_NAMES: ReadonlySet<string> = new Set(
  CANVAS_INKS.map((ink) => ink.name),
)

function isCanvasInk(value: unknown): value is CanvasInk {
  return typeof value === 'string' && INK_NAMES.has(value)
}

/**
 * What draws an ink as a stroke or as a background, in the variant for the
 * scheme in use (FR-CANVAS-143); no background is `transparent`.
 */
export function canvasPaint(
  ink: CanvasInk | 'transparent',
  part: 'stroke' | 'fill',
): string {
  return ink === 'transparent' ? 'transparent' : `var(--ink-${ink}-${part})`
}

/**
 * FR-CANVAS-166: the background an object added from a page gets, the ink
 * the canvas's objects use least as a background. Only the colours count:
 * Ink and Grey are left out. A tie goes to the first in the palette.
 */
export function leastUsedInk(objects: readonly CanvasValues[]): CanvasInk {
  const colours = CANVAS_INKS.map((ink) => ink.name).filter(
    (name) => name !== 'ink' && name !== 'grey',
  )
  const uses = new Map<CanvasInk, number>(colours.map((name) => [name, 0]))
  for (const object of objects) {
    if (object.shape === 'arrow' || object.fill === 'transparent') continue
    const count = uses.get(object.fill)
    if (count !== undefined) uses.set(object.fill, count + 1)
  }
  let least = colours[0] as CanvasInk
  for (const name of colours) {
    if ((uses.get(name) ?? 0) < (uses.get(least) ?? 0)) least = name
  }
  return least
}

export const CANVAS_STROKE_WIDTHS = [1, 2, 4] as const

/** The looks the style panel chooses for the next object (FR-CANVAS-035). */
export type CanvasStyle = Pick<
  CanvasValues,
  | 'stroke'
  | 'fill'
  | 'stroke_width'
  | 'stroke_style'
  | 'corner'
  | 'text_align'
  | 'text_valign'
>

const CANVAS_STYLE_PROPERTIES = [
  'stroke',
  'fill',
  'stroke_width',
  'stroke_style',
  'corner',
  'text_align',
  'text_valign',
] as const satisfies ReadonlyArray<keyof CanvasStyle>

/**
 * FR-CANVAS-167: a remembered style read back from the device. Storage can
 * hold anything, from an older build or edited by hand, so each look is
 * checked and one that is not a choice the panel offers is the default.
 */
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

const CANVAS_MIN_SIZE = 24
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
  // FR-CANVAS-145: the Ink stroke and no background.
  fill: 'transparent',
  stroke: 'ink',
  stroke_width: 2,
  stroke_style: 'solid',
  corner: 'round',
  text_align: 'center',
  text_valign: 'middle',
  scale: 1,
}

/** FR-CANVAS-200: the smallest and the largest scale of a block object. */
export const CANVAS_MIN_SCALE = 0.25
export const CANVAS_MAX_SCALE = 4

/** FR-CANVAS-200: a scale kept between 25% and 400%. */
export function clampCanvasScale(scale: number): number {
  return Math.min(CANVAS_MAX_SCALE, Math.max(CANVAS_MIN_SCALE, scale))
}

const NUMERIC = new Set<CanvasProperty>([
  'x',
  'y',
  'width',
  'height',
  'stroke_width',
  'scale',
])

/**
 * FR-CANVAS-211: whether a document property of `fieldType` can be linked to
 * canvas `property` without breaking how the canvas reads or writes it.
 */
export function isCompatibleCanvasPropertyType(
  property: CanvasProperty,
  fieldType: string,
): boolean {
  if (property === 'text') return true
  if (NUMERIC.has(property)) {
    return fieldType === 'integer' || fieldType === 'float'
  }
  if (property === 'fill' || property === 'stroke') {
    return fieldType === 'string' || fieldType === 'color'
  }
  return fieldType === 'string'
}

const LINKED_TITLE_EMOJI =
  /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*\s+)/u

/**
 * FR-CANVAS-212: separates a leading page icon emoji (such as `📄 `) from a
 * page's editable title text so editing a linked title on a canvas does not
 * expose or strip the page's icon.
 */
export function splitLinkedPageTitle(raw: string): {
  prefix: string
  title: string
} {
  const match = raw.match(LINKED_TITLE_EMOJI)
  if (!match) return { prefix: '', title: raw }
  const prefix = match[1] ?? ''
  return { prefix, title: raw.slice(prefix.length) }
}

/**
 * FR-CANVAS-212: restores a page's icon prefix when committing an edited
 * linked title, unless the writer explicitly typed a leading emoji icon.
 */
export function joinLinkedPageTitle(
  prefix: string,
  nextTitle: string,
): string {
  if (!prefix) return nextTitle
  if (LINKED_TITLE_EMOJI.test(nextTitle)) return nextTitle
  return `${prefix}${nextTitle.trim() === '' ? 'Untitled' : nextTitle}`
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
  // FR-CANVAS-144, FR-CANVAS-145: an ink's name; anything else is the default.
  if (property === 'fill' && value === 'transparent') return value as Value
  return isCanvasInk(value) ? (value as Value) : null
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
  // FR-CANVAS-200: a scale is kept between 25% and 400%.
  if (property === 'scale') {
    return { type: 'float', value: clampCanvasScale(Number(value)) }
  }
  if (NUMERIC.has(property)) return { type: 'float', value: Number(value) }
  // FR-CANVAS-144: an ink is stored by its name, as text.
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
  // FR-CANVAS-200: a scale is kept between 25% and 400%.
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
  // A colour property cannot hold an ink's name (FR-CANVAS-055).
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
      // FR-CANVAS-184: a list or dictionary of the object's own is shown and
      // edited as the type it is, as a linked one is.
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
  // FR-CANVAS-165: an arrow always has a line.
  if (values.shape === 'arrow') {
    values.stroke_style = arrowLineStyle(
      values.stroke_style as CanvasValues['stroke_style'],
    )
  }
  // FR-CANVAS-175: a block object whose value cannot be read is drawn as a
  // rectangle, so it can still be seen, moved, and removed.
  const block =
    values.shape === 'block'
      ? readCanvasBlock(properties[CANVAS_BLOCK_PROPERTY])
      : null
  if (values.shape === 'block' && !block) values.shape = 'rectangle'
  // FR-CANVAS-200: only a block object is drawn at a scale.
  if (values.shape !== 'block') values.scale = 1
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
    ...(textValue !== undefined ? { textValue } : {}),
    ...(block
      ? {
          block,
          title: typeof properties.title === 'string' ? properties.title : '',
        }
      : {}),
  }
}

/**
 * FR-CANVAS-191: whether a block object's name is kept apart from its text:
 * the text of a list or a dictionary is its value, not its name.
 */
export function canvasBlockNamedApart(block: CanvasBlockValue): boolean {
  return block.type === 'list' || block.type === 'dict'
}

/**
 * FR-CANVAS-175, FR-CANVAS-191: the title in a block object's top bar. A
 * list or a dictionary is named by its title, else by the property its value
 * is read from, else by its kind; any other kind by its text, else its kind.
 */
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
  return object.text.trim() === '' ? CANVAS_BLOCK_LABELS[block.type] : object.text
}

/** Whether a stored value is a typed list or dictionary. */
function isCollectionValue(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const type = (raw as { type?: unknown }).type
  return type === 'list' || type === 'dict'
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

/**
 * FR-CANVAS-097: the connection points of a shape, clockwise from the top
 * (DR-0034).
 */
export const CANVAS_ANCHORS = [
  'n',
  'ne',
  'e',
  'se',
  's',
  'sw',
  'w',
  'nw',
] as const
export type CanvasAnchor = (typeof CANVAS_ANCHORS)[number]

function isCanvasAnchor(value: unknown): value is CanvasAnchor {
  return (CANVAS_ANCHORS as readonly unknown[]).includes(value)
}

/** An unknown or missing anchor attaches the end without a point. */
function readAnchor(raw: unknown): CanvasAnchor | null {
  const value = storedValue(raw)
  return isCanvasAnchor(value) ? value : null
}

/** How the connection point at one end of an arrow is stored. */
export function anchorStoredValue(anchor: CanvasAnchor): unknown {
  return { type: 'string', value: anchor }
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

/**
 * FR-CANVAS-064: what a viewer is looking at: the canvas point at the centre
 * of a view of a size, and the zoom.
 */
export function viewOf(
  viewport: Viewport,
  size: { width: number; height: number },
): { x: number; y: number; zoom: number } {
  const center = toCanvasPoint(viewport, {
    x: size.width / 2,
    y: size.height / 2,
  })
  return {
    x: roundCanvas(center.x),
    y: roundCanvas(center.y),
    zoom: Math.round(viewport.zoom * 1000) / 1000,
  }
}

/**
 * FR-CANVAS-065: the viewport of a view of a size that looks at what another
 * viewer looks at: their centre point at its centre, at their zoom.
 */
export function followViewport(
  view: { x: number; y: number; zoom: number },
  size: { width: number; height: number },
): Viewport {
  const zoom = clampZoom(view.zoom)
  return {
    zoom,
    x: size.width / 2 - view.x * zoom,
    y: size.height / 2 - view.y * zoom,
  }
}

/**
 * FR-CANVAS-194: the viewport of a view of a size that shows `bounds` at its
 * centre, zooming out (never in) until they fit inside `margin` pixels of
 * each edge, within the zoom limits.
 */
export function revealViewport(
  viewport: Viewport,
  bounds: Rect,
  size: { width: number; height: number },
  margin = 32,
  /** The height at the top of the view that controls cover (the toolbar). */
  top = 0,
): Viewport {
  const height = Math.max(1, size.height - top)
  const fit = Math.min(
    Math.max(1, size.width - margin * 2) / Math.max(1, bounds.width),
    Math.max(1, height - margin * 2) / Math.max(1, bounds.height),
  )
  const zoom = clampZoom(Math.min(viewport.zoom, fit))
  return {
    zoom,
    x: size.width / 2 - (bounds.x + bounds.width / 2) * zoom,
    y: top + height / 2 - (bounds.y + bounds.height / 2) * zoom,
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

/** FR-CANVAS-099: how near, in screen pixels, a dragged end catches a point. */
export const CANVAS_ANCHOR_REACH = 16

/** The side of a shape a line leaves or reaches it through. */
type Side = 'n' | 'e' | 's' | 'w'

const SIDE_STEP: Record<Side, Point> = {
  n: { x: 0, y: -1 },
  e: { x: 1, y: 0 },
  s: { x: 0, y: 1 },
  w: { x: -1, y: 0 },
}

const OPPOSITE: Record<Side, Side> = { n: 's', e: 'w', s: 'n', w: 'e' }

/** A corner point may be left along either of the sides it joins. */
const ANCHOR_SIDES: Record<CanvasAnchor, readonly Side[]> = {
  n: ['n'],
  ne: ['n', 'e'],
  e: ['e'],
  se: ['s', 'e'],
  s: ['s'],
  sw: ['s', 'w'],
  w: ['w'],
  nw: ['n', 'w'],
}

/** Which way an anchor faces: -1, 0, or 1 along each axis. */
export function anchorFacing(anchor: CanvasAnchor): Point {
  return {
    x: anchor.endsWith('e') ? 1 : anchor.endsWith('w') ? -1 : 0,
    y: anchor.startsWith('s') ? 1 : anchor.startsWith('n') ? -1 : 0,
  }
}

/**
 * FR-CANVAS-097: where a connection point lies on a shape's outline. The
 * points between the four sides are the corners of a rectangle, the middles
 * of a diamond's sides, and the points of an ellipse halfway round.
 */
export function anchorPoint(object: Outline, anchor: CanvasAnchor): Point {
  const facing = anchorFacing(anchor)
  let { x, y } = facing
  if (x !== 0 && y !== 0) {
    if (object.shape === 'ellipse') {
      x *= Math.SQRT1_2
      y *= Math.SQRT1_2
    } else if (object.shape === 'diamond') {
      x /= 2
      y /= 2
    }
  }
  return {
    x: object.x + (object.width * (1 + x)) / 2,
    y: object.y + (object.height * (1 + y)) / 2,
  }
}

/**
 * FR-CANVAS-099: the connection point nearest to a point, within `reach`,
 * of the shapes that are not arrows; the topmost shape wins a tie.
 */
export function nearestAnchor<T extends Outline & { id: string }>(
  objects: readonly T[],
  point: Point,
  reach: number,
): { object: T; anchor: CanvasAnchor } | null {
  let found: { object: T; anchor: CanvasAnchor } | null = null
  let nearest = reach
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]
    if (!object || object.shape === 'arrow') continue
    for (const anchor of CANVAS_ANCHORS) {
      const at = anchorPoint(object, anchor)
      const distance = Math.hypot(at.x - point.x, at.y - point.y)
      if (distance < nearest || (found === null && distance <= reach)) {
        found = { object, anchor }
        nearest = distance
      }
    }
  }
  return found
}

/** One end of an arrow: an object and its point, or a free point. */
export type ArrowEnd = { object: Outline; anchor: CanvasAnchor | null } | Point

/** A place a route may start or finish, and the side it must pass. */
interface Port {
  point: Point
  side: Side | null
  owner: Outline | null
}

function moved(point: Point, side: Side, distance: number): Point {
  const step = SIDE_STEP[side]
  return { x: point.x + step.x * distance, y: point.y + step.y * distance }
}

/**
 * The ends touch the outline at their point. An end without a point may use
 * the middle of any side.
 */
function portsOf(end: ArrowEnd): Port[] {
  if (!('object' in end)) return [{ point: end, side: null, owner: null }]
  const anchors = end.anchor ? [end.anchor] : (['n', 'e', 's', 'w'] as const)
  return anchors.flatMap((anchor) =>
    ANCHOR_SIDES[anchor].map((side) => ({
      point: anchorPoint(end.object, anchor),
      side,
      owner: end.object,
    })),
  )
}

// How far a line runs straight out of a side before it may turn, how far a
// route keeps from the arrow's objects, what a turn costs in length, and what
// a route that breaks FR-CANVAS-098 costs.
const ROUTE_STUB = 20
const ROUTE_CLEAR = 12
const ROUTE_TURN = 24
const ROUTE_HUG = 200
const ROUTE_FAULT = 100_000

function sideOf(a: Point, b: Point): Side | null {
  if (a.x === b.x && a.y === b.y) return null
  if (Math.abs(b.x - a.x) >= Math.abs(b.y - a.y)) return b.x > a.x ? 'e' : 'w'
  return b.y > a.y ? 's' : 'n'
}

/** Drops repeated points and the middle of three in line one way. */
function simplified(route: readonly Point[]): Point[] {
  const kept: Point[] = []
  for (const point of route) {
    const last = kept[kept.length - 1]
    if (last && last.x === point.x && last.y === point.y) continue
    const before = kept[kept.length - 2]
    if (before && last && sideOf(before, last) === sideOf(last, point)) {
      kept[kept.length - 1] = point
      continue
    }
    kept.push(point)
  }
  return kept
}

/**
 * Whether a horizontal or vertical stretch passes through a shape grown by
 * `margin` on every side. Touching the outline does not count.
 */
function crosses(a: Point, b: Point, object: Outline, margin: number): boolean {
  const halfWidth = object.width / 2 + margin
  const halfHeight = object.height / 2 + margin
  if (halfWidth <= 0 || halfHeight <= 0) return false
  const center = centerOf(object)
  const horizontal = a.y === b.y
  const across = horizontal
    ? Math.abs(a.y - center.y) / halfHeight
    : Math.abs(a.x - center.x) / halfWidth
  if (across >= 1) return false
  let reach = horizontal ? halfWidth : halfHeight
  if (object.shape === 'ellipse') reach *= Math.sqrt(1 - across * across)
  else if (object.shape === 'diamond') reach *= 1 - across
  const middle = horizontal ? center.x : center.y
  const from = horizontal ? Math.min(a.x, b.x) : Math.min(a.y, b.y)
  const to = horizontal ? Math.max(a.x, b.x) : Math.max(a.y, b.y)
  const slack = 0.5
  return to > middle - reach + slack && from < middle + reach - slack
}

/** Every route of the shapes DR-0034 allows between two ports. */
function candidateRoutes(a: Port, b: Port, around: Rect | null): Point[][] {
  const aOut = a.side ? moved(a.point, a.side, ROUTE_STUB) : a.point
  const bOut = b.side ? moved(b.point, b.side, ROUTE_STUB) : b.point
  const xs = new Set([(a.point.x + b.point.x) / 2, (aOut.x + bOut.x) / 2])
  const ys = new Set([(a.point.y + b.point.y) / 2, (aOut.y + bOut.y) / 2])
  if (around) {
    xs.add(around.x - ROUTE_STUB)
    xs.add(around.x + around.width + ROUTE_STUB)
    ys.add(around.y - ROUTE_STUB)
    ys.add(around.y + around.height + ROUTE_STUB)
  }
  const routes: Point[][] = []
  for (const [from, to] of [
    [a.point, b.point],
    [aOut, bOut],
  ] as const) {
    const inner: Point[][] = [
      [from, { x: to.x, y: from.y }, to],
      [from, { x: from.x, y: to.y }, to],
    ]
    for (const x of xs) inner.push([from, { x, y: from.y }, { x, y: to.y }, to])
    for (const y of ys) inner.push([from, { x: from.x, y }, { x: to.x, y }, to])
    for (const route of inner) {
      routes.push(simplified([a.point, ...route, b.point]))
    }
  }
  return routes
}

/** FR-CANVAS-098: what a route costs; lower is better. */
function routeCost(
  route: readonly Point[],
  a: Port,
  b: Port,
  obstacles: readonly Outline[],
  incoming: Side | null,
): number {
  const count = route.length - 1
  // A route with nothing to draw loses to any route that can be seen.
  if (count < 1) return ROUTE_FAULT * 10
  let cost = ROUTE_TURN * (count - 1)
  let previous: Side | null = incoming
  for (let index = 0; index < count; index += 1) {
    const from = route[index] as Point
    const to = route[index + 1] as Point
    const side = sideOf(from, to) as Side
    cost += Math.abs(to.x - from.x) + Math.abs(to.y - from.y)
    if (index === 0 && a.side && side !== a.side) cost += ROUTE_FAULT
    if (index === count - 1 && b.side && side !== OPPOSITE[b.side]) {
      cost += ROUTE_FAULT
    }
    if (previous && side === OPPOSITE[previous]) cost += ROUTE_FAULT
    previous = side
    for (const object of obstacles) {
      // A stretch that leaves or reaches an object starts on its outline.
      if (index === 0 && object === a.owner) continue
      if (index === count - 1 && object === b.owner) continue
      if (crosses(from, to, object, 0)) cost += ROUTE_FAULT
      else if (crosses(from, to, object, ROUTE_CLEAR)) cost += ROUTE_HUG
    }
  }
  return cost
}

function bestRoute(
  froms: readonly Port[],
  tos: readonly Port[],
  obstacles: readonly Outline[],
  incoming: Side | null,
): Point[] {
  const around = boundsOf(obstacles)
  let best: Point[] | null = null
  let lowest = Number.POSITIVE_INFINITY
  for (const a of froms) {
    for (const b of tos) {
      for (const route of candidateRoutes(a, b, around)) {
        const cost = routeCost(route, a, b, obstacles, incoming)
        if (cost < lowest) {
          best = route
          lowest = cost
        }
      }
    }
  }
  const from = froms[0]?.point ?? { x: 0, y: 0 }
  return best ?? [from, tos[0]?.point ?? from]
}

/**
 * The line of an arrow, and for each of its stretches the index of the dot
 * it runs to (the number of dots for the stretches after the last one), so a
 * dot pulled out of a stretch is put in the right place.
 */
export interface ArrowRoute {
  path: Point[]
  legs: number[]
}

/**
 * FR-CANVAS-097, FR-CANVAS-098: the route of an arrow from one end, through
 * its dots, to the other, as horizontal and vertical stretches.
 */
export function routeArrow(
  start: ArrowEnd,
  dots: readonly Point[],
  end: ArrowEnd,
): ArrowRoute {
  const obstacles = [start, end].flatMap((entry) =>
    'object' in entry ? [entry.object] : [],
  )
  const stops = [
    ...dots.map((dot) => [{ point: dot, side: null, owner: null }]),
    portsOf(end),
  ]
  const path: Point[] = []
  const legs: number[] = []
  let froms = portsOf(start)
  let incoming: Side | null = null
  stops.forEach((tos, leg) => {
    const route = bestRoute(froms, tos, obstacles, incoming)
    if (path.length === 0 && route[0]) path.push(route[0])
    for (let index = 1; index < route.length; index += 1) {
      path.push(route[index] as Point)
      legs.push(leg)
    }
    const last = route[route.length - 1] as Point
    incoming = sideOf(route[route.length - 2] ?? last, last) ?? incoming
    froms = [{ point: last, side: null, owner: null }]
  })
  return { path, legs }
}

/**
 * FR-CANVAS-090: the route an arrow draws between its two objects. Null
 * while either object is not on the canvas.
 */
export function arrowRoute(
  arrow: {
    start: string | null
    end: string | null
    points: readonly Point[]
    start_anchor?: CanvasAnchor | null
    end_anchor?: CanvasAnchor | null
  },
  objects: ReadonlyMap<string, Outline>,
): ArrowRoute | null {
  const start = arrow.start ? objects.get(arrow.start) : undefined
  const end = arrow.end ? objects.get(arrow.end) : undefined
  if (!start || !end || start.shape === 'arrow' || end.shape === 'arrow') {
    return null
  }
  return routeArrow(
    { object: start, anchor: arrow.start_anchor ?? null },
    arrow.points,
    { object: end, anchor: arrow.end_anchor ?? null },
  )
}

/** FR-CANVAS-090: the line an arrow draws, as a list of points. */
export function arrowPath(
  arrow: Parameters<typeof arrowRoute>[0],
  objects: ReadonlyMap<string, Outline>,
): Point[] | null {
  return arrowRoute(arrow, objects)?.path ?? null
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

/**
 * FR-CANVAS-177: `rect` made at least `min` in size. The edges the handle
 * moves give way; the opposite edges stay where they are.
 */
export function atLeastSize(
  rect: Rect,
  min: { width: number; height: number },
  handle: CanvasHandle,
): Rect {
  const next = { ...rect }
  if (next.width < min.width) {
    if (handle.includes('w')) next.x = rect.x + rect.width - min.width
    next.width = min.width
  }
  if (next.height < min.height) {
    if (handle.includes('n')) next.y = rect.y + rect.height - min.height
    next.height = min.height
  }
  return next
}

/**
 * FR-CANVAS-200: drag a corner handle of a box holding block objects at
 * `scales` by a distance. The box keeps its proportions and the opposite
 * corner stays where it is; `factor` is what the box and every scale are
 * multiplied by, and stops where a scale would leave 25%–400%.
 */
export function scaleBlockRect(
  rect: Rect,
  handle: CanvasHandle,
  dx: number,
  dy: number,
  scales: readonly number[],
): { box: Rect; factor: number } {
  const dragged = resizeRect(rect, handle, dx, dy, true)
  let factor = rect.width > 0 ? dragged.width / rect.width : 1
  if (scales.length > 0) {
    factor = Math.min(
      CANVAS_MAX_SCALE / Math.max(...scales),
      Math.max(CANVAS_MIN_SCALE / Math.min(...scales), factor),
    )
  }
  const width = rect.width * factor
  const height = rect.height * factor
  return {
    box: {
      x: handle.includes('w') ? rect.x + rect.width - width : rect.x,
      y: handle.includes('n') ? rect.y + rect.height - height : rect.y,
      width,
      height,
    },
    factor,
  }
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

/**
 * FR-CANVAS-164, FR-CANVAS-165: the line an arrow is drawn with for a
 * border style; an arrow without a line would be a head alone, so None is
 * drawn solid.
 */
export function arrowLineStyle(
  style: CanvasValues['stroke_style'],
): Exclude<CanvasValues['stroke_style'], 'none'> {
  return style === 'none' ? 'solid' : style
}

/**
 * FR-CANVAS-161, FR-CANVAS-162: a box of a new size that keeps the point
 * its text is aligned to where it was: the left, centre, or right of the box
 * across, and its top, middle, or bottom down. A box of no size is that
 * point itself.
 */
export function fitTextBox(
  box: Rect,
  size: { width: number; height: number },
  align: CanvasValues['text_align'],
  valign: CanvasValues['text_valign'],
): Rect {
  const across = { left: 0, center: 0.5, right: 1 }[align]
  const down = { top: 0, middle: 0.5, bottom: 1 }[valign]
  return {
    x: box.x + (box.width - size.width) * across,
    y: box.y + (box.height - size.height) * down,
    width: size.width,
    height: size.height,
  }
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
