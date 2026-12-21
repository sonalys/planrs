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
  pickCanvasFiles,
  pickCanvasImages,
} from './canvasMediaObjects'
import {
  newCanvasValueText,
  newCanvasViewBlock,
} from './canvasViewObjects.svelte'

export function canvasBlockCreator(sectionId: string): CreateCanvasBlock {
  return (value, rect, init) =>
    createCanvasBlockObject(sectionId, value, rect, init)
}

export async function insertCanvasBlock(
  sectionId: string,
  kind: CanvasBlockKind,
  at: Point,
): Promise<void> {
  const create = canvasBlockCreator(sectionId)
  const rect = canvasBlockRect(kind, at)
  switch (kind) {
    case 'image':
      pickCanvasImages(sectionId, at, create)
      return
    case 'file':
      pickCanvasFiles(sectionId, at, create)
      return
    case 'link':
      await insertCanvasLink(sectionId, null, at, create)
      return
    case 'table': {
      const id = newCanvasObjectId()
      const { inside } = newTableBlocks(id)
      await create({ type: 'table' }, rect, { id, blocks: inside })
      return
    }
    case 'checklist':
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

export function pasteCanvasImages(
  sectionId: string,
  files: File[],
  at: Point,
): Promise<void> {
  return insertCanvasImages(sectionId, files, at, canvasBlockCreator(sectionId))
}

export function pasteCanvasLink(
  sectionId: string,
  href: string,
  at: Point,
): Promise<void> {
  return insertCanvasLink(sectionId, href, at, canvasBlockCreator(sectionId))
}
