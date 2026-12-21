import type { MapObjectId } from '@/lib/models/ids'
import type { MapCoordinates } from './mapTypes'

const MAP_MARKER_MOUNT_OVERSCAN_PX = 240
const MAP_MARKER_UNMOUNT_OVERSCAN_PX = 360
export const MAP_LINK_OVERSCAN_PX = 96
const MAP_PIN_POINT_EPSILON_PX = 0.05
const MAP_CULL_PAN_THRESHOLD_PX = 40
const MAP_CULL_ZOOM_THRESHOLD = 0.15
const MAP_CULL_ANGLE_THRESHOLD = 3
const GLOBE_MARKER_MOUNT_COS = -0.05
const GLOBE_MARKER_UNMOUNT_COS = -0.15

export interface MapViewportSize {
  readonly width: number
  readonly height: number
}

export interface MapScreenPoint {
  readonly x: number
  readonly y: number
}

export interface MapCameraSnapshot {
  readonly center: MapCoordinates
  readonly zoom: number
  readonly bearing: number
  readonly pitch: number
  readonly width: number
  readonly height: number
}

export interface ClippedMapSegment {
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
  readonly t0: number
  readonly t1: number
}

export function isPointInMapViewport(
  point: MapScreenPoint,
  size: MapViewportSize,
  marginPx = 0,
): boolean {
  if (size.width <= 0 || size.height <= 0) return true
  return (
    point.x >= -marginPx &&
    point.x <= size.width + marginPx &&
    point.y >= -marginPx &&
    point.y <= size.height + marginPx
  )
}

export function clipSegmentToMapViewport(
  a: MapScreenPoint,
  b: MapScreenPoint,
  size: MapViewportSize,
  marginPx = MAP_LINK_OVERSCAN_PX,
): ClippedMapSegment | null {
  if (
    !Number.isFinite(a.x) ||
    !Number.isFinite(a.y) ||
    !Number.isFinite(b.x) ||
    !Number.isFinite(b.y)
  ) {
    return null
  }
  if (size.width <= 0 || size.height <= 0) {
    return { x1: a.x, y1: a.y, x2: b.x, y2: b.y, t0: 0, t1: 1 }
  }
  const minX = -marginPx
  const maxX = size.width + marginPx
  const minY = -marginPx
  const maxY = size.height + marginPx
  if (
    (a.x < minX && b.x < minX) ||
    (a.x > maxX && b.x > maxX) ||
    (a.y < minY && b.y < minY) ||
    (a.y > maxY && b.y > maxY)
  ) {
    return null
  }
  if (
    a.x >= minX &&
    a.x <= maxX &&
    a.y >= minY &&
    a.y <= maxY &&
    b.x >= minX &&
    b.x <= maxX &&
    b.y >= minY &&
    b.y <= maxY
  ) {
    return { x1: a.x, y1: a.y, x2: b.x, y2: b.y, t0: 0, t1: 1 }
  }
  const dx = b.x - a.x
  const dy = b.y - a.y
  let t0 = 0
  let t1 = 1
  const clipEdge = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0
    const r = q / p
    if (p < 0) {
      if (r > t1) return false
      if (r > t0) t0 = r
    } else {
      if (r < t0) return false
      if (r < t1) t1 = r
    }
    return true
  }
  if (
    !clipEdge(-dx, a.x - minX) ||
    !clipEdge(dx, maxX - a.x) ||
    !clipEdge(-dy, a.y - minY) ||
    !clipEdge(dy, maxY - a.y) ||
    t0 > t1
  ) {
    return null
  }
  return {
    x1: t0 === 0 ? a.x : a.x + t0 * dx,
    y1: t0 === 0 ? a.y : a.y + t0 * dy,
    x2: t1 === 1 ? b.x : a.x + t1 * dx,
    y2: t1 === 1 ? b.y : a.y + t1 * dy,
    t0,
    t1,
  }
}

export function segmentIntersectsMapViewport(
  a: MapScreenPoint,
  b: MapScreenPoint,
  size: MapViewportSize,
  marginPx = MAP_LINK_OVERSCAN_PX,
): boolean {
  return clipSegmentToMapViewport(a, b, size, marginPx) !== null
}

function isGlobeMarkerOccluded(
  center: MapCoordinates,
  point: MapCoordinates,
  cosThreshold: number,
): boolean {
  const toRad = Math.PI / 180
  const lat1 = center.lat * toRad
  const lat2 = point.lat * toRad
  const dLng = (point.lng - center.lng) * toRad
  const cosAngle =
    Math.sin(lat1) * Math.sin(lat2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.cos(dLng)
  return cosAngle < cosThreshold
}

export function projectVisibleMapPin(
  coords: MapCoordinates,
  project: (lngLat: [number, number]) => MapScreenPoint | null | undefined,
  size: MapViewportSize,
  wasMounted: boolean,
  globeCenter: MapCoordinates | null,
): MapScreenPoint | null {
  if (size.width <= 0 || size.height <= 0) {
    const projected = project([coords.lng, coords.lat])
    if (
      projected &&
      Number.isFinite(projected.x) &&
      Number.isFinite(projected.y)
    ) {
      return projected
    }
    return { x: 0, y: 0 }
  }
  if (globeCenter) {
    const threshold = wasMounted
      ? GLOBE_MARKER_UNMOUNT_COS
      : GLOBE_MARKER_MOUNT_COS
    if (isGlobeMarkerOccluded(globeCenter, coords, threshold)) return null
  }
  const projected = project([coords.lng, coords.lat])
  if (
    !projected ||
    !Number.isFinite(projected.x) ||
    !Number.isFinite(projected.y)
  ) {
    return null
  }
  const margin = wasMounted
    ? MAP_MARKER_UNMOUNT_OVERSCAN_PX
    : MAP_MARKER_MOUNT_OVERSCAN_PX
  return isPointInMapViewport(projected, size, margin) ? projected : null
}

export function isPinVisibleInMapViewport(
  coords: MapCoordinates,
  project: (lngLat: [number, number]) => MapScreenPoint | null | undefined,
  size: MapViewportSize,
  wasMounted: boolean,
  globeCenter: MapCoordinates | null,
): boolean {
  if (size.width <= 0 || size.height <= 0) return true
  return (
    projectVisibleMapPin(coords, project, size, wasMounted, globeCenter) !==
    null
  )
}

export function shouldRefreshMapMarkerCull(
  prev: MapCameraSnapshot | null,
  next: MapCameraSnapshot,
  project: (lngLat: [number, number]) => MapScreenPoint | null | undefined,
): boolean {
  if (!prev) return true
  if (prev.width !== next.width || prev.height !== next.height) return true
  if (Math.abs(next.zoom - prev.zoom) >= MAP_CULL_ZOOM_THRESHOLD) return true
  const bearingDelta = Math.abs(
    ((next.bearing - prev.bearing + 540) % 360) - 180,
  )
  if (bearingDelta >= MAP_CULL_ANGLE_THRESHOLD) return true
  if (Math.abs(next.pitch - prev.pitch) >= MAP_CULL_ANGLE_THRESHOLD) return true
  if (
    prev.center.lat === next.center.lat &&
    prev.center.lng === next.center.lng
  ) {
    return false
  }
  const prevScreen = project([prev.center.lng, prev.center.lat])
  const nextScreen = project([next.center.lng, next.center.lat])
  if (
    !prevScreen ||
    !nextScreen ||
    !Number.isFinite(prevScreen.x) ||
    !Number.isFinite(prevScreen.y) ||
    !Number.isFinite(nextScreen.x) ||
    !Number.isFinite(nextScreen.y)
  ) {
    return true
  }
  return (
    Math.hypot(prevScreen.x - nextScreen.x, prevScreen.y - nextScreen.y) >=
    MAP_CULL_PAN_THRESHOLD_PX
  )
}

export function sameMapPinPoints<K extends string = MapObjectId>(
  prev: ReadonlyMap<K, MapScreenPoint>,
  next: ReadonlyMap<K, MapScreenPoint>,
): boolean {
  if (prev === next) return true
  if (prev.size !== next.size) return false
  for (const [id, point] of next) {
    const existing = prev.get(id)
    if (!existing) return false
    if (
      Math.abs(existing.x - point.x) > MAP_PIN_POINT_EPSILON_PX ||
      Math.abs(existing.y - point.y) > MAP_PIN_POINT_EPSILON_PX
    ) {
      return false
    }
  }
  return true
}
