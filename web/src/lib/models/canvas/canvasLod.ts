import type { CanvasBlockKind } from './canvasBlock'
import type { Point } from './canvasTypes'

export const CANVAS_LOD_MAX_DETAIL_SELECTION = 4

const CANVAS_LOD_THRESHOLDS = {
  textFontHidePx: 5,
  textFontShowPx: 6,
  textBoxWidthHidePx: 18,
  textBoxWidthShowPx: 22,
  textBoxHeightHidePx: 10,
  textBoxHeightShowPx: 12,
  blockWidthHidePx: 104,
  blockWidthShowPx: 120,
  blockHeightHidePx: 58,
  blockHeightShowPx: 72,
  imageWidthHidePx: 24,
  imageWidthShowPx: 32,
  imageHeightHidePx: 16,
  imageHeightShowPx: 22,
  arrowHeadSpanHidePx: 24,
  arrowHeadSpanShowPx: 30,
  arrowHeadSizeHidePx: 2,
  arrowHeadSizeShowPx: 2.5,
  arrowDashSpanHidePx: 20,
  arrowDashSpanShowPx: 26,
  arrowDashedPeriodHidePx: 3.5,
  arrowDashedPeriodShowPx: 4.2,
  arrowDottedPeriodHidePx: 1.8,
  arrowDottedPeriodShowPx: 2.2,
  arrowElbowSpanHidePx: 24,
  arrowElbowSpanShowPx: 32,
  arrowElbowBendHidePx: 3,
  arrowElbowBendShowPx: 4.5,
} as const

export const CANVAS_LOD_BIT = {
  textHidden: 1 << 0,
  blockSkeleton: 1 << 1,
  arrowHeadHidden: 1 << 2,
  arrowDashHidden: 1 << 3,
  arrowElbowSimplified: 1 << 4,
  arrowBendCollapsed: 1 << 5,
  blockOffscreenSkeleton: 1 << 6,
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

function resolveHysteresis(
  prevSimplified: boolean,
  shouldSimplify: boolean,
  shouldRestore: boolean,
): boolean {
  if (prevSimplified) return !shouldRestore
  return shouldSimplify
}

export function resolveShapeTextHidden(
  prevHidden: boolean,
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
  const hide =
    renderedFontPx < CANVAS_LOD_THRESHOLDS.textFontHidePx ||
    (enclosed &&
      (screenW < CANVAS_LOD_THRESHOLDS.textBoxWidthHidePx ||
        screenH < CANVAS_LOD_THRESHOLDS.textBoxHeightHidePx))
  const show =
    renderedFontPx >= CANVAS_LOD_THRESHOLDS.textFontShowPx &&
    (!enclosed ||
      (screenW >= CANVAS_LOD_THRESHOLDS.textBoxWidthShowPx &&
        screenH >= CANVAS_LOD_THRESHOLDS.textBoxHeightShowPx))
  return resolveHysteresis(prevHidden, hide, show)
}

export function resolveBlockSkeleton(
  prevSkeleton: boolean,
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
  const minHideW = isImage
    ? CANVAS_LOD_THRESHOLDS.imageWidthHidePx
    : CANVAS_LOD_THRESHOLDS.blockWidthHidePx
  const minShowW = isImage
    ? CANVAS_LOD_THRESHOLDS.imageWidthShowPx
    : CANVAS_LOD_THRESHOLDS.blockWidthShowPx
  const minHideH = isImage
    ? CANVAS_LOD_THRESHOLDS.imageHeightHidePx
    : CANVAS_LOD_THRESHOLDS.blockHeightHidePx
  const minShowH = isImage
    ? CANVAS_LOD_THRESHOLDS.imageHeightShowPx
    : CANVAS_LOD_THRESHOLDS.blockHeightShowPx
  const hide = screenW < minHideW || screenH < minHideH
  const show = screenW >= minShowW && screenH >= minShowH
  return resolveHysteresis(prevSkeleton, hide, show)
}

export function resolveArrowHeadHidden(
  prevHidden: boolean,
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
  const hide =
    spanPx < CANVAS_LOD_THRESHOLDS.arrowHeadSpanHidePx ||
    headPx < CANVAS_LOD_THRESHOLDS.arrowHeadSizeHidePx
  const show =
    spanPx >= CANVAS_LOD_THRESHOLDS.arrowHeadSpanShowPx &&
    headPx >= CANVAS_LOD_THRESHOLDS.arrowHeadSizeShowPx
  return resolveHysteresis(prevHidden, hide, show)
}

export function resolveArrowDashHidden(
  prevHidden: boolean,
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
  const hidePeriod = isDashed
    ? CANVAS_LOD_THRESHOLDS.arrowDashedPeriodHidePx
    : CANVAS_LOD_THRESHOLDS.arrowDottedPeriodHidePx
  const showPeriod = isDashed
    ? CANVAS_LOD_THRESHOLDS.arrowDashedPeriodShowPx
    : CANVAS_LOD_THRESHOLDS.arrowDottedPeriodShowPx
  const hide =
    spanPx < CANVAS_LOD_THRESHOLDS.arrowDashSpanHidePx || periodPx < hidePeriod
  const show =
    spanPx >= CANVAS_LOD_THRESHOLDS.arrowDashSpanShowPx &&
    periodPx >= showPeriod
  return resolveHysteresis(prevHidden, hide, show)
}

export function resolveArrowElbowSimplified(
  prevSimplified: boolean,
  spanWorld: number,
  hasWaypoints: boolean,
  zoom: number,
  preserveDetail: boolean,
): boolean {
  if (hasWaypoints || preserveDetail) return false
  if (!Number.isFinite(spanWorld) || !Number.isFinite(zoom) || zoom <= 0) {
    return false
  }
  const spanPx = spanWorld * zoom
  return resolveHysteresis(
    prevSimplified,
    spanPx < CANVAS_LOD_THRESHOLDS.arrowElbowSpanHidePx,
    spanPx >= CANVAS_LOD_THRESHOLDS.arrowElbowSpanShowPx,
  )
}

export function resolveArrowBendCollapsed(
  prevCollapsed: boolean,
  maxBendWorld: number,
  hasWaypoints: boolean,
  zoom: number,
  preserveDetail: boolean,
): boolean {
  if (hasWaypoints || preserveDetail) return false
  if (!Number.isFinite(maxBendWorld) || !Number.isFinite(zoom) || zoom <= 0) {
    return false
  }
  const bendPx = maxBendWorld * zoom
  return resolveHysteresis(
    prevCollapsed,
    bendPx < CANVAS_LOD_THRESHOLDS.arrowElbowBendHidePx,
    bendPx >= CANVAS_LOD_THRESHOLDS.arrowElbowBendShowPx,
  )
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
