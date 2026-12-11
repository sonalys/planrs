import {
  CANVAS_BLOCK_LABELS,
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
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
import { tryDocumentId, type DocumentId } from '@/lib/models/ids'
import {
  propertyEntry,
  propertyInputValue,
  propertyLabel,
} from '@/lib/models/page/properties'

/**
 * Linked property resolution, serialization, grouping, and canvas list order
 * (FR-CANVAS, DR-0029, DR-0031, DR-0057).
 */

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

const NUMERIC = new Set<CanvasProperty>([
  'x',
  'y',
  'width',
  'height',
  'stroke_width',
  'scale',
])

/**
 * FR-CANVAS-211, FR-CANVAS-231, FR-CANVAS-232: whether a document property of
 * `fieldType` can be linked to canvas `property` without breaking how the
 * canvas reads or writes it. Position and size properties cannot be linked.
 */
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
  // FR-CANVAS-229: a text object without an explicit `text_color` falls back
  // to its stored `stroke` ink if one was written (e.g. older text objects).
  if (
    values.shape === 'text' &&
    properties.text_color === undefined &&
    properties.stroke !== undefined
  ) {
    values.text_color = values.stroke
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

/** An unknown or missing anchor attaches the end without a point. */
function readAnchor(raw: unknown): CanvasAnchor | null {
  const value = storedValue(raw)
  return isCanvasAnchor(value) ? value : null
}

/** How the connection point at one end of an arrow is stored. */
export function anchorStoredValue(anchor: CanvasAnchor): unknown {
  return { type: 'string', value: anchor }
}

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
