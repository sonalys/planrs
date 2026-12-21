import type { CanvasBlockKind } from './canvasBlock'
import type { Point } from './canvasTypes'

export const CANVAS_LOD_MAX_DETAIL_SELECTION = 4

const CANVAS_LOD_THRESHOLDS = {
  textFontPx: 3.5,
  textBoxWidthPx: 12,
  textBoxHeightPx: 8,
  blockWidthPx: 72,
  blockHeightPx: 42,
  imageWidthPx: 16,
  imageHeightPx: 12,
  arrowHeadSpanPx: 16,
  arrowHeadSizePx: 1.5,
  arrowDashSpanPx: 14,
  arrowDashedPeriodPx: 2.8,
  arrowDottedPeriodPx: 1.4,
  arrowElbowSpanPx: 16,
  arrowElbowBendPx: 2,
} as const

export const CANVAS_LOD_BIT = {
  blockSkeleton: 1 << 0,
  blockOffscreenSkeleton: 1 << 1,
} as const

export type CanvasLodCache = Map<string, number>

export function readCanvasLodBit(
  cache: CanvasLodCache | undefined,
  id: string,
  bit: number,
): boolean {
  if (!cache) return false
  return ((cache.get(id) ?? 0) & bit) !== 0
}

export function writeCanvasLodBit(
  cache: CanvasLodCache | undefined,
  id: string,
  bit: number,
  active: boolean,
): void {
  if (!cache) return
  const prev = cache.get(id) ?? 0
  const next = active ? prev | bit : prev & ~bit
  if (next === prev) return
  if (next === 0) cache.delete(id)
  else cache.set(id, next)
}

export function pruneCanvasLodCache(
  cache: CanvasLodCache,
  liveIds: ReadonlySet<string>,
): void {
  for (const id of cache.keys()) {
    if (!liveIds.has(id)) cache.delete(id)
  }
}

export function resolveShapeTextHidden(
  fontPx: number,
  width: number,
  height: number,
  zoom: number,
  enclosed: boolean,
  preserveDetail: boolean,
): boolean {
  if (preserveDetail) return false
  if (
    !Number.isFinite(fontPx) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(zoom) ||
    zoom <= 0
  ) {
    return false
  }
  const renderedFontPx = fontPx * zoom
  const screenW = width * zoom
  const screenH = height * zoom
  return (
    renderedFontPx < CANVAS_LOD_THRESHOLDS.textFontPx ||
    (enclosed &&
      (screenW < CANVAS_LOD_THRESHOLDS.textBoxWidthPx ||
        screenH < CANVAS_LOD_THRESHOLDS.textBoxHeightPx))
  )
}

export function resolveBlockSkeleton(
  blockType: CanvasBlockKind,
  width: number,
  height: number,
  zoom: number,
  preserveDetail: boolean,
): boolean {
  if (preserveDetail) return false
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(zoom) ||
    zoom <= 0
  ) {
    return false
  }
  const screenW = width * zoom
  const screenH = height * zoom
  const isImage = blockType === 'image'
  const minW = isImage
    ? CANVAS_LOD_THRESHOLDS.imageWidthPx
    : CANVAS_LOD_THRESHOLDS.blockWidthPx
  const minH = isImage
    ? CANVAS_LOD_THRESHOLDS.imageHeightPx
    : CANVAS_LOD_THRESHOLDS.blockHeightPx
  return screenW < minW || screenH < minH
}

export function resolveArrowHeadHidden(
  spanWorld: number,
  strokeWidth: number,
  zoom: number,
  preserveDetail: boolean,
): boolean {
  if (preserveDetail) return false
  if (
    !Number.isFinite(spanWorld) ||
    !Number.isFinite(strokeWidth) ||
    !Number.isFinite(zoom) ||
    zoom <= 0
  ) {
    return false
  }
  const spanPx = spanWorld * zoom
  const headPx = (8 + strokeWidth * 2) * zoom
  return (
    spanPx < CANVAS_LOD_THRESHOLDS.arrowHeadSpanPx ||
    headPx < CANVAS_LOD_THRESHOLDS.arrowHeadSizePx
  )
}

export function resolveArrowDashHidden(
  strokeStyle: 'none' | 'solid' | 'dashed' | 'dotted',
  spanWorld: number,
  strokeWidth: number,
  zoom: number,
  preserveDetail: boolean,
): boolean {
  if (strokeStyle !== 'dashed' && strokeStyle !== 'dotted') return false
  if (preserveDetail) return false
  if (
    !Number.isFinite(spanWorld) ||
    !Number.isFinite(strokeWidth) ||
    !Number.isFinite(zoom) ||
    zoom <= 0
  ) {
    return false
  }
  const spanPx = spanWorld * zoom
  const isDashed = strokeStyle === 'dashed'
  const periodPx = (isDashed ? 6 : 2.5) * strokeWidth * zoom
  const minPeriod = isDashed
    ? CANVAS_LOD_THRESHOLDS.arrowDashedPeriodPx
    : CANVAS_LOD_THRESHOLDS.arrowDottedPeriodPx
  return (
    spanPx < CANVAS_LOD_THRESHOLDS.arrowDashSpanPx || periodPx < minPeriod
  )
}

export function resolveArrowElbowSimplified(
  spanWorld: number,
  hasWaypoints: boolean,
  zoom: number,
  preserveDetail: boolean,
): boolean {
  if (hasWaypoints || preserveDetail) return false
  if (!Number.isFinite(spanWorld) || !Number.isFinite(zoom) || zoom <= 0) {
    return false
  }
  return spanWorld * zoom < CANVAS_LOD_THRESHOLDS.arrowElbowSpanPx
}

export function resolveArrowBendCollapsed(
  maxBendWorld: number,
  hasWaypoints: boolean,
  zoom: number,
  preserveDetail: boolean,
): boolean {
  if (hasWaypoints || preserveDetail) return false
  if (!Number.isFinite(maxBendWorld) || !Number.isFinite(zoom) || zoom <= 0) {
    return false
  }
  return maxBendWorld * zoom < CANVAS_LOD_THRESHOLDS.arrowElbowBendPx
}

export function arrowPathMaxDeviation(path: readonly Point[]): number {
  const count = path.length
  if (count <= 2) return 0
  const first = path[0] as Point
  const last = path[count - 1] as Point
  const dx = last.x - first.x
  const dy = last.y - first.y
  const chord = Math.hypot(dx, dy)
  let maxDist = 0
  if (chord <= 1e-6) {
    for (let index = 1; index < count - 1; index += 1) {
      const point = path[index] as Point
      const dist = Math.hypot(point.x - first.x, point.y - first.y)
      if (dist > maxDist) maxDist = dist
    }
    return maxDist
  }
  const invChord = 1 / chord
  for (let index = 1; index < count - 1; index += 1) {
    const point = path[index] as Point
    const dist =
      Math.abs((point.x - first.x) * dy - (point.y - first.y) * dx) * invChord
    if (dist > maxDist) maxDist = dist
  }
  return maxDist
}
