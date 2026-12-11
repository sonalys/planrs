import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import { isColumnBlock, isRowBlock } from '@/lib/models/page/blockFields'
import type {
  CanvasObjectId,
  ColumnId,
  TableRowKey,
} from '@/lib/models/ids'
import type {
  CoreBlock,
  ImageBlockConfig,
  LinkBlockConfig,
  ViewBlockConfig,
} from '@/lib/models/types'

/**
 * Block objects of a canvas (FR-CANVAS-173–FR-CANVAS-190, DR-0057, DR-0060 stage 4).
 *
 * Every canvas object is a block inside the page's `canvas` block:
 * - `checklist` block objects keep `type: 'checklist'` with canvas fields in
 *   `map:fields` and `entry` children inside them (`FR-CANVAS-182`, `FR-CANVAS-234`).
 * - `table` block objects keep `type: 'table'` with canvas fields in
 *   `map:fields` and `column`/`row` children inside them (`FR-CANVAS-181`, `FR-CANVAS-234`).
 * - Shapes, text, arrows, and non-container block objects (`image`, `link`,
 *   `view`, `list`, `dict`) have `type: 'canvas_object'` with all fields in
 *   `map:fields` (`FR-CANVAS-234`).
 */
export const CANVAS_BLOCK_KINDS = [
  'image',
  'link',
  'table',
  'checklist',
  'view',
  'list',
  'dict',
] as const
export type CanvasBlockKind = (typeof CANVAS_BLOCK_KINDS)[number]

/**
 * A link object's link (FR-CANVAS-180): a link block's config, whose card
 * layout may also be `side` explicitly, since without one the object picks
 * the layout that suits its box. Its frame places it, so it has no card
 * alignment (DR-0059).
 */
export type CanvasLinkConfig = Omit<LinkBlockConfig, 'layout' | 'align'> & {
  layout?: 'stacked' | 'side'
}

/**
 * FR-CANVAS-196: how an image object shows its image: fitted whole inside
 * its content (the default, stored as no `fit`), or filling it, cropped
 * about its centre.
 */
export type CanvasImageFit = 'fit' | 'fill'

/** FR-CANVAS-196: the fits a writer chooses from, in the order shown. */
export const CANVAS_IMAGE_FITS: ReadonlyArray<{
  value: CanvasImageFit
  label: string
}> = [
  { value: 'fit', label: 'Fit image' },
  { value: 'fill', label: 'Fill with image' },
]

/** FR-CANVAS-196: the fit image object value `block` shows. */
export function canvasImageFit(block: { fit?: unknown }): CanvasImageFit {
  return block.fit === 'fill' ? 'fill' : 'fit'
}

/**
 * FR-CANVAS-180: without a stored layout, a link object's content box at
 * least this tall for its width shows the card's image on top; a wider one
 * shows it beside the text.
 */
const CANVAS_LINK_STACKED_RATIO = 0.7

/**
 * FR-CANVAS-180: the card layout a link object shows: the one stored, or
 * the one that suits its content box of `width` by `height`.
 */
export function canvasLinkLayout(
  link: CanvasLinkConfig | null,
  width: number,
  height: number,
): 'stacked' | 'side' {
  if (link?.layout === 'side' || link?.layout === 'stacked') return link.layout
  return height >= width * CANVAS_LINK_STACKED_RATIO ? 'stacked' : 'side'
}

export type CanvasBlockValue =
  | { type: 'image'; image: ImageBlockConfig; fit?: 'fill' }
  | { type: 'link'; link: CanvasLinkConfig | null }
  | { type: 'table' }
  | { type: 'checklist' }
  | { type: 'view'; view: ViewBlockConfig | null }
  | { type: 'list' }
  | { type: 'dict' }

/** The block field that holds a canvas block object's kind and content (`FR-CANVAS-174`, `FR-CANVAS-234`). */
export const CANVAS_BLOCK_PROPERTY = 'block'

/** FR-CANVAS-175: the height of the top bar, in canvas units. */
export const CANVAS_BLOCK_BAR_HEIGHT = 28

/**
 * FR-CANVAS-176: the height of the top bar under a coarse pointer, in canvas
 * units: a finger needs more to press and drag.
 */
export const CANVAS_BLOCK_BAR_HEIGHT_COARSE = 36

/**
 * The height of a block object's top bar, in canvas units. The bar is drawn
 * this tall and a point is in the content below it by the same measure, so
 * what is drawn and what is hit agree (FR-CANVAS-176).
 */
export function canvasBlockBarHeight(coarse: boolean): number {
  return coarse ? CANVAS_BLOCK_BAR_HEIGHT_COARSE : CANVAS_BLOCK_BAR_HEIGHT
}

/** FR-CANVAS-177: a block object is never resized below this. */
export const CANVAS_BLOCK_MIN_SIZE = { width: 120, height: 72 } as const

/** The size a new block object of each kind starts with. */
export const CANVAS_BLOCK_DEFAULT_SIZE: Record<
  CanvasBlockKind,
  { width: number; height: number }
> = {
  image: { width: 320, height: 240 },
  link: { width: 360, height: 168 },
  table: { width: 440, height: 220 },
  checklist: { width: 300, height: 220 },
  view: { width: 400, height: 260 },
  list: { width: 260, height: 120 },
  dict: { width: 300, height: 160 },
}

export const CANVAS_BLOCK_LABELS: Record<CanvasBlockKind, string> = {
  image: 'Image',
  link: 'Link',
  table: 'Table',
  checklist: 'Checklist',
  view: 'View',
  list: 'List',
  dict: 'Dictionary',
}

/**
 * FR-CANVAS-173: where a new block object of a kind goes: its starting size,
 * centred on `at` (canvas coordinates), on whole canvas units.
 */
export function canvasBlockRect(
  kind: CanvasBlockKind,
  at: { x: number; y: number },
): { x: number; y: number; width: number; height: number } {
  const size = CANVAS_BLOCK_DEFAULT_SIZE[kind]
  return {
    x: Math.round(at.x - size.width / 2),
    y: Math.round(at.y - size.height / 2),
    width: size.width,
    height: size.height,
  }
}

/**
 * FR-CANVAS-176: whether a point (canvas coordinates) is in a block object's
 * content, below its top bar of `barHeight` canvas units drawn at the
 * object's scale (FR-CANVAS-200).
 */
export function inCanvasBlockContent(
  object: { x: number; y: number; width: number; height: number; scale?: number },
  point: { x: number; y: number },
  barHeight: number,
): boolean {
  const bar = barHeight * (object.scale ?? 1)
  return (
    point.x >= object.x &&
    point.x <= object.x + object.width &&
    point.y >= object.y + Math.min(bar, object.height) &&
    point.y <= object.y + object.height
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads a stored `block` property. Anything that is not a block value of a
 * known kind is null, and the object is then drawn as a rectangle.
 */
export function readCanvasBlock(raw: unknown): CanvasBlockValue | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null
  switch (raw.type) {
    case 'image':
      // FR-CANVAS-196: only `fill` is a fit; anything else is the default.
      return isRecord(raw.image) && typeof raw.image.blob === 'string'
        ? {
            type: 'image',
            image: raw.image as unknown as ImageBlockConfig,
            ...(raw.fit === 'fill' ? { fit: 'fill' as const } : {}),
          }
        : null
    case 'link':
      return raw.link === null ||
        raw.link === undefined ||
        (isRecord(raw.link) && typeof raw.link.href === 'string')
        ? ({ type: 'link', link: raw.link ?? null } as CanvasBlockValue)
        : null
    case 'table':
      // FR-CANVAS-181, FR-TABLE-106: legacy `block.table` is not read.
      return { type: 'table' }
    case 'checklist':
      // FR-CHECK-090: a list it names is not read.
      return { type: 'checklist' }
    case 'view':
      return raw.view === null ||
        raw.view === undefined ||
        (isRecord(raw.view) &&
          typeof raw.view.$ref === 'string' &&
          typeof raw.view.block === 'string')
        ? ({ type: 'view', view: raw.view ?? null } as CanvasBlockValue)
        : null
    case 'list':
      return { type: 'list' }
    case 'dict':
      return { type: 'dict' }
    default:
      return null
  }
}

/**
 * FR-CANVAS-234 (DR-0060 stage 4): the CRDT block type used for a canvas
 * object (`checklist` and `table` block objects keep their container types so
 * automations and checklist/table readers find them; every other object uses
 * `canvas_object`).
 */
export function canvasObjectBlockType(
  block?: CanvasBlockValue | null,
): 'canvas_object' | 'checklist' | 'table' {
  if (block?.type === 'checklist') return 'checklist'
  if (block?.type === 'table') return 'table'
  return 'canvas_object'
}

/**
 * FR-CANVAS-234 (DR-0060 stage 4): whether a child block of a `canvas` block
 * represents a drawn canvas object (a `canvas_object`, or a `checklist`/`table`
 * block carrying a valid `block` canvas payload; bare unlisted checklist/table
 * blocks without a `block` field are excluded).
 */
export function isCanvasObjectBlock(block: CoreBlock): boolean {
  if (block.type === 'canvas_object') return true
  return (
    (block.type === 'checklist' || block.type === 'table') &&
    readCanvasBlock(block[CANVAS_BLOCK_PROPERTY]) !== null
  )
}

/**
 * FR-CANVAS-204, FR-CANVAS-234: the child entry blocks that give the copied
 * checklist object `copyId` copies of the original's `entries` (read whole, in
 * order), under a new id when `newId` is given. The `checklist` object block
 * itself is added by the caller as the canvas object block.
 */
export function canvasChecklistCopy(
  entries: readonly CoreBlock[],
  copyId: string,
  newId?: () => string,
  labelOf?: (entryId: string) => string | undefined,
): NewPageBlock[] {
  if (entries.length === 0) return []
  return entries.map(({ parent: _parent, ...whole }) => {
    const label = whole.type === 'entry' ? labelOf?.(whole.id) : undefined
    return {
      block: newId ? { ...whole, id: newId() } : whole,
      parent: copyId,
      ...(label === undefined ? {} : { label }),
    }
  })
}

/**
 * FR-CANVAS-220, FR-CANVAS-234 (DR-0060 stages 3–4): the child `column` and
 * `row` blocks that give the copied table object `copyId` copies of the
 * original's table children (`blocks`, read whole, in order). The `table`
 * object block itself is added by the caller as the canvas object block.
 */
export function canvasTableCopy(
  blocks: readonly CoreBlock[],
  copyId: string,
  newIds?: {
    column: () => ColumnId
    row: () => TableRowKey
  },
): NewPageBlock[] {
  const tableBlocks = blocks.filter(
    (block) => isColumnBlock(block) || isRowBlock(block),
  )
  if (tableBlocks.length === 0) return []
  const columnMap = new Map<string, string>()
  if (newIds) {
    for (const block of tableBlocks) {
      if (isColumnBlock(block)) columnMap.set(block.id, newIds.column())
    }
  }
  const copied: NewPageBlock[] = []
  for (const block of tableBlocks) {
    if (isColumnBlock(block)) {
      const { parent: _parent, ...whole } = block
      copied.push({
        block: newIds
          ? {
              ...structuredClone(whole),
              id: columnMap.get(block.id) ?? newIds.column(),
            }
          : structuredClone(whole),
        parent: copyId,
      })
      continue
    }
    const cells: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(block)) {
      if (key === 'id' || key === 'type' || key === 'parent') continue
      if (value === undefined) continue
      const mapped = newIds ? (columnMap.get(key) ?? key) : key
      cells[mapped] = structuredClone(value)
    }
    copied.push({
      block: {
        id: newIds ? newIds.row() : block.id,
        type: 'row',
        ...cells,
      },
      parent: copyId,
    })
  }
  return copied
}

/** The value stored in the `block` property: a deep copy, plain JSON. */
export function canvasBlockStoredValue(value: CanvasBlockValue): unknown {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Creates a block object on the canvas the creator was made for, in `rect`
 * (canvas coordinates), selects it, and records one history step. `text` is
 * the object's starting `text` property value as stored (a typed list or
 * dictionary for those kinds, or a reference for a linked one). `id` is the
 * object's id when it was chosen in advance (a part made before it names
 * it). Resolves to the new object's id, or null when nothing was created.
 * Implemented by `createCanvasBlockObject` in `canvas.svelte.ts`; passed to
 * the per-kind modules so they do not depend on it.
 */
export type CreateCanvasBlock = (
  value: CanvasBlockValue,
  rect: { x: number; y: number; width: number; height: number },
  init?: {
    text?: unknown
    id?: CanvasObjectId
    blocks?: readonly NewPageBlock[]
  },
) => Promise<CanvasObjectId | null>

/**
 * What a block object's content is drawn with (FR-CANVAS-175): the object,
 * its block value, and whether the viewer may change it. `width` and
 * `height` are the content box below the top bar, in canvas units.
 */
export interface CanvasEmbedContext {
  /** The canvas block's id in the page. */
  sectionId: string
  objectId: CanvasObjectId
  block: CanvasBlockValue
  /** The object's `text`: its title, or for `list`/`dict` a plain reading. */
  text: string
  /** For `list`/`dict`: the typed value (own or linked), if any. */
  textValue?: unknown
  /** The property name the text is linked to, if it is linked. */
  linkedProperty?: string
  /** The viewer may change the content (FR-CANVAS-004, FR-CANVAS-188). */
  canWrite: boolean
  /** Drawn in a view of the canvas on another page (FR-CANVAS-141). */
  inView: boolean
  width: number
  height: number
  zoom: number
  selected: boolean
}
