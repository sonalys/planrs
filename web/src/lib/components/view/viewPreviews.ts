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
  type CoreBlock,
  isReferenceAnnotation,
  type PageSectionEntry,
  type TableSectionConfig,
} from '@/lib/models/types'
import { tableCellKey } from '@/lib/table/tableCells'

/**
 * FR-SECTION-078: the small, read-only previews of a page's blocks shown by
 * a view's source picker. Table rows, canvas objects, and the entries of a
 * checklist that names a list document live in documents of their own, so a
 * preview reads a few of them, at most its limits each (a view's few lines,
 * or as many as the value picker draws, FR-AUTO-098), and never writes
 * anything. A checklist's entries that are blocks of its page (DR-0060) are
 * read with the page, and only a page an entry points at is read apart.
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
 * The page an entry block points at (DR-0060): its label and tick are that
 * page's properties named by `label` and `done`, not the entry's fields.
 */
interface EntryPage {
  id: DocumentId
  label: string
  done: string
}

function entryPage(entry: CoreBlock): EntryPage | null {
  const page = entry.page
  if (!page || typeof page !== 'object' || Array.isArray(page)) return null
  const { $ref, label, done } = page as Record<string, unknown>
  const id = typeof $ref === 'string' ? tryDocumentId($ref) : null
  if (!id) return null
  return {
    id,
    label: typeof label === 'string' ? label : '',
    done: typeof done === 'string' ? done : '',
  }
}

/**
 * FR-SECTION-117: the first entries of a checklist whose entries are blocks
 * of its page (DR-0060), as that page holds them (`viewSourceBlocksInside`):
 * each entry's label and tick, or, for one that points at a page, that
 * page's, read as an entry of a list document reads it.
 */
export async function loadEntryChecklistPreview(
  blocks: readonly CoreBlock[],
  limits: PreviewLimits = VIEW_PREVIEW_LIMITS,
): Promise<ChecklistPreview> {
  const all = blocks.filter((block) => block.type === 'entry')
  const shown = all.slice(0, limits.entries)
  const pages = shown.map(entryPage)
  // A page an entry points at keeps its own access (DR-0060), so it is
  // judged by its own metadata, as a table cell's page is.
  const values = await Promise.all(
    pages.map((page) => (page ? previewDocument(page.id) : null)),
  )
  const entries = shown.flatMap((entry, index): ChecklistPreviewEntry[] => {
    const page = pages[index]
    if (!page) {
      const label = typeof entry.label === 'string' ? entry.label : ''
      return [
        {
          id: entry.id,
          label: richTextToPlainText(label).trim(),
          done: entry.checked === true,
        },
      ]
    }
    const read = values[index]
    if (!read) {
      // FR-ACCESS-012: a page unknown offline, or one readable that the
      // device holds no copy of while offline, is not available offline.
      // FR-ACCESS-014: one the viewer cannot read, or any unread one while
      // online, is left out of the preview.
      const access = previewAccess(page.id)
      const offline =
        access === 'offline' ||
        (access === 'readable' && !connectionState.networkOnline)
      return offline
        ? [{ id: entry.id, label: OFFLINE_REFERENCE, done: false }]
        : []
    }
    const record = { properties: read.properties }
    const label = checklistLabelValue(
      checklistEntryValue(record, page.label),
      [],
    ).label
    return [
      {
        id: entry.id,
        label: richTextToPlainText(label).trim(),
        done: checklistDoneState(checklistEntryValue(record, page.done)),
      },
    ]
  })
  return { entries, total: all.length }
}

/**
 * The first entries of a checklist block that names a list document of its
 * own (a list made before DR-0060, or a canvas's checklist), label and
 * checked state.
 */
export async function loadChecklistPreview(
  pageId: DocumentId,
  listId: DocumentId,
  limits: PreviewLimits = VIEW_PREVIEW_LIMITS,
): Promise<ChecklistPreview> {
  const list = await previewDocument(listId, pageId)
  const raw = list?.sections.checklist
  // An entry the list names twice is one entry, at its first place, as a
  // canvas's objects are (DR-0067).
  const seen = new Set<string>()
  const annotations = (Array.isArray(raw) ? raw.filter(isReferenceAnnotation) : []).filter(
    (annotation) => {
      if (seen.has(annotation.$ref)) return false
      seen.add(annotation.$ref)
      return true
    },
  )
  const shown = annotations.slice(0, limits.entries)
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
  /** The shown rows' documents and columns' ids, to mark one (FR-AUTO-098). */
  rowIds?: string[]
  columnIds?: string[]
}

/**
 * The properties of a document its caller holds already (the rows of a
 * table of the open page), or none to read it as a preview does.
 */
export type HeldValues = (
  id: DocumentId,
) => Record<string, unknown> | undefined

/**
 * A cell's value in the properties its caller holds, as the automations'
 * "Now" reads it (FR-AUTO-093): an empty path is the row's title.
 */
function heldCellText(properties: Record<string, unknown>, path: string): string {
  const empty = path.split('.').every((segment) => segment === '')
  return previewValueText(propertyValueAtPath(properties, empty ? 'title' : path))
}

/**
 * A table block's column names and its first rows, as text. A cell whose
 * document `held` gives is drawn from it, read before anything is awaited
 * so a reactive caller hears of its changes (FR-AUTO-098); the others are
 * read as a view reads them.
 */
export async function loadTablePreview(
  table: TableSectionConfig,
  limits: PreviewLimits = VIEW_PREVIEW_LIMITS,
  held?: HeldValues,
): Promise<TablePreview> {
  const columns = (table.columns ?? []).slice(0, limits.columns)
  const rows = (table.rows ?? []).slice(0, limits.rows)
  const cells = rows.map((row) =>
    columns.map(
      (column) => table.cells?.[tableCellKey(row.$ref, column.id)] ?? null,
    ),
  )
  const heldTexts = cells.map((row) =>
    row.map((cell) => {
      const id = cell && held ? tryDocumentId(cell.$ref) : null
      const values = id ? held?.(id) : undefined
      return cell && values ? heldCellText(values, cell.path) : null
    }),
  )
  const ids = new Set<DocumentId>()
  for (const [rowIndex, row] of cells.entries()) {
    for (const [cellIndex, cell] of row.entries()) {
      const id = cell ? tryDocumentId(cell.$ref) : null
      if (id && heldTexts[rowIndex][cellIndex] === null) ids.add(id)
    }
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
    rowIds: rows.map((row) => row.$ref),
    columnIds: columns.map((column) => column.id),
    rows: cells.map((row, rowIndex) =>
      row.map((cell, cellIndex) => {
        const kept = heldTexts[rowIndex][cellIndex]
        if (kept !== null) return kept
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

/**
 * A canvas block's objects, bottom to top, and the area they cover. An
 * object the canvas lists twice is drawn once, at its first place, as the
 * canvas draws it (`canvasOrders`; DR-0067).
 */
export async function loadCanvasPreview(
  canvas: CanvasSectionConfig,
): Promise<CanvasPreview> {
  const refs = [
    ...new Set(
      (canvas.objects ?? []).flatMap(({ $ref }) => {
        const id = tryDocumentId($ref)
        return id ? [id] : []
      }),
    ),
  ].slice(0, CANVAS_PREVIEW_OBJECTS)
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
