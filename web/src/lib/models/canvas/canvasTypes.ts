import type { CanvasBlockValue } from './canvasBlock'
import type { CanvasObjectId, DocumentId } from '@/lib/models/ids'

/**
 * Core canvas types, constants, named inks, and style primitives
 * (FR-CANVAS, DR-0029, DR-0044, DR-0057).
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
  'text_color',
  'font_size',
  'stroke_width',
  'stroke_style',
  'arrow_style',
  'corner',
  'text_align',
  'text_valign',
  'scale',
] as const
export type CanvasProperty = (typeof CANVAS_PROPERTIES)[number]

/** FR-CANVAS-231, FR-CANVAS-232: canvas properties that may link to a page property (position/size excluded). */
const CANVAS_LINKABLE_PROPERTIES = [
  'text',
  'fill',
  'stroke',
  'text_color',
] as const satisfies ReadonlyArray<CanvasProperty>
type CanvasLinkableProperty = (typeof CANVAS_LINKABLE_PROPERTIES)[number]

export function isLinkableCanvasProperty(
  property: CanvasProperty,
): property is CanvasLinkableProperty {
  return (CANVAS_LINKABLE_PROPERTIES as readonly string[]).includes(property)
}

/** FR-CANVAS-229: offered canvas text sizes with pixel font size and line height. */
export const CANVAS_FONT_SIZES = [
  { value: 's', label: 'Small text', short: 'S', px: 13, lineHeight: 18 },
  { value: 'm', label: 'Medium text', short: 'M', px: 16, lineHeight: 20 },
  { value: 'l', label: 'Large text', short: 'L', px: 22, lineHeight: 28 },
  { value: 'xl', label: 'Extra large text', short: 'XL', px: 30, lineHeight: 36 },
] as const
export type CanvasFontSize = (typeof CANVAS_FONT_SIZES)[number]['value']

export function canvasFontMetrics(size: CanvasFontSize): {
  px: number
  lineHeight: number
} {
  return (
    CANVAS_FONT_SIZES.find((entry) => entry.value === size) ??
    CANVAS_FONT_SIZES[1]
  )
}

/** FR-CANVAS-228: offered arrow bend / routing styles. */
export const CANVAS_ARROW_STYLES = [
  {
    value: 'straight',
    label: 'Straight arrow',
    shortLabel: 'Straight',
    key: '1',
    icon: 'arrow-straight',
  },
  {
    value: 'curved',
    label: 'Curved arrow',
    shortLabel: 'Curved',
    key: '2',
    icon: 'arrow-curved',
  },
  {
    value: 'elbow',
    label: 'Elbow arrow',
    shortLabel: 'Elbow',
    key: '3',
    icon: 'arrow-elbow',
  },
] as const
export type CanvasArrowStyle = (typeof CANVAS_ARROW_STYLES)[number]['value']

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

export function isCanvasAnchor(value: unknown): value is CanvasAnchor {
  return (CANVAS_ANCHORS as readonly unknown[]).includes(value)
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

export type CanvasLayerMove = 'back' | 'backward' | 'forward' | 'front'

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

export function isCanvasInk(value: unknown): value is CanvasInk {
  return typeof value === 'string' && INK_NAMES.has(value)
}

export interface CanvasValues {
  shape: CanvasShape
  x: number
  y: number
  width: number
  height: number
  text: string
  fill: CanvasInk | 'transparent'
  stroke: CanvasInk
  /** FR-CANVAS-229: independent text ink (separate from border stroke). */
  text_color: CanvasInk
  /** FR-CANVAS-229: text size token (`s` | `m` | `l` | `xl`). */
  font_size: CanvasFontSize
  stroke_width: number
  /** FR-CANVAS-158: `none` draws no outline around a shape. */
  stroke_style: 'none' | 'solid' | 'dashed' | 'dotted'
  /** FR-CANVAS-228: arrow bend / routing style (`straight` | `curved` | `elbow`). */
  arrow_style: CanvasArrowStyle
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
export const CANVAS_CHOICES = {
  shape: CANVAS_SHAPES,
  font_size: ['s', 'm', 'l', 'xl'],
  stroke_style: ['none', 'solid', 'dashed', 'dotted'],
  arrow_style: ['straight', 'curved', 'elbow'],
  corner: ['round', 'sharp'],
  text_align: ['left', 'center', 'right'],
  text_valign: ['top', 'middle', 'bottom'],
} as const satisfies Partial<Record<CanvasProperty, readonly string[]>>

export interface CanvasLink {
  $ref: DocumentId
  property: string
}

export interface CanvasObject extends CanvasValues {
  id: CanvasObjectId
  /** The canvas properties that are read from another document. */
  links: Partial<Record<CanvasProperty, CanvasLink>>
  /** The canvas properties the viewer cannot change from the canvas. */
  locked: CanvasProperty[]
  /** An arrow: the objects it leaves and reaches, and the dots it passes. */
  start: CanvasObjectId | null
  end: CanvasObjectId | null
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
  id: CanvasObjectId
  /**
   * `group: null` takes the object out of its group; an anchor of null
   * attaches that end of an arrow without a point.
   */
  values: Partial<CanvasValues> & {
    points?: Point[]
    group?: string | null
    start?: CanvasObjectId
    end?: CanvasObjectId
    start_anchor?: CanvasAnchor | null
    end_anchor?: CanvasAnchor | null
  }
}

/** What a new object starts with; an arrow also names its two objects. */
export type CanvasObjectInit = Partial<CanvasValues> & {
  start?: CanvasObjectId
  end?: CanvasObjectId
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
  text_color: 'Text colour',
  font_size: 'Text size',
  stroke_width: 'Stroke width',
  stroke_style: 'Stroke style',
  arrow_style: 'Arrow bend',
  corner: 'Corners',
  text_align: 'Text align',
  text_valign: 'Vertical align',
  scale: 'Scale',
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
  | 'text_color'
  | 'font_size'
  | 'stroke_width'
  | 'stroke_style'
  | 'arrow_style'
  | 'corner'
  | 'text_align'
  | 'text_valign'
>

export const CANVAS_STYLE_PROPERTIES = [
  'stroke',
  'fill',
  'text_color',
  'font_size',
  'stroke_width',
  'stroke_style',
  'arrow_style',
  'corner',
  'text_align',
  'text_valign',
] as const satisfies ReadonlyArray<keyof CanvasStyle>

export const CANVAS_MIN_SIZE = 24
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
  text_color: 'ink',
  font_size: 'm',
  stroke_width: 2,
  stroke_style: 'solid',
  arrow_style: 'elbow',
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
