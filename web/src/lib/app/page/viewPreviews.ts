import { loadedCopy } from '@/lib/api/pageDeclaration'
import type { JSONContent } from '@/lib/editor/pmTypes'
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
import { mapPropertyLink, readMapName } from '@/lib/models/map/map'
import { linkText, parseLinkValue } from '@/lib/models/page/link'
import { propertyEntry } from '@/lib/models/page/properties'
import { OFFLINE_REFERENCE } from '@/lib/models/page/references'
import { tableFromBlocks } from '@/lib/models/page/tableView'
import { memberDisplayName } from '@/lib/models/workspace/users'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'

const TEXT_PREVIEW_LINES = 3
const CANVAS_PREVIEW_OBJECTS = 60

export interface PreviewLimits {
  entries: number
  rows: number
  columns: number
}

const VIEW_PREVIEW_LIMITS: PreviewLimits = { entries: 4, rows: 3, columns: 5 }

export interface PreviewMark {
  entry?: string
  field?: 'checked' | 'label'
  row?: string
  column?: string
}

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
  try {
    const snapshot = parseSnapshot(document)
    return { sections: snapshot.sections, properties: snapshot.properties }
  } finally {
    if (typeof document.free === 'function') document.free()
  }
}

function previewAccess(id: DocumentId): 'readable' | 'offline' | 'hidden' {
  const { visible, request, offline } = referenceVisible(
    id,
    referenceAccess(id),
  )
  if (request) ensureReferenceMetadata(id)
  return visible ? 'readable' : offline ? 'offline' : 'hidden'
}

function previewReadable(id: DocumentId): boolean {
  return previewAccess(id) === 'readable'
}

function previewDocument(id: DocumentId): Promise<DocumentValues | null> {
  if (!previewReadable(id)) return Promise.resolve(null)
  const now = Date.now()
  const cached = documents.get(id)
  if (cached && now - cached.at < PREVIEW_TTL_MS) return cached.values
  const values = readDocumentValues(id).catch(() => {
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
  id: string
  label: string
  done: boolean
}

export interface ChecklistPreview {
  entries: ChecklistPreviewEntry[]

  total: number
}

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

  rows: string[][]

  rowIds?: string[]
  columnIds?: string[]

  totalColumns?: number
  totalRows?: number
}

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

  outline: boolean
  text: string

  path: Point[] | null

  block: CanvasBlockKind | null
}

export interface CanvasPreview {
  shapes: CanvasPreviewShape[]

  bounds: Rect | null

  total?: number
}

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

export interface MapPreview {
  pins: string[]
  totalPins: number
  totalObjects: number
}

export async function loadMapPreview(
  blocks: readonly CoreBlock[],
): Promise<MapPreview> {
  const seen = new Set<string>()
  const pinBlocks: CoreBlock[] = []
  let totalPins = 0
  let totalObjects = 0
  for (const block of blocks) {
    if (seen.has(block.id)) continue
    seen.add(block.id)
    if (block.type === 'map_object') {
      totalObjects += 1
      if (propertyEntry(block.kind).value !== 'link') {
        totalPins += 1
        if (pinBlocks.length < 6) pinBlocks.push(block)
      }
      continue
    }
    if (isCanvasObjectBlock(block)) {
      totalObjects += 1
    }
  }
  const externalRefs = new Set<DocumentId>()
  for (const block of pinBlocks) {
    const link = mapPropertyLink(block.name)
    if (link) externalRefs.add(link.$ref)
  }
  const refList = [...externalRefs]
  const read =
    refList.length > 0
      ? await Promise.all(refList.map((id) => previewDocument(id)))
      : []
  const externalDocs = new Map<DocumentId, Record<string, unknown>>()
  refList.forEach((id, index) => {
    const doc = read[index]
    if (doc) externalDocs.set(id, doc.properties)
  })
  const pins = pinBlocks.map((block) => {
    const link = mapPropertyLink(block.name)
    const rawName = link
      ? externalDocs.get(link.$ref)?.[link.property]
      : block.name
    const name = readMapName(rawName)?.trim() ?? ''
    return name || 'Pin'
  })
  return { pins, totalPins, totalObjects }
}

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
    case 'recurring':
      return 'Recurring tasks'
    default:
      return 'Text'
  }
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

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
  if (block.type === 'canvas' || block.type === 'map') {
    return canvasObjects === null
      ? ''
      : plural(canvasObjects, 'object', 'objects')
  }
  return ''
}
