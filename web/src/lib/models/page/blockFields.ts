import { MAX_CHECKLIST_INDENT } from './checklistIndent'
import { parseCommentsConfig } from './comments'
import { parseEmbedConfig } from './embed'
import { parseFileConfig } from './file'
import type {
  ColumnId,
  DocumentId,
  SectionId,
  TableRowKey,
} from '@/lib/models/ids'
import {
  MAP_DISPLAY_FIELDS,
  readMapDisplayFields,
} from '@/lib/models/map/mapDisplay'
import { parseLinkValue } from './link'
import { parseMathConfig } from './math'
import { parsePollConfig } from './poll'
import { parseRecurringConfig } from './recurring'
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
  'recurring',
] as const satisfies ReadonlyArray<PageSectionEntry['type']>

const KNOWN_PAGE_BLOCK_TYPES: ReadonlySet<string> = new Set(PAGE_BLOCK_TYPES)

export function isKnownPageBlockType(
  type: unknown,
): type is PageSectionEntry['type'] {
  return typeof type === 'string' && KNOWN_PAGE_BLOCK_TYPES.has(type)
}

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
  'recurring',
] as const

export const CANVAS_HEIGHT_FIELD = 'height'

export const MAP_DISPLAY_FIELD_NAMES = MAP_DISPLAY_FIELDS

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

function name(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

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

const APP_BLOCK_READERS: Record<
  Exclude<(typeof APP_BLOCK_KEYS)[number], 'type'>,
  (value: unknown) => unknown
> = {
  value: (value) => (typeof value === 'string' ? value : ''),
  level: (value) =>
    value === 1 || value === 2 || value === 3 ? value : undefined,
  draft: (value) => (typeof value === 'boolean' ? value : undefined),
  checklist: checklistConfig,
  view: viewConfig,
  table: () => undefined,
  canvas: () => undefined,
  image: imageConfig,
  link: linkConfig,
  poll: parsePollConfig,
  map: () => undefined,
  file: parseFileConfig,
  math: parseMathConfig,
  embed: parseEmbedConfig,
  comments: parseCommentsConfig,
  recurring: parseRecurringConfig,
}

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
  if (
    (block.type === 'canvas' || block.type === 'map') &&
    CANVAS_HEIGHT_FIELD in raw
  ) {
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

export interface EntryFields {
  id: string

  checked: boolean

  label: string

  indent: number
}

export function isEntryBlock(block: CoreBlock): boolean {
  return block.type === 'entry'
}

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

export function isColumnBlock(block: CoreBlock): boolean {
  return block.type === 'column'
}

export function isRowBlock(block: CoreBlock): boolean {
  return block.type === 'row'
}

export function normalizeColumn(block: CoreBlock): TableColumnConfig {
  return {
    id: block.id as ColumnId,
    name: typeof block.name === 'string' ? block.name : '',
    type: tableColumnType(
      typeof block.columnType === 'string' ? block.columnType : 'string',
    ),
  }
}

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
