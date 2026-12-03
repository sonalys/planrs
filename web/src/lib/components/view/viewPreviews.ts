import type { JSONContent } from '@tiptap/core'
import { readPageState } from '@/lib/api/documentSockets'
import { parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  canReadReference,
  ensureReferenceMetadata,
  referenceAccess,
  referenceVisible,
} from '@/lib/app/access.svelte'
import { connectionState } from '@/lib/app/connection.svelte'
import { inertHtml, richTextToPlainText } from '@/lib/editor/richText'
import {
  arrowPath,
  boundsOf,
  type CanvasLinkTarget,
  type CanvasObject,
  type CanvasShape,
  type CanvasValues,
  pathBounds,
  type Point,
  type Rect,
  resolveCanvasObject,
} from '@/lib/models/canvas'
import {
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockKind,
  readCanvasBlock,
} from '@/lib/models/canvasBlock'
import {
  checklistDoneState,
  checklistEntryMapping,
  checklistEntryValue,
  checklistLabelValue,
} from '@/lib/models/checklist'
import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import { linkText, parseLinkValue } from '@/lib/models/link'
import { propertyEntry, propertyValueAtPath } from '@/lib/models/properties'
import { OFFLINE_REFERENCE } from '@/lib/models/references'
import {
  type CanvasSectionConfig,
  isReferenceAnnotation,
  type PageSectionEntry,
  type TableSectionConfig,
} from '@/lib/models/types'
import { tableCellKey } from '@/lib/table/tableCells'

/**
 * FR-SECTION-078: the small, read-only previews of a page's blocks shown by
 * a view's source picker. Checklist entries, table rows, and canvas objects
 * live in documents of their own, so a preview reads a few of them, at most
 * `*_PREVIEW_*` each, and never writes anything.
 */

const TEXT_PREVIEW_LINES = 3
const CHECKLIST_PREVIEW_ENTRIES = 4
const TABLE_PREVIEW_ROWS = 3
const TABLE_PREVIEW_COLUMNS = 5
const CANVAS_PREVIEW_OBJECTS = 60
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
  const document = new WasmCrdtDocument()
  document.loadSnapshot(state)
  const snapshot = parseSnapshot(document)
  return { sections: snapshot.sections, properties: snapshot.properties }
}

/**
 * Whether a preview may read a document. A checklist's list is read as a part
 * of the page it belongs to, and its entries as a part of the list. A row's
 * cell or a canvas object can point at any page, so it is judged by its own
 * metadata, never with the source page as a made-up parent; an unknown one is
 * asked for and stays hidden until the answer comes (as table cells are,
 * `syncTableData`).
 */
function previewAccess(
  id: DocumentId,
  parentId?: DocumentId,
): 'readable' | 'offline' | 'hidden' {
  if (parentId) return canReadReference(id, parentId) ? 'readable' : 'hidden'
  const { visible, request, offline } = referenceVisible(id, referenceAccess(id))
  if (request) ensureReferenceMetadata(id)
  // FR-ACCESS-012: unknown while offline is not available offline.
  return visible ? 'readable' : offline ? 'offline' : 'hidden'
}

function previewReadable(id: DocumentId, parentId?: DocumentId): boolean {
  return previewAccess(id, parentId) === 'readable'
}

/**
 * A document's sections and properties, or null when the viewer cannot read
 * it. Reads are shared and kept for a while, so every preview of a session
 * that shows the same document reads it once.
 */
function previewDocument(
  id: DocumentId,
  parentId?: DocumentId,
): Promise<DocumentValues | null> {
  if (!previewReadable(id, parentId)) return Promise.resolve(null)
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
    (child) => child.type === 'text' || child.type === 'hardBreak',
  )
  if (inline) {
    return [
      children
        .map((child) => (child.type === 'hardBreak' ? ' ' : (child.text ?? '')))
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
  id: DocumentId
  label: string
  done: boolean
}

export interface ChecklistPreview {
  entries: ChecklistPreviewEntry[]
  /** Every entry of the list, the ones not previewed included. */
  total: number
}

/** The first entries of a checklist block's list, label and checked state. */
export async function loadChecklistPreview(
  pageId: DocumentId,
  listId: DocumentId,
): Promise<ChecklistPreview> {
  const list = await previewDocument(listId, pageId)
  const raw = list?.sections.checklist
  const annotations = Array.isArray(raw)
    ? raw.filter(isReferenceAnnotation)
    : []
  const shown = annotations.slice(0, CHECKLIST_PREVIEW_ENTRIES)
  // An entry is judged under its list, as a linked checklist judges it
  // (`syncBlockChecklistItemSockets`).
  const values = await Promise.all(
    shown.map((annotation) => previewDocument(annotation.$ref, listId)),
  )
  const entries = shown.flatMap((annotation, index) => {
    const entry = values[index]
    if (!entry) {
      // FR-ACCESS-012: one readable under its list that the device holds no
      // copy of while offline says it is not available offline.
      // FR-ACCESS-014: one the local model denies under its list, or any
      // unread one while online, is left out of the preview.
      return !connectionState.networkOnline &&
        canReadReference(annotation.$ref, listId)
        ? [{ id: annotation.$ref, label: OFFLINE_REFERENCE, done: false }]
        : []
    }
    const record = { ...entry.sections, properties: entry.properties }
    const mapping = checklistEntryMapping(annotation)
    const label = checklistLabelValue(
      checklistEntryValue(record, mapping.label),
      [],
    ).label
    return [
      {
        id: annotation.$ref,
        label: richTextToPlainText(label).trim(),
        done: checklistDoneState(checklistEntryValue(record, mapping.done)),
      },
    ]
  })
  return { entries, total: annotations.length }
}

export interface TablePreview {
  columns: string[]
  /** The first rows' cells as text, one per shown column. */
  rows: string[][]
}

/** A table block's column names and its first rows, as text. */
export async function loadTablePreview(
  table: TableSectionConfig,
): Promise<TablePreview> {
  const columns = (table.columns ?? []).slice(0, TABLE_PREVIEW_COLUMNS)
  const rows = (table.rows ?? []).slice(0, TABLE_PREVIEW_ROWS)
  const cells = rows.map((row) =>
    columns.map(
      (column) => table.cells?.[tableCellKey(row.$ref, column.id)] ?? null,
    ),
  )
  const ids = new Set<DocumentId>()
  for (const cell of cells.flat()) {
    const id = cell ? tryDocumentId(cell.$ref) : null
    if (id) ids.add(id)
  }
  const read = new Map(
    await Promise.all(
      Array.from(
        ids,
        async (id) => [id, await previewDocument(id)] as const,
      ),
    ),
  )
  return {
    columns: columns.map((column) => column.name),
    rows: cells.map((row) =>
      row.map((cell) => {
        const values = cell ? read.get(cell.$ref) : null
        if (values && cell) {
          return previewValueText(propertyValueAtPath(values.properties, cell.path))
        }
        // FR-ACCESS-012
        const id = cell ? tryDocumentId(cell.$ref) : null
        return id && previewAccess(id) === 'offline' ? OFFLINE_REFERENCE : ''
      }),
    ),
  }
}

interface CanvasPreviewShape extends Rect {
  id: DocumentId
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
}

/** A canvas block's objects, bottom to top, and the area they cover. */
export async function loadCanvasPreview(
  canvas: CanvasSectionConfig,
): Promise<CanvasPreview> {
  const refs = (canvas.objects ?? [])
    .slice(0, CANVAS_PREVIEW_OBJECTS)
    .flatMap(({ $ref }) => {
      const id = tryDocumentId($ref)
      return id ? [id] : []
    })
  const read = await Promise.all(refs.map((id) => previewDocument(id)))
  const known = new Map<DocumentId, CanvasLinkTarget>()
  refs.forEach((id, index) => {
    const values = read[index]
    if (values)
      known.set(id, { properties: values.properties, writable: false })
  })
  const objects: CanvasObject[] = refs.flatMap((id) => {
    const target = known.get(id)
    return target
      ? [
          resolveCanvasObject(id, target.properties, false, (linked) =>
            known.get(linked),
          ),
        ]
      : []
  })
  const outlines = new Map(objects.map((object) => [object.id, object]))
  const shapes = objects.flatMap((object): CanvasPreviewShape[] => {
    // FR-CANVAS-190: an object is a block when its `block` value reads as
    // one, whatever its shape says.
    const block = readCanvasBlock(
      known.get(object.id)?.properties[CANVAS_BLOCK_PROPERTY],
    )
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
  return { shapes, bounds }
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
    default:
      return 'Text'
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

/**
 * How much a block holds, shown beside its kind: "3 columns · 12 rows".
 * `entries` is a checklist's entry count once its list has been read.
 */
export function blockCountLabel(
  block: PageSectionEntry,
  entries: number | null = null,
): string {
  if (block.type === 'checklist') {
    return entries === null ? '' : plural(entries, 'entry', 'entries')
  }
  if (block.type === 'table') {
    return [
      plural(block.table?.columns?.length ?? 0, 'column', 'columns'),
      plural(block.table?.rows?.length ?? 0, 'row', 'rows'),
    ].join(' · ')
  }
  if (block.type === 'canvas') {
    return plural(block.canvas?.objects?.length ?? 0, 'object', 'objects')
  }
  return ''
}
