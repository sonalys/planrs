import { loadedCopy } from '@/lib/api/pageDeclaration'
import type { JSONContent } from '@tiptap/core'
import { readPageState } from '@/lib/api/documentSockets'
import { parseSnapshot } from '@/lib/api/wasm'
import {
  ensureReferenceMetadata,
  referenceAccess,
  referenceVisible,
} from '@/lib/app/core/access.svelte'
import { directoryUser, pageTitle } from '@/lib/app/core/documents.svelte'
import { inertHtml, richTextToPlainText } from '@/lib/editor/richText'
import { BREAK_NODE } from '@/lib/editor/storedNames'
import {
  arrowPath,
  boundsOf,
  CANVAS_PROPERTIES,
  canvasLink,
  type CanvasLinkTarget,
  type CanvasObject,
  type CanvasShape,
  type CanvasValues,
  pathBounds,
  type Point,
  type Rect,
  resolveCanvasObject,
} from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockKind,
  isCanvasObjectBlock,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import {
  type CanvasObjectId,
  type DocumentId,
  tryDocumentId,
  tryUserId,
} from '@/lib/models/ids'
import { linkText, parseLinkValue } from '@/lib/models/page/link'
import { propertyEntry } from '@/lib/models/page/properties'
import { OFFLINE_REFERENCE } from '@/lib/models/page/references'
import { tableFromBlocks } from '@/lib/models/page/tableView'
import { memberDisplayName } from '@/lib/models/workspace/users'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'

/**
 * FR-SECTION-078: the small, read-only previews of a page's blocks shown by
 * a view's source picker. Table rows, canvas objects, and the entries of a
 * checklist that names a list document live in documents of their own, so a
 * preview reads a few of them, at most its limits each (a view's few lines,
 * or as many as the value picker draws, FR-AUTO-098), and never writes
 * anything. A checklist's entries that are blocks of its page (DR-0060) are
 * read with the page.
 */

const TEXT_PREVIEW_LINES = 3
const CANVAS_PREVIEW_OBJECTS = 60

/** How much of a checklist or a table a preview shows. */
export interface PreviewLimits {
  entries: number
  rows: number
  columns: number
}

/** A view's preview: a few lines of a block (FR-SECTION-078). */
const VIEW_PREVIEW_LIMITS: PreviewLimits = { entries: 4, rows: 3, columns: 5 }

/**
 * FR-AUTO-098: the part of a block a preview marks, the one the value
 * picker's tree has in focus: an entry (by the id its preview gives it), or
 * one of its fields; a row (by its document), or one of its cells (by its
 * column).
 */
export interface PreviewMark {
  entry?: string
  field?: 'checked' | 'label'
  row?: string
  column?: string
}
/** How long a document read for a preview is reused before it is read again. */
const PREVIEW_TTL_MS = 30_000

interface DocumentValues {
  sections: Record<string, unknown>
  properties: Record<string, unknown>
}

const documents = new Map<
  DocumentId,
  { at: number; values: Promise<DocumentValues | null> }
>()

async function readDocumentValues(
  id: DocumentId,
): Promise<DocumentValues | null> {
  const state = await readPageState(id)
  const document = loadedCopy(state, id)
  const snapshot = parseSnapshot(document)
  return { sections: snapshot.sections, properties: snapshot.properties }
}

/**
 * Whether a preview may read a document. A row's cell or a canvas object can
 * point at any page, so it is judged by its own metadata; an unknown one is
 * asked for and stays hidden until the answer comes (as table cells are,
 * `syncTableData`).
 */
function previewAccess(id: DocumentId): 'readable' | 'offline' | 'hidden' {
  const { visible, request, offline } = referenceVisible(id, referenceAccess(id))
  if (request) ensureReferenceMetadata(id)
  // FR-ACCESS-012: unknown while offline is not available offline.
  return visible ? 'readable' : offline ? 'offline' : 'hidden'
}

function previewReadable(id: DocumentId): boolean {
  return previewAccess(id) === 'readable'
}

/**
 * A document's sections and properties, or null when the viewer cannot read
 * it. Reads are shared and kept for a while, so every preview of a session
 * that shows the same document reads it once.
 */
function previewDocument(id: DocumentId): Promise<DocumentValues | null> {
  if (!previewReadable(id)) return Promise.resolve(null)
  const now = Date.now()
  const cached = documents.get(id)
  if (cached && now - cached.at < PREVIEW_TTL_MS) return cached.values
  const values = readDocumentValues(id).catch(() => {
    // A failed read is not kept: the next preview asks again.
    if (documents.get(id)?.values === values) documents.delete(id)
    return null
  })
  documents.set(id, { at: now, values })
  return values
}

function blockLines(node: JSONContent): string[] {
  if (node.type === 'text') return [node.text ?? '']
  const children = node.content ?? []
  const inline = children.every(
    (child) => child.type === 'text' || child.type === BREAK_NODE,
  )
  if (inline) {
    return [
      children
        .map((child) => (child.type === BREAK_NODE ? ' ' : (child.text ?? '')))
        .join(''),
    ]
  }
  return children.flatMap(blockLines)
}

/**
 * The first lines of a text block: a ProseMirror document, or the HTML a
 * block stores while its page's text has never been opened in an editor.
 */
export function textPreviewLines(
  doc: JSONContent | string,
  max = TEXT_PREVIEW_LINES,
): string[] {
  const lines =
    typeof doc === 'string'
      ? Array.from(inertHtml(doc).children).flatMap((element) =>
          element.matches('ul, ol')
            ? Array.from(element.children, (item) => item.textContent ?? '')
            : [element.textContent ?? ''],
        )
      : blockLines(doc)
  const text = lines.map((line) => line.trim()).filter((line) => line !== '')
  if (text.length === 0 && typeof doc === 'string') {
    const plain = richTextToPlainText(doc).trim()
    return plain === '' ? [] : [plain]
  }
  return text.slice(0, max)
}

/** A property value as a short line of text; empty when it has none. */
function previewValueText(value: unknown): string {
  const entry = propertyEntry(value)
  const inner = entry.value
  if (inner === undefined || inner === null) return ''
  if (entry.type === 'boolean') return inner === true ? '✓' : ''
  if (entry.type === 'url') {
    const link = parseLinkValue(inner)
    return link ? linkText(link) : ''
  }
  if (entry.type === 'reference') {
    const id = tryDocumentId((inner as { $ref?: unknown } | null)?.$ref)
    if (!id) return ''
    const access = previewAccess(id)
    if (access === 'offline') return OFFLINE_REFERENCE
    if (access !== 'readable') return ''
    return richTextToPlainText(pageTitle(id)).trim()
  }
  if (entry.type === 'user') {
    const id = tryUserId((inner as { $user?: unknown } | null)?.$user)
    if (!id) return ''
    const user = directoryUser(id)
    return user ? memberDisplayName(user) : ''
  }
  if (entry.type === 'list' && Array.isArray(inner)) {
    return inner
      .map((item) => previewValueText({ type: entry.itemType, value: item }))
      .filter((text) => text !== '')
      .join(', ')
  }
  if (typeof inner === 'string') return richTextToPlainText(inner).trim()
  if (typeof inner === 'number') return String(inner)
  return ''
}

interface ChecklistPreviewEntry {
  /** The entry's document, or its block for an entry of the page (DR-0060). */
  id: string
  label: string
  done: boolean
}

export interface ChecklistPreview {
  entries: ChecklistPreviewEntry[]
  /** Every entry of the list, the ones not previewed included. */
  total: number
}

/**
 * FR-SECTION-117: the first entries of a checklist whose entries are blocks
 * of its page (DR-0060), as that page holds them (`viewSourceBlocksInside`):
 * each entry's label and tick. An entry stored pointing at a page reads as
 * one of the page's own (FR-CHECK-092).
 */
export function loadEntryChecklistPreview(
  blocks: readonly CoreBlock[],
  limits: PreviewLimits = VIEW_PREVIEW_LIMITS,
): Promise<ChecklistPreview> {
  const all = blocks.filter((block) => block.type === 'entry')
  const entries = all.slice(0, limits.entries).map((entry) => ({
    id: entry.id,
    label: typeof entry.label === 'string' ? entry.label.trim() : '',
    done: entry.checked === true,
  }))
  return Promise.resolve({ entries, total: all.length })
}

export interface TablePreview {
  columns: string[]
  /** The first rows' cells as text, one per shown column. */
  rows: string[][]
  /** The shown rows' block ids and columns' ids, to mark one (FR-AUTO-098). */
  rowIds?: string[]
  columnIds?: string[]
  /** Total columns and rows held by the table, including those past limits. */
  totalColumns?: number
  totalRows?: number
}

/**
 * FR-SECTION-133, FR-TABLE-100, FR-TABLE-106 (DR-0060 stage 3): read a table
 * block's preview synchronously from its child `column` and `row` blocks
 * (`inside`), with zero network reads and leaving legacy `block.table` unread.
 */
export function loadTablePreview(
  blocks: readonly CoreBlock[],
  limits: PreviewLimits = VIEW_PREVIEW_LIMITS,
): Promise<TablePreview> {
  const table = tableFromBlocks(blocks)
  const columns = table.columns.slice(0, limits.columns)
  const rows = table.rows.slice(0, limits.rows)
  return Promise.resolve({
    columns: columns.map((column) => column.name),
    rowIds: rows.map((row) => row.id),
    columnIds: columns.map((column) => column.id),
    totalColumns: table.columns.length,
    totalRows: table.rows.length,
    rows: rows.map((row) =>
      columns.map((column) => previewValueText(row.cells[column.id])),
    ),
  })
}

interface CanvasPreviewShape extends Rect {
  id: CanvasObjectId
  shape: CanvasShape
  fill: CanvasValues['fill']
  stroke: CanvasValues['stroke']
  /** FR-CANVAS-158: whether the shape is drawn with an outline. */
  outline: boolean
  text: string
  /** An arrow's line; null for every other shape. */
  path: Point[] | null
  /**
   * FR-CANVAS-190: the kind of a block object, drawn as a frame with a top
   * bar and its kind's name; null for every other object.
   */
  block: CanvasBlockKind | null
}

export interface CanvasPreview {
  shapes: CanvasPreviewShape[]
  /** What the shapes cover together, or null when nothing is drawn. */
  bounds: Rect | null
  /** Total objects held by the canvas, including any past preview cap. */
  total?: number
}

/**
 * FR-SECTION-078, FR-CANVAS-234 (DR-0060 stage 4): a canvas block's object
 * blocks read directly from `inside`, bottom to top, and the area they cover.
 * Only external linked property targets are fetched via `previewDocument`.
 */
export async function loadCanvasPreview(
  blocks: readonly CoreBlock[],
): Promise<CanvasPreview> {
  const seen = new Set<string>()
  const all = blocks.filter((block) => {
    if (!isCanvasObjectBlock(block) || seen.has(block.id)) return false
    seen.add(block.id)
    return true
  })
  const shown = all.slice(0, CANVAS_PREVIEW_OBJECTS)
  const externalRefs = new Set<DocumentId>()
  for (const block of shown) {
    for (const property of CANVAS_PROPERTIES) {
      const link = canvasLink(block[property])
      if (link) externalRefs.add(link.$ref)
    }
  }
  const refList = [...externalRefs]
  const read = await Promise.all(refList.map((id) => previewDocument(id)))
  const externalTargets = new Map<DocumentId, CanvasLinkTarget>()
  refList.forEach((id, index) => {
    const values = read[index]
    if (values) {
      externalTargets.set(id, {
        properties: values.properties,
        writable: false,
      })
    }
  })
  const byId = new Map<CanvasObjectId, CoreBlock>()
  const objects: CanvasObject[] = shown.map((block) => {
    const id = block.id as CanvasObjectId
    byId.set(id, block)
    return resolveCanvasObject(id, block, false, (linked) =>
      externalTargets.get(linked),
    )
  })
  const outlines = new Map(objects.map((object) => [object.id, object]))
  const shapes = objects.flatMap((object): CanvasPreviewShape[] => {
    // FR-CANVAS-190: an object is a block when its `block` value reads as
    // one, whatever its shape says.
    const block = readCanvasBlock(byId.get(object.id)?.[CANVAS_BLOCK_PROPERTY])
    const path =
      !block && object.shape === 'arrow' ? arrowPath(object, outlines) : null
    if (!block && object.shape === 'arrow' && !path) return []
    return [
      {
        id: object.id,
        shape: object.shape,
        x: object.x,
        y: object.y,
        width: object.width,
        height: object.height,
        fill: object.fill,
        stroke: object.stroke,
        outline: object.stroke_style !== 'none',
        text: object.text,
        path,
        block: block?.type ?? null,
      },
    ]
  })
  const bounds = boundsOf(
    shapes.flatMap((shape) => {
      if (!shape.path) return [shape]
      const rect = pathBounds(shape.path)
      return rect ? [rect] : []
    }),
  )
  return { shapes, bounds, total: all.length }
}

/** What a block is, as the picker names it. */
export function blockKindLabel(block: PageSectionEntry): string {
  switch (block.type) {
    case 'heading':
      return 'Heading'
    case 'checklist':
      return 'Checklist'
    case 'table':
      return 'Table'
    case 'canvas':
      return 'Canvas'
    case 'view':
      return 'View'
    case 'image':
      return 'Image'
    case 'link':
      return 'Link'
    case 'poll':
      return 'Poll'
    case 'map':
      return 'Map'
    case 'file':
      return 'File'
    case 'math':
      return 'Math'
    case 'embed':
      return 'Embed'
    case 'comments':
      return 'Comments'
    default:
      return 'Text'
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

/**
 * How much a block holds, shown beside its kind: "3 columns · 12 rows".
 * `entries` is a checklist's entry count, `tableCounts` is a table's column
 * and row counts, and `canvasObjects` is a canvas's object count once read
 * from `inside`.
 */
export function blockCountLabel(
  block: PageSectionEntry,
  entries: number | null = null,
  tableCounts: { columns: number; rows: number } | null = null,
  canvasObjects: number | null = null,
): string {
  if (block.type === 'checklist') {
    return entries === null ? '' : plural(entries, 'entry', 'entries')
  }
  if (block.type === 'table') {
    return tableCounts === null
      ? ''
      : [
          plural(tableCounts.columns, 'column', 'columns'),
          plural(tableCounts.rows, 'row', 'rows'),
        ].join(' · ')
  }
  if (block.type === 'canvas') {
    return canvasObjects === null ? '' : plural(canvasObjects, 'object', 'objects')
  }
  return ''
}
