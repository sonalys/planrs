import { errorText } from '@/lib/api/wasm'
import {
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
  readCanvasBlock,
} from '@/lib/models/canvasBlock'
import {
  type DocumentId,
  isDocumentId,
  newColumnId,
  newLocalRowId,
  type SectionId,
} from '@/lib/models/ids'
import { partSource } from '@/lib/models/properties'
import type { PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { canvasBlockObjects, saveCanvasBlock } from './canvas.svelte'
import { createChecklistSourceDocument } from './checklistPaste'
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
  entries = $derived.by(() => {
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
      const section = canvasVirtualSection(objectId, block)
      if (!section) return
      seen.add(objectId)
      entries.push({
        section,
        canvasId,
        objectId,
        block,
        viewed: !pageCanvases.has(canvasId),
      })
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
        const block = readCanvasBlock(
          tableDataState.tableDocValues[object.$ref]?.[CANVAS_BLOCK_PROPERTY],
        )
        if (block) add(section.id, object.$ref, block)
      }
    }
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

/**
 * FR-CANVAS-182: the value of a new checklist object, after making its list
 * document under the page, as a checklist block's (FR-CHECK-054); null when
 * it could not be made.
 */
export async function newCanvasChecklistBlock(): Promise<CanvasBlockValue | null> {
  const pageId = routingState.selectedId
  try {
    const created = await createChecklistSourceDocument(
      [],
      pageId ?? undefined,
      { title: '📋 Checklist' },
    )
    return created
      ? { type: 'checklist', checklist: { $ref: created.id } }
      : null
  } catch (error) {
    noticesState.editorError = errorText(error)
    return null
  }
}

function documentProperties(
  id: DocumentId,
): Record<string, unknown> | undefined {
  return tableDataState.tableDocValues[id] ?? documentSummary(id)?.properties
}

/**
 * FR-CANVAS-186, FR-CANVAS-187: the documents a table or checklist object
 * owns, which go to the trash and are copied with it: a table's row
 * documents made for it (their `source` is the object), and a checklist's
 * list when it is a part of the object or of the page the object is on.
 */
export function canvasBlockPartIds(
  objectId: DocumentId,
  block: CanvasBlockValue,
): DocumentId[] {
  if (block.type === 'table') {
    const ids = new Set<DocumentId>()
    for (const row of block.table.rows) {
      if (!isDocumentId(row.$ref)) continue
      if (partSource(documentProperties(row.$ref)) === objectId)
        ids.add(row.$ref)
    }
    // A row made for the object that it no longer lists (another writer's
    // change in flight) is still one of its parts.
    for (const document of documentsState.documents) {
      if (partSource(document.properties) === objectId) ids.add(document.id)
    }
    return [...ids]
  }
  if (block.type === 'checklist') {
    const list = block.checklist.$ref
    const properties = documentSummary(list)?.properties
    if (partSource(properties) === objectId) return [list]
    const parent = properties?.parent
    const objectParent =
      documentSummary(objectId)?.properties.parent ?? routingState.selectedId
    return typeof parent === 'string' && parent === objectParent ? [list] : []
  }
  return []
}
