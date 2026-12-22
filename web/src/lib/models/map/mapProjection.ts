import {
  CANVAS_DEFAULTS,
  type CanvasChange,
  type CanvasInk,
  type CanvasObject,
  type CanvasObjectInit,
  type Point,
  type Rect,
  type Viewport,
  clampCanvasScale,
  roundCanvas,
} from '@/lib/models/canvas/canvas'
import type { CanvasObjectId } from '@/lib/models/ids'
import { isGlobePointOccluded, type MapProjection } from './mapDisplay'
import {
  clampLat,
  isValidLat,
  isValidLng,
  roundCoordinate,
  wrapLng,
  type MapViewportFit,
} from './mapGeometry'
import {
  DEFAULT_MAP_ZOOM,
  EMPTY_MAP_VIEW,
  FIT_MAX_MAP_ZOOM,
  isCanvasInk,
  MAX_MAP_ZOOM,
  MIN_MAP_ZOOM,
  type MapCoordinates,
  type MapLinkObject,
  type MapPinObject,
} from './mapTypes'

const MAP_MERCATOR_WORLD_BASE = 512
const MAX_MERCATOR_LAT = 85.05112877980659
export const MAP_PIN_FULL_SIZE = {
  width: 38,
  height: 47,
  tipX: 19,
  tipY: 42,
} as const
export const MAP_PIN_DOT_SIZE = {
  width: 16,
  height: 16,
  tipX: 8,
  tipY: 8,
} as const

export interface MercatorPoint {
  mx: number
  my: number
}

export interface MapCameraState {
  center: MapCoordinates
  zoom: number
  bearing: number
  pitch: number
  projection: MapProjection
  width: number
  height: number
}

export interface MapFrameAnchor {
  refZoom: number
  originMx: number
  originMy: number
}

export interface MapProjectionFrame extends MapCameraState, MapFrameAnchor {
  is3dOrGlobe: boolean
  viewport: Viewport
}

export type MapProjectLngLat = (coords: MapCoordinates) => Point | null
export type MapUnprojectScreen = (screen: Point) => MapCoordinates | null

export function roundMapMercator(value: number): number {
  const rounded = Math.round(value * 1e9) / 1e9
  return rounded === 0 ? 0 : rounded
}

function clampMercatorLat(lat: number): number {
  return Math.min(MAX_MERCATOR_LAT, Math.max(-MAX_MERCATOR_LAT, lat))
}

export function mapWorldSize(zoom: number): number {
  return MAP_MERCATOR_WORLD_BASE * 2 ** zoom
}

export function lngLatToMercator(coords: MapCoordinates): MercatorPoint {
  const lng = wrapLng(coords.lng)
  const lat = clampMercatorLat(coords.lat)
  const rad = (lat * Math.PI) / 180
  const sin = Math.sin(rad)
  const mx = (lng + 180) / 360
  const my = 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)
  return {
    mx: Number.isFinite(mx) ? mx : 0.5,
    my: Number.isFinite(my) ? Math.min(1, Math.max(0, my)) : 0.5,
  }
}

export function mercatorToLngLat(mx: number, my: number): MapCoordinates {
  const wrappedMx = ((mx % 1) + 1) % 1
  const clampedMy = Math.min(1, Math.max(0, my))
  const lng = wrapLng(wrappedMx * 360 - 180)
  const n = Math.PI * (1 - 2 * clampedMy)
  const lat = clampLat((Math.atan(Math.sinh(n)) * 180) / Math.PI)
  return {
    lat: roundCoordinate(lat),
    lng: roundCoordinate(lng),
  }
}

export function wrapMercatorDeltaX(deltaMx: number): number {
  let d = deltaMx
  while (d > 0.5) d -= 1
  while (d < -0.5) d += 1
  return d
}

export function isMapCamera3dOrGlobe(
  camera: Pick<MapCameraState, 'bearing' | 'pitch' | 'projection'>,
): boolean {
  return (
    camera.projection === 'globe' ||
    Math.abs(camera.pitch) > 0.05 ||
    Math.abs(camera.bearing) > 0.05
  )
}

export function createMapFrameAnchor(
  center: MapCoordinates,
  zoom: number,
): MapFrameAnchor {
  const { mx, my } = lngLatToMercator(center)
  return {
    refZoom: Math.round(Math.min(MAX_MAP_ZOOM, Math.max(MIN_MAP_ZOOM, zoom))),
    originMx: mx,
    originMy: my,
  }
}

export function shouldReanchorMapFrame(
  anchor: MapFrameAnchor,
  camera: Pick<MapCameraState, 'center' | 'zoom'>,
): boolean {
  if (Math.abs(camera.zoom - anchor.refZoom) > 3) return true
  const center = lngLatToMercator(camera.center)
  const scale = mapWorldSize(anchor.refZoom)
  const dx = Math.abs(wrapMercatorDeltaX(center.mx - anchor.originMx) * scale)
  const dy = Math.abs((center.my - anchor.originMy) * scale)
  return dx > 200_000 || dy > 200_000
}

export function buildMapProjectionFrame(
  camera: MapCameraState,
  anchor: MapFrameAnchor,
): MapProjectionFrame {
  const is3dOrGlobe = isMapCamera3dOrGlobe(camera)
  if (is3dOrGlobe) {
    return {
      ...camera,
      ...anchor,
      is3dOrGlobe: true,
      viewport: { x: 0, y: 0, zoom: 1 },
    }
  }
  const zoomRatio = 2 ** (camera.zoom - anchor.refZoom)
  const centerMerc = lngLatToMercator(camera.center)
  const worldScaleAtCurrent = mapWorldSize(camera.zoom)
  const dxScreen =
    wrapMercatorDeltaX(centerMerc.mx - anchor.originMx) * worldScaleAtCurrent
  const dyScreen = (centerMerc.my - anchor.originMy) * worldScaleAtCurrent
  return {
    ...camera,
    ...anchor,
    is3dOrGlobe: false,
    viewport: {
      x: camera.width / 2 - dxScreen,
      y: camera.height / 2 - dyScreen,
      zoom: zoomRatio,
    },
  }
}

export function mercatorToFramePoint(
  mx: number,
  my: number,
  frame: MapProjectionFrame,
  projectLngLat?: MapProjectLngLat,
): Point | null {
  if (frame.is3dOrGlobe && projectLngLat) {
    const coords = mercatorToLngLat(mx, my)
    if (
      frame.projection === 'globe' &&
      isGlobePointOccluded(frame.center, coords)
    ) {
      return null
    }
    return projectLngLat(coords)
  }
  const worldScale = mapWorldSize(frame.refZoom)
  return {
    x: wrapMercatorDeltaX(mx - frame.originMx) * worldScale,
    y: (my - frame.originMy) * worldScale,
  }
}

export function framePointToMercator(
  point: Point,
  frame: MapProjectionFrame,
  unprojectScreen?: MapUnprojectScreen,
): MercatorPoint {
  if (frame.is3dOrGlobe && unprojectScreen) {
    const coords = unprojectScreen(point)
    if (coords) {
      const m = lngLatToMercator(coords)
      return { mx: roundMapMercator(m.mx), my: roundMapMercator(m.my) }
    }
  }
  const worldScale = mapWorldSize(frame.refZoom)
  const rawMx = frame.originMx + point.x / worldScale
  const mx = ((rawMx % 1) + 1) % 1
  const my = Math.min(1, Math.max(0, frame.originMy + point.y / worldScale))
  return { mx: roundMapMercator(mx), my: roundMapMercator(my) }
}

export function framePointToLngLat(
  point: Point,
  frame: MapProjectionFrame,
  unprojectScreen?: MapUnprojectScreen,
): MapCoordinates {
  if (frame.is3dOrGlobe && unprojectScreen) {
    const coords = unprojectScreen(point)
    if (coords) {
      return {
        lat: roundCoordinate(clampLat(coords.lat)),
        lng: roundCoordinate(wrapLng(coords.lng)),
      }
    }
  }
  const m = framePointToMercator(point, frame)
  return mercatorToLngLat(m.mx, m.my)
}

export function mapPinRectAtTip(
  tip: Point,
  vpZoom: number,
  lodMode: 'full' | 'dot' = 'full',
): Rect {
  const safeZoom = Math.max(1e-6, vpZoom)
  const dims = lodMode === 'dot' ? MAP_PIN_DOT_SIZE : MAP_PIN_FULL_SIZE
  return {
    x: tip.x - dims.tipX / safeZoom,
    y: tip.y - dims.tipY / safeZoom,
    width: dims.width / safeZoom,
    height: dims.height / safeZoom,
  }
}

export function mapPinTipFromRect(
  rect: Pick<Rect, 'x' | 'y'>,
  vpZoom: number,
  lodMode: 'full' | 'dot' = 'full',
): Point {
  const safeZoom = Math.max(1e-6, vpZoom)
  const dims = lodMode === 'dot' ? MAP_PIN_DOT_SIZE : MAP_PIN_FULL_SIZE
  return {
    x: rect.x + dims.tipX / safeZoom,
    y: rect.y + dims.tipY / safeZoom,
  }
}

export function storedShapeScaleRatio(
  objectRefZoom: number | undefined,
  frame: MapProjectionFrame,
): number {
  const objZoom = objectRefZoom ?? DEFAULT_MAP_ZOOM
  const targetZoom = frame.is3dOrGlobe ? frame.zoom : frame.refZoom
  return 2 ** (targetZoom - objZoom)
}

export function projectMapObjectToFrame(
  object: CanvasObject,
  frame: MapProjectionFrame,
  options: {
    projectLngLat?: MapProjectLngLat
    pinMode?: 'full' | 'dot'
    pinLabel?: string
  } = {},
): CanvasObject | null {
  if (object.shape === 'pin') {
    const coords = object.pin?.coordinates ?? null
    if (!coords) return null
    const pinMode = options.pinMode ?? object.pin?.lodMode ?? 'full'
    let tip: Point | null
    if (frame.is3dOrGlobe && options.projectLngLat) {
      if (
        frame.projection === 'globe' &&
        isGlobePointOccluded(frame.center, coords)
      ) {
        return null
      }
      tip = options.projectLngLat(coords)
    } else {
      const m = lngLatToMercator(coords)
      tip = mercatorToFramePoint(m.mx, m.my, frame)
    }
    if (!tip || !Number.isFinite(tip.x) || !Number.isFinite(tip.y)) return null
    const rect = mapPinRectAtTip(tip, frame.viewport.zoom, pinMode)
    return {
      ...object,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      visualScale: 1 / Math.max(1e-6, frame.viewport.zoom),
      pin: object.pin
        ? {
            ...object.pin,
            lodMode: pinMode,
            ...(options.pinLabel !== undefined
              ? { label: options.pinLabel }
              : {}),
          }
        : undefined,
    }
  }

  if (object.shape === 'arrow') {
    if (object.points.length === 0) return object
    const projectedPoints: Point[] = []
    for (const pt of object.points) {
      const mapped = mercatorToFramePoint(
        pt.x,
        pt.y,
        frame,
        options.projectLngLat,
      )
      if (!mapped) return null
      projectedPoints.push(mapped)
    }
    return {
      ...object,
      points: projectedPoints,
      visualScale: 1 / Math.max(1e-6, frame.viewport.zoom),
    }
  }

  const objZoom = object.ref_zoom ?? DEFAULT_MAP_ZOOM
  const scaleRatio = storedShapeScaleRatio(objZoom, frame)
  const width = object.width * scaleRatio
  const height = object.height * scaleRatio

  if (frame.is3dOrGlobe && options.projectLngLat) {
    const objWorldSize = mapWorldSize(objZoom)
    const centerMx = object.x + object.width / (2 * objWorldSize)
    const centerMy = object.y + object.height / (2 * objWorldSize)
    const centerCoords = mercatorToLngLat(centerMx, centerMy)
    if (
      frame.projection === 'globe' &&
      isGlobePointOccluded(frame.center, centerCoords)
    ) {
      return null
    }
    const screenCenter = options.projectLngLat(centerCoords)
    if (
      !screenCenter ||
      !Number.isFinite(screenCenter.x) ||
      !Number.isFinite(screenCenter.y)
    ) {
      return null
    }
    let localScale = scaleRatio
    const eps = 1e-4 / Math.max(1, 2 ** (frame.zoom - 10))
    const rightCoords = mercatorToLngLat(centerMx + eps, centerMy)
    const rightScreen = options.projectLngLat(rightCoords)
    if (
      rightScreen &&
      Number.isFinite(rightScreen.x) &&
      Number.isFinite(rightScreen.y)
    ) {
      const projectedPx = Math.hypot(
        rightScreen.x - screenCenter.x,
        rightScreen.y - screenCenter.y,
      )
      const flatPx = eps * mapWorldSize(frame.zoom)
      if (flatPx > 1e-6 && projectedPx > 1e-4) {
        const perspectiveRatio = Math.min(3, Math.max(0.15, projectedPx / flatPx))
        localScale = scaleRatio * perspectiveRatio
      }
    }
    const localW = object.width * localScale
    const localH = object.height * localScale
    return {
      ...object,
      x: screenCenter.x - localW / 2,
      y: screenCenter.y - localH / 2,
      width: localW,
      height: localH,
      scale: object.shape === 'block' ? object.scale * localScale : 1,
      visualScale: localScale,
    }
  }

  const origin = mercatorToFramePoint(object.x, object.y, frame)
  if (!origin) return null
  return {
    ...object,
    x: origin.x,
    y: origin.y,
    width,
    height,
    scale: object.shape === 'block' ? object.scale * scaleRatio : 1,
    visualScale: scaleRatio,
  }
}

export function frameInitToStoredMapInit(
  init: CanvasObjectInit,
  frame: MapProjectionFrame,
  unprojectScreen?: MapUnprojectScreen,
): CanvasObjectInit {
  if (init.shape === 'arrow') {
    return {
      ...init,
      ...(init.points
        ? {
            points: init.points.map((pt) => {
              const m = framePointToMercator(pt, frame, unprojectScreen)
              return { x: m.mx, y: m.my }
            }),
          }
        : {}),
    }
  }
  const refZoom = Math.round(frame.zoom * 100) / 100
  const currentRatio = 2 ** (frame.zoom - (frame.is3dOrGlobe ? frame.zoom : frame.refZoom))
  const frameX = init.x ?? 0
  const frameY = init.y ?? 0
  const frameW = init.width ?? 140
  const frameH = init.height ?? 80
  const storedW = roundCanvas(frameW * currentRatio)
  const storedH = roundCanvas(frameH * currentRatio)
  let topLeftMerc: MercatorPoint
  if (frame.is3dOrGlobe && unprojectScreen) {
    const center = framePointToMercator(
      { x: frameX + frameW / 2, y: frameY + frameH / 2 },
      frame,
      unprojectScreen,
    )
    const objWorld = mapWorldSize(refZoom)
    topLeftMerc = {
      mx: roundMapMercator(((center.mx - storedW / (2 * objWorld)) % 1 + 1) % 1),
      my: roundMapMercator(
        Math.min(1, Math.max(0, center.my - storedH / (2 * objWorld))),
      ),
    }
  } else {
    topLeftMerc = framePointToMercator({ x: frameX, y: frameY }, frame)
  }
  return {
    ...init,
    x: topLeftMerc.mx,
    y: topLeftMerc.my,
    width: storedW,
    height: storedH,
    ref_zoom: refZoom,
  }
}

export function frameChangesToStoredMapChanges(
  changes: readonly CanvasChange[],
  rawById: ReadonlyMap<string, CanvasObject>,
  frame: MapProjectionFrame,
  options: {
    unprojectScreen?: MapUnprojectScreen
    pinModes?: ReadonlyMap<string, 'full' | 'dot'>
  } = {},
): CanvasChange[] {
  const out: CanvasChange[] = []
  for (const change of changes) {
    const raw = rawById.get(change.id)
    if (!raw) {
      out.push(change)
      continue
    }
    if (raw.shape === 'pin') {
      const nextValues: CanvasChange['values'] = { ...change.values }
      if (
        change.values.coordinates === undefined &&
        (change.values.x !== undefined || change.values.y !== undefined)
      ) {
        const pinMode =
          options.pinModes?.get(raw.id) ?? raw.pin?.lodMode ?? 'full'
        const currentProjected = projectMapObjectToFrame(raw, frame, {
          pinMode,
        })
        const nextX = change.values.x ?? currentProjected?.x ?? 0
        const nextY = change.values.y ?? currentProjected?.y ?? 0
        const tip = mapPinTipFromRect(
          { x: nextX, y: nextY },
          frame.viewport.zoom,
          pinMode,
        )
        nextValues.coordinates = framePointToLngLat(
          tip,
          frame,
          options.unprojectScreen,
        )
      }
      delete nextValues.x
      delete nextValues.y
      delete nextValues.width
      delete nextValues.height
      delete nextValues.scale
      out.push({ id: change.id, values: nextValues })
      continue
    }
    if (raw.shape === 'arrow') {
      const nextValues: CanvasChange['values'] = { ...change.values }
      if (change.values.points) {
        nextValues.points = change.values.points.map((pt) => {
          const m = framePointToMercator(pt, frame, options.unprojectScreen)
          return { x: m.mx, y: m.my }
        })
      }
      out.push({ id: change.id, values: nextValues })
      continue
    }
    const objZoom = raw.ref_zoom ?? DEFAULT_MAP_ZOOM
    const scaleRatio = storedShapeScaleRatio(objZoom, frame)
    const nextValues: CanvasChange['values'] = { ...change.values }
    const hasPos =
      change.values.x !== undefined || change.values.y !== undefined
    const hasSize =
      change.values.width !== undefined || change.values.height !== undefined
    if (hasSize) {
      if (change.values.width !== undefined) {
        nextValues.width = roundCanvas(change.values.width / scaleRatio)
      }
      if (change.values.height !== undefined) {
        nextValues.height = roundCanvas(change.values.height / scaleRatio)
      }
    }
    if (change.values.scale !== undefined) {
      nextValues.scale = clampCanvasScale(change.values.scale / scaleRatio)
    }
    if (hasPos) {
      if (frame.is3dOrGlobe && options.unprojectScreen) {
        const nextW =
          (nextValues.width ?? raw.width) * scaleRatio
        const nextH =
          (nextValues.height ?? raw.height) * scaleRatio
        const currentProjected = projectMapObjectToFrame(raw, frame)
        const nextX = change.values.x ?? currentProjected?.x ?? 0
        const nextY = change.values.y ?? currentProjected?.y ?? 0
        const center = framePointToMercator(
          { x: nextX + nextW / 2, y: nextY + nextH / 2 },
          frame,
          options.unprojectScreen,
        )
        const objWorld = mapWorldSize(objZoom)
        const storedW = nextValues.width ?? raw.width
        const storedH = nextValues.height ?? raw.height
        nextValues.x = roundMapMercator(
          ((center.mx - storedW / (2 * objWorld)) % 1 + 1) % 1,
        )
        nextValues.y = roundMapMercator(
          Math.min(1, Math.max(0, center.my - storedH / (2 * objWorld))),
        )
      } else {
        const currentOrigin = mercatorToFramePoint(raw.x, raw.y, frame) ?? {
          x: 0,
          y: 0,
        }
        const m = framePointToMercator(
          {
            x: change.values.x ?? currentOrigin.x,
            y: change.values.y ?? currentOrigin.y,
          },
          frame,
        )
        if (change.values.x !== undefined) nextValues.x = m.mx
        if (change.values.y !== undefined) nextValues.y = m.my
      }
    }
    out.push({ id: change.id, values: nextValues })
  }
  return out
}

export function mapBoundsForCanvasObjects(
  objects: readonly CanvasObject[],
): MapViewportFit {
  const points: MapCoordinates[] = []
  let singleShapeZoom: number | null = null
  let objectCount = 0

  for (const object of objects) {
    if (object.shape === 'pin') {
      const coords = object.pin?.coordinates
      if (coords && isValidLat(coords.lat) && isValidLng(coords.lng)) {
        points.push(coords)
        objectCount += 1
      }
      continue
    }
    if (object.shape === 'arrow') {
      for (const pt of object.points) {
        const coords = mercatorToLngLat(pt.x, pt.y)
        if (isValidLat(coords.lat) && isValidLng(coords.lng)) {
          points.push(coords)
        }
      }
      continue
    }
    const objZoom = object.ref_zoom ?? DEFAULT_MAP_ZOOM
    const world = mapWorldSize(objZoom)
    const spanX = object.width / world
    const spanY = object.height / world
    const tl = mercatorToLngLat(object.x, object.y)
    const br = mercatorToLngLat(object.x + spanX, object.y + spanY)
    points.push(tl, br)
    objectCount += 1
    if (objectCount === 1) singleShapeZoom = objZoom
    else singleShapeZoom = null
  }

  if (points.length === 0) {
    return {
      kind: 'empty',
      center: [EMPTY_MAP_VIEW.lng, EMPTY_MAP_VIEW.lat],
      zoom: EMPTY_MAP_VIEW.zoom,
    }
  }

  let minLat = Infinity
  let maxLat = -Infinity
  let minLng = Infinity
  let maxLng = -Infinity
  for (const point of points) {
    if (point.lat < minLat) minLat = point.lat
    if (point.lat > maxLat) maxLat = point.lat
    if (point.lng < minLng) minLng = point.lng
    if (point.lng > maxLng) maxLng = point.lng
  }

  if (
    points.length === 1 ||
    (Math.abs(maxLat - minLat) < 1e-6 && Math.abs(maxLng - minLng) < 1e-6)
  ) {
    const first = points[0] as MapCoordinates
    return {
      kind: 'single',
      center: [first.lng, first.lat],
      zoom: singleShapeZoom ?? DEFAULT_MAP_ZOOM,
    }
  }

  let west = minLng
  let east = maxLng
  const normalSpan = maxLng - minLng
  if (normalSpan > 180) {
    const sortedLngs = points.map((point) => point.lng).sort((a, b) => a - b)
    let largestGap = -1
    let gapStart = 0
    for (let index = 0; index < sortedLngs.length - 1; index += 1) {
      const gap = (sortedLngs[index + 1] ?? 0) - (sortedLngs[index] ?? 0)
      if (gap > largestGap) {
        largestGap = gap
        gapStart = index
      }
    }
    const wrappedSpan = 360 - largestGap
    if (wrappedSpan < normalSpan && wrappedSpan > 1e-6) {
      west = sortedLngs[gapStart + 1] ?? minLng
      east = (sortedLngs[gapStart] ?? maxLng) + 360
    }
  }

  return {
    kind: 'bounds',
    bounds: [
      [west, minLat],
      [east, maxLat],
    ],
    maxZoom:
      singleShapeZoom !== null
        ? Math.min(MAX_MAP_ZOOM, Math.max(FIT_MAX_MAP_ZOOM, singleShapeZoom))
        : FIT_MAX_MAP_ZOOM,
  }
}

export function mapCanvasObjectAtCoordinates(
  coords: MapCoordinates,
  width: number,
  height: number,
  refZoom: number = FIT_MAX_MAP_ZOOM,
): { x: number; y: number; width: number; height: number; ref_zoom: number } {
  const safeZoom = Number.isFinite(refZoom)
    ? Math.round(
        Math.min(MAX_MAP_ZOOM, Math.max(MIN_MAP_ZOOM, refZoom)) * 100,
      ) / 100
    : FIT_MAX_MAP_ZOOM
  const world = mapWorldSize(safeZoom)
  const centerMerc = lngLatToMercator(coords)
  const mx = roundMapMercator(
    (((centerMerc.mx - width / (2 * world)) % 1) + 1) % 1,
  )
  const my = roundMapMercator(
    Math.min(1, Math.max(0, centerMerc.my - height / (2 * world))),
  )
  return { x: mx, y: my, width, height, ref_zoom: safeZoom }
}

export function mapCanvasObjectAtScreenCenter(
  frame: MapProjectionFrame,
  screenPoint: Point,
  width: number,
  height: number,
  unprojectScreen?: MapUnprojectScreen,
): { x: number; y: number; width: number; height: number; ref_zoom: number } {
  const refZoom = Math.round(frame.zoom * 100) / 100
  const world = mapWorldSize(refZoom)
  let centerMerc: MercatorPoint
  if (frame.is3dOrGlobe && unprojectScreen) {
    const coords = unprojectScreen(screenPoint)
    centerMerc = coords
      ? lngLatToMercator(coords)
      : lngLatToMercator(frame.center)
  } else {
    const vp = frame.viewport
    const framePt: Point = {
      x: (screenPoint.x - vp.x) / vp.zoom,
      y: (screenPoint.y - vp.y) / vp.zoom,
    }
    centerMerc = framePointToMercator(framePt, frame)
  }
  const mx = roundMapMercator(((centerMerc.mx - width / (2 * world)) % 1 + 1) % 1)
  const my = roundMapMercator(
    Math.min(1, Math.max(0, centerMerc.my - height / (2 * world))),
  )
  return { x: mx, y: my, width, height, ref_zoom: refZoom }
}

export function screenRectToStoredMapRect(
  rect: Rect,
  frame: MapProjectionFrame,
  unprojectScreen?: MapUnprojectScreen,
): { x: number; y: number; width: number; height: number; ref_zoom: number } {
  return mapCanvasObjectAtScreenCenter(
    frame,
    { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
    rect.width,
    rect.height,
    unprojectScreen,
  )
}

export function mapPinToCanvasObject(
  pin: MapPinObject,
  group: string | null = null,
): CanvasObject {
  const stroke: CanvasInk = isCanvasInk(pin.color) ? pin.color : 'blue'
  return {
    ...CANVAS_DEFAULTS,
    id: pin.id as unknown as CanvasObjectId,
    shape: 'pin',
    x: 0,
    y: 0,
    width: MAP_PIN_FULL_SIZE.width,
    height: MAP_PIN_FULL_SIZE.height,
    fill: 'transparent',
    stroke,
    text: pin.name,
    text_color: stroke,
    links: {},
    locked: [],
    start: null,
    end: null,
    start_anchor: null,
    end_anchor: null,
    points: [],
    group,
    ...(isCanvasInk(pin.color) ? {} : { customStrokeColor: pin.color }),
    pin: {
      name: pin.name,
      coordinates: pin.coordinates,
      coordinatesStatus: pin.coordinatesStatus,
      icon: pin.icon,
      color: pin.color,
      links: pin.links,
      locked: pin.locked,
    },
  }
}

export function mapLinkToCanvasObject(
  link: MapLinkObject,
  group: string | null = null,
): CanvasObject {
  const stroke: CanvasInk = isCanvasInk(link.color) ? link.color : 'blue'
  const links: CanvasObject['links'] = {}
  if (link.links.name) links.text = link.links.name
  if (link.links.color) links.stroke = link.links.color
  const locked: CanvasObject['locked'] = []
  if (link.locked.includes('name')) locked.push('text')
  if (link.locked.includes('color')) locked.push('stroke')
  return {
    ...CANVAS_DEFAULTS,
    id: link.id as unknown as CanvasObjectId,
    shape: 'arrow',
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    fill: 'transparent',
    stroke,
    stroke_style: link.stroke_style,
    stroke_width: 2,
    arrow_style: 'straight',
    text: link.name,
    text_color: stroke,
    links,
    locked,
    start: link.start as unknown as CanvasObjectId,
    end: link.end as unknown as CanvasObjectId,
    start_anchor: null,
    end_anchor: null,
    points: [],
    group,
    arrowHeads: link.arrow,
    ...(isCanvasInk(link.color) ? {} : { customStrokeColor: link.color }),
  }
}
