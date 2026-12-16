import type { ArrowRoute } from './canvasGeometry'
import { rectContains } from './canvasGeometry'
import type { CanvasObject, Rect, Viewport } from './canvasTypes'

export const CANVAS_VIRTUAL_OVERSCAN_PX = 240
const CANVAS_VIRTUAL_DEADBAND_PX = 80
const CANVAS_CULL_ZOOM_DRIFT = 0.2

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return (
    a.x <= b.x + b.width &&
    a.x + a.width >= b.x &&
    a.y <= b.y + b.height &&
    a.y + a.height >= b.y
  )
}

export function canvasViewportRect(
  viewport: Viewport,
  size: { width: number; height: number },
  marginPx = 0,
): Rect | null {
  if (size.width <= 0 || size.height <= 0 || viewport.zoom <= 0) return null
  const left = (-viewport.x - marginPx) / viewport.zoom
  const top = (-viewport.y - marginPx) / viewport.zoom
  return {
    x: left,
    y: top,
    width: (size.width + marginPx * 2) / viewport.zoom,
    height: (size.height + marginPx * 2) / viewport.zoom,
  }
}

function arrowRouteBounds(route: ArrowRoute, strokeWidth: number): Rect | null {
  const bounds = route.bounds
  if (!bounds) return null
  const pad = 16 + strokeWidth * 2
  return {
    x: bounds.x - pad,
    y: bounds.y - pad,
    width: bounds.width + pad * 2,
    height: bounds.height + pad * 2,
  }
}

function canvasObjectBounds(
  object: CanvasObject,
  routes: ReadonlyMap<string, ArrowRoute>,
): Rect | null {
  if (object.shape !== 'arrow') return object
  const route = routes.get(object.id)
  if (!route) return null
  return arrowRouteBounds(route, object.stroke_width)
}

export function shouldRefreshCullRect(
  cached: Rect | null,
  visible: Rect | null,
  zoom: number,
  cachedZoom: number,
): boolean {
  if (!visible) return cached !== null
  if (!cached || cachedZoom <= 0) return true
  if (Math.abs(zoom - cachedZoom) / cachedZoom > CANVAS_CULL_ZOOM_DRIFT) {
    return true
  }
  const margin = CANVAS_VIRTUAL_DEADBAND_PX / zoom
  const inner: Rect = {
    x: visible.x - margin,
    y: visible.y - margin,
    width: visible.width + margin * 2,
    height: visible.height + margin * 2,
  }
  return !rectContains(cached, inner)
}

export function visibleCanvasObjects(
  objects: readonly CanvasObject[],
  routes: ReadonlyMap<string, ArrowRoute>,
  cullRect: Rect | null,
  pinned: ReadonlySet<string>,
): CanvasObject[] {
  if (!cullRect) return objects as CanvasObject[]
  const result: CanvasObject[] = []
  for (const object of objects) {
    if (pinned.has(object.id)) {
      result.push(object)
      continue
    }
    const bounds = canvasObjectBounds(object, routes)
    if (bounds && rectsIntersect(bounds, cullRect)) {
      result.push(object)
    }
  }
  return result
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

export function blockIdsInViewport(
  objects: readonly CanvasObject[],
  mediaRect: Rect,
): ReadonlySet<string> {
  let ids: Set<string> | null = null
  for (const object of objects) {
    if (object.shape !== 'block' || !object.block) continue
    if (rectsIntersect(object, mediaRect)) {
      if (!ids) ids = new Set()
      ids.add(object.id)
    }
  }
  return ids ?? EMPTY_STRING_SET
}

export function sameObjectList(
  prev: readonly CanvasObject[],
  next: readonly CanvasObject[],
): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let index = 0; index < prev.length; index += 1) {
    if (prev[index] !== next[index]) return false
  }
  return true
}

export function sameStringSet(
  prev: ReadonlySet<string> | null,
  next: ReadonlySet<string> | null,
): boolean {
  if (prev === next) return true
  if (!prev || !next || prev.size !== next.size) return false
  for (const value of prev) {
    if (!next.has(value)) return false
  }
  return true
}
