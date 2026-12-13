import { MAX_CHECKLIST_INDENT } from './checklistIndent'
import { parseCommentsConfig } from './comments'
import { parseEmbedConfig } from './embed'
import { parseFileConfig } from './file'
import type { ColumnId, DocumentId, SectionId, TableRowKey } from '@/lib/models/ids'
import {
  MAP_DISPLAY_FIELDS,
  readMapDisplayFields,
} from '@/lib/models/map/mapDisplay'
import { parseLinkValue } from './link'
import { parseMathConfig } from './math'
import { parsePollConfig } from './poll'
import { tableColumnType } from './properties'
import type {
  CoreBlock,
  ImageBlockConfig,
  LinkBlockConfig,
  PageSectionEntry,
  TableColumnConfig,
  TableRowConfig,
  ViewBlockConfig,
} from '@/lib/models/types'

/**
 * DR-0067: blocks are read tolerantly. Any writer may store any plain value
 * in any of a block's names, so every reader takes a block through one of
 * these normalizers before it draws or writes it: a known name holding
 * another type, or missing, reads as its type's zero value, the stored value
 * is left as it is, and a name the app does not know passes through
 * untouched. Nothing here throws for a value.
 */

/** The block types the app draws at the top of a page. */
const PAGE_BLOCK_TYPES = [
  'text',
  'heading',
  'checklist',
  'view',
  'table',
  'canvas',
  'image',
  'link',
  'poll',
  'map',
  'file',
  'math',
  'embed',
  'comments',
] as const satisfies ReadonlyArray<PageSectionEntry['type']>

const KNOWN_PAGE_BLOCK_TYPES: ReadonlySet<string> = new Set(PAGE_BLOCK_TYPES)

/**
 * FR-SECTION-118: whether `type` is a block type the app draws at the top of
 * a page. A block of any other type is kept and shown as a placeholder.
 */
export function isKnownPageBlockType(
  type: unknown,
): type is PageSectionEntry['type'] {
  return typeof type === 'string' && KNOWN_PAGE_BLOCK_TYPES.has(type)
}

/**
 * DR-0067, FR-SECTION-120: the names of a page block's record the app owns
 * and writes, besides its `id`. A write of a page block changes only these,
 * and only where they differ from what the page showed; every other name the
 * record holds is kept.
 */
export const APP_BLOCK_KEYS = [
  'type',
  'value',
  'level',
  'checklist',
  'view',
  'draft',
  'table',
  'canvas',
  'image',
  'link',
  'poll',
  'map',
  'file',
  'math',
  'embed',
  'comments',
] as const

/**
 * FR-COLLAB-085 (DR-0060 stage 4): the optional height field stored in
 * `map:fields` on a `canvas` block.
 */
export const CANVAS_HEIGHT_FIELD = 'height'

/**
 * FR-COLLAB-091 (DR-0107): optional display fields a `map` block keeps in
 * `map:fields`, matching `MAP_DISPLAY_FIELDS` in `crates/planrs-crdt/src/blocks.rs`.
 */
export const MAP_DISPLAY_FIELD_NAMES = MAP_DISPLAY_FIELDS

/**
 * FR-COLLAB-086, FR-COLLAB-087 (DR-0060 stage 4): the 25 fields a canvas
 * object holds in `map:fields`, matching `CANVAS_OBJECT_FIELDS` in
 * `crates/planrs-crdt/src/blocks.rs`.
 */
export const CANVAS_OBJECT_FIELDS = [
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
  'block',
  'title',
  'group',
  'start',
  'end',
  'start_anchor',
  'end_anchor',
  'points',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Text that is not blank, or null. */
function name(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** A finite number above zero, or undefined. */
function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined
}

function imageConfig(value: unknown): ImageBlockConfig | undefined {
  if (!isRecord(value)) return undefined
  const blob = name(value.blob)
  if (blob === null) return undefined
  const width = positive(value.width)
  const height = positive(value.height)
  const displayWidth = positive(value.displayWidth)
  return {
    blob: blob as DocumentId,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(typeof value.alt === 'string' ? { alt: value.alt } : {}),
    ...(displayWidth !== undefined ? { displayWidth } : {}),
    ...(value.align === 'center' || value.align === 'right'
      ? { align: value.align }
      : {}),
  }
}

function linkConfig(value: unknown): LinkBlockConfig | undefined {
  const link = parseLinkValue(value)
  if (!link || !isRecord(value)) return undefined
  return {
    href: link.href,
    ...(link.preview ? { preview: link.preview } : {}),
    ...(value.layout === 'stacked' ? { layout: 'stacked' as const } : {}),
    ...(value.align === 'center' || value.align === 'right'
      ? { align: value.align }
      : {}),
  }
}

function viewConfig(value: unknown): ViewBlockConfig | undefined {
  if (!isRecord(value)) return undefined
  const ref = name(value.$ref)
  const block = name(value.block)
  return ref === null || block === null
    ? undefined
    : { $ref: ref as DocumentId, block: block as SectionId }
}

function checklistConfig(value: unknown): { $ref: DocumentId } | undefined {
  const ref = isRecord(value) ? name(value.$ref) : null
  return ref === null ? undefined : { $ref: ref as DocumentId }
}

/**
 * Each name the app owns, read as the shape it draws: undefined drops the
 * name (it reads as missing), any other value is what the block shows.
 */
const APP_BLOCK_READERS: Record<
  Exclude<(typeof APP_BLOCK_KEYS)[number], 'type'>,
  (value: unknown) => unknown
> = {
  value: (value) => (typeof value === 'string' ? value : ''),
  level: (value) => (value === 1 || value === 2 || value === 3 ? value : undefined),
  draft: (value) => (typeof value === 'boolean' ? value : undefined),
  checklist: checklistConfig,
  view: viewConfig,
  // FR-TABLE-106: legacy `block.table` is never read; columns and rows live
  // as child `column` and `row` blocks inside the `table` block.
  table: () => undefined,
  // FR-CANVAS-235: legacy `block.canvas` is never read; objects live as child
  // blocks inside the `canvas` block and height lives in `map:fields`.
  canvas: () => undefined,
  image: imageConfig,
  link: linkConfig,
  poll: parsePollConfig,
  // FR-MAP-003 (DR-0104): legacy single-pin `block.map` is never read; pins
  // and links live as child `map_object` blocks and height lives in `map:fields`.
  map: () => undefined,
  file: parseFileConfig,
  math: parseMathConfig,
  embed: parseEmbedConfig,
  comments: parseCommentsConfig,
}

/**
 * DR-0067, FR-SECTION-118, FR-SECTION-120: a page block as the app draws it,
 * or null for a value that is no block (not an object, or no id). `type` is
 * kept as stored, a type the app does not know included
 * (`isKnownPageBlockType`), and is empty when it holds no text. Each name the
 * app owns (`APP_BLOCK_KEYS`) that holds another type reads as its zero value
 * or as missing: `value` empty, `level` the default, legacy `table` and
 * `canvas` payloads ignored, an `image`, `link`, `view`, or `checklist` it
 * cannot read as none; a `canvas` block's `height` field is normalized to a
 * positive number or omitted. Any other name passes through as stored. The
 * stored block is never changed.
 */
export function normalizePageBlock(raw: unknown): PageSectionEntry | null {
  if (!isRecord(raw)) return null
  const id = raw.id
  if (typeof id !== 'string' || id === '') return null
  const block: Record<string, unknown> = { ...raw }
  block.type = typeof raw.type === 'string' ? raw.type : ''
  for (const [key, read] of Object.entries(APP_BLOCK_READERS)) {
    if (!(key in raw)) continue
    const value = read(raw[key])
    if (value === undefined) delete block[key]
    else block[key] = value
  }
  if ((block.type === 'canvas' || block.type === 'map') && CANVAS_HEIGHT_FIELD in raw) {
    const height = positive(raw[CANVAS_HEIGHT_FIELD])
    if (height === undefined) delete block[CANVAS_HEIGHT_FIELD]
    else block[CANVAS_HEIGHT_FIELD] = height
  }
  if (block.type === 'map') {
    const display = readMapDisplayFields(raw)
    for (const key of MAP_DISPLAY_FIELD_NAMES) {
      if (!(key in raw)) continue
      const normalized = display[key]
      if (normalized === undefined) delete block[key]
      else block[key] = normalized
    }
  }
  return block as unknown as PageSectionEntry
}

/**
 * An entry block of a checklist as the app reads it (DR-0060, DR-0067): its
 * declared fields, each its type's zero value when it holds another type or
 * is missing. A `page` it holds is not read (FR-CHECK-092).
 */
export interface EntryFields {
  id: string
  /** The tick; false unless the field holds `true`. */
  checked: boolean
  /** The label, rich text (HTML); empty unless the field holds text. */
  label: string
  /** The indent, a whole number from 0 to the deepest a row may go. */
  indent: number
}

/** Whether `block`, a block inside a checklist, is one of its entries. */
export function isEntryBlock(block: CoreBlock): boolean {
  return block.type === 'entry'
}

/**
 * FR-COLLAB-040, FR-CHECK-073: the fields of the entry block `block` as the
 * app shows them. The block itself is not changed: a value read as its zero
 * value is stored with the right type only when its field is next written.
 */
export function normalizeEntry(block: CoreBlock): EntryFields {
  const indent = block.indent
  return {
    id: block.id,
    checked: block.checked === true,
    label: typeof block.label === 'string' ? block.label : '',
    indent:
      typeof indent === 'number' && Number.isInteger(indent) && indent > 0
        ? Math.min(indent, MAX_CHECKLIST_INDENT)
        : 0,
  }
}

/** Whether `block`, a block inside a table, is one of its columns (FR-TABLE-100). */
export function isColumnBlock(block: CoreBlock): boolean {
  return block.type === 'column'
}

/** Whether `block`, a block inside a table, is one of its plain rows (FR-TABLE-100). */
export function isRowBlock(block: CoreBlock): boolean {
  return block.type === 'row'
}

/**
 * FR-COLLAB-080, FR-TABLE-107 (DR-0067): the fields of a `column` block as the
 * app shows them. Missing or wrong-typed `name` reads as empty and missing or
 * unknown `columnType` falls back to `'string'`; the stored block is unchanged.
 */
export function normalizeColumn(block: CoreBlock): TableColumnConfig {
  return {
    id: block.id as ColumnId,
    name: typeof block.name === 'string' ? block.name : '',
    type: tableColumnType(
      typeof block.columnType === 'string' ? block.columnType : 'string',
    ),
  }
}

/**
 * FR-COLLAB-081, FR-TABLE-107 (DR-0067): a plain `row` block's cell fields,
 * keyed by column id, stripping structural keys (`id`, `type`, `parent`).
 */
export function normalizeRow(block: CoreBlock): TableRowConfig {
  const cells: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(block)) {
    if (key === 'id' || key === 'type' || key === 'parent') continue
    if (value !== undefined) cells[key] = value
  }
  return {
    id: block.id as TableRowKey,
    cells,
  }
}
