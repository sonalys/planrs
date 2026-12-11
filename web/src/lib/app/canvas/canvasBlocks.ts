import type { Point } from '@/lib/models/canvas/canvas'
import {
  type CanvasBlockKind,
  type CreateCanvasBlock,
  canvasBlockRect,
} from '@/lib/models/canvas/canvasBlock'
import { newCanvasObjectId } from '@/lib/models/ids'
import { newTableBlocks } from '@/lib/models/page/tableView'
import { createCanvasBlockObject } from './canvas.svelte'
import {
  insertCanvasImages,
  insertCanvasLink,
  pickCanvasImages,
} from './canvasMediaObjects'
import {
  newCanvasValueText,
  newCanvasViewBlock,
} from './canvasViewObjects.svelte'

/**
 * Adding block objects to a canvas (FR-CANVAS-173, DR-0057): each kind is
 * made by its own module, which is handed the canvas's creator so it does
 * not depend on the canvas module.
 */

/** The creator of block objects on one canvas (FR-CANVAS-174). */
export function canvasBlockCreator(sectionId: string): CreateCanvasBlock {
  return (value, rect, init) =>
    createCanvasBlockObject(sectionId, value, rect, init)
}

/**
 * FR-CANVAS-173: Insert → a kind adds a block object of that kind centred on
 * `at` (canvas coordinates) and selects it. An image opens the file picker
 * first; a link asks for its address in the object.
 */
export async function insertCanvasBlock(
  sectionId: string,
  kind: CanvasBlockKind,
  at: Point,
): Promise<void> {
  const create = canvasBlockCreator(sectionId)
  const rect = canvasBlockRect(kind, at)
  switch (kind) {
    case 'image':
      // Called while the click is handled, or the browser keeps the picker
      // closed.
      pickCanvasImages(sectionId, at, create)
      return
    case 'link':
      await insertCanvasLink(sectionId, null, at, create)
      return
    case 'table': {
      // FR-CANVAS-181, FR-CANVAS-234: a new table object is a `table` block
      // inside the canvas block carrying its canvas geometry fields plus its
      // initial `Name` column and one empty row, creating zero documents.
      const id = newCanvasObjectId()
      const { inside } = newTableBlocks(id)
      await create({ type: 'table' }, rect, { id, blocks: inside })
      return
    }
    case 'checklist':
      // FR-CANVAS-182, FR-CANVAS-234: its `checklist` block is created inside
      // the canvas block immediately with its canvas fields; entries attach
      // inside it as they are added.
      await create({ type: 'checklist' }, rect)
      return
    case 'view':
      await create(newCanvasViewBlock(), rect)
      return
    case 'list':
    case 'dict':
      await create({ type: kind }, rect, { text: newCanvasValueText(kind) })
      return
  }
}

/** FR-CANVAS-179: image files pasted onto or dropped on a canvas, at `at`. */
export function pasteCanvasImages(
  sectionId: string,
  files: File[],
  at: Point,
): Promise<void> {
  return insertCanvasImages(sectionId, files, at, canvasBlockCreator(sectionId))
}

/** FR-CANVAS-180: a lone link pasted onto a canvas, at `at`. */
export function pasteCanvasLink(
  sectionId: string,
  href: string,
  at: Point,
): Promise<void> {
  return insertCanvasLink(sectionId, href, at, canvasBlockCreator(sectionId))
}
