import { mergeUpdatesWasm } from '@/lib/api/wasm'
import { withDocumentSocket } from '@/lib/api/documentSockets'
import { readJson } from '@/lib/api/offline'
import {
  removePageProperty,
  writePageProperty,
} from '@/lib/api/pagePropertyWrites'
import {
  type BlockFieldsUpdate,
  errorText,
  readBlocksInside,
  readLabelRichText,
  setBlocksFields,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  accessState,
  canWriteReference,
  requirePageWrite,
} from '@/lib/app/core/access.svelte'
import { documentsState } from '@/lib/app/core/documents.svelte'
import { noticesState } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  pageDocumentState,
  writePageBlocks,
} from '@/lib/app/page/pageDocument.svelte'
import { pushPageHistory } from '@/lib/app/page/pageHistory'
import {
  findPageSection,
  pageSectionsState,
} from '@/lib/app/page/pageSections.svelte'
import {
  beginDocumentWrite,
  showDocumentValues,
  tableDataState,
} from '@/lib/app/page/tableData.svelte'
import {
  viewSourceBlock,
  viewSourceBlocksInside,
  viewSourceLabelRichText,
} from '@/lib/app/page/viewSources.svelte'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
import {
  clipboardEntryNewBlocks,
  entryLabelHtml,
} from '@/lib/editor/entryLabelXml'
import {
  type CanvasClipboardConfig,
  type CanvasClipboardObject,
  type CanvasObjectsClipboardPayload,
  serializeCanvasObjectsClipboard,
} from '@/lib/editor/pageClipboard'
import {
  anchorStoredValue,
  boundsOf,
  CANVAS_DEFAULTS,
  CANVAS_PROPERTIES,
  type CanvasChange,
  type CanvasLayerMove,
  type CanvasObject,
  type CanvasObjectInit,
  type CanvasStyle,
  canvasLink,
  canvasPlainText,
  canvasStoredValue,
  linkedStoredValue,
  objectRefStoredValue,
  type Point,
  pointsStoredValue,
  readCanvasStyle,
  readCanvasValue,
  readObjectRef,
  readRefZoom,
  type Rect,
  rectsIntersect,
  refZoomStoredValue,
  reorderCanvasObjects,
  resolveCanvasObject,
  roundCanvas,
} from '@/lib/models/canvas/canvas'
import {
  DEFAULT_MAP_ZOOM,
  type MapStoredRect,
  mapWorldSize,
  roundMapMercator,
} from '@/lib/models/map/map'
import {
  CANVAS_BLOCK_MIN_SIZE,
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
  canvasBlockStoredValue,
  canvasChecklistCopy,
  canvasObjectBlockType,
  canvasTableCopy,
  isCanvasObjectBlock,
  isFramelessCanvasBlock,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import {
  type CanvasObjectId,
  type DocumentId,
  newCanvasObjectId,
  newColumnId,
  newRowId,
  newSectionId,
  uuidv7,
} from '@/lib/models/ids'
import { tableConfigToBlocks, tableFromBlocks } from '@/lib/models/page/tableView'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { type CanvasLinkEditor, canvasLinkState } from './canvasLinks.svelte'
import { requestCanvasSelection } from './canvasViewport'

export const CANVAS_STYLE_KEY = 'canvasStyle'

class CanvasState {
  get linkEditor(): CanvasLinkEditor | null {
    return canvasLinkState.editor
  }
  set linkEditor(value: CanvasLinkEditor | null) {
    canvasLinkState.editor = value
  }

  nextStyle = $state<CanvasStyle>(
    readCanvasStyle(readJson<unknown>(CANVAS_STYLE_KEY, null)),
  )

  selectRequest = $state<{
    sectionId: string
    ids: CanvasObjectId[]
    key: number
    reveal?: boolean
    select?: boolean
    focusSurface?: boolean
  } | null>(null)
  get linkDocOptions(): Array<{ id: DocumentId; title: string }> {
    return canvasLinkState.docOptions
  }
  get linkFieldOptions(): Array<{
    value: string
    label: string
    type: string
  }> {
    return canvasLinkState.fieldOptions
  }
}

export const canvasState = new CanvasState()

export function isCanvasLikeSectionType(type: string | undefined): boolean {
  return type === 'canvas' || type === 'map'
}

function hasCanvasSection(sectionId: string): boolean {
  return isCanvasLikeSectionType(findPageSection(sectionId)?.type)
}

export function canvasBlocks(
  sectionId: string,
  viewSourcePageId?: DocumentId,
): CoreBlock[] {
  const children = viewSourcePageId
    ? viewSourceBlocksInside(viewSourcePageId, sectionId)
    : (pageDocumentState.snapshot.inside?.[sectionId] ?? [])
  return children.filter(isCanvasObjectBlock)
}

export function canvasObjectIds(sectionId: string): CanvasObjectId[] {
  return canvasBlocks(sectionId).map((block) => block.id as CanvasObjectId)
}

export function canvasObstacleRects(sectionId: string): Rect[] {
  if (findPageSection(sectionId)?.type !== 'canvas') return []
  const out: Rect[] = []
  for (const block of canvasBlocks(sectionId)) {
    if (block.start !== undefined || block.end !== undefined) continue
    const x = readCanvasValue('x', block.x)
    const y = readCanvasValue('y', block.y)
    const width = readCanvasValue('width', block.width)
    const height = readCanvasValue('height', block.height)
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      width <= 0 ||
      height <= 0
    ) {
      continue
    }
    out.push({ x, y, width, height })
  }
  return out
}

export function mapObstacleRects(sectionId: string): MapStoredRect[] {
  if (findPageSection(sectionId)?.type !== 'map') return []
  const out: MapStoredRect[] = []
  for (const block of canvasBlocks(sectionId)) {
    if (block.start !== undefined || block.end !== undefined) continue
    const x = readCanvasValue('x', block.x)
    const y = readCanvasValue('y', block.y)
    const width = readCanvasValue('width', block.width)
    const height = readCanvasValue('height', block.height)
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      width <= 0 ||
      height <= 0
    ) {
      continue
    }
    out.push({
      x,
      y,
      width,
      height,
      ref_zoom: readRefZoom(block.ref_zoom) ?? DEFAULT_MAP_ZOOM,
    })
  }
  return out
}

export function findOpenCanvasObject(
  objectId: CanvasObjectId,
): { sectionId: string; block: CoreBlock } | null {
  for (const section of pageSectionsState.pageSections) {
    if (!isCanvasLikeSectionType(section.type)) continue
    const block = canvasBlocks(section.id).find(
      (candidate) => candidate.id === objectId,
    )
    if (block) return { sectionId: section.id, block }
  }
  return null
}

export function serializeCanvasBlockForClipboard(
  block: CoreBlock,
  viewSourcePageId?: DocumentId,
): CanvasClipboardObject {
  const page = viewSourcePageId ? null : pageDocumentState.crdt
  const inside = pageDocumentState.snapshot.inside
  const { id, type, parent: _parent, ...rest } = block
  const embed = readCanvasBlock(block[CANVAS_BLOCK_PROPERTY])
  const effectiveType =
    embed?.type === 'checklist' || type === 'checklist'
      ? 'checklist'
      : embed?.type === 'table' || type === 'table'
        ? 'table'
        : 'canvas_object'
  const copied: CanvasClipboardObject = {
    id: id as CanvasObjectId,
    type: effectiveType,
    fields: $state.snapshot(rest),
  }
  if (effectiveType === 'checklist') {
    const children = viewSourcePageId
      ? viewSourceBlocksInside(viewSourcePageId, id)
      : page
        ? readBlocksInside(page, id)
        : (inside?.[id] ?? [])
    const entries: ChecklistClipboardEntry[] = []
    for (const child of children) {
      if (child.type !== 'entry') continue
      const text = typeof child.label === 'string' ? child.label : ''
      const html = viewSourcePageId
        ? entryLabelHtml(viewSourceLabelRichText(viewSourcePageId, child.id))
        : page
          ? entryLabelHtml(readLabelRichText(page, child.id))
          : ''
      const indent =
        typeof child.indent === 'number' && child.indent > 0
          ? child.indent
          : undefined
      const done = child.checked === true
      entries.push({
        html,
        text,
        ...(indent !== undefined ? { indent } : {}),
        ...(done ? { done } : {}),
      })
    }
    if (entries.length > 0) copied.entries = entries
  } else if (effectiveType === 'table') {
    const children = viewSourcePageId
      ? viewSourceBlocksInside(viewSourcePageId, id)
      : page
        ? readBlocksInside(page, id)
        : (inside?.[id] ?? [])
    copied.table = structuredClone(tableFromBlocks($state.snapshot(children)))
  }
  return copied
}

export function canvasClipboardConfig(
  sectionId: string,
): CanvasClipboardConfig {
  const section = findPageSection(sectionId)
  const objects = canvasBlocks(sectionId).map((block) =>
    serializeCanvasBlockForClipboard(block),
  )
  return {
    ...(section?.type === 'canvas' && section.height !== undefined
      ? { height: section.height }
      : {}),
    objects,
  }
}

export function copyCanvasObjects(
  sectionId: string,
  ids: readonly CanvasObjectId[],
  viewSourcePageId?: DocumentId,
): { payload: string; plain: string } | null {
  const chosen = new Set<string>(ids)
  const sources = canvasBlocks(sectionId, viewSourcePageId).filter((block) =>
    chosen.has(block.id),
  )
  if (sources.length === 0) return null
  const included: CanvasClipboardObject[] = []
  const plainLines: string[] = []
  for (const source of sources) {
    if (source.start !== undefined || source.end !== undefined) {
      const start = readObjectRef(source.start)
      const end = readObjectRef(source.end)
      if (!start || !end || !chosen.has(start) || !chosen.has(end)) continue
    }
    const serialized = serializeCanvasBlockForClipboard(
      source,
      viewSourcePageId,
    )
    included.push(serialized)
    if (typeof source.title === 'string' && source.title.trim() !== '') {
      plainLines.push(source.title.trim())
    }
    const text = canvasPlainText(source.text).trim()
    if (text !== '') plainLines.push(text)
    if (serialized.entries && serialized.entries.length > 0) {
      for (const entry of serialized.entries) {
        if (entry.text.trim() !== '') plainLines.push(entry.text.trim())
      }
    }
  }
  if (included.length === 0) return null
  return {
    payload: serializeCanvasObjectsClipboard(included, sectionId),
    plain: plainLines.join('\n'),
  }
}

export async function pasteCanvasObjects(
  sectionId: string,
  payload: CanvasObjectsClipboardPayload,
  options: { at: Point; viewportRect: Rect | null; step?: number },
): Promise<CanvasObjectId[]> {
  if (!hasCanvasSection(sectionId) || payload.objects.length === 0) return []
  const step = Math.max(1, options.step ?? 1)
  const sectionIsMap = findPageSection(sectionId)?.type === 'map'
  const normalizedObjects = payload.objects.map((object) => {
    if (sectionIsMap) return object
    const refZoom = readRefZoom(object.fields.ref_zoom)
    if (refZoom === null) return object
    const world = mapWorldSize(refZoom)
    const nextFields: Record<string, unknown> = structuredClone(object.fields)
    delete nextFields.ref_zoom
    if (nextFields.start !== undefined || nextFields.end !== undefined) {
      const flat = (nextFields.points as { value?: unknown } | undefined)?.value
      if (Array.isArray(flat)) {
        nextFields.points = {
          type: 'list',
          item_type: 'float',
          value: flat.map((value) => roundCanvas(Number(value) * world)),
        }
      }
    } else {
      if (!canvasLink(nextFields.x)) {
        const rawX = readCanvasValue('x', nextFields.x)
        if (rawX !== null) {
          nextFields.x = canvasStoredValue('x', roundCanvas(rawX * world))
        }
      }
      if (!canvasLink(nextFields.y)) {
        const rawY = readCanvasValue('y', nextFields.y)
        if (rawY !== null) {
          nextFields.y = canvasStoredValue('y', roundCanvas(rawY * world))
        }
      }
    }
    return { ...object, fields: nextFields }
  })
  const nonArrowRects: Rect[] = []
  for (const object of normalizedObjects) {
    if (object.fields.start !== undefined || object.fields.end !== undefined) {
      continue
    }
    nonArrowRects.push({
      x: readCanvasValue('x', object.fields.x) ?? 0,
      y: readCanvasValue('y', object.fields.y) ?? 0,
      width:
        readCanvasValue('width', object.fields.width) ?? CANVAS_DEFAULTS.width,
      height:
        readCanvasValue('height', object.fields.height) ??
        CANVAS_DEFAULTS.height,
    })
  }
  const sourceBounds = boundsOf(nonArrowRects)
  let dx = 16 * step
  let dy = 16 * step
  const sameCanvasInView =
    payload.sourceSectionId === sectionId &&
    sourceBounds !== null &&
    (options.viewportRect === null ||
      rectsIntersect(sourceBounds, options.viewportRect))
  if (!sameCanvasInView && sourceBounds) {
    const cascade = (step - 1) * 16
    dx = roundCanvas(
      options.at.x - (sourceBounds.x + sourceBounds.width / 2) + cascade,
    )
    dy = roundCanvas(
      options.at.y - (sourceBounds.y + sourceBounds.height / 2) + cascade,
    )
  }

  const copyOf = new Map<string, CanvasObjectId>(
    normalizedObjects.map((object) => [object.id, newCanvasObjectId()]),
  )
  const copies: Array<Record<string, unknown>> = []
  const copyIds: CanvasObjectId[] = []
  const extraBlocks: NewPageBlock[] = []
  const groupCopies = new Map<string, string>()

  for (const source of normalizedObjects) {
    const copy: Record<string, unknown> = structuredClone(source.fields)
    const group = (copy.group as { value?: unknown } | undefined)?.value
    if (typeof group === 'string' && group !== '') {
      let nextGroup = groupCopies.get(group)
      if (!nextGroup) {
        nextGroup = uuidv7()
        groupCopies.set(group, nextGroup)
      }
      copy.group = { type: 'string', value: nextGroup }
    }
    if (copy.start !== undefined || copy.end !== undefined) {
      const start = copyOf.get(readObjectRef(copy.start) ?? '')
      const end = copyOf.get(readObjectRef(copy.end) ?? '')
      if (!start || !end) continue
      copy.start = objectRefStoredValue(start)
      copy.end = objectRefStoredValue(end)
      const flat = (copy.points as { value?: unknown } | undefined)?.value
      if (Array.isArray(flat)) {
        copy.points = {
          type: 'list',
          item_type: 'float',
          value: flat.map((value, index) =>
            roundCanvas(Number(value) + (index % 2 === 0 ? dx : dy)),
          ),
        }
      }
    } else {
      if (!canvasLink(copy.x)) {
        const value = readCanvasValue('x', copy.x) ?? 0
        copy.x = canvasStoredValue('x', roundCanvas(value + dx))
      }
      if (!canvasLink(copy.y)) {
        const value = readCanvasValue('y', copy.y) ?? 0
        copy.y = canvasStoredValue('y', roundCanvas(value + dy))
      }
    }
    const copyId = copyOf.get(source.id) as CanvasObjectId
    const embed = readCanvasBlock(copy[CANVAS_BLOCK_PROPERTY])
    if (source.type === 'checklist' || embed?.type === 'checklist') {
      if (embed) copy[CANVAS_BLOCK_PROPERTY] = canvasBlockStoredValue(embed)
      if (source.entries && source.entries.length > 0) {
        const entries = clipboardEntryNewBlocks(source.entries, newSectionId, {
          normalize: true,
        })
        extraBlocks.push(
          ...entries.map((entry) => ({ ...entry, parent: copyId })),
        )
      }
    } else if (source.type === 'table' || embed?.type === 'table') {
      if (embed) copy[CANVAS_BLOCK_PROPERTY] = canvasBlockStoredValue(embed)
      if (source.table) {
        extraBlocks.push(
          ...tableConfigToBlocks(source.table, copyId, {
            column: newColumnId,
            row: newRowId,
          }),
        )
      }
    }
    copies.push(copy)
    copyIds.push(copyId)
  }
  return createObjects(sectionId, copies, copyIds, extraBlocks)
}

export function canvasDocumentIds(): DocumentId[] {
  const ids: DocumentId[] = []
  const addCanvas = (
    canvasId: string,
    followViews: boolean,
    viewSourcePageId?: DocumentId,
  ) => {
    for (const block of canvasBlocks(canvasId, viewSourcePageId)) {
      for (const property of CANVAS_PROPERTIES) {
        const link = canvasLink(block[property])
        if (link) ids.push(link.$ref)
      }
      const embed = followViews
        ? readCanvasBlock(block[CANVAS_BLOCK_PROPERTY])
        : null
      if (embed?.type !== 'view' || !embed.view) continue
      const source = viewSourceBlock(embed.view.$ref, embed.view.block)
      if (source && isCanvasLikeSectionType(source.type)) {
        addCanvas(source.id, false, embed.view.$ref)
      }
    }
  }
  for (const section of pageSectionsState.pageSections) {
    if (isCanvasLikeSectionType(section.type)) {
      addCanvas(section.id, true)
      continue
    }
    if (section.type === 'view' && !section.draft && section.view) {
      const source = viewSourceBlock(section.view.$ref, section.view.block)
      if (source && isCanvasLikeSectionType(source.type)) {
        addCanvas(source.id, true, section.view.$ref)
      }
    }
  }
  return ids
}

interface ResolvedLinkDep {
  docId: DocumentId
  property: string
  value: unknown
  writable: boolean
}

interface CachedCanvasObject {
  raw: CoreBlock
  canWrite: boolean
  deps: ResolvedLinkDep[]
  object: CanvasObject
}

interface CachedCanvasList {
  byId: Map<string, CachedCanvasObject>
  list: CanvasObject[]
}

const resolvedCanvasCache = new Map<string, CachedCanvasList>()

export function clearCanvasObjectCache(sectionId: string): void {
  resolvedCanvasCache.delete(sectionId)
  const suffix = `:${sectionId}`
  for (const key of resolvedCanvasCache.keys()) {
    if (key.endsWith(suffix)) resolvedCanvasCache.delete(key)
  }
}

export function canvasObjects(
  section: PageSectionEntry,
  canWrite = accessState.pageCanWrite,
  viewSourcePageId?: DocumentId,
): CanvasObject[] {
  const values = tableDataState.tableDocValues
  const pageCanWrite = canWrite
  const blocks = canvasBlocks(section.id, viewSourcePageId)
  const cacheKey = viewSourcePageId
    ? `${viewSourcePageId}:${section.id}`
    : section.id
  const previous = resolvedCanvasCache.get(cacheKey)
  const nextById = new Map<string, CachedCanvasObject>()
  const result: CanvasObject[] = []
  let unchanged = previous !== undefined && previous.list.length === blocks.length

  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]
    if (!block) continue
    const cached = previous?.byId.get(block.id)
    let reused: CachedCanvasObject | null = null
    if (cached && cached.canWrite === pageCanWrite && sameValue(cached.raw, block)) {
      let depsMatch = true
      for (const dep of cached.deps) {
        const linked = values[dep.docId]
        const nextValue = linked?.[dep.property]
        const nextWritable = linked
          ? pageCanWrite && canWriteReference(dep.docId)
          : false
        if (
          nextWritable !== dep.writable ||
          !sameValue(nextValue, dep.value)
        ) {
          depsMatch = false
          break
        }
      }
      if (depsMatch) reused = cached
    }
    if (reused) {
      nextById.set(block.id, reused)
      result.push(reused.object)
      if (unchanged && previous?.list[index] !== reused.object) {
        unchanged = false
      }
      continue
    }
    unchanged = false
    const object = resolveCanvasObject(
      block.id as CanvasObjectId,
      block,
      pageCanWrite,
      (id) => {
        const linked = values[id]
        return linked
          ? {
              properties: linked,
              writable: pageCanWrite && canWriteReference(id),
            }
          : undefined
      },
    )
    const deps: ResolvedLinkDep[] = []
    for (const link of Object.values(object.links)) {
      if (!link) continue
      const linked = values[link.$ref]
      deps.push({
        docId: link.$ref,
        property: link.property,
        value: linked?.[link.property],
        writable: linked ? pageCanWrite && canWriteReference(link.$ref) : false,
      })
    }
    const entry: CachedCanvasObject = {
      raw: block,
      canWrite: pageCanWrite,
      deps,
      object,
    }
    nextById.set(block.id, entry)
    result.push(object)
  }

  if (unchanged && previous) {
    return previous.list
  }
  resolvedCanvasCache.set(cacheKey, { byId: nextById, list: result })
  return result
}

type PropertyWrites = Map<DocumentId, Record<string, unknown>>
const writing = new Map<DocumentId, Promise<void>>()

export function recordHistory(entry: {
  undo: () => Promise<void> | void
  redo: () => Promise<void> | void
}): void {
  const pageId = routingState.selectedId
  const here = (step: () => Promise<void> | void) => () =>
    routingState.selectedId === pageId ? step() : undefined
  pushPageHistory({ undo: here(entry.undo), redo: here(entry.redo) })
}

export function writeBlockFields(
  updates: readonly BlockFieldsUpdate[],
): boolean {
  if (updates.length === 0) return false
  const normalized: BlockFieldsUpdate[] = updates.map(({ id, fields }) => ({
    id,
    fields: Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [
        key,
        value === undefined ? null : value,
      ]),
    ),
  }))
  return writePageBlocks((page, made) =>
    made(setBlocksFields(page, normalized)),
  )
}

export async function writeProperties(
  id: DocumentId,
  values: Record<string, unknown>,
): Promise<void> {
  await storeProperties(id, values)
}

export async function storeProperties(
  id: DocumentId,
  values: Record<string, unknown>,
): Promise<boolean> {
  const show = (base: Record<string, unknown>) => {
    const next = showDocumentValues(id, base)
    if ('title' in values && typeof next.title === 'string') {
      const title = next.title
      documentsState.pageTitles = {
        ...documentsState.pageTitles,
        [id]: title.trim() === '' ? '📄 Untitled' : title,
      }
      documentsState.documents = documentsState.documents.map((document) =>
        document.id === id
          ? { ...document, properties: { ...document.properties, title } }
          : document,
      )
    }
  }
  const before = tableDataState.tableDocValues[id] ?? {}
  const endWrite = beginDocumentWrite(id, values)
  show(before)
  let saved: Record<string, unknown> | null = null
  const earlier = writing.get(id)
  let finished: () => void = () => undefined
  const turn = new Promise<void>((resolve) => {
    finished = resolve
  })
  writing.set(id, turn)
  if (earlier) await earlier
  try {
    await withDocumentSocket(
      id,
      (document, socket) => {
        const update = mergedUpdate(
          Object.entries(values).map(([path, value]) =>
            value === undefined
              ? removePageProperty(document, path)
              : writePageProperty(document, id, path, value),
          ),
        )
        if (update) socket.sendUpdate(update)
        try {
          const section = JSON.parse(document.getSection('properties'))
          if (section && typeof section === 'object' && !Array.isArray(section))
            saved = section as Record<string, unknown>
        } catch {
          saved = null
        }
      },
      'properties',
    )
    return true
  } catch (error) {
    noticesState.editorError = errorText(error)
    return false
  } finally {
    endWrite()
    show(saved ?? before)
    if (writing.get(id) === turn) writing.delete(id)
    finished()
  }
}

async function writeAll(writes: PropertyWrites): Promise<void> {
  await Promise.all(
    [...writes].map(([id, values]) => writeProperties(id, values)),
  )
}

export async function applyCanvasChanges(
  changes: readonly CanvasChange[],
): Promise<void> {
  if (!requirePageWrite()) return
  const externalValues = tableDataState.tableDocValues
  const ownForward = new Map<CanvasObjectId, Record<string, unknown>>()
  const ownUndo = new Map<CanvasObjectId, Record<string, unknown>>()
  const extForward: PropertyWrites = new Map()
  const extUndo: PropertyWrites = new Map()

  const putOwn = (
    id: CanvasObjectId,
    field: string,
    value: unknown,
    old: unknown,
  ) => {
    const next = value === undefined ? null : value
    const prev = old === undefined ? null : old
    if (sameValue(prev, next)) return
    ownForward.set(id, { ...(ownForward.get(id) ?? {}), [field]: next })
    ownUndo.set(id, { ...(ownUndo.get(id) ?? {}), [field]: prev })
  }

  const putExternal = (
    id: DocumentId,
    path: string,
    value: unknown,
    old: unknown,
  ) => {
    if (sameValue(old, value)) return
    extForward.set(id, { ...(extForward.get(id) ?? {}), [path]: value })
    extUndo.set(id, { ...(extUndo.get(id) ?? {}), [path]: old })
  }

  for (const change of changes) {
    const found = findOpenCanvasObject(change.id)
    if (!found) continue
    const own = found.block
    const isMap = findPageSection(found.sectionId)?.type === 'map'
    if (change.values.ref_zoom !== undefined) {
      putOwn(
        change.id,
        'ref_zoom',
        refZoomStoredValue(change.values.ref_zoom),
        own.ref_zoom,
      )
    }
    if (change.values.arrow !== undefined) {
      putOwn(
        change.id,
        'arrow',
        { type: 'string', value: change.values.arrow },
        own.arrow,
      )
    }
    if (change.values.group !== undefined) {
      putOwn(
        change.id,
        'group',
        change.values.group === null
          ? null
          : { type: 'string', value: change.values.group },
        own.group,
      )
    }
    if (change.values.points) {
      putOwn(
        change.id,
        'points',
        pointsStoredValue(
          change.values.points,
          isMap ? roundMapMercator : roundCanvas,
        ),
        own.points,
      )
    }
    for (const end of ['start', 'end'] as const) {
      const target = change.values[end]
      if (target) putOwn(change.id, end, objectRefStoredValue(target), own[end])
      const anchor = change.values[`${end}_anchor`]
      if (anchor === undefined) continue
      putOwn(
        change.id,
        `${end}_anchor`,
        anchor === null ? null : anchorStoredValue(anchor),
        own[`${end}_anchor`],
      )
    }
    for (const property of CANVAS_PROPERTIES) {
      const value = change.values[property]
      if (value === undefined) continue
      const link = canvasLink(own[property])
      if (!link) {
        putOwn(
          change.id,
          property,
          canvasStoredValue(property, value),
          own[property],
        )
        continue
      }
      const target = externalValues[link.$ref]
      if (!target || !canWriteReference(link.$ref)) continue
      const stored = linkedStoredValue(property, value, target[link.property])
      if (stored === undefined) continue
      putExternal(link.$ref, link.property, stored, target[link.property])
    }
  }

  const ownForwardUpdates: BlockFieldsUpdate[] = [...ownForward].map(
    ([id, fields]) => ({ id, fields }),
  )
  const ownUndoUpdates: BlockFieldsUpdate[] = [...ownUndo].map(
    ([id, fields]) => ({ id, fields }),
  )
  if (ownForwardUpdates.length === 0 && extForward.size === 0) return

  const wroteOwn =
    ownForwardUpdates.length > 0 ? writeBlockFields(ownForwardUpdates) : false
  if (extForward.size > 0) await writeAll(extForward)
  if (!wroteOwn && extForward.size === 0) return

  const replay = async (
    own: readonly BlockFieldsUpdate[],
    ext: PropertyWrites,
  ) => {
    if (own.length > 0) writeBlockFields(own)
    if (ext.size > 0) await writeAll(ext)
  }
  recordHistory({
    undo: () => replay(ownUndoUpdates, extUndo),
    redo: () => replay(ownForwardUpdates, extForward),
  })
}

function mergedUpdate(updates: Uint8Array[]): Uint8Array | undefined {
  const present = updates.filter((update) => update.length > 0)
  if (present.length === 0) return undefined
  return present.length === 1 ? present[0] : mergeUpdatesWasm(present)
}

export function storedValues(
  values: CanvasObjectInit,
  options: { precise?: boolean } = {},
): Record<string, unknown> {
  const complete = { ...CANVAS_DEFAULTS, ...values }
  const pointRound =
    options.precise || values.ref_zoom !== undefined
      ? roundMapMercator
      : roundCanvas
  return {
    ...Object.fromEntries(
      CANVAS_PROPERTIES.map((property) => [
        property,
        canvasStoredValue(property, complete[property]),
      ]),
    ),
    ...(values.ref_zoom !== undefined
      ? { ref_zoom: refZoomStoredValue(values.ref_zoom) }
      : {}),
    ...(values.arrowHeads !== undefined
      ? { arrow: { type: 'string', value: values.arrowHeads } }
      : {}),
    ...(values.start ? { start: objectRefStoredValue(values.start) } : {}),
    ...(values.end ? { end: objectRefStoredValue(values.end) } : {}),
    ...(values.start_anchor
      ? { start_anchor: anchorStoredValue(values.start_anchor) }
      : {}),
    ...(values.end_anchor
      ? { end_anchor: anchorStoredValue(values.end_anchor) }
      : {}),
    ...(values.points
      ? { points: pointsStoredValue(values.points, pointRound) }
      : {}),
  }
}

interface DetachedObject {
  id: CanvasObjectId
  tree: NewPageBlock[]
  following: string[]
}

export function blockTree(
  document: WasmCrdtDocument,
  block: CoreBlock,
  parent: string,
): NewPageBlock[] {
  const { parent: _parent, ...whole } = structuredClone(block)
  const label =
    block.type === 'entry' ? readLabelRichText(document, block.id) : undefined
  return [
    { block: whole, parent, ...(label === undefined ? {} : { label }) },
    ...readBlocksInside(document, block.id).flatMap((inner) =>
      blockTree(document, inner, block.id),
    ),
  ]
}

function detachObjects(
  sectionId: string,
  ids: readonly CanvasObjectId[],
): DetachedObject[] {
  const document = pageDocumentState.crdt
  if (!document || !hasCanvasSection(sectionId) || ids.length === 0) return []
  const gone = new Set<string>(ids)
  const siblings = readBlocksInside(document, sectionId).filter(
    isCanvasObjectBlock,
  )
  const entries: DetachedObject[] = []
  for (let index = 0; index < siblings.length; index += 1) {
    const block = siblings[index]
    if (!block || !gone.has(block.id)) continue
    entries.push({
      id: block.id as CanvasObjectId,
      tree: blockTree(document, block, sectionId),
      following: siblings.slice(index + 1).map((next) => next.id),
    })
  }
  if (entries.length === 0) return []
  const removed = writePageBlocks((page, made) =>
    made(
      page.removeBlockTrees(JSON.stringify(entries.map((entry) => entry.id))),
    ),
  )
  if (!removed) return []
  if (
    canvasLinkState.editor?.objectId &&
    gone.has(canvasLinkState.editor.objectId)
  ) {
    canvasLinkState.editor = null
  }
  return entries
}

function attachObjects(
  sectionId: string,
  entries: readonly DetachedObject[],
): void {
  if (entries.length === 0 || !hasCanvasSection(sectionId)) return
  writePageBlocks((page, made) => {
    const shown = new Set(
      readBlocksInside(page, sectionId)
        .filter(isCanvasObjectBlock)
        .map((block) => block.id),
    )
    const adds: NewPageBlock[] = []
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (!entry || shown.has(entry.id) || entry.tree.length === 0) continue
      const [root, ...children] = entry.tree
      if (!root) continue
      const before =
        entry.following.find((candidate) => shown.has(candidate)) ?? null
      adds.push({ ...root, parent: sectionId, before }, ...children)
      shown.add(entry.id)
    }
    if (adds.length > 0) made(page.addBlocks(JSON.stringify(adds)))
  })
}

export async function createObjects(
  sectionId: string,
  list: ReadonlyArray<Record<string, unknown>>,
  chosenIds: readonly CanvasObjectId[] = [],
  extraBlocks: readonly NewPageBlock[] = [],
): Promise<CanvasObjectId[]> {
  if (!requirePageWrite() || list.length === 0) return []
  if (!routingState.selectedId || !hasCanvasSection(sectionId)) return []
  const planned = list.map((values, index) => {
    const id = chosenIds[index] ?? newCanvasObjectId()
    const type = canvasObjectBlockType(
      readCanvasBlock(values[CANVAS_BLOCK_PROPERTY]),
    )
    const block: CoreBlock = { id, type, ...values }
    return { id, block }
  })
  const allBlocks: NewPageBlock[] = [
    ...planned.map(({ block }) => ({ block, parent: sectionId })),
    ...extraBlocks,
  ]
  const saved = writePageBlocks((page, made) =>
    made(page.addBlocks(JSON.stringify(allBlocks))),
  )
  if (!saved) return []
  const ids = planned.map(({ id }) => id)
  let entries: DetachedObject[] = []
  recordHistory({
    undo: () => {
      entries = detachObjects(sectionId, objectsAndArrows(sectionId, ids))
    },
    redo: () => attachObjects(sectionId, entries),
  })
  return ids
}

export async function createCanvasObject(
  sectionId: string,
  values: CanvasObjectInit,
): Promise<CanvasObjectId | null> {
  const precise = findPageSection(sectionId)?.type === 'map'
  const [id] = await createObjects(sectionId, [
    storedValues(values, { precise }),
  ])
  return id ?? null
}

function objectsAndArrows(
  sectionId: string,
  ids: readonly CanvasObjectId[],
): CanvasObjectId[] {
  const gone = new Set<string>(ids)
  const extra: CanvasObjectId[] = []
  for (const block of canvasBlocks(sectionId)) {
    if (gone.has(block.id)) continue
    const start = readObjectRef(block.start)
    const end = readObjectRef(block.end)
    if ((start && gone.has(start)) || (end && gone.has(end))) {
      extra.push(block.id as CanvasObjectId)
    }
  }
  return [...ids, ...extra]
}

export async function removeCanvasObjects(
  sectionId: string,
  ids: readonly CanvasObjectId[],
): Promise<void> {
  if (!requirePageWrite()) return
  const withArrows = objectsAndArrows(sectionId, ids)
  let entries = detachObjects(sectionId, withArrows)
  if (entries.length === 0) return
  recordHistory({
    undo: () => attachObjects(sectionId, entries),
    redo: () => {
      const next = detachObjects(
        sectionId,
        objectsAndArrows(sectionId, withArrows),
      )
      if (next.length > 0) entries = next
    },
  })
}

export async function duplicateCanvasObjects(
  sectionId: string,
  ids: readonly CanvasObjectId[],
  offset = 16,
): Promise<CanvasObjectId[]> {
  if (!hasCanvasSection(sectionId)) return []
  const chosen = new Set<string>(ids)
  const sources = canvasBlocks(sectionId).filter((block) =>
    chosen.has(block.id),
  )
  if (sources.length === 0) return []
  const copyOf = new Map<string, CanvasObjectId>(
    sources.map((block) => [block.id, newCanvasObjectId()]),
  )
  const copies: Array<Record<string, unknown>> = []
  const copyIds: CanvasObjectId[] = []
  const extraBlocks: NewPageBlock[] = []
  const groupCopies = new Map<string, string>()
  const page = pageDocumentState.crdt

  for (const source of sources) {
    const copy: Record<string, unknown> = {}
    for (const property of CANVAS_PROPERTIES) {
      if (source[property] !== undefined) {
        copy[property] = $state.snapshot(source[property])
      }
    }
    if (source[CANVAS_BLOCK_PROPERTY] !== undefined) {
      copy[CANVAS_BLOCK_PROPERTY] = $state.snapshot(
        source[CANVAS_BLOCK_PROPERTY],
      )
      if (typeof source.title === 'string' && source.title !== '') {
        copy.title = source.title
      }
    }
    const group = (source.group as { value?: unknown } | undefined)?.value
    if (typeof group === 'string' && group !== '') {
      let nextGroup = groupCopies.get(group)
      if (!nextGroup) {
        nextGroup = uuidv7()
        groupCopies.set(group, nextGroup)
      }
      copy.group = { type: 'string', value: nextGroup }
    }
    if (source.start !== undefined || source.end !== undefined) {
      const start = copyOf.get(readObjectRef(source.start) ?? '')
      const end = copyOf.get(readObjectRef(source.end) ?? '')
      if (!start || !end) continue
      copy.start = objectRefStoredValue(start)
      copy.end = objectRefStoredValue(end)
      for (const anchor of ['start_anchor', 'end_anchor'] as const) {
        if (source[anchor] !== undefined) {
          copy[anchor] = $state.snapshot(source[anchor])
        }
      }
      const flat = (source.points as { value?: unknown } | undefined)?.value
      if (Array.isArray(flat)) {
        copy.points = {
          type: 'list',
          item_type: 'float',
          value: flat.map((value) => Number(value) + offset),
        }
      }
    }
    for (const axis of ['x', 'y'] as const) {
      if (canvasLink(source[axis])) continue
      const value = readCanvasValue(axis, source[axis]) ?? 0
      copy[axis] = canvasStoredValue(axis, value + offset)
    }
    const copyId = copyOf.get(source.id) as CanvasObjectId
    const embed = readCanvasBlock(source[CANVAS_BLOCK_PROPERTY])
    if (embed?.type === 'checklist') {
      copy[CANVAS_BLOCK_PROPERTY] = canvasBlockStoredValue(embed)
      const children = page
        ? readBlocksInside(page, source.id)
        : $state.snapshot(pageDocumentState.snapshot.inside?.[source.id] ?? [])
      extraBlocks.push(
        ...canvasChecklistCopy(
          children,
          copyId,
          newSectionId,
          page ? (entryId) => readLabelRichText(page, entryId) : undefined,
        ),
      )
    }
    if (embed?.type === 'table') {
      copy[CANVAS_BLOCK_PROPERTY] = canvasBlockStoredValue(embed)
      const children = page
        ? readBlocksInside(page, source.id)
        : $state.snapshot(pageDocumentState.snapshot.inside?.[source.id] ?? [])
      extraBlocks.push(
        ...canvasTableCopy(children, copyId, {
          column: newColumnId,
          row: newRowId,
        }),
      )
    }
    copies.push(copy)
    copyIds.push(copyId)
  }
  return createObjects(sectionId, copies, copyIds, extraBlocks)
}

function applyCanvasLayerOrder(
  document: WasmCrdtDocument,
  sectionId: string,
  targetOrder: readonly string[],
  moved: ReadonlySet<string>,
  made: (update: Uint8Array) => void,
): void {
  const shown = new Set(
    readBlocksInside(document, sectionId)
      .filter(isCanvasObjectBlock)
      .map((block) => block.id),
  )
  const present = targetOrder.filter((id) => shown.has(id))
  let following: string | null = null
  let run: string[] = []
  let runBefore: string | null = null
  const flush = () => {
    if (run.length === 0) return
    made(document.moveBlocks(JSON.stringify(run), sectionId, runBefore))
    run = []
  }
  for (let at = present.length - 1; at >= 0; at -= 1) {
    const id = present[at]
    if (!id) continue
    if (moved.has(id)) {
      if (run.length === 0) runBefore = following
      run.unshift(id)
    } else {
      flush()
    }
    following = id
  }
  flush()
}

export async function moveCanvasLayer(
  sectionId: string,
  ids: readonly CanvasObjectId[],
  move: CanvasLayerMove,
): Promise<void> {
  if (!requirePageWrite() || !hasCanvasSection(sectionId)) return
  const before = canvasObjectIds(sectionId)
  const moved = new Set<string>(ids)
  const after = reorderCanvasObjects(before, moved, move)
  if (sameValue(before, after)) return
  const saved = writePageBlocks((page, made) =>
    applyCanvasLayerOrder(page, sectionId, after, moved, made),
  )
  if (!saved) return
  recordHistory({
    undo: () => {
      writePageBlocks((page, made) =>
        applyCanvasLayerOrder(page, sectionId, before, moved, made),
      )
    },
    redo: () => {
      writePageBlocks((page, made) =>
        applyCanvasLayerOrder(page, sectionId, after, moved, made),
      )
    },
  })
}

export function listedOnOpenPage(objectId: CanvasObjectId): boolean {
  return findOpenCanvasObject(objectId) !== null
}

export async function createCanvasBlockObject(
  sectionId: string,
  value: CanvasBlockValue,
  rect: { x: number; y: number; width: number; height: number },
  init: {
    text?: unknown
    id?: CanvasObjectId
    blocks?: readonly NewPageBlock[]
    ref_zoom?: number
  } = {},
): Promise<CanvasObjectId | null> {
  const width = Math.max(CANVAS_BLOCK_MIN_SIZE.width, rect.width)
  const height = Math.max(CANVAS_BLOCK_MIN_SIZE.height, rect.height)
  const isMap =
    init.ref_zoom !== undefined || findPageSection(sectionId)?.type === 'map'
  const refZoom = isMap ? (init.ref_zoom ?? DEFAULT_MAP_ZOOM) : undefined
  const mapWorld = refZoom !== undefined ? mapWorldSize(refZoom) : 1
  const occupied = canvasBlocks(sectionId).flatMap((block) => {
    const rawX = readCanvasValue('x', block.x)
    const rawY = readCanvasValue('y', block.y)
    if (typeof rawX !== 'number' || typeof rawY !== 'number') return []
    const rawW = readCanvasValue('width', block.width)
    const rawH = readCanvasValue('height', block.height)
    const w =
      typeof rawW === 'number' && rawW > 0 ? rawW : CANVAS_BLOCK_MIN_SIZE.width
    const h =
      typeof rawH === 'number' && rawH > 0 ? rawH : CANVAS_BLOCK_MIN_SIZE.height
    if (isMap) {
      const blockWorld = mapWorldSize(
        readRefZoom(block.ref_zoom) ?? DEFAULT_MAP_ZOOM,
      )
      return [
        {
          x: rawX,
          y: rawY,
          cx: rawX + w / (2 * blockWorld),
          cy: rawY + h / (2 * blockWorld),
        },
      ]
    }
    return [{ x: rawX, y: rawY, cx: rawX + w / 2, cy: rawY + h / 2 }]
  })
  let x = rect.x
  let y = rect.y
  const tolerance = isMap ? 4 / mapWorld : 4
  const step = isMap ? 24 / mapWorld : 24
  const halfW = isMap ? width / (2 * mapWorld) : width / 2
  const halfH = isMap ? height / (2 * mapWorld) : height / 2
  let guard = 0
  while (
    guard < 50 &&
    occupied.some(
      (pos) =>
        (Math.abs(pos.x - x) < tolerance && Math.abs(pos.y - y) < tolerance) ||
        (Math.abs(pos.cx - (x + halfW)) < tolerance &&
          Math.abs(pos.cy - (y + halfH)) < tolerance),
    )
  ) {
    guard += 1
    if (isMap) {
      x = roundMapMercator((((x + step) % 1) + 1) % 1)
      y = roundMapMercator(Math.min(1, Math.max(0, y + step)))
    } else {
      x += step
      y += step
    }
  }
  const [id] = await createObjects(
    sectionId,
    [
      {
        ...storedValues(
          {
            ...readCanvasStyle(null),
            ...(isFramelessCanvasBlock(value)
              ? { stroke_style: 'none' as const, corner: 'sharp' as const }
              : {}),
            shape: 'block',
            x,
            y,
            width,
            height,
            ...(refZoom !== undefined ? { ref_zoom: refZoom } : {}),
          },
          { precise: isMap },
        ),
        [CANVAS_BLOCK_PROPERTY]: canvasBlockStoredValue(value),
        ...(init.text !== undefined ? { text: init.text } : {}),
      },
    ],
    init.id ? [init.id] : [],
    init.blocks ?? [],
  )
  if (!id) return null
  requestCanvasSelection(sectionId, [id])
  return id
}

export async function saveCanvasBlock(
  objectId: CanvasObjectId,
  value: CanvasBlockValue,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const found = findOpenCanvasObject(objectId)
  if (!found) return false
  const previous = found.block[CANVAS_BLOCK_PROPERTY]
  if (!readCanvasBlock(previous)) return false
  const next = canvasBlockStoredValue(value)
  if (sameValue(previous, next)) return true
  const saved = writeBlockFields([
    { id: objectId, fields: { [CANVAS_BLOCK_PROPERTY]: next } },
  ])
  if (!saved) return false
  recordHistory({
    undo: () => {
      writeBlockFields([
        { id: objectId, fields: { [CANVAS_BLOCK_PROPERTY]: previous } },
      ])
    },
    redo: () => {
      writeBlockFields([
        { id: objectId, fields: { [CANVAS_BLOCK_PROPERTY]: next } },
      ])
    },
  })
  return true
}

export function fitCanvasBlockSize(
  objectId: CanvasObjectId,
  width: number,
  height: number,
): boolean {
  if (!requirePageWrite()) return false
  const found = findOpenCanvasObject(objectId)
  if (!found || !readCanvasBlock(found.block[CANVAS_BLOCK_PROPERTY])) {
    return false
  }
  const fields: Record<string, unknown> = {}
  const currentW = readCanvasValue('width', found.block.width)
  const currentH = readCanvasValue('height', found.block.height)
  const nextW = roundCanvas(Math.max(CANVAS_BLOCK_MIN_SIZE.width, width))
  const nextH = roundCanvas(Math.max(CANVAS_BLOCK_MIN_SIZE.height, height))
  if (
    !canvasLink(found.block.width) &&
    (currentW == null || Math.abs(currentW - nextW) > 2)
  ) {
    fields.width = canvasStoredValue('width', nextW)
  }
  if (
    !canvasLink(found.block.height) &&
    (currentH == null || Math.abs(currentH - nextH) > 2)
  ) {
    fields.height = canvasStoredValue('height', nextH)
  }
  if (Object.keys(fields).length === 0) return true
  return writeBlockFields([{ id: objectId, fields }])
}

export async function renameCanvasObject(
  objectId: CanvasObjectId,
  title: string,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const found = findOpenCanvasObject(objectId)
  if (!found || !readCanvasBlock(found.block[CANVAS_BLOCK_PROPERTY])) {
    return false
  }
  const previous =
    typeof found.block.title === 'string' ? found.block.title : ''
  if (previous === title) return true
  const saved = writeBlockFields([{ id: objectId, fields: { title } }])
  if (!saved) return false
  recordHistory({
    undo: () => {
      writeBlockFields([{ id: objectId, fields: { title: previous } }])
    },
    redo: () => {
      writeBlockFields([{ id: objectId, fields: { title } }])
    },
  })
  return true
}

export function canvasBlockObjects(): Array<{
  sectionId: string
  objectId: CanvasObjectId
  block: CanvasBlockValue
}> {
  const found: Array<{
    sectionId: string
    objectId: CanvasObjectId
    block: CanvasBlockValue
  }> = []
  for (const section of pageSectionsState.pageSections) {
    if (!isCanvasLikeSectionType(section.type)) continue
    for (const entry of canvasBlocks(section.id)) {
      if (readCanvasValue('shape', entry.shape) !== 'block') continue
      const block = readCanvasBlock(entry[CANVAS_BLOCK_PROPERTY])
      if (block) {
        found.push({
          sectionId: section.id,
          objectId: entry.id as CanvasObjectId,
          block,
        })
      }
    }
  }
  return found
}
export {
  canvasLinkEditorLinked,
  chooseCanvasLinkDocument,
  chooseCanvasLinkProperty,
  closeCanvasLinkEditor,
  openCanvasLinkEditor,
  saveCanvasLink,
  setCanvasTextValue,
  setLinkedCanvasText,
  unbindDeletedCanvasLinks,
  unlinkCanvasProperty,
  type CanvasLinkEditor,
  type CanvasLinkMapOptions,
} from './canvasLinks.svelte'

export {
  chooseCanvasStyle,
  forgetCanvasState,
  revealCanvasObjects,
  setCanvasHeight,
} from './canvasViewport'
