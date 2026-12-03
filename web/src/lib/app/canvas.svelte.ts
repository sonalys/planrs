import * as Y from 'yjs'
import { writeCanvasOverlay } from '@/lib/collab/canvasObjects'
import { PAGE_STRUCTURE_ORIGIN } from '@/lib/collab/pageBlocks'
import { ApiError } from '@/lib/api/client'
import { readPageState, withDocumentSocket } from '@/lib/api/documentSockets'
import { errorText, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  CANVAS_DEFAULTS,
  CANVAS_MAX_HEIGHT,
  CANVAS_MIN_HEIGHT,
  CANVAS_PROPERTIES,
  type CanvasChange,
  type CanvasLayerMove,
  type CanvasObjectInit,
  type CanvasObject,
  type CanvasProperty,
  type CanvasStyle,
  anchorStoredValue,
  canvasLink,
  canvasLinkValue,
  canvasOrders,
  canvasStoredValue,
  linkedStoredValue,
  ordersForMove,
  objectRefStoredValue,
  pointsStoredValue,
  readCanvasStyle,
  readCanvasValue,
  reorderCanvasObjects,
  resolveCanvasObject,
} from '@/lib/models/canvas'
import { cacheJson, readJson } from '@/lib/api/offline'
import { type DocumentId, newDocumentId } from '@/lib/models/ids'
import { partSource, propertyLabel } from '@/lib/models/properties'
import type { CanvasSectionConfig, PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import {
  accessState,
  canReadReference,
  canWriteReference,
  requireLocalWrite,
  requirePageWrite,
} from './access.svelte'
import { workspace } from './connection.svelte'
import {
  documentSummary,
  documentsState,
  isDocumentTrashed,
  PAGE_CONTENT_TYPE,
  pageTitle,
  touchSelectedDocument,
} from './documents.svelte'
import { noticesState } from './notices.svelte'
import { flushCollabUpdates, pageDocumentState } from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import {
  findPageSection,
  pageSectionsState,
} from './pageSections.svelte'
import { loadReferenceTarget } from './references.svelte'
import { routingState } from './routing.svelte'
import {
  beginDocumentWrite,
  showDocumentValues,
  tableDataState,
} from './tableData.svelte'
import { viewSourceBlock } from './viewSources.svelte'

/**
 * The canvas block (FR-CANVAS, DR-0029). The block lists its objects; each
 * object is a document of the page whose properties say what is drawn and
 * where. A property is a value of the object's own or a reference to a
 * property of another document, which the canvas then reads and writes.
 */

export interface CanvasLinkEditor {
  sectionId: string
  /** The object whose property is linked; null while adding a new object. */
  objectId: DocumentId | null
  property: CanvasProperty
  anchor: string
  docId: DocumentId | null
  path: string
  fields: Array<{ path: string; label: string; type: string }>
  loading: boolean
  error: string
  /** Where a new object is placed, in canvas coordinates. */
  at: { x: number; y: number }
  /** FR-CANVAS-166, FR-CANVAS-168: the looks a new object starts with. */
  init: Partial<CanvasStyle>
}

/** The device preference that holds the style last chosen (FR-CANVAS-167). */
const CANVAS_STYLE_KEY = 'canvasStyle'

class CanvasState {
  linkEditor = $state<CanvasLinkEditor | null>(null)
  /**
   * FR-CANVAS-167: the style the next object gets, as last chosen on this
   * device in any canvas. Kept on the device only, never in a page.
   */
  nextStyle = $state<CanvasStyle>(
    readCanvasStyle(readJson<unknown>(CANVAS_STYLE_KEY, null)),
  )
  linkDocOptions = $derived.by(() => {
    const editor = this.linkEditor
    if (!editor) return []
    const own = new Set(
      (findPageSection(editor.sectionId)?.canvas?.objects ?? []).map(
        (object) => object.$ref,
      ),
    )
    return documentsState.sortedDocuments
      .filter((document) => !own.has(document.id))
      .filter((document) => canReadReference(document.id))
      .map((document) => ({ id: document.id, title: pageTitle(document.id) }))
  })
  linkFieldOptions = $derived.by(() =>
    (this.linkEditor?.fields ?? []).map((field) => ({
      value: field.path,
      label: field.label,
      type: field.type,
    })),
  )
}

export const canvasState = new CanvasState()

/** FR-CANVAS-167: remember a style chosen in the style panel on the device. */
export function chooseCanvasStyle(style: CanvasStyle): void {
  canvasState.nextStyle = style
  cacheJson(CANVAS_STYLE_KEY, style)
}

function canvasConfig(sectionId: string): CanvasSectionConfig | null {
  const section = findPageSection(sectionId)
  if (section?.type !== 'canvas') return null
  return section.canvas ?? { objects: [] }
}

/** Every object the canvas lists with its place, bottom to top. */
function listedOrders(sectionId: string): Map<DocumentId, number> {
  const raw = (pageDocumentState.snapshot.blocks ?? []).find(
    (block) => block.id === sectionId && block.type === 'canvas',
  )
  return new Map(
    canvasOrders(
      raw?.canvas?.objects ?? [],
      pageDocumentState.canvasOverlays[sectionId]?.orders,
    ).map(({ id, order }) => [id, order]),
  )
}

/**
 * DR-0031: change which objects a canvas lists, where, or its height. Each
 * object has an entry of its own in the page document, so what two people
 * change at once is merged instead of one replacing the other.
 */
function saveCanvasList(
  sectionId: string,
  orders: Readonly<Record<string, number | null>>,
  height?: number,
): boolean {
  if (!requireLocalWrite()) return false
  const doc = pageDocumentState.collabDoc
  if (!doc || !pageDocumentState.socket || !canvasConfig(sectionId)) {
    noticesState.editorError = 'Connect to a page before editing'
    return false
  }
  try {
    doc.transact(
      () => writeCanvasOverlay(doc, sectionId, orders, height),
      PAGE_STRUCTURE_ORIGIN,
    )
    flushCollabUpdates()
    touchSelectedDocument()
    return true
  } catch (error) {
    noticesState.editorError = errorText(error)
    return false
  }
}

/**
 * The object documents of the page's canvases and the documents their
 * properties point at. They are kept loaded with the documents the page's
 * tables read.
 */
export function canvasDocumentIds(): DocumentId[] {
  const ids: DocumentId[] = []
  for (const section of pageSectionsState.pageSections) {
    // FR-CANVAS-141: a view of a canvas draws that canvas's objects.
    const canvas =
      section.type === 'view' && !section.draft && section.view
        ? viewSourceBlock(section.view.$ref, section.view.block)
        : section
    if (canvas?.type !== 'canvas') continue
    for (const object of canvas.canvas?.objects ?? []) {
      ids.push(object.$ref)
      const properties = tableDataState.tableDocValues[object.$ref]
      if (!properties) continue
      for (const property of CANVAS_PROPERTIES) {
        const link = canvasLink(properties[property])
        if (link) ids.push(link.$ref)
      }
    }
  }
  return ids
}

/**
 * FR-CANVAS-010: the objects a canvas draws, bottom to top. A canvas a view
 * shows is drawn for a reader (FR-CANVAS-141): pass `canWrite` false.
 */
export function canvasObjects(
  section: PageSectionEntry,
  canWrite = accessState.pageCanWrite,
): CanvasObject[] {
  const values = tableDataState.tableDocValues
  const pageCanWrite = canWrite
  return (section.canvas?.objects ?? []).flatMap((entry) => {
    const ref = entry.$ref
    const properties = values[ref]
    // FR-CANVAS-012: an object that is not loaded, or that the viewer may
    // not read, is not drawn.
    if (!properties) return []
    return [
      resolveCanvasObject(
        ref,
        properties,
        pageCanWrite && canWriteReference(ref),
        (id) => {
          const linked = values[id]
          return linked
            ? {
                properties: linked,
                writable: pageCanWrite && canWriteReference(id),
              }
            : undefined
        },
      ),
    ]
  })
}

/**
 * Whether every listed object of the canvas has been read, redacted, or found
 * not available offline (FR-ACCESS-012).
 */
export function canvasLoading(section: PageSectionEntry): boolean {
  return (section.canvas?.objects ?? []).some(
    (entry) =>
      !tableDataState.tableDocValues[entry.$ref] &&
      !tableDataState.tableDocRedacted[entry.$ref] &&
      !tableDataState.tableDocOffline[entry.$ref],
  )
}

type PropertyWrites = Map<DocumentId, Record<string, unknown>>

// Writes to one document are sent one after another: two sockets writing
// the same property at once would be concurrent edits, and the older value
// could be the one that is kept.
const writing = new Map<DocumentId, Promise<void>>()

/**
 * A step of the page's history that only runs on the page it was recorded
 * on: the history outlives a navigation, and a canvas step names documents,
 * not the page that was open.
 */
function recordHistory(entry: {
  undo: () => Promise<void> | void
  redo: () => Promise<void> | void
}): void {
  const pageId = routingState.selectedId
  const here = (step: () => Promise<void> | void) => () =>
    routingState.selectedId === pageId ? step() : undefined
  pushPageHistory({ undo: here(entry.undo), redo: here(entry.redo) })
}

async function writeProperties(
  id: DocumentId,
  values: Record<string, unknown>,
): Promise<void> {
  // FR-CANVAS-156: what the document holds, with every write still on its
  // way to it on top, this one included until it is stored.
  const show = (base: Record<string, unknown>) => {
    const next = showDocumentValues(id, base)
    // A title written through a link is the page's name everywhere else.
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
        // FR-CANVAS-157: every property of the write in one change, so
        // nobody sees the document with only some of them changed.
        const update = mergedUpdate(
          Object.entries(values).map(([path, value]) =>
            value === undefined
              ? document.removeProperty(path)
              : document.setProperty(path, JSON.stringify(value)),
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
  } catch (error) {
    noticesState.editorError = errorText(error)
  } finally {
    endWrite()
    // A failed save shows the values from before it again.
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

/**
 * FR-CANVAS-011: store changed canvas properties. A property that is a
 * reference is written to the document it points at; one the viewer cannot
 * write, or whose type cannot hold the value, is left as it is.
 */
export async function applyCanvasChanges(
  changes: readonly CanvasChange[],
): Promise<void> {
  if (!requirePageWrite()) return
  const all = tableDataState.tableDocValues
  const writes: PropertyWrites = new Map()
  const previous: PropertyWrites = new Map()
  const put = (id: DocumentId, path: string, value: unknown, old: unknown) => {
    if (sameValue(old, value)) return
    writes.set(id, { ...(writes.get(id) ?? {}), [path]: value })
    previous.set(id, { ...(previous.get(id) ?? {}), [path]: old })
  }
  for (const change of changes) {
    const own = all[change.id]
    if (!own) continue
    if (change.values.group !== undefined && canWriteReference(change.id)) {
      // FR-CANVAS-110: the group is a property of each of its objects.
      put(
        change.id,
        'group',
        change.values.group === null
          ? undefined
          : { type: 'string', value: change.values.group },
        own.group,
      )
    }
    if (change.values.points && canWriteReference(change.id)) {
      put(
        change.id,
        'points',
        pointsStoredValue(change.values.points),
        own.points,
      )
    }
    if (canWriteReference(change.id)) {
      // FR-CANVAS-102: an end of an arrow moved to another object or point.
      for (const end of ['start', 'end'] as const) {
        const target = change.values[end]
        if (target) put(change.id, end, objectRefStoredValue(target), own[end])
        const anchor = change.values[`${end}_anchor`]
        if (anchor === undefined) continue
        put(
          change.id,
          `${end}_anchor`,
          anchor === null ? undefined : anchorStoredValue(anchor),
          own[`${end}_anchor`],
        )
      }
    }
    for (const property of CANVAS_PROPERTIES) {
      const value = change.values[property]
      if (value === undefined) continue
      const link = canvasLink(own[property])
      if (!link) {
        if (!canWriteReference(change.id)) continue
        put(
          change.id,
          property,
          canvasStoredValue(property, value),
          own[property],
        )
        continue
      }
      const target = all[link.$ref]
      if (!target || !canWriteReference(link.$ref)) continue
      const stored = linkedStoredValue(property, value, target[link.property])
      if (stored === undefined) continue
      put(link.$ref, link.property, stored, target[link.property])
    }
  }
  if (writes.size === 0) return
  recordHistory({
    undo: () => writeAll(previous),
    redo: () => writeAll(writes),
  })
  await writeAll(writes)
}

function mergedUpdate(updates: Uint8Array[]): Uint8Array | undefined {
  const present = updates.filter((update) => update.length > 0)
  if (present.length === 0) return undefined
  return present.length === 1 ? present[0] : Y.mergeUpdates(present)
}

/**
 * What a new object's document holds. `source` names the canvas block the
 * object is a part of (DR-0023).
 */
function objectProperties(
  sectionId: string,
  values: Record<string, unknown>,
): Record<string, unknown> {
  return { title: '', source: sectionId, ...values }
}

function storedValues(values: CanvasObjectInit): Record<string, unknown> {
  const complete = { ...CANVAS_DEFAULTS, ...values }
  return {
    ...Object.fromEntries(
      CANVAS_PROPERTIES.map((property) => [
        property,
        canvasStoredValue(property, complete[property]),
      ]),
    ),
    // FR-CANVAS-090: an arrow names the two objects it joins, and
    // FR-CANVAS-097 the points it is attached at.
    ...(values.start ? { start: objectRefStoredValue(values.start) } : {}),
    ...(values.end ? { end: objectRefStoredValue(values.end) } : {}),
    ...(values.start_anchor
      ? { start_anchor: anchorStoredValue(values.start_anchor) }
      : {}),
    ...(values.end_anchor
      ? { end_anchor: anchorStoredValue(values.end_anchor) }
      : {}),
    ...(values.points ? { points: pointsStoredValue(values.points) } : {}),
  }
}

async function documentParent(id: DocumentId): Promise<string | null> {
  const known = documentSummary(id) ?? (await workspace.getDocument(id))
  const parent = known?.properties.parent
  return typeof parent === 'string' ? parent : null
}

/** List objects in a canvas again, restoring the ones that were deleted. */
async function attachObjects(
  sectionId: string,
  entries: ReadonlyArray<{ id: DocumentId; order: number; trashed?: boolean }>,
): Promise<void> {
  if (!canvasConfig(sectionId)) return
  // Only a document this canvas trashed comes back with its object.
  await Promise.all(
    entries
      .filter((entry) => entry.trashed)
      .map(({ id }) => workspace.restoreDocument(id).catch(() => undefined)),
  )
  if (!canvasConfig(sectionId)) return
  saveCanvasList(
    sectionId,
    Object.fromEntries(entries.map(({ id, order }) => [id, order])),
  )
}

/**
 * Take objects off a canvas. FR-CANVAS-032: the document goes with the
 * object only when it was made for this canvas of this page.
 */
async function detachObjects(
  sectionId: string,
  ids: readonly DocumentId[],
): Promise<Array<{ id: DocumentId; order: number; trashed: boolean }>> {
  const config = canvasConfig(sectionId)
  const pageId = routingState.selectedId
  if (!config || !pageId) return []
  const gone = new Set(ids)
  const entries = [...listedOrders(sectionId)].flatMap(([id, order]) =>
    gone.has(id) ? [{ id, order, trashed: false }] : [],
  )
  if (entries.length === 0) return []
  const parts = entries.filter(
    ({ id }) =>
      (partSource(tableDataState.tableDocValues[id]) ??
        partSource(documentSummary(id)?.properties)) === sectionId,
  )
  const saved = saveCanvasList(
    sectionId,
    Object.fromEntries(entries.map(({ id }) => [id, null])),
  )
  if (!saved) return []
  if (canvasState.linkEditor?.objectId && gone.has(canvasState.linkEditor.objectId))
    canvasState.linkEditor = null
  for (const part of parts) {
    const id = part.id
    try {
      if ((await documentParent(id)) !== pageId) continue
      await workspace.deleteDocument(id)
      part.trashed = true
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) {
        noticesState.editorError = errorText(error)
      }
    }
  }
  return entries
}

/**
 * FR-CANVAS-030: add objects to a canvas, each as a document of the page.
 * `values` holds stored property values, so a copy keeps its references.
 */
async function createObjects(
  sectionId: string,
  list: ReadonlyArray<Record<string, unknown>>,
  chosenIds: readonly DocumentId[] = [],
): Promise<DocumentId[]> {
  if (!requirePageWrite() || list.length === 0) return []
  const pageId = routingState.selectedId
  if (!pageId || !canvasConfig(sectionId)) return []
  const planned = list.map((values, index) => ({
    id: chosenIds[index] ?? newDocumentId(),
    properties: objectProperties(sectionId, values),
  }))
  const operations: DocumentBatchOperation[] = planned.map(
    ({ id, properties }) => {
      const document = new WasmCrdtDocument()
      const update = mergedUpdate(
        Object.entries(properties).map(([path, value]) =>
          document.setProperty(path, JSON.stringify(value)),
        ),
      )
      return {
        id,
        properties: { content_type: PAGE_CONTENT_TYPE, parent: pageId },
        ...(update ? { update } : {}),
      }
    },
  )
  try {
    const created = await workspace.applyDocumentBatch(operations)
    const ids = new Set(created.map((document) => document.id))
    documentsState.documents = [
      ...created.map((document) => ({
        ...document,
        properties: { ...document.properties, source: sectionId },
      })),
      ...documentsState.documents.filter((document) => !ids.has(document.id)),
    ]
    documentsState.pageTitles = {
      ...documentsState.pageTitles,
      ...Object.fromEntries(planned.map(({ id }) => [id, ''])),
    }
  } catch (error) {
    noticesState.editorError = errorText(error)
    return []
  }
  const config = canvasConfig(sectionId)
  if (routingState.selectedId !== pageId || !config) {
    // The page or the canvas went away meanwhile: nothing lists the objects.
    for (const { id } of planned) {
      void workspace.deleteDocument(id).catch(() => undefined)
    }
    return []
  }
  tableDataState.tableDocValues = {
    ...tableDataState.tableDocValues,
    ...Object.fromEntries(planned.map(({ id, properties }) => [id, properties])),
  }
  // On top of everything the canvas lists now.
  const first = Math.max(0, ...listedOrders(sectionId).values())
  const saved = saveCanvasList(
    sectionId,
    Object.fromEntries(
      planned.map(({ id }, offset) => [id, first + offset + 1]),
    ),
  )
  if (!saved) {
    // Nothing lists the new documents: they are not kept.
    const values = { ...tableDataState.tableDocValues }
    for (const { id } of planned) {
      delete values[id]
      void workspace.deleteDocument(id).catch(() => undefined)
    }
    tableDataState.tableDocValues = values
    return []
  }
  const entries = planned.map(({ id }, offset) => ({
    id,
    order: first + offset + 1,
    trashed: true,
  }))
  const ids = planned.map(({ id }) => id)
  recordHistory({
    undo: async () => {
      // Arrows drawn to the new objects since then go with them.
      await detachObjects(sectionId, objectsAndArrows(sectionId, ids))
    },
    redo: () => attachObjects(sectionId, entries),
  })
  return ids
}

export async function createCanvasObject(
  sectionId: string,
  values: CanvasObjectInit,
): Promise<DocumentId | null> {
  const [id] = await createObjects(sectionId, [storedValues(values)])
  return id ?? null
}

/**
 * FR-CANVAS-093: the objects and the arrows that start or end at one of
 * them. An arrow goes with either of the objects it joins.
 */
function objectsAndArrows(
  sectionId: string,
  ids: readonly DocumentId[],
): DocumentId[] {
  const gone = new Set<string>(ids)
  const end = (ref: DocumentId, name: string): string =>
    String(
      (
        tableDataState.tableDocValues[ref]?.[name] as
          | { value?: { $ref?: unknown } }
          | undefined
      )?.value?.$ref,
    )
  return [
    ...ids,
    ...(canvasConfig(sectionId)?.objects ?? [])
      .map((object) => object.$ref)
      .filter(
        (ref) =>
          !gone.has(ref) &&
          (gone.has(end(ref, 'start')) || gone.has(end(ref, 'end'))),
      ),
  ]
}

/** FR-CANVAS-031: remove the chosen objects from a canvas. */
export async function removeCanvasObjects(
  sectionId: string,
  ids: readonly DocumentId[],
): Promise<void> {
  if (!requirePageWrite()) return
  const withArrows = objectsAndArrows(sectionId, ids)
  const entries = await detachObjects(sectionId, withArrows)
  if (entries.length === 0) return
  recordHistory({
    undo: () => attachObjects(sectionId, entries),
    redo: async () => {
      await detachObjects(sectionId, withArrows)
    },
  })
}

/**
 * FR-CANVAS-033: copy the chosen objects beside themselves. A copy keeps
 * the references of its original and has a document of its own.
 */
export async function duplicateCanvasObjects(
  sectionId: string,
  ids: readonly DocumentId[],
  offset = 16,
): Promise<DocumentId[]> {
  const config = canvasConfig(sectionId)
  if (!config) return []
  const chosen = new Set<string>(ids)
  const sources = config.objects
    .map((entry) => entry.$ref)
    .filter((ref) => chosen.has(ref) && tableDataState.tableDocValues[ref])
  const copyOf = new Map<string, DocumentId>(
    sources.map((ref) => [ref, newDocumentId()]),
  )
  const refOf = (raw: unknown): string | null => {
    const ref = (raw as { value?: { $ref?: unknown } } | undefined)?.value?.$ref
    return typeof ref === 'string' ? ref : null
  }
  const copies: Array<Record<string, unknown>> = []
  const copyIds: DocumentId[] = []
  const groupCopies = new Map<string, string>()
  for (const ref of sources) {
    const properties = tableDataState.tableDocValues[ref] ?? {}
    const copy: Record<string, unknown> = {}
    for (const property of CANVAS_PROPERTIES) {
      if (properties[property] !== undefined) copy[property] = properties[property]
    }
    // FR-CANVAS-110: the copies of a group are a group of their own.
    const group = (properties.group as { value?: unknown } | undefined)?.value
    if (typeof group === 'string' && group !== '') {
      if (!groupCopies.has(group)) groupCopies.set(group, newDocumentId())
      copy.group = { type: 'string', value: groupCopies.get(group) }
    }
    if (properties.start !== undefined || properties.end !== undefined) {
      // An arrow is copied only together with both of its objects, and
      // then joins the copies.
      const start = copyOf.get(refOf(properties.start) ?? '')
      const end = copyOf.get(refOf(properties.end) ?? '')
      if (!start || !end) continue
      copy.start = objectRefStoredValue(start)
      copy.end = objectRefStoredValue(end)
      // FR-CANVAS-097: the copy is attached at the same points.
      for (const anchor of ['start_anchor', 'end_anchor'] as const) {
        if (properties[anchor] !== undefined) copy[anchor] = properties[anchor]
      }
      const flat = (properties.points as { value?: unknown } | undefined)?.value
      if (Array.isArray(flat)) {
        copy.points = {
          type: 'list',
          item_type: 'float',
          value: flat.map((value) => Number(value) + offset),
        }
      }
    }
    // A position that is read from another document stays shared.
    for (const axis of ['x', 'y'] as const) {
      if (canvasLink(properties[axis])) continue
      const value = readCanvasValue(axis, properties[axis]) ?? 0
      copy[axis] = canvasStoredValue(axis, value + offset)
    }
    copies.push(copy)
    copyIds.push(copyOf.get(ref) as DocumentId)
  }
  return createObjects(sectionId, copies, copyIds)
}

/** FR-CANVAS-034: change the stacking order of the chosen objects. */
export async function moveCanvasLayer(
  sectionId: string,
  ids: readonly DocumentId[],
  move: CanvasLayerMove,
): Promise<void> {
  if (!requirePageWrite()) return
  const config = canvasConfig(sectionId)
  if (!config) return
  const orders = listedOrders(sectionId)
  const before = [...orders.keys()]
  const moved = new Set<string>(ids)
  const after = reorderCanvasObjects(before, moved, move)
  if (sameValue(before, after)) return
  // Only the moved objects are written, so someone restacking other
  // objects at the same time is not undone.
  const next = ordersForMove(after, moved, orders)
  const previous = Object.fromEntries(
    Object.keys(next).map((id) => [id, orders.get(id as DocumentId) ?? null]),
  )
  if (!saveCanvasList(sectionId, next)) return
  const still = (places: Record<string, number | null>) =>
    // An object taken off meanwhile is not listed again by a restack.
    Object.fromEntries(
      Object.entries(places).filter(([id]) =>
        listedOrders(sectionId).has(id as DocumentId),
      ),
    )
  recordHistory({
    undo: () => {
      saveCanvasList(sectionId, still(previous))
    },
    redo: () => {
      saveCanvasList(sectionId, still(next))
    },
  })
}

/** FR-CANVAS-003: remember the height a writer gave the canvas. */
export async function setCanvasHeight(
  sectionId: string,
  height: number,
): Promise<void> {
  if (!requirePageWrite()) return
  saveCanvasList(
    sectionId,
    {},
    Math.round(
      Math.min(CANVAS_MAX_HEIGHT, Math.max(CANVAS_MIN_HEIGHT, height)),
    ),
  )
}

// Linking a canvas property to a property of another document.

async function loadLinkFields(docId: DocumentId | null): Promise<void> {
  const editor = canvasState.linkEditor
  if (!editor) return
  if (!docId) {
    editor.fields = []
    editor.loading = false
    return
  }
  if (!canReadReference(docId)) {
    editor.fields = []
    editor.loading = false
    editor.error = 'You do not have access to that page.'
    return
  }
  editor.loading = true
  editor.error = ''
  try {
    const details = await loadReferenceTarget(docId)
    if (canvasState.linkEditor !== editor) return
    editor.fields = details.properties
      .filter((field) => !field.path.includes('.'))
      .map((field) => ({
        path: field.path,
        label: field.label,
        type: field.type,
      }))
    if (
      editor.path !== '' &&
      !editor.fields.some((field) => field.path === editor.path)
    ) {
      editor.fields.push({
        path: editor.path,
        label: propertyLabel(editor.path),
        type: 'field',
      })
    }
    if (editor.path === '' && editor.property === 'text') {
      if (editor.fields.some((field) => field.path === 'title'))
        editor.path = 'title'
    }
  } catch (error) {
    if (canvasState.linkEditor === editor) editor.error = errorText(error)
  } finally {
    if (canvasState.linkEditor === editor) editor.loading = false
  }
}

/**
 * FR-CANVAS-050: open the form that picks the document and property a
 * canvas property is read from. Without an object it adds a new one whose
 * text is read from the chosen document (FR-CANVAS-054).
 */
export function openCanvasLinkEditor(
  sectionId: string,
  objectId: DocumentId | null,
  property: CanvasProperty,
  anchor: string,
  at = { x: 0, y: 0 },
  init: Partial<CanvasStyle> = {},
): void {
  if (!requirePageWrite()) return
  const current = canvasState.linkEditor
  if (
    current &&
    current.sectionId === sectionId &&
    current.objectId === objectId &&
    current.property === property
  ) {
    canvasState.linkEditor = null
    return
  }
  const existing = objectId
    ? canvasLink(tableDataState.tableDocValues[objectId]?.[property])
    : null
  canvasState.linkEditor = {
    sectionId,
    objectId,
    property,
    anchor,
    docId: existing?.$ref ?? null,
    path: existing?.property ?? '',
    fields: [],
    loading: existing !== null,
    error: '',
    at,
    init,
  }
  void loadLinkFields(existing?.$ref ?? null)
}

export function closeCanvasLinkEditor(): void {
  canvasState.linkEditor = null
}

export function chooseCanvasLinkDocument(id: DocumentId): void {
  const editor = canvasState.linkEditor
  if (!editor) return
  editor.docId = id
  editor.path = ''
  editor.error = ''
  void loadLinkFields(id)
}

export function chooseCanvasLinkProperty(path: string): void {
  const editor = canvasState.linkEditor
  if (!editor) return
  editor.path = path
  editor.error = ''
}

export function canvasLinkEditorLinked(): boolean {
  const editor = canvasState.linkEditor
  if (!editor?.objectId) return false
  return (
    canvasLink(
      tableDataState.tableDocValues[editor.objectId]?.[editor.property],
    ) !== null
  )
}

/** FR-CANVAS-051, FR-CANVAS-054: store the chosen reference. */
export async function saveCanvasLink(): Promise<DocumentId | null> {
  const editor = canvasState.linkEditor
  if (!editor) return null
  if (!editor.docId) {
    editor.error = 'Choose a page.'
    return null
  }
  if (editor.path === '') {
    editor.error = 'Choose a property.'
    return null
  }
  const stored = canvasLinkValue({ $ref: editor.docId, property: editor.path })
  if (!editor.objectId) {
    const [id] = await createObjects(editor.sectionId, [
      {
        ...storedValues({ ...editor.init, x: editor.at.x, y: editor.at.y }),
        [editor.property]: stored,
      },
    ])
    if (!id) {
      if (canvasState.linkEditor === editor)
        editor.error = 'Could not add the object.'
      return null
    }
    if (canvasState.linkEditor === editor) canvasState.linkEditor = null
    return id
  }
  const objectId = editor.objectId
  const previous = tableDataState.tableDocValues[objectId]?.[editor.property]
  if (!canWriteReference(objectId)) {
    editor.error = 'You do not have write access to that object.'
    return null
  }
  canvasState.linkEditor = null
  if (sameValue(previous, stored)) return objectId
  const property = editor.property
  recordHistory({
    undo: () => writeProperties(objectId, { [property]: previous }),
    redo: () => writeProperties(objectId, { [property]: stored }),
  })
  await writeProperties(objectId, { [property]: stored })
  return objectId
}

/**
 * FR-CANVAS-131: store a value edited on the canvas in the property the
 * object's text is read from, as the typed value the editor gave it. Nothing
 * is written for a document the viewer cannot write.
 */
export async function setLinkedCanvasText(
  objectId: DocumentId,
  next: unknown,
): Promise<void> {
  if (!requirePageWrite()) return
  const link = canvasLink(tableDataState.tableDocValues[objectId]?.text)
  if (!link || !canWriteReference(link.$ref)) return
  const target = link.$ref
  const path = link.property
  const previous = tableDataState.tableDocValues[target]?.[path]
  if (sameValue(previous, next)) return
  recordHistory({
    undo: () => writeProperties(target, { [path]: previous }),
    redo: () => writeProperties(target, { [path]: next }),
  })
  await writeProperties(target, { [path]: next })
}

/**
 * FR-CANVAS-053: stop reading a property from another document. The object
 * keeps the value it showed, now as its own.
 */
export async function unlinkCanvasProperty(
  sectionId: string,
  objectId: DocumentId,
  property: CanvasProperty,
): Promise<void> {
  if (!requirePageWrite() || !canWriteReference(objectId)) return
  const previous = tableDataState.tableDocValues[objectId]?.[property]
  if (!canvasLink(previous)) return
  const section = findPageSection(sectionId)
  const shown = section
    ? canvasObjects(section).find((object) => object.id === objectId)
    : undefined
  const stored = canvasStoredValue(
    property,
    shown ? shown[property] : CANVAS_DEFAULTS[property],
  )
  if (canvasState.linkEditor?.objectId === objectId)
    canvasState.linkEditor = null
  recordHistory({
    undo: () => writeProperties(objectId, { [property]: previous }),
    redo: () => writeProperties(objectId, { [property]: stored }),
  })
  await writeProperties(objectId, { [property]: stored })
}

// What is known about the documents canvas properties are read from, for the
// page that is open. `seen` is what the app knew when the answer was given:
// a document found alive is asked about again only when that changes.
type TrashVerdict =
  | { state: 'checking' | 'failed' }
  | { state: 'live'; seen: string }
  | { state: 'deleted'; last: Record<string, unknown> }
const trashVerdicts = new Map<DocumentId, TrashVerdict>()
let trashVerdictsPage: DocumentId | null = null

/**
 * FR-CANVAS-056: when the document a canvas property is read from has been
 * deleted, the object stops reading it and keeps the value it last had. A
 * document in the trash can still be read, so the value is taken from it,
 * and its values keep arriving: what gives it away is that the list of
 * documents, which holds no deleted ones, does not have it. Registered as an
 * effect of the open page.
 */
export function unbindDeletedCanvasLinks(): void {
  const pageId = routingState.selectedId
  if (!accessState.pageCanWrite || !pageId) return
  if (trashVerdictsPage !== pageId) {
    trashVerdicts.clear()
    trashVerdictsPage = pageId
  }
  const values = tableDataState.tableDocValues
  const redacted = tableDataState.tableDocRedacted
  void documentsState.documentDeletedAt
  const live = documentsState.documentsById
  const uses = new Map<
    DocumentId,
    Array<{ object: DocumentId; property: CanvasProperty; path: string }>
  >()
  for (const section of pageSectionsState.pageSections) {
    if (section.type !== 'canvas') continue
    for (const entry of section.canvas?.objects ?? []) {
      const properties = values[entry.$ref]
      if (!properties) continue
      for (const property of CANVAS_PROPERTIES) {
        const link = canvasLink(properties[property])
        if (!link) continue
        uses.set(link.$ref, [
          ...(uses.get(link.$ref) ?? []),
          { object: entry.$ref, property, path: link.property },
        ])
      }
    }
  }
  for (const [target, links] of uses) {
    const seen = `${live.has(target)}|${redacted[target] === true}|${isDocumentTrashed(target)}`
    const verdict = trashVerdicts.get(target)
    if (verdict?.state === 'deleted') {
      // Every object that reads it, including one that loaded later.
      for (const use of links) {
        if (!canWriteReference(use.object)) continue
        const value =
          readCanvasValue(use.property, verdict.last[use.path]) ??
          CANVAS_DEFAULTS[use.property]
        void writeProperties(use.object, {
          [use.property]: canvasStoredValue(use.property, value),
        })
      }
      continue
    }
    if (verdict && !(verdict.state === 'live' && verdict.seen !== seen)) continue
    // A listed, readable document that is not marked deleted is alive.
    if (seen === 'true|false|false') {
      trashVerdicts.set(target, { state: 'live', seen })
      continue
    }
    trashVerdicts.set(target, { state: 'checking' })
    void (async () => {
      let next: TrashVerdict = { state: 'live', seen }
      try {
        const summary = await workspace.getDocument(target)
        // Missing or not readable is not the same as deleted: leave it.
        if (summary && summary.deleted_at != null) {
          const document = new WasmCrdtDocument()
          document.loadSnapshot(await readPageState(target))
          next = { state: 'deleted', last: parseSnapshot(document).properties }
        }
      } catch {
        // Asked again the next time the page is opened.
        next = { state: 'failed' }
      }
      if (routingState.selectedId !== pageId) return
      trashVerdicts.set(target, next)
      if (next.state === 'deleted') unbindDeletedCanvasLinks()
    })()
  }
}

/** Drop what the app keeps open for a canvas that left the page. */
export function forgetCanvasState(sectionId: string): void {
  if (canvasState.linkEditor?.sectionId === sectionId)
    canvasState.linkEditor = null
}

// ---------------------------------------------------------------------------
// Block objects (FR-CANVAS-173–FR-CANVAS-190, DR-0056). Contract stubs: the
// canvas foundation work replaces their bodies; the per-kind modules import
// them.
// ---------------------------------------------------------------------------

/**
 * Creates a block object on the canvas `sectionId` in `rect`, as a part of
 * it with every canvas property set, `shape` `block`, and `value` in its
 * `block` property, lists it on top, selects it, and records one history
 * step (FR-CANVAS-174). Matches `CreateCanvasBlock` once bound to a canvas.
 */
export async function createCanvasBlockObject(
  _sectionId: string,
  _value: import('@/lib/models/canvasBlock').CanvasBlockValue,
  _rect: { x: number; y: number; width: number; height: number },
  _init?: { text?: unknown },
): Promise<DocumentId | null> {
  return null
}

/**
 * Stores a block object's new value in its `block` property, in one change
 * to its document, as one step of the page's history (FR-CANVAS-174).
 */
export async function saveCanvasBlock(
  _objectId: DocumentId,
  _value: import('@/lib/models/canvasBlock').CanvasBlockValue,
): Promise<void> {}

/**
 * Stores a typed value as an object's text: in the object's own `text`
 * property, or through its link in the referenced property (FR-CANVAS-052),
 * as one step of the page's history (FR-CANVAS-184, FR-CANVAS-185).
 */
export async function setCanvasTextValue(
  _objectId: DocumentId,
  _value: unknown,
): Promise<void> {}

/** The block objects listed by the open page's canvases, with their values. */
export function canvasBlockObjects(): Array<{
  sectionId: string
  objectId: DocumentId
  block: import('@/lib/models/canvasBlock').CanvasBlockValue
}> {
  return []
}
