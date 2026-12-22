import type { Point, Rect } from '@/lib/models/canvas/canvas'
import {
  type CanvasBlockKind,
  type CreateCanvasBlock,
  canvasBlockRect,
} from '@/lib/models/canvas/canvasBlock'
import { newCanvasObjectId } from '@/lib/models/ids'
import { newTableBlocks } from '@/lib/models/page/tableView'
import type { ImageBlockConfig } from '@/lib/models/types'
import { createCanvasBlockObject } from './canvas.svelte'
import {
  insertCanvasDroppedFiles,
  insertCanvasImageBlocks,
  insertCanvasImages,
  insertCanvasLink,
  pickCanvasFiles,
  pickCanvasImages,
} from './canvasMediaObjects'
import {
  newCanvasValueText,
  newCanvasViewBlock,
} from './canvasViewObjects.svelte'

export type MapRectConverter = (rect: Rect) => {
  x: number
  y: number
  width: number
  height: number
  ref_zoom: number
}

export function canvasBlockCreator(
  sectionId: string,
  toStoredRect?: MapRectConverter,
): CreateCanvasBlock {
  return (value, rect, init) => {
    if (toStoredRect && init?.ref_zoom === undefined) {
      const stored = toStoredRect(rect)
      return createCanvasBlockObject(
        sectionId,
        value,
        {
          x: stored.x,
          y: stored.y,
          width: stored.width,
          height: stored.height,
        },
        { ...init, ref_zoom: stored.ref_zoom },
      )
    }
    return createCanvasBlockObject(sectionId, value, rect, init)
  }
}

export async function insertCanvasBlock(
  sectionId: string,
  kind: CanvasBlockKind,
  at: Point,
  toStoredRect?: MapRectConverter,
): Promise<void> {
  const create = canvasBlockCreator(sectionId, toStoredRect)
  const rect = canvasBlockRect(kind, at)
  switch (kind) {
    case 'image':
      if (toStoredRect) {
        pickCanvasImages(sectionId, at, create, toStoredRect)
      } else {
        pickCanvasImages(sectionId, at, create)
      }
      return
    case 'file':
      if (toStoredRect) {
        pickCanvasFiles(sectionId, at, create, toStoredRect)
      } else {
        pickCanvasFiles(sectionId, at, create)
      }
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
  toStoredRect?: MapRectConverter,
): Promise<void> {
  const create = canvasBlockCreator(sectionId, toStoredRect)
  return toStoredRect
    ? insertCanvasImages(sectionId, files, at, create, toStoredRect)
    : insertCanvasImages(sectionId, files, at, create)
}

export function dropCanvasFiles(
  sectionId: string,
  files: File[],
  at: Point,
  toStoredRect?: MapRectConverter,
): Promise<void> {
  const create = canvasBlockCreator(sectionId, toStoredRect)
  return toStoredRect
    ? insertCanvasDroppedFiles(sectionId, files, at, create, toStoredRect)
    : insertCanvasDroppedFiles(sectionId, files, at, create)
}

export function pasteCanvasImageBlocks(
  sectionId: string,
  images: readonly ImageBlockConfig[],
  at: Point,
  toStoredRect?: MapRectConverter,
): Promise<void> {
  const create = canvasBlockCreator(sectionId, toStoredRect)
  return toStoredRect
    ? insertCanvasImageBlocks(sectionId, images, at, create, toStoredRect)
    : insertCanvasImageBlocks(sectionId, images, at, create)
}

export function pasteCanvasLink(
  sectionId: string,
  href: string,
  at: Point,
  toStoredRect?: MapRectConverter,
): Promise<void> {
  return insertCanvasLink(
    sectionId,
    href,
    at,
    canvasBlockCreator(sectionId, toStoredRect),
  )
}
