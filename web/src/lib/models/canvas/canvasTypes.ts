import type { CanvasBlockValue } from './canvasBlock'
import type { CanvasObjectId, DocumentId } from '@/lib/models/ids'

const CANVAS_SHAPES = [
  'rectangle',
  'diamond',
  'ellipse',
  'arrow',
  'text',
  'block',
  'pin',
] as const
export type CanvasShape = (typeof CANVAS_SHAPES)[number]

export type CanvasPinLinkableProperty = 'coordinates' | 'name' | 'icon' | 'color'

export type CanvasPinCoordinatesStatus =
  | 'resolved'
  | 'redacted'
  | 'offline'
  | 'waiting'
  | 'invalid'

export interface CanvasPinMeta {
  coordinates: { lat: number; lng: number } | null
  coordinatesStatus: CanvasPinCoordinatesStatus
  name: string
  icon: string
  color: CanvasInk | `#${string}`
  links: Partial<Record<CanvasPinLinkableProperty, CanvasLink>>
  locked: CanvasPinLinkableProperty[]
  lodMode?: 'full' | 'dot'
  label?: string
}

export type CanvasArrowHeads = 'none' | 'end' | 'both'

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

export const CANVAS_FONT_SIZES = [
  { value: 's', label: 'Small text', short: 'S', px: 13, lineHeight: 18 },
  { value: 'm', label: 'Medium text', short: 'M', px: 16, lineHeight: 20 },
  { value: 'l', label: 'Large text', short: 'L', px: 22, lineHeight: 28 },
  {
    value: 'xl',
    label: 'Extra large text',
    short: 'XL',
    px: 30,
    lineHeight: 36,
  },
] as const
export type CanvasFontSize = (typeof CANVAS_FONT_SIZES)[number]['value']

const FONT_METRICS: Record<CanvasFontSize, { px: number; lineHeight: number }> =
  {
    s: CANVAS_FONT_SIZES[0],
    m: CANVAS_FONT_SIZES[1],
    l: CANVAS_FONT_SIZES[2],
    xl: CANVAS_FONT_SIZES[3],
  }

export function canvasFontMetrics(size: CanvasFontSize): {
  px: number
  lineHeight: number
} {
  return Object.hasOwn(FONT_METRICS, size)
    ? FONT_METRICS[size]
    : CANVAS_FONT_SIZES[1]
}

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

export interface Viewport {
  x: number
  y: number
  zoom: number
}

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

  text_color: CanvasInk

  font_size: CanvasFontSize
  stroke_width: number

  stroke_style: 'none' | 'solid' | 'dashed' | 'dotted'

  arrow_style: CanvasArrowStyle
  corner: 'round' | 'sharp'
  text_align: 'left' | 'center' | 'right'
  text_valign: 'top' | 'middle' | 'bottom'

  scale: number
}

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

  links: Partial<Record<CanvasProperty, CanvasLink>>

  locked: CanvasProperty[]

  start: CanvasObjectId | null
  end: CanvasObjectId | null

  start_anchor: CanvasAnchor | null
  end_anchor: CanvasAnchor | null
  points: Point[]

  group: string | null

  textValue?: unknown

  block?: CanvasBlockValue | null

  title?: string

  ref_zoom?: number

  visualScale?: number

  pin?: CanvasPinMeta

  arrowHeads?: CanvasArrowHeads

  customStrokeColor?: `#${string}`
}

export interface CanvasChange {
  id: CanvasObjectId

  values: Partial<CanvasValues> & {
    points?: Point[]
    group?: string | null
    start?: CanvasObjectId
    end?: CanvasObjectId
    start_anchor?: CanvasAnchor | null
    end_anchor?: CanvasAnchor | null
    ref_zoom?: number
    coordinates?: { lat: number; lng: number }
    name?: string
    icon?: string
    color?: CanvasInk | `#${string}`
    arrow?: CanvasArrowHeads
  }
}

export type CanvasObjectInit = Partial<CanvasValues> & {
  start?: CanvasObjectId
  end?: CanvasObjectId
  start_anchor?: CanvasAnchor
  end_anchor?: CanvasAnchor
  points?: Point[]
  ref_zoom?: number
  arrowHeads?: CanvasArrowHeads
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

export function canvasPaint(
  ink: CanvasInk | 'transparent',
  part: 'stroke' | 'fill',
): string {
  return ink === 'transparent' ? 'transparent' : `var(--ink-${ink}-${part})`
}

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

export const CANVAS_MIN_SCALE = 0.25
export const CANVAS_MAX_SCALE = 4

export function clampCanvasScale(scale: number): number {
  return Math.min(CANVAS_MAX_SCALE, Math.max(CANVAS_MIN_SCALE, scale))
}

export function roundCanvas(value: number): number {
  return Math.round(value * 100) / 100
}

export function arrowLineStyle(
  style: CanvasValues['stroke_style'],
): Exclude<CanvasValues['stroke_style'], 'none'> {
  return style === 'none' ? 'solid' : style
}
