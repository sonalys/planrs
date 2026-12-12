import * as Y from 'yjs'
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
} from '@/lib/app/page/viewSources.svelte'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import type { ChecklistClipboardEntry } from '@/lib/editor/checklistClipboard'
import { entryLabelHtml } from '@/lib/editor/entryLabelXml'
import type {
  CanvasClipboardConfig,
  CanvasClipboardObject,
} from '@/lib/editor/pageClipboard'
import {
  anchorStoredValue,
  CANVAS_DEFAULTS,
  CANVAS_PROPERTIES,
  type CanvasChange,
  type CanvasLayerMove,
  type CanvasObject,
  type CanvasObjectInit,
  type CanvasStyle,
  canvasLink,
  canvasStoredValue,
  linkedStoredValue,
  objectRefStoredValue,
  pointsStoredValue,
  readCanvasStyle,
  readCanvasValue,
  readObjectRef,
  reorderCanvasObjects,
  resolveCanvasObject,
} from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_MIN_SIZE,
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
  canvasBlockStoredValue,
  canvasChecklistCopy,
  canvasObjectBlockType,
  canvasTableCopy,
  isCanvasObjectBlock,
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
import { tableFromBlocks } from '@/lib/models/page/tableView'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { type CanvasLinkEditor, canvasLinkState } from './canvasLinks.svelte'
import { requestCanvasSelection } from './canvasViewport'

/**
 * The canvas block (FR-CANVAS, DR-0060 stage 4). Each object on a canvas is a
 * block inside the `canvas` block of its page document (`canvas_object` for
 * shapes, arrows, and non-container block objects; `checklist` or `table` for
 * container block objects), stacked bottom-to-top by `list:display-order` and
 * holding its fields in `map:fields`. A property is a value of the object's
 * own or a reference to a property of another document, which the canvas then
 * reads and writes.
 */

/** The device preference that holds the style last chosen (FR-CANVAS-167). */
export const CANVAS_STYLE_KEY = 'canvasStyle'

class CanvasState {
  get linkEditor(): CanvasLinkEditor | null {
    return canvasLinkState.editor
  }
  set linkEditor(value: CanvasLinkEditor | null) {
    canvasLinkState.editor = value
  }
  /**
   * FR-CANVAS-167: the style the next object gets, as last chosen on this
   * device in any canvas. Kept on the device only, never in a page.
   */
  nextStyle = $state<CanvasStyle>(
    readCanvasStyle(readJson<unknown>(CANVAS_STYLE_KEY, null)),
  )
  /**
   * FR-CANVAS-173, FR-CANVAS-174: objects made outside the canvas's own
   * tools (a block object) that the canvas selects once. `key` tells one
   * request from the next. FR-CANVAS-194, FR-CANVAS-241: `reveal` also centres
   * the non-maximized canvas viewport on them; `select: false` and
   * `focusSurface: false` let nested checklist/table block deep links centre
   * the hosting object without changing selection or stealing focus.
   */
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
  get linkFieldOptions(): Array<{ value: string; label: string; type: string }> {
    return canvasLinkState.fieldOptions
  }
}

export const canvasState = new CanvasState()

function hasCanvasSection(sectionId: string): boolean {
  return findPageSection(sectionId)?.type === 'canvas'
}

/**
 * FR-CANVAS-010, FR-CANVAS-234: the object blocks inside canvas `sectionId`,
 * bottom to top in `list:display-order`. Pass `viewSourcePageId` when reading
 * a canvas shown through a view of another page (`FR-CANVAS-141`).
 */
export function canvasBlocks(
  sectionId: string,
  viewSourcePageId?: DocumentId,
): CoreBlock[] {
  const children = viewSourcePageId
    ? viewSourceBlocksInside(viewSourcePageId, sectionId)
    : (pageDocumentState.snapshot.inside?.[sectionId] ?? [])
  return children.filter(isCanvasObjectBlock)
}

/** Every object block id currently inside canvas `sectionId` on the open page. */
export function canvasObjectIds(sectionId: string): CanvasObjectId[] {
  return canvasBlocks(sectionId).map((block) => block.id as CanvasObjectId)
}

/** Locate an object block belonging to one of the open page's canvases. */
export function findOpenCanvasObject(
  objectId: CanvasObjectId,
): { sectionId: string; block: CoreBlock } | null {
  for (const section of pageSectionsState.pageSections) {
    if (section.type !== 'canvas') continue
    const block = canvasBlocks(section.id).find(
      (candidate) => candidate.id === objectId,
    )
    if (block) return { sectionId: section.id, block }
  }
  return null
}

/**
 * FR-CANVAS-041, FR-CANVAS-239: snapshot canvas `sectionId` (its height,
 * ordered object blocks, and any nested checklist entries or table configs)
 * for the page clipboard.
 */
export function canvasClipboardConfig(sectionId: string): CanvasClipboardConfig {
  const section = findPageSection(sectionId)
  const page = pageDocumentState.crdt
  const inside = pageDocumentState.snapshot.inside
  const objects: CanvasClipboardObject[] = canvasBlocks(sectionId).map(
    (block) => {
      const { id, type, parent: _parent, ...rest } = block
      const copied: CanvasClipboardObject = {
        id: id as CanvasObjectId,
        type:
          type === 'checklist' || type === 'table' ? type : 'canvas_object',
        fields: $state.snapshot(rest),
      }
      if (type === 'checklist') {
        const children = page
          ? readBlocksInside(page, id)
          : (inside?.[id] ?? [])
        const entries: ChecklistClipboardEntry[] = []
        for (const child of children) {
          if (child.type !== 'entry') continue
          const text = typeof child.label === 'string' ? child.label : ''
          const html = page
            ? entryLabelHtml(readLabelRichText(page, child.id))
            : ''
          if (html === '' && text === '') continue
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
      } else if (type === 'table') {
        const children = page
          ? readBlocksInside(page, id)
          : (inside?.[id] ?? [])
        copied.table = structuredClone(
          tableFromBlocks($state.snapshot(children)),
        )
      }
      return copied
    },
  )
  return {
    ...(section?.type === 'canvas' && section.height !== undefined
      ? { height: section.height }
      : {}),
    objects,
  }
}

/**
 * FR-CANVAS-234, FR-CANVAS-235: external documents referenced by linked canvas
 * properties (on the open page's canvases, canvases shown through views, and
 * one level of canvas view block objects). Canvas objects themselves live as
 * blocks inside their page document and are never subscribed here.
 */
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
      // FR-CANVAS-183: a view object reads what a view block of the same
      // source would (FR-CANVAS-141, DR-0037); a view inside what it shows
      // is not followed further.
      const embed = followViews
        ? readCanvasBlock(block[CANVAS_BLOCK_PROPERTY])
        : null
      if (embed?.type !== 'view' || !embed.view) continue
      const source = viewSourceBlock(embed.view.$ref, embed.view.block)
      if (source?.type === 'canvas') {
        addCanvas(source.id, false, embed.view.$ref)
      }
    }
  }
  for (const section of pageSectionsState.pageSections) {
    if (section.type === 'canvas') {
      addCanvas(section.id, true)
      continue
    }
    // FR-CANVAS-141: a view of a canvas draws that canvas's objects.
    if (section.type === 'view' && !section.draft && section.view) {
      const source = viewSourceBlock(section.view.$ref, section.view.block)
      if (source?.type === 'canvas') {
        addCanvas(source.id, true, section.view.$ref)
      }
    }
  }
  return ids
}

/**
 * FR-CANVAS-010, FR-CANVAS-234: the objects a canvas draws, bottom to top.
 * A canvas a view shows is drawn read-only (`canWrite` false) from
 * `viewSourcePageId` (FR-CANVAS-141).
 */
export function canvasObjects(
  section: PageSectionEntry,
  canWrite = accessState.pageCanWrite,
  viewSourcePageId?: DocumentId,
): CanvasObject[] {
  const values = tableDataState.tableDocValues
  const pageCanWrite = canWrite
  return canvasBlocks(section.id, viewSourcePageId).map((block) =>
    resolveCanvasObject(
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
    ),
  )
}

type PropertyWrites = Map<DocumentId, Record<string, unknown>>

// Writes to one external linked document are sent one after another: two
// sockets writing the same property at once would be concurrent edits, and
// the older value could be the one that is kept.
const writing = new Map<DocumentId, Promise<void>>()

/**
 * A step of the page's history that only runs on the page it was recorded
 * on: the history outlives a navigation, and a canvas step names blocks or
 * linked documents of the page that was open.
 */
export function recordHistory(entry: {
  undo: () => Promise<void> | void
  redo: () => Promise<void> | void
}): void {
  const pageId = routingState.selectedId
  const here = (step: () => Promise<void> | void) => () =>
    routingState.selectedId === pageId ? step() : undefined
  pushPageHistory({ undo: here(entry.undo), redo: here(entry.redo) })
}

/**
 * FR-COLLAB-084, FR-CANVAS-234, FR-CANVAS-238: update fields across one or
 * more canvas object blocks on the open page in a single atomic CRDT update.
 * `undefined` values are translated to `null` so the core removes the field.
 */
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
  return writePageBlocks((page, made) => made(setBlocksFields(page, normalized)))
}

export async function writeProperties(
  id: DocumentId,
  values: Record<string, unknown>,
): Promise<void> {
  await storeProperties(id, values)
}

/** `writeProperties`, telling whether the write was made. */
export async function storeProperties(
  id: DocumentId,
  values: Record<string, unknown>,
): Promise<boolean> {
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
 * FR-CANVAS-011, FR-CANVAS-234, FR-CANVAS-238: store changed canvas
 * properties. An object's own fields go into the open page's `map:fields` in
 * one atomic CRDT update; a linked property is written to the external
 * document it points at when writable and compatible.
 */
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
    if (change.values.group !== undefined) {
      // FR-CANVAS-110: the group is a field of each of its objects.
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
        pointsStoredValue(change.values.points),
        own.points,
      )
    }
    // FR-CANVAS-102: an end of an arrow moved to another object or point.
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
        putOwn(change.id, property, canvasStoredValue(property, value), own[property])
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
  return present.length === 1 ? present[0] : Y.mergeUpdates(present)
}

export function storedValues(
  values: CanvasObjectInit,
): Record<string, unknown> {
  const complete = { ...CANVAS_DEFAULTS, ...values }
  return {
    ...Object.fromEntries(
      CANVAS_PROPERTIES.map((property) => [
        property,
        canvasStoredValue(property, complete[property]),
      ]),
    ),
    // FR-CANVAS-090, FR-CANVAS-236: an arrow names the two objects it joins
    // by plain block id string, and FR-CANVAS-097 the points it is attached at.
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

/**
 * A canvas object block tree removed from a canvas, with the ids of the
 * siblings that followed it so undo restores its stacking position even if
 * immediate neighbours were concurrently removed.
 */
interface DetachedObject {
  id: CanvasObjectId
  tree: NewPageBlock[]
  following: string[]
}

/**
 * A block of the page and every block inside it, read whole, as `addBlocks`
 * adds them back: each before what lies inside it, in order, an entry with
 * its label in `text:labels` as it is (DR-0068 5d-1, FR-CHECK-080).
 */
function blockTree(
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

/**
 * FR-CANVAS-031, FR-CANVAS-032, FR-CANVAS-203, FR-CANVAS-219, FR-CANVAS-234:
 * remove object blocks (and any nested checklist entries or table columns and
 * rows) from canvas `sectionId` in one atomic CRDT update, trashing zero
 * documents. Returns the captured trees to restore on undo.
 */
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

/**
 * Restore removed canvas object block trees (and any nested entries, columns,
 * and rows) at their prior stacking places in one atomic CRDT update.
 */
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

/**
 * FR-CANVAS-030, FR-CANVAS-234: add objects to a canvas as blocks inside the
 * `canvas` block in one atomic page CRDT update, creating zero documents.
 * `list` holds stored field values, so a copy keeps its references.
 * `extraBlocks` are child blocks inside the new objects (such as a table's
 * columns and rows or a checklist's copied entries), added in the same update.
 */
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
      // Arrows drawn to the new objects since then go with them, and any
      // edits or nested entries/rows added since are captured for redo.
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
  const [id] = await createObjects(sectionId, [storedValues(values)])
  return id ?? null
}

/**
 * FR-CANVAS-093: the objects and the arrows that start or end at one of
 * them. An arrow goes with either of the objects it joins.
 */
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

/** FR-CANVAS-031, FR-CANVAS-234: remove the chosen object blocks from a canvas. */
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
      // Capture any edits, newly attached arrows, or child entries/rows added
      // after an earlier undo.
      const next = detachObjects(
        sectionId,
        objectsAndArrows(sectionId, withArrows),
      )
      if (next.length > 0) entries = next
    },
  })
}

/**
 * FR-CANVAS-033, FR-CANVAS-234: copy the chosen object blocks beside
 * themselves inside the same `canvas` block, creating zero documents. A copy
 * keeps the external references of its original and gets fresh block ids,
 * group ids, and remapped arrow ends.
 */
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
    // FR-CANVAS-174: a block object's copy has its kind and content (with
    // FR-CANVAS-187 copies of its children, below).
    if (source[CANVAS_BLOCK_PROPERTY] !== undefined) {
      copy[CANVAS_BLOCK_PROPERTY] = $state.snapshot(
        source[CANVAS_BLOCK_PROPERTY],
      )
      // FR-CANVAS-191: and its name.
      if (typeof source.title === 'string' && source.title !== '') {
        copy.title = source.title
      }
    }
    // FR-CANVAS-110: the copies of a group are a group of their own.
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
      // An arrow is copied only together with both of its objects, and
      // then joins the copies (FR-CANVAS-236: plain block id strings).
      const start = copyOf.get(readObjectRef(source.start) ?? '')
      const end = copyOf.get(readObjectRef(source.end) ?? '')
      if (!start || !end) continue
      copy.start = objectRefStoredValue(start)
      copy.end = objectRefStoredValue(end)
      // FR-CANVAS-097: the copy is attached at the same points.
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
    // A position that is read from another document stays shared.
    for (const axis of ['x', 'y'] as const) {
      if (canvasLink(source[axis])) continue
      const value = readCanvasValue(axis, source[axis]) ?? 0
      copy[axis] = canvasStoredValue(axis, value + offset)
    }
    const copyId = copyOf.get(source.id) as CanvasObjectId
    const embed = readCanvasBlock(source[CANVAS_BLOCK_PROPERTY])
    if (embed?.type === 'checklist') {
      // FR-CANVAS-204: a checklist object's copy gets copies of its entries
      // inside its own `checklist` block on this canvas.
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
      // FR-CANVAS-220: a table object's copy gets copies of its columns and
      // rows inside its own `table` block on this canvas (zero row documents).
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

/**
 * Reorder only the blocks in `moved` into the relative positions they occupy
 * in `targetOrder`, leaving concurrently added objects untouched and ignoring
 * objects deleted in the meantime.
 */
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

/** FR-CANVAS-034, FR-CANVAS-234: change the stacking order of the chosen objects. */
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

// ---------------------------------------------------------------------------
// Block objects (FR-CANVAS-173–FR-CANVAS-190, DR-0057, DR-0060 stage 4).
// ---------------------------------------------------------------------------

/**
 * FR-CANVAS-188: whether one of the open page's canvases holds `objectId`.
 * An object of another page's canvas, drawn through a view, is not.
 */
export function listedOnOpenPage(objectId: CanvasObjectId): boolean {
  return findOpenCanvasObject(objectId) !== null
}

/**
 * Creates a block object on the canvas `sectionId` in `rect`, inside the
 * `canvas` block with every canvas field set, `shape` `block`, and `value` in
 * its `block` field, stacked on top, selects it, and records one history step
 * (FR-CANVAS-174, FR-CANVAS-234). `init.id` is the object's block id when
 * chosen in advance. Matches `CreateCanvasBlock` once bound to a canvas.
 */
export async function createCanvasBlockObject(
  sectionId: string,
  value: CanvasBlockValue,
  rect: { x: number; y: number; width: number; height: number },
  init: {
    text?: unknown
    id?: CanvasObjectId
    blocks?: readonly NewPageBlock[]
  } = {},
): Promise<CanvasObjectId | null> {
  const [id] = await createObjects(
    sectionId,
    [
      {
        // FR-CANVAS-167: the looks the next object gets, as any other object.
        ...storedValues({
          ...canvasState.nextStyle,
          shape: 'block',
          x: rect.x,
          y: rect.y,
          // FR-CANVAS-177: never smaller than a block object may be.
          width: Math.max(CANVAS_BLOCK_MIN_SIZE.width, rect.width),
          height: Math.max(CANVAS_BLOCK_MIN_SIZE.height, rect.height),
        }),
        [CANVAS_BLOCK_PROPERTY]: canvasBlockStoredValue(value),
        ...(init.text !== undefined ? { text: init.text } : {}),
      },
    ],
    init.id ? [init.id] : [],
    init.blocks ?? [],
  )
  if (!id) return null
  // FR-CANVAS-173: the canvas selects what was just made.
  requestCanvasSelection(sectionId, [id])
  return id
}

/**
 * Stores a block object's new value in its `block` field in one atomic page
 * CRDT update, as one step of the page's history (FR-CANVAS-174, FR-CANVAS-234).
 * True when stored (or unchanged); false when refused.
 */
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

/**
 * FR-CANVAS-191: names a block object: stores `title` in its `title` field
 * in one atomic page CRDT update, as one step of the page's history.
 */
export async function renameCanvasObject(
  objectId: CanvasObjectId,
  title: string,
): Promise<boolean> {
  if (!requirePageWrite()) return false
  const found = findOpenCanvasObject(objectId)
  if (!found || !readCanvasBlock(found.block[CANVAS_BLOCK_PROPERTY])) {
    return false
  }
  const previous = typeof found.block.title === 'string' ? found.block.title : ''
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

/** The block objects held by the open page's canvases, with their values. */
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
    if (section.type !== 'canvas') continue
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

// Facade re-exports so callers importing `@/lib/app/canvas/canvas.svelte`
// preserve 100% compatibility.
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
} from './canvasLinks.svelte'

export {
  chooseCanvasStyle,
  forgetCanvasState,
  revealCanvasObjects,
  setCanvasHeight,
} from './canvasViewport'
