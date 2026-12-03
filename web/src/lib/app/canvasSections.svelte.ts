import * as Y from 'yjs'
import { errorText, WasmCrdtDocument } from '@/lib/api/wasm'
import { readCanvasValue } from '@/lib/models/canvas'
import {
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
  readCanvasBlock,
} from '@/lib/models/canvasBlock'
import {
  PAGE_CONTENT_TYPE,
  PAGE_TEMPLATE_SECTIONS,
} from '@/lib/models/documentShapes'
import {
  type DocumentId,
  isDocumentId,
  newColumnId,
  newDocumentId,
  newLocalRowId,
  type SectionId,
} from '@/lib/models/ids'
import { partSource } from '@/lib/models/properties'
import type { PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { canvasBlockObjects, saveCanvasBlock } from './canvas.svelte'
import { workspace } from './connection.svelte'
import { documentsState, documentSummary } from './documents.svelte'
import { noticesState } from './notices.svelte'
import { pageSectionsState } from './pageSections.svelte'
import { routingState } from './routing.svelte'
import { tableDataState } from './tableData.svelte'
import { viewSourceBlock } from './viewSources.svelte'

/**
 * Table, checklist, and view block objects on a canvas (FR-CANVAS-181,
 * FR-CANVAS-182, FR-CANVAS-183, DR-0056).
 *
 * Each such object is a **virtual section**: a page block entry whose id is
 * the object document's id. Looking a section up by id finds it
 * (`findPageSection`), and saving it writes the object's `block` property
 * instead of the page's blocks (`savePageSection`). The table and checklist
 * modules therefore work on a canvas table or checklist as on a page block,
 * and the rows of a canvas table are documents whose `parent` is the page and
 * whose `source` is the object's id: parts of the object (DR-0023).
 */

export interface CanvasSectionEntry {
  /** The virtual section; its id is the object's document id. */
  section: PageSectionEntry
  /** The canvas block the object is drawn by (or the view that shows it). */
  canvasId: string
  objectId: DocumentId
  block: CanvasBlockValue
  /**
   * The object belongs to a canvas of another page that a view of this page
   * shows (FR-CANVAS-141): it is drawn read only and never saved here
   * (FR-CANVAS-188).
   */
  viewed: boolean
}

/** The virtual section a block object stands for, if its kind has one. */
export function canvasVirtualSection(
  objectId: DocumentId,
  block: CanvasBlockValue,
): PageSectionEntry | null {
  const id = objectId as string as SectionId
  switch (block.type) {
    case 'table':
      return { id, type: 'table', table: block.table }
    case 'checklist':
      return { id, type: 'checklist', checklist: block.checklist }
    case 'view':
      // A view object shows nothing until its source is chosen.
      return block.view ? { id, type: 'view', view: block.view } : null
    default:
      return null
  }
}

/** The block value a virtual section is saved as. */
function canvasBlockOfSection(
  section: PageSectionEntry,
): CanvasBlockValue | null {
  switch (section.type) {
    case 'table':
      return {
        type: 'table',
        table: section.table ?? { columns: [], rows: [], cells: {} },
      }
    case 'checklist':
      return section.checklist
        ? { type: 'checklist', checklist: section.checklist }
        : null
    case 'view':
      return { type: 'view', view: section.view ?? null }
    default:
      return null
  }
}

class CanvasSectionsState {
  /**
   * The entries last made, so a document change that leaves every object's
   * block value as it was yields the same entries, and the same array: what
   * walks the page's sections does not run again for it.
   */
  #last: CanvasSectionEntry[] = []

  entries = $derived.by(() => {
    const previous = new Map(
      this.#last.map((entry) => [entry.objectId as string, entry]),
    )
    const entries: CanvasSectionEntry[] = []
    const seen = new Set<string>()
    const pageCanvases = new Set(
      pageSectionsState.pageSections
        .filter((section) => section.type === 'canvas')
        .map((section) => section.id as string),
    )
    const add = (
      canvasId: string,
      objectId: DocumentId,
      block: CanvasBlockValue,
    ) => {
      if (seen.has(objectId)) return
      const viewed = !pageCanvases.has(canvasId)
      const earlier = previous.get(objectId)
      if (
        earlier &&
        earlier.canvasId === canvasId &&
        earlier.viewed === viewed &&
        sameValue(earlier.block, block)
      ) {
        seen.add(objectId)
        entries.push(earlier)
        return
      }
      const section = canvasVirtualSection(objectId, block)
      if (!section) return
      seen.add(objectId)
      entries.push({ section, canvasId, objectId, block, viewed })
    }
    for (const { sectionId, objectId, block } of canvasBlockObjects()) {
      add(sectionId, objectId, block)
    }
    // FR-CANVAS-141, FR-CANVAS-188: a canvas of another page that a view
    // shows draws its block objects for a reader. Their rows and lists are
    // read as the page's own are, so the view has something to show.
    for (const section of pageSectionsState.pageSections) {
      if (section.type !== 'view' || section.draft || !section.view) continue
      const canvas = viewSourceBlock(section.view.$ref, section.view.block)
      if (canvas?.type !== 'canvas') continue
      for (const object of canvas.canvas?.objects ?? []) {
        const properties = tableDataState.tableDocValues[object.$ref]
        if (!properties) continue
        if (readCanvasValue('shape', properties.shape) !== 'block') continue
        const block = readCanvasBlock(properties[CANVAS_BLOCK_PROPERTY])
        if (block) add(section.id, object.$ref, block)
      }
    }
    const last = this.#last
    if (
      entries.length === last.length &&
      entries.every((entry, index) => entry === last[index])
    ) {
      return last
    }
    this.#last = entries
    return entries
  })
  sections = $derived(this.entries.map((entry) => entry.section))
  byId = $derived(
    new Map(this.entries.map((entry) => [entry.objectId as string, entry])),
  )
}

export const canvasSectionsState = new CanvasSectionsState()

/**
 * DR-0056: the virtual sections of the table, checklist, and view objects on
 * the open page's canvases (and on the canvases its views show), keyed by
 * their objects' ids.
 */
export function canvasVirtualSections(): PageSectionEntry[] {
  return canvasSectionsState.sections
}

/** The canvas object behind virtual section `id`, if it is one. */
export function canvasSectionEntry(
  id: string | null | undefined,
): CanvasSectionEntry | null {
  if (!id) return null
  return canvasSectionsState.byId.get(id) ?? null
}

/** Whether `id` names a block object on a canvas rather than a page block. */
export function isCanvasSection(id: string | null | undefined): boolean {
  return canvasSectionEntry(id) !== null
}

/**
 * DR-0056: store a virtual section as its object's `block` value, as one
 * write and one step of the page's history. False when `section` is not a
 * block object this page may change, or the write failed.
 */
export async function saveCanvasSection(
  section: PageSectionEntry,
): Promise<boolean> {
  const entry = canvasSectionEntry(section.id)
  // FR-CANVAS-188: a canvas a view shows changes nothing.
  if (!entry || entry.viewed) return false
  const value = canvasBlockOfSection(section)
  if (!value) return false
  if (sameValue(value, entry.block)) return true
  try {
    return await saveCanvasBlock(entry.objectId, value)
  } catch (error) {
    noticesState.editorError = errorText(error)
    return false
  }
}

/**
 * FR-CANVAS-181: the value of a new table object, as the table slash command
 * makes it: one "Name" column and one empty row to type into.
 */
export function newCanvasTableBlock(): CanvasBlockValue {
  return {
    type: 'table',
    table: {
      columns: [{ id: newColumnId(), name: 'Name', type: 'string' }],
      rows: [{ $ref: newLocalRowId() }],
      cells: {},
    },
  }
}

const CHECKLIST_TITLE = '📋 Checklist'

/**
 * FR-CANVAS-182: the value of new checklist object `objectId` (its id chosen
 * before it is made), after making its empty list under the page as a
 * checklist block's (FR-CHECK-054). The list's `source` names the object, so
 * it is a part of the object (FR-CANVAS-186), set in the same write that
 * makes it. Null when it could not be made.
 */
export async function newCanvasChecklistBlock(
  objectId: DocumentId,
): Promise<CanvasBlockValue | null> {
  const pageId = routingState.selectedId
  if (!pageId) return null
  const listId = newDocumentId()
  const list = new WasmCrdtDocument()
  const updates = [
    list.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS)),
    list.setProperty('title', JSON.stringify(CHECKLIST_TITLE)),
    list.setProperty('source', JSON.stringify(objectId)),
    list.setSection('checklist', JSON.stringify([])),
  ].filter((update) => update.length > 0)
  try {
    const created = await workspace.applyDocumentBatch([
      {
        id: listId,
        properties: { content_type: PAGE_CONTENT_TYPE, parent: pageId },
        ...(updates.length > 0 ? { update: Y.mergeUpdates(updates) } : {}),
      },
    ])
    const ids = new Set(created.map((document) => document.id))
    // What the list is a part of, before its content is read back.
    documentsState.documents = [
      ...created.map((document) =>
        document.id === listId
          ? {
              ...document,
              properties: { ...document.properties, source: objectId },
            }
          : document,
      ),
      ...documentsState.documents.filter((document) => !ids.has(document.id)),
    ]
    documentsState.pageTitles = {
      ...documentsState.pageTitles,
      [listId]: CHECKLIST_TITLE,
    }
    return { type: 'checklist', checklist: { $ref: listId } }
  } catch (error) {
    noticesState.editorError = errorText(error)
    return null
  }
}

/**
 * Whether document `id` is a part of block object `objectId` on page
 * `pageId` (DR-0023): made for the object (its `source`) and placed under
 * the page. A document made for a page block, or placed elsewhere, is not.
 */
function isObjectPart(
  id: DocumentId,
  objectId: DocumentId,
  pageId: unknown,
): boolean {
  const summary = documentSummary(id)?.properties
  const source =
    partSource(tableDataState.tableDocValues[id]) ?? partSource(summary)
  if (source !== objectId) return false
  const parent = summary?.parent ?? tableDataState.tableDocValues[id]?.parent
  return typeof parent === 'string' && parent === pageId
}

/**
 * FR-CANVAS-186, FR-CANVAS-187: the documents a table or checklist object
 * owns, which go to the trash and are copied with it: a table's row
 * documents and a checklist's list, each only when it was made for the
 * object (its `source` is the object) and is placed under the object's page.
 */
export function canvasBlockPartIds(
  objectId: DocumentId,
  block: CanvasBlockValue,
): DocumentId[] {
  const pageId =
    documentSummary(objectId)?.properties.parent ?? routingState.selectedId
  if (block.type === 'table') {
    const ids = new Set<DocumentId>()
    for (const row of block.table.rows) {
      if (!isDocumentId(row.$ref)) continue
      if (isObjectPart(row.$ref, objectId, pageId)) ids.add(row.$ref)
    }
    // A row made for the object that it no longer lists (another writer's
    // change in flight) is still one of its parts.
    for (const document of documentsState.documents) {
      if (isObjectPart(document.id, objectId, pageId)) ids.add(document.id)
    }
    return [...ids]
  }
  if (block.type === 'checklist') {
    const list = block.checklist.$ref
    return isDocumentId(list) && isObjectPart(list, objectId, pageId)
      ? [list]
      : []
  }
  return []
}
