import type { Point } from '@/lib/models/canvas'
import {
  type CanvasBlockKind,
  type CreateCanvasBlock,
  canvasBlockRect,
} from '@/lib/models/canvasBlock'
import { newDocumentId } from '@/lib/models/ids'
import { createCanvasBlockObject } from './canvas.svelte'
import {
  insertCanvasImages,
  insertCanvasLink,
  pickCanvasImages,
} from './canvasMediaObjects.svelte'
import {
  newCanvasChecklistBlock,
  newCanvasTableBlock,
} from './canvasSections.svelte'
import {
  newCanvasValueText,
  newCanvasViewBlock,
} from './canvasViewObjects.svelte'
import { workspace } from './connection.svelte'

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
    case 'table':
      await create(newCanvasTableBlock(), rect)
      return
    case 'checklist': {
      // The object's id is chosen first, so its list is made as its part
      // (FR-CANVAS-186).
      const id = newDocumentId()
      const value = await newCanvasChecklistBlock(id)
      if (!value) return
      const created = await create(value, rect, { id })
      // FR-CANVAS-182: no object, so its list goes to the trash.
      if (created === null && value.type === 'checklist') {
        await workspace
          .deleteDocument(value.checklist.$ref)
          .catch(() => undefined)
      }
      return
    }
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
