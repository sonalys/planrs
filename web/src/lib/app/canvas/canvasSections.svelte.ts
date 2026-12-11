import { errorText } from '@/lib/api/wasm'
import { readCanvasValue } from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
  isCanvasObjectBlock,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import type { CanvasObjectId, SectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { canvasBlockObjects, saveCanvasBlock } from './canvas.svelte'
import { noticesState } from '@/lib/app/core/notices.svelte'
import { pageSectionsState } from '@/lib/app/page/pageSections.svelte'
import {
  viewSourceBlock,
  viewSourceBlocksInside,
} from '@/lib/app/page/viewSources.svelte'

/**
 * Table, checklist, and view block objects on a canvas (FR-CANVAS-181,
 * FR-CANVAS-182, FR-CANVAS-183, DR-0057).
 *
 * Each such object is a **virtual section**: a page block entry whose id is
 * the canvas object block's id (`FR-CANVAS-234`). A checklist object's entries are entry blocks of
 * the page inside a `checklist` block carrying the object's id inside the
 * canvas block (`FR-CANVAS-182`), and a table object's columns and plain rows
 * are `column` and `row` blocks inside a `table` block carrying the object's
 * id inside the canvas block (`FR-CANVAS-181`, DR-0060 stage 3).
 */

export interface CanvasSectionEntry {
  /** The virtual section; its id is the object's block id. */
  section: PageSectionEntry
  /** The canvas block the object is drawn by (or the view that shows it). */
  canvasId: string
  objectId: CanvasObjectId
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
  objectId: CanvasObjectId,
  block: CanvasBlockValue,
): PageSectionEntry | null {
  const id = objectId as string as SectionId
  switch (block.type) {
    case 'table':
      // FR-CANVAS-181: its columns and rows are blocks inside the table block
      // of the page that carries the object's id.
      return { id, type: 'table' }
    case 'checklist':
      // FR-CANVAS-182: its entries are blocks inside the checklist block of
      // the page that carries the object's id.
      return { id, type: 'checklist' }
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
      return { type: 'table' }
    case 'checklist':
      return { type: 'checklist' }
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
      objectId: CanvasObjectId,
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
    // shows draws its block objects for a reader, read directly from the
    // viewed page's child blocks (`FR-CANVAS-234`).
    for (const section of pageSectionsState.pageSections) {
      if (section.type !== 'view' || section.draft || !section.view) continue
      const canvas = viewSourceBlock(section.view.$ref, section.view.block)
      if (canvas?.type !== 'canvas') continue
      for (const child of viewSourceBlocksInside(section.view.$ref, canvas.id)) {
        if (!isCanvasObjectBlock(child)) continue
        if (readCanvasValue('shape', child.shape) !== 'block') continue
        const block = readCanvasBlock(child[CANVAS_BLOCK_PROPERTY])
        if (block) add(section.id, child.id as CanvasObjectId, block)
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
 * DR-0057: the virtual sections of the table, checklist, and view objects on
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
 * DR-0057: store a virtual section as its object's `block` value, as one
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
