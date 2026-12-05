import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import {
  newChecklistEntryBlocks,
  parseChecklistClipboard,
  serializeChecklistClipboard,
  type ChecklistClipboardEntry,
} from '@/lib/editor/checklistClipboard'
import { inertHtml } from '@/lib/editor/richText'
import { parseImageConfig } from '@/lib/models/image'
import {
  linkBlockAlign,
  linkBlockLayout,
  parseLinkValue,
} from '@/lib/models/link'
import {
  tryColumnId,
  tryDocumentId,
  trySectionId,
  tryTableRowKey,
  type SectionId,
} from '@/lib/models/ids'
import type {
  CanvasSectionConfig,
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
  /** A canvas with the objects it lists; a paste copies the ones it owns. */
  | { type: 'canvas'; canvas: CanvasSectionConfig }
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
  for (const column of value.columns) {
    if (!isRecord(column)) return null
    const id = tryColumnId(column.id)
    if (!id || typeof column.name !== 'string') return null
    if (typeof column.type !== 'string') return null
    // DR-0043: a pasted unlinked column stays unlinked.
    columns.push(
      column.unlinked === true
        ? { id, name: column.name, type: column.type, unlinked: true }
        : { id, name: column.name, type: column.type },
    )
  }
  const rows: TableSectionConfig['rows'] = []
  for (const row of value.rows) {
    if (!isRecord(row)) return null
    const ref = tryTableRowKey(row.$ref)
    if (!ref) return null
    rows.push({ $ref: ref })
  }
  const cells: Array<[string, TableSectionConfig['cells'][string]]> = []
  if (value.cells !== undefined) {
    if (!isRecord(value.cells)) return null
    for (const [key, cell] of Object.entries(value.cells)) {
      if (!isRecord(cell)) return null
      // A cell is named `<row>|<column>`; nothing else is a cell of a table.
      const separator = key.indexOf('|')
      if (
        separator < 0 ||
        !tryTableRowKey(key.slice(0, separator)) ||
        !tryColumnId(key.slice(separator + 1))
      ) {
        return null
      }
      const ref = tryDocumentId(cell.$ref)
      if (!ref || typeof cell.path !== 'string') return null
      cells.push([key, { $ref: ref, path: cell.path }])
    }
  }
  return { columns, rows, cells: Object.fromEntries(cells) }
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
    if (!isRecord(value.canvas) || !Array.isArray(value.canvas.objects)) {
      return null
    }
    const objects: CanvasSectionConfig['objects'] = []
    for (const object of value.canvas.objects) {
      const ref = isRecord(object) ? tryDocumentId(object.$ref) : null
      if (!ref) return null
      objects.push({ $ref: ref })
    }
    const height = value.canvas.height
    return {
      type: 'canvas',
      canvas: {
        objects,
        ...(typeof height === 'number' && Number.isFinite(height)
          ? { height }
          : {}),
      },
    }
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
  /**
   * Give a pasted table its own copies of the rows made for the copied table.
   * `sectionId` is the pasted table's block, which those copies belong to.
   */
  cloneTable: (
    table: TableSectionConfig,
    sectionId: SectionId,
  ) => Promise<TableSectionConfig>
  /**
   * Give a pasted canvas its own copies of the objects made for the copied
   * canvas, with the blocks to add inside it (copies of its checklist
   * objects' entries, FR-CANVAS-204). `sectionId` is the pasted canvas's
   * block. Without it the pasted canvas lists the copied one's objects.
   */
  cloneCanvas?: (
    canvas: CanvasSectionConfig,
    sectionId: SectionId,
  ) => Promise<{ canvas: CanvasSectionConfig; inside: NewPageBlock[] }>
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
      const id = tools.newSectionId()
      sections.push({
        id,
        type: 'table',
        table: await tools.cloneTable(block.table, id),
      })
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
      const id = tools.newSectionId()
      const cloned = tools.cloneCanvas
        ? await tools.cloneCanvas(block.canvas, id)
        : { canvas: block.canvas, inside: [] }
      sections.push({ id, type: 'canvas', canvas: cloned.canvas })
      inside.push(...cloned.inside)
      continue
    }
    if (!tools.checklists) continue
    // FR-CHECK-041, FR-CHECK-054, DR-0060: a pasted checklist is a checklist
    // block of the page holding new entry blocks of its own, never the copied
    // block or its entries; it makes no document.
    const id = tools.newSectionId()
    const entries = newChecklistEntryBlocks(block.entries, tools.newSectionId)
    if (entries.length === 0) continue
    sections.push({ id, type: 'checklist' })
    inside.push(...entries.map((entry) => ({ block: entry, parent: id })))
  }
  return { sections, inside }
}
