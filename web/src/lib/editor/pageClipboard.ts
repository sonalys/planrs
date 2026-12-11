import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import {
  parseChecklistClipboard,
  serializeChecklistClipboard,
  type ChecklistClipboardEntry,
} from './checklistClipboard'
import { clipboardEntryNewBlocks } from './entryLabelXml'
import { inertHtml } from './richText'
import { parseImageConfig } from '@/lib/models/page/image'
import {
  linkBlockAlign,
  linkBlockLayout,
  parseLinkValue,
} from '@/lib/models/page/link'
import { remappedArrowEnds } from '@/lib/models/canvas/canvas'
import {
  type CanvasObjectId,
  type ColumnId,
  newCanvasObjectId,
  newColumnId,
  newRowId,
  type SectionId,
  type TableRowKey,
  tryCanvasObjectId,
  tryColumnId,
  tryDocumentId,
  trySectionId,
  tryTableRowKey,
  uuidv7,
} from '@/lib/models/ids'
import { tableColumnType } from '@/lib/models/page/properties'
import { tableConfigToBlocks } from '@/lib/models/page/tableView'
import type {
  ImageBlockConfig,
  LinkBlockConfig,
  PageSectionEntry,
  TableSectionConfig,
} from '@/lib/models/types'

/**
 * Clipboard flavour for a selection that spans page blocks. It keeps the
 * block boundaries of the selection, so a paste rebuilds the same sequence of
 * text, checklists, tables, and views instead of flattening it into text.
 */
export const PAGE_CLIPBOARD_MIME = 'application/x-planrs-page+json'

/**
 * Dispatched on a checklist with `detail.range` when the page copies or cuts a
 * selection that reaches beyond that checklist; the checklist answers with the
 * entries inside the range in `detail.entries`.
 */
export const PAGE_COPY_EVENT = 'planrs-copy-range'

export interface PageCopyDetail {
  range: Range
  entries: ChecklistClipboardEntry[]
}

const PAGE_CLIPBOARD_VERSION = 1

type ViewLink = NonNullable<PageSectionEntry['view']>

/**
 * FR-CANVAS-239 (DR-0060 stage 4): one copied canvas object block with its
 * stored fields and any nested checklist entries or table configuration.
 */
export interface CanvasClipboardObject {
  id: CanvasObjectId
  type: 'canvas_object' | 'checklist' | 'table'
  fields: Record<string, unknown>
  entries?: ChecklistClipboardEntry[]
  table?: TableSectionConfig
}

/**
 * FR-CANVAS-041, FR-CANVAS-239 (DR-0060 stage 4): a copied canvas block with
 * its persisted height and ordered child object blocks.
 */
export interface CanvasClipboardConfig {
  height?: number
  objects: CanvasClipboardObject[]
}

export type PageClipboardBlock =
  /** The selected part of a text block, as rich-text HTML. */
  | { type: 'text'; html: string }
  /**
   * Checklist entries, also of a whole checklist block; a paste makes them a
   * checklist block of the page holding new entries (FR-CHECK-054).
   */
  | { type: 'checklist'; entries: ChecklistClipboardEntry[] }
  /** A table the page owns, with its columns, rows, and cell links. */
  | { type: 'table'; table: TableSectionConfig }
  /** A view; a paste shows the same source again. */
  | { type: 'view'; view: ViewLink }
  /** A canvas with its child object blocks; a paste gives each object a fresh block id. */
  | { type: 'canvas'; canvas: CanvasClipboardConfig }
  /** An image; a paste shows the same blob again (FR-IMAGE-021). */
  | { type: 'image'; image: ImageBlockConfig }
  /**
   * A link and its stored preview; a paste shows the same card without
   * asking for the preview again (FR-LINK-031).
   */
  | { type: 'link'; link: LinkBlockConfig }

interface PageClipboardPayload {
  version: typeof PAGE_CLIPBOARD_VERSION
  blocks: PageClipboardBlock[]
}

export function serializePageClipboard(
  blocks: readonly PageClipboardBlock[],
): string {
  const payload: PageClipboardPayload = {
    version: PAGE_CLIPBOARD_VERSION,
    blocks: [...blocks],
  }
  return JSON.stringify(payload)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTable(value: unknown): TableSectionConfig | null {
  if (!isRecord(value)) return null
  if (!Array.isArray(value.columns) || !Array.isArray(value.rows)) return null
  const columns: TableSectionConfig['columns'] = []
  const columnIds = new Set<string>()
  for (const column of value.columns) {
    if (!isRecord(column)) return null
    const id = tryColumnId(column.id)
    if (!id || typeof column.name !== 'string') return null
    if (typeof column.type !== 'string') return null
    columnIds.add(id)
    columns.push({ id, name: column.name, type: tableColumnType(column.type) })
  }
  const rows: TableSectionConfig['rows'] = []
  for (const row of value.rows) {
    if (!isRecord(row)) return null
    const id = tryTableRowKey(row.id)
    if (!id) return null
    if (row.cells !== undefined && !isRecord(row.cells)) return null
    const cells: Record<string, unknown> = {}
    if (isRecord(row.cells)) {
      for (const [key, cellValue] of Object.entries(row.cells)) {
        if (!tryColumnId(key) || !columnIds.has(key)) return null
        if (cellValue !== undefined) cells[key] = cellValue
      }
    }
    rows.push({ id, cells })
  }
  return { columns, rows }
}

function parseCanvas(value: unknown): CanvasClipboardConfig | null {
  if (!isRecord(value) || !Array.isArray(value.objects)) return null
  const objects: CanvasClipboardObject[] = []
  const seenIds = new Set<string>()
  for (const raw of value.objects) {
    if (!isRecord(raw)) return null
    const id = tryCanvasObjectId(raw.id)
    const type = raw.type
    if (
      !id ||
      seenIds.has(id) ||
      (type !== 'canvas_object' && type !== 'checklist' && type !== 'table') ||
      !isRecord(raw.fields)
    ) {
      return null
    }
    seenIds.add(id)
    let entries: ChecklistClipboardEntry[] | undefined
    if (raw.entries !== undefined) {
      if (!Array.isArray(raw.entries)) return null
      if (!raw.entries.every((item) => isRecord(item))) return null
      if (raw.entries.length > 0) {
        const parsed = parseChecklistClipboard(
          serializeChecklistClipboard(
            raw.entries as unknown as ChecklistClipboardEntry[],
          ),
        )
        // `parseChecklistClipboard` returns null when every entry is empty;
        // normalize all-empty valid entry records to an empty list rather than
        // failing the whole canvas paste.
        entries = parsed ?? []
      } else {
        entries = []
      }
    }
    let table: TableSectionConfig | undefined
    if (raw.table !== undefined) {
      const parsed = parseTable(raw.table)
      if (!parsed) return null
      table = parsed
    }
    const fields: Record<string, unknown> = {}
    for (const [key, fieldValue] of Object.entries(raw.fields)) {
      if (key === 'id' || key === 'type' || key === 'parent') continue
      if (fieldValue !== undefined) fields[key] = fieldValue
    }
    objects.push({
      id,
      type,
      fields,
      ...(entries !== undefined ? { entries } : {}),
      ...(table !== undefined ? { table } : {}),
    })
  }
  const height = value.height
  return {
    objects,
    ...(typeof height === 'number' && Number.isFinite(height) && height > 0
      ? { height }
      : {}),
  }
}

function remapGroupField(
  raw: unknown,
  groups: Map<string, string>,
): unknown {
  if (typeof raw === 'string' && raw !== '') {
    let next = groups.get(raw)
    if (!next) {
      next = uuidv7()
      groups.set(raw, next)
    }
    return next
  }
  if (
    isRecord(raw) &&
    raw.type === 'string' &&
    typeof raw.value === 'string' &&
    raw.value !== ''
  ) {
    let next = groups.get(raw.value)
    if (!next) {
      next = uuidv7()
      groups.set(raw.value, next)
    }
    return { type: 'string', value: next }
  }
  return raw
}

/** A block of a known kind that is left out, not the whole payload. */
const DROPPED = Symbol('dropped')

function parseBlock(
  value: unknown,
): PageClipboardBlock | typeof DROPPED | null {
  if (!isRecord(value)) return null
  if (value.type === 'text') {
    return typeof value.html === 'string'
      ? { type: 'text', html: value.html }
      : null
  }
  if (value.type === 'checklist') {
    if (!Array.isArray(value.entries)) return null
    // Reuse the checklist flavour's own validation of each entry.
    const entries = parseChecklistClipboard(
      serializeChecklistClipboard(value.entries as ChecklistClipboardEntry[]),
    )
    return entries ? { type: 'checklist', entries } : null
  }
  if (value.type === 'table') {
    const table = parseTable(value.table)
    return table ? { type: 'table', table } : null
  }
  if (value.type === 'canvas') {
    const canvas = parseCanvas(value.canvas)
    return canvas ? { type: 'canvas', canvas } : null
  }
  if (value.type === 'view') {
    if (!isRecord(value.view)) return null
    // DR-0037: a view names one block of its page by the block's id.
    const ref = tryDocumentId(value.view.$ref)
    const block = trySectionId(value.view.block)
    if (!ref || !block) return null
    return { type: 'view', view: { $ref: ref, block } }
  }
  if (value.type === 'image') {
    // FR-IMAGE-021: an image that names no blob by id is left out; the
    // rest of the copy still pastes.
    const image = parseImageConfig(value.image)
    return image ? { type: 'image', image } : DROPPED
  }
  if (value.type === 'link') {
    // FR-LINK-031: a link that is not `http` or `https` is left out, an
    // invalid preview is dropped from it, and a block never keeps `display`.
    const link = linkBlockConfig(value.link)
    return link ? { type: 'link', link } : DROPPED
  }
  return null
}

/** A link block's value read from untrusted input, or null (FR-LINK-031). */
function linkBlockConfig(value: unknown): LinkBlockConfig | null {
  const link = parseLinkValue(value)
  if (!link) return null
  const config: LinkBlockConfig = link.preview
    ? { href: link.href, preview: link.preview }
    : { href: link.href }
  // FR-LINK-041, FR-LINK-045: the layout comes along; anything but
  // stacked is side.
  if (linkBlockLayout(value) === 'stacked') config.layout = 'stacked'
  // FR-LINK-059: so does the alignment; anything but centre or right is
  // left, which is no `align`.
  const align = linkBlockAlign(value)
  if (align !== 'left') config.align = align
  return config
}

/**
 * Read the page flavour. Clipboard content is untrusted: a payload with any
 * block this version does not understand is rejected as a whole, so a paste
 * falls back to the other flavours instead of rebuilding half a structure.
 */
export function parsePageClipboard(raw: string): PageClipboardBlock[] | null {
  if (raw === '') return null
  try {
    const payload = JSON.parse(raw) as unknown
    if (!isRecord(payload) || payload.version !== PAGE_CLIPBOARD_VERSION) {
      return null
    }
    if (!Array.isArray(payload.blocks) || payload.blocks.length === 0) {
      return null
    }
    const blocks: PageClipboardBlock[] = []
    for (const entry of payload.blocks) {
      const block = parseBlock(entry)
      if (!block) return null
      if (block !== DROPPED) blocks.push(block)
    }
    return blocks.length > 0 ? blocks : null
  } catch {
    return null
  }
}

/**
 * Whether the blocks need the page flavour at all. One run of text pastes
 * through the rich-text flavours, which can place it inside a paragraph.
 */
export function pageClipboardHasStructure(
  blocks: readonly PageClipboardBlock[],
): boolean {
  return blocks.length > 1 || blocks.some((block) => block.type !== 'text')
}

function htmlToText(html: string): string {
  const host = inertHtml(html)
  const parts: string[] = []
  for (const child of host.children) {
    const text = (child.textContent ?? '').trim()
    if (text !== '') parts.push(text)
  }
  if (parts.length > 0) return parts.join('\n')
  return (host.textContent ?? '').trim()
}

/**
 * Plain text for destinations that understand nothing else. `rendered` gives
 * the visible text of a table or view, which the page does not hold itself.
 */
export function pageClipboardText(
  blocks: readonly PageClipboardBlock[],
  rendered: (index: number) => string = () => '',
): string {
  return blocks
    .map((block, index) => {
      if (block.type === 'text') return htmlToText(block.html)
      if (block.type === 'checklist') {
        return block.entries.map((entry) => entry.text).join('\n')
      }
      // A link block's text is its link, not the card's words.
      if (block.type === 'link') return block.link.href
      return rendered(index).trim()
    })
    .filter((text) => text !== '')
    .join('\n\n')
}

function escapeAttribute(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/**
 * FR-IMAGE-025: the HTML of one copied image block for other applications,
 * as a browser copies an image: the image at its address, with its text
 * alternative.
 */
export function imageClipboardHtml(image: ImageBlockConfig, src: string): string {
  const alt = image.alt?.trim() ? image.alt : 'Image'
  return `<img src="${escapeAttribute(src)}" alt="${escapeAttribute(alt)}">`
}

/** How a pasted block becomes a block of the page it lands on. */
export interface PageBlockPasteTools {
  newSectionId: () => SectionId
  /** Whether the page can hold a checklist; if not, one is left out. */
  checklists: boolean
  /** Optional id generators for pasted table column/row blocks (FR-TABLE-109). */
  newColumnId?: () => ColumnId
  newRowId?: () => TableRowKey
  /** Optional id generator for pasted canvas object blocks (FR-CANVAS-239). */
  newCanvasObjectId?: () => CanvasObjectId
}

/** What a paste of page blocks adds to the page. */
export interface PastedPageBlocks {
  /** The page blocks, in order. */
  sections: PageSectionEntry[]
  /** The blocks inside them (a pasted checklist's entries, DR-0060). */
  inside: NewPageBlock[]
}

/**
 * Turn clipboard blocks into the page blocks a paste inserts, in order, and
 * the blocks inside them. A block that cannot be rebuilt is left out; the
 * others still paste.
 */
export async function pageSectionsFromClipboard(
  blocks: readonly PageClipboardBlock[],
  tools: PageBlockPasteTools,
): Promise<PastedPageBlocks> {
  const sections: PageSectionEntry[] = []
  const inside: NewPageBlock[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      sections.push({
        id: tools.newSectionId(),
        type: 'text',
        value: block.html,
      })
      continue
    }
    if (block.type === 'view') {
      sections.push({
        id: tools.newSectionId(),
        type: 'view',
        view: { ...block.view },
      })
      continue
    }
    if (block.type === 'table') {
      // FR-TABLE-109: a pasted table creates fresh `column` and plain `row`
      // blocks inside the new `table` block with zero row documents.
      const id = tools.newSectionId()
      sections.push({ id, type: 'table' })
      inside.push(
        ...tableConfigToBlocks(block.table, id, {
          column: tools.newColumnId ?? newColumnId,
          row: tools.newRowId ?? newRowId,
        }),
      )
      continue
    }
    if (block.type === 'image') {
      sections.push({
        id: tools.newSectionId(),
        type: 'image',
        image: { ...block.image },
      })
      continue
    }
    if (block.type === 'link') {
      // FR-LINK-031: the same link and preview; no preview is asked for.
      sections.push({
        id: tools.newSectionId(),
        type: 'link',
        link: { ...block.link },
      })
      continue
    }
    if (block.type === 'canvas') {
      // FR-CANVAS-041, FR-CANVAS-095, FR-CANVAS-239: a pasted canvas creates
      // fresh object blocks inside the new `canvas` block, remaps arrow ends
      // and groups, and creates fresh child blocks for checklist/table objects
      // with zero object documents.
      const id = tools.newSectionId()
      const makeObjectId = tools.newCanvasObjectId ?? newCanvasObjectId
      const idMap = new Map<CanvasObjectId, CanvasObjectId>()
      for (const object of block.canvas.objects) {
        idMap.set(object.id, makeObjectId())
      }
      const groupMap = new Map<string, string>()
      sections.push({
        id,
        type: 'canvas',
        ...(block.canvas.height !== undefined
          ? { height: block.canvas.height }
          : {}),
      })
      for (const object of block.canvas.objects) {
        const copyId = idMap.get(object.id) ?? makeObjectId()
        const copiedFields: Record<string, unknown> = structuredClone(
          object.fields,
        )
        Object.assign(
          copiedFields,
          remappedArrowEnds(copiedFields, (end) => idMap.get(end)),
        )
        if ('group' in copiedFields) {
          copiedFields.group = remapGroupField(copiedFields.group, groupMap)
        }
        inside.push({
          block: {
            id: copyId,
            type: object.type,
            ...copiedFields,
          },
          parent: id,
        })
        if (
          object.type === 'checklist' &&
          object.entries &&
          object.entries.length > 0
        ) {
          const entries = clipboardEntryNewBlocks(
            object.entries,
            tools.newSectionId,
            { normalize: true },
          )
          inside.push(...entries.map((entry) => ({ ...entry, parent: copyId })))
        }
        if (object.type === 'table' && object.table) {
          inside.push(
            ...tableConfigToBlocks(object.table, copyId, {
              column: tools.newColumnId ?? newColumnId,
              row: tools.newRowId ?? newRowId,
            }),
          )
        }
      }
      continue
    }
    if (!tools.checklists) continue
    // FR-CHECK-041, FR-CHECK-054, DR-0060: a pasted checklist is a checklist
    // block of the page holding new entry blocks of its own, never the copied
    // block or its entries; it makes no document.
    const id = tools.newSectionId()
    const entries = clipboardEntryNewBlocks(block.entries, tools.newSectionId, {
      normalize: true,
    })
    if (entries.length === 0) continue
    sections.push({ id, type: 'checklist' })
    inside.push(...entries.map((entry) => ({ ...entry, parent: id })))
  }
  return { sections, inside }
}
