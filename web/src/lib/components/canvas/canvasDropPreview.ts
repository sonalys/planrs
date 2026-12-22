import type { DraggedFileKind } from '@/lib/editor/imageFiles'
import {
  type CanvasObject,
  type Point,
  type Rect,
  roundCanvas,
  shiftRectsAvoidingObstacles,
  tileRects,
  toCanvasPoint,
  type Viewport,
} from '@/lib/models/canvas/canvas'
import { CANVAS_BLOCK_DEFAULT_SIZE } from '@/lib/models/canvas/canvasBlock'

export const MAX_CANVAS_DROP_PREVIEW_SLOTS = 24

export interface CanvasFileDropPreview {
  screen: Point
  viewport: Viewport
  kinds: readonly DraggedFileKind[]
}

export interface CanvasDropPreviewSlot {
  kind: DraggedFileKind
  rect: Rect
  overflow: number
}

export function sameCanvasFileDropPreview(
  left: CanvasFileDropPreview | null,
  right: CanvasFileDropPreview | null,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  if (
    Math.abs(left.screen.x - right.screen.x) > 0.5 ||
    Math.abs(left.screen.y - right.screen.y) > 0.5 ||
    Math.abs(left.viewport.x - right.viewport.x) > 0.5 ||
    Math.abs(left.viewport.y - right.viewport.y) > 0.5 ||
    Math.abs(left.viewport.zoom - right.viewport.zoom) > 1e-4 ||
    left.kinds.length !== right.kinds.length
  ) {
    return false
  }
  for (let i = 0; i < left.kinds.length; i += 1) {
    if (left.kinds[i] !== right.kinds[i]) return false
  }
  return true
}

function canvasDropSlotSize(kind: DraggedFileKind): {
  width: number
  height: number
} {
  return kind === 'file'
    ? CANVAS_BLOCK_DEFAULT_SIZE.file
    : CANVAS_BLOCK_DEFAULT_SIZE.image
}

export function buildCanvasDropPreviewSlots(
  preview: CanvasFileDropPreview,
  options: {
    objects: readonly CanvasObject[]
    isMapMode: boolean
  },
): CanvasDropPreviewSlot[] {
  if (preview.kinds.length === 0) return []
  const shownKinds = preview.kinds.slice(0, MAX_CANVAS_DROP_PREVIEW_SLOTS)
  const overflow = Math.max(0, preview.kinds.length - shownKinds.length)
  const sizes = shownKinds.map(canvasDropSlotSize)
  const { viewport } = preview
  const { objects, isMapMode } = options

  if (isMapMode) {
    const obstacles: Rect[] = []
    for (const object of objects) {
      if (object.shape === 'arrow' || object.shape === 'pin') continue
      if (object.width <= 0 || object.height <= 0) continue
      obstacles.push({
        x: object.x * viewport.zoom + viewport.x,
        y: object.y * viewport.zoom + viewport.y,
        width: object.width * viewport.zoom,
        height: object.height * viewport.zoom,
      })
    }
    const placed = shiftRectsAvoidingObstacles(
      tileRects(preview.screen, sizes),
      obstacles,
    )
    return placed.map((rect, index) => ({
      kind: shownKinds[index] ?? 'unknown',
      rect,
      overflow: index === placed.length - 1 ? overflow : 0,
    }))
  }

  const obstacles: Rect[] = []
  for (const object of objects) {
    if (object.shape === 'arrow') continue
    if (object.width <= 0 || object.height <= 0) continue
    obstacles.push({
      x: object.x,
      y: object.y,
      width: object.width,
      height: object.height,
    })
  }
  const atCanvas = toCanvasPoint(viewport, preview.screen)
  const placedCanvas = shiftRectsAvoidingObstacles(
    tileRects(atCanvas, sizes),
    obstacles,
  )
  return placedCanvas.map((rect, index) => ({
    kind: shownKinds[index] ?? 'unknown',
    rect: {
      x: roundCanvas(rect.x * viewport.zoom + viewport.x),
      y: roundCanvas(rect.y * viewport.zoom + viewport.y),
      width: roundCanvas(rect.width * viewport.zoom),
      height: roundCanvas(rect.height * viewport.zoom),
    },
    overflow: index === placedCanvas.length - 1 ? overflow : 0,
  }))
}
