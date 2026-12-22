import { resolveArrowElbowSimplified } from './canvasLod'
import {
  CANVAS_ANCHORS,
  CANVAS_MAX_SCALE,
  CANVAS_MIN_SCALE,
  CANVAS_MIN_SIZE,
  type CanvasAnchor,
  type CanvasArrowStyle,
  type CanvasHandle,
  type CanvasObject,
  type CanvasShape,
  type CanvasValues,
  type Point,
  type Rect,
  roundCanvas,
  type Viewport,
} from './canvasTypes'

const CANVAS_MIN_ZOOM = 0.1
const CANVAS_MAX_ZOOM = 4

function clampZoom(zoom: number): number {
  return Math.min(CANVAS_MAX_ZOOM, Math.max(CANVAS_MIN_ZOOM, zoom))
}

export function toCanvasPoint(viewport: Viewport, screen: Point): Point {
  return {
    x: (screen.x - viewport.x) / viewport.zoom,
    y: (screen.y - viewport.y) / viewport.zoom,
  }
}

export function zoomAt(
  viewport: Viewport,
  screen: Point,
  zoom: number,
): Viewport {
  const next = clampZoom(zoom)
  const anchor = toCanvasPoint(viewport, screen)
  return {
    zoom: next,
    x: screen.x - anchor.x * next,
    y: screen.y - anchor.y * next,
  }
}

export function recenter(
  viewport: Viewport,
  from: { width: number; height: number },
  to: { width: number; height: number },
): Viewport {
  return {
    ...viewport,
    x: viewport.x + (to.width - from.width) / 2,
    y: viewport.y + (to.height - from.height) / 2,
  }
}

export function viewOf(
  viewport: Viewport,
  size: { width: number; height: number },
): { x: number; y: number; zoom: number } {
  const center = toCanvasPoint(viewport, {
    x: size.width / 2,
    y: size.height / 2,
  })
  return {
    x: roundCanvas(center.x),
    y: roundCanvas(center.y),
    zoom: Math.round(viewport.zoom * 1000) / 1000,
  }
}

export function followViewport(
  view: { x: number; y: number; zoom: number },
  size: { width: number; height: number },
): Viewport {
  const zoom = clampZoom(view.zoom)
  return {
    zoom,
    x: size.width / 2 - view.x * zoom,
    y: size.height / 2 - view.y * zoom,
  }
}

export function revealViewport(
  viewport: Viewport,
  bounds: Rect,
  size: { width: number; height: number },
  margin = 32,

  top = 0,
): Viewport {
  const height = Math.max(1, size.height - top)
  const fit = Math.min(
    Math.max(1, size.width - margin * 2) / Math.max(1, bounds.width),
    Math.max(1, height - margin * 2) / Math.max(1, bounds.height),
  )
  const zoom = clampZoom(Math.min(viewport.zoom, fit))
  return {
    zoom,
    x: size.width / 2 - (bounds.x + bounds.width / 2) * zoom,
    y: top + height / 2 - (bounds.y + bounds.height / 2) * zoom,
  }
}

export function stepZoom(zoom: number, direction: 1 | -1): number {
  const steps = Math.round(zoom * 10)
  return clampZoom((steps + direction) / 10)
}

export function rectFromPoints(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  }
}

export function rectContains(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

export function boundsOf(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const rect of rects) {
    left = Math.min(left, rect.x)
    top = Math.min(top, rect.y)
    right = Math.max(right, rect.x + rect.width)
    bottom = Math.max(bottom, rect.y + rect.height)
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

function shapeContains(
  object: Rect & { shape: CanvasShape },
  point: Point,
): boolean {
  const halfWidth = object.width / 2
  const halfHeight = object.height / 2
  const dx = point.x - (object.x + halfWidth)
  const dy = point.y - (object.y + halfHeight)
  if (Math.abs(dx) > halfWidth || Math.abs(dy) > halfHeight) return false
  if (object.shape === 'ellipse') {
    return (
      (dx * dx) / (halfWidth * halfWidth) +
        (dy * dy) / (halfHeight * halfHeight) <=
      1
    )
  }
  if (object.shape === 'diamond') {
    return Math.abs(dx) / halfWidth + Math.abs(dy) / halfHeight <= 1
  }
  if (object.shape === 'pin') {
    const cx = object.x + halfWidth
    const isDot = Math.abs(object.width - object.height) < 1e-3
    if (isDot) {
      const rx = halfWidth
      const ry = halfHeight
      return (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) <= 1.25
    }
    const headCy = object.y + object.height * 0.34
    const headR = object.width * 0.42
    const hdx = point.x - cx
    const hdy = point.y - headCy
    if (hdx * hdx + hdy * hdy <= headR * headR) return true
    if (point.y >= headCy && point.y <= object.y + object.height) {
      const t =
        (point.y - headCy) / Math.max(1e-6, object.y + object.height - headCy)
      const halfSpan = headR * (1 - t * 0.85)
      return Math.abs(hdx) <= halfSpan
    }
    return false
  }
  return true
}

type Outline = Rect & { shape: CanvasShape }

const EMPTY_ARROW_MAP: ReadonlyMap<
  string,
  readonly Point[] | Pick<ArrowRoute, 'path' | 'bounds'>
> = new Map()

export function canvasObjectAt<T extends Outline & { id: string }>(
  objects: readonly T[],
  point: Point,
  paths: ReadonlyMap<
    string,
    readonly Point[] | Pick<ArrowRoute, 'path' | 'bounds'>
  > = EMPTY_ARROW_MAP,
  reach = 6,
): T | null {
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]
    if (!object) continue
    if (object.shape === 'arrow') {
      const entry = paths.get(object.id)
      if (!entry) continue
      if (!Array.isArray(entry)) {
        const route = entry as Pick<ArrowRoute, 'path' | 'bounds'>
        const bounds = route.bounds
        if (
          bounds &&
          (point.x < bounds.x - reach ||
            point.x > bounds.x + bounds.width + reach ||
            point.y < bounds.y - reach ||
            point.y > bounds.y + bounds.height + reach)
        ) {
          continue
        }
        if (distanceToPath(route.path, point) <= reach) return object
        continue
      }
      if (distanceToPath(entry, point) <= reach) return object
      continue
    }
    if (shapeContains(object, point)) return object
  }
  return null
}

function centerOf(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

export const CANVAS_ANCHOR_REACH = 16

type Side = 'n' | 'e' | 's' | 'w'

const SIDE_STEP: Record<Side, Point> = {
  n: { x: 0, y: -1 },
  e: { x: 1, y: 0 },
  s: { x: 0, y: 1 },
  w: { x: -1, y: 0 },
}

const ANCHOR_SIDES: Record<CanvasAnchor, readonly Side[]> = {
  n: ['n'],
  ne: ['n', 'e'],
  e: ['e'],
  se: ['s', 'e'],
  s: ['s'],
  sw: ['s', 'w'],
  w: ['w'],
  nw: ['n', 'w'],
}

function anchorFacing(anchor: CanvasAnchor): Point {
  return {
    x: anchor.endsWith('e') ? 1 : anchor.endsWith('w') ? -1 : 0,
    y: anchor.startsWith('s') ? 1 : anchor.startsWith('n') ? -1 : 0,
  }
}

export function anchorPoint(object: Outline, anchor: CanvasAnchor): Point {
  const facing = anchorFacing(anchor)
  let { x, y } = facing
  if (object.shape === 'pin') {
    const isDot = Math.abs(object.width - object.height) < 1e-3
    const cx = object.x + object.width / 2
    const cy = isDot
      ? object.y + object.height / 2
      : object.y + object.height * 0.34
    const r = isDot ? object.width * 0.5 : object.width * 0.4
    if (x !== 0 && y !== 0) {
      x *= Math.SQRT1_2
      y *= Math.SQRT1_2
    }
    if (!isDot && anchor === 's') {
      return { x: cx, y: object.y + object.height * 0.9 }
    }
    return {
      x: cx + x * r,
      y: cy + y * r,
    }
  }
  if (x !== 0 && y !== 0) {
    if (object.shape === 'ellipse') {
      x *= Math.SQRT1_2
      y *= Math.SQRT1_2
    } else if (object.shape === 'diamond') {
      x /= 2
      y /= 2
    }
  }
  return {
    x: object.x + (object.width * (1 + x)) / 2,
    y: object.y + (object.height * (1 + y)) / 2,
  }
}

function isExcluded(
  id: string,
  exclude?: string | ReadonlySet<string> | null,
): boolean {
  if (!exclude) return false
  return typeof exclude === 'string' ? id === exclude : exclude.has(id)
}

function isOccludedAbove(
  objects: readonly (Outline & { id: string })[],
  index: number,
  point: Point,
  ignore?: string | ReadonlySet<string> | null,
): boolean {
  for (let upper = index + 1; upper < objects.length; upper += 1) {
    const candidate = objects[upper]
    if (!candidate || candidate.shape === 'arrow') continue
    if (isExcluded(candidate.id, ignore)) continue
    if (shapeContains(candidate, point)) return true
  }
  return false
}

export function isPointOccludedAbove(
  objects: readonly (Outline & { id: string })[],
  objectId: string,
  point: Point,
): boolean {
  const index = objects.findIndex((object) => object.id === objectId)
  if (index < 0) return false
  return isOccludedAbove(objects, index, point)
}

export function nearestAnchor<T extends Outline & { id: string }>(
  objects: readonly T[],
  point: Point,
  reach: number,
  exclude?: string | ReadonlySet<string> | null,
): { object: T; anchor: CanvasAnchor } | null {
  let found: { object: T; anchor: CanvasAnchor } | null = null
  let nearest = reach
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]
    if (!object || object.shape === 'arrow') continue
    if (isExcluded(object.id, exclude)) continue
    if (
      point.x < object.x - nearest ||
      point.x > object.x + object.width + nearest ||
      point.y < object.y - nearest ||
      point.y > object.y + object.height + nearest
    ) {
      continue
    }
    if (isOccludedAbove(objects, index, point, exclude)) continue
    for (const anchor of CANVAS_ANCHORS) {
      const at = anchorPoint(object, anchor)
      const distance = Math.hypot(at.x - point.x, at.y - point.y)
      if (!(distance < nearest || (found === null && distance <= reach))) {
        continue
      }
      if (isOccludedAbove(objects, index, at)) continue
      found = { object, anchor }
      nearest = distance
    }
  }
  return found
}

export function nearestBorderHover<T extends Outline & { id: string }>(
  objects: readonly T[],
  point: Point,
  reach: number,
  exclude?: ReadonlySet<string>,
): { object: T; anchor: CanvasAnchor } | null {
  let winner: { object: T; anchor: CanvasAnchor; dist: number } | null = null
  for (let index = objects.length - 1; index >= 0; index -= 1) {
    const object = objects[index]
    if (!object || object.shape === 'arrow') continue
    if (exclude?.has(object.id)) continue
    if (
      point.x < object.x - reach ||
      point.x > object.x + object.width + reach ||
      point.y < object.y - reach ||
      point.y > object.y + object.height + reach
    ) {
      continue
    }
    if (isOccludedAbove(objects, index, point)) continue
    const inside = shapeContains(object, point)
    const innerReach = inside
      ? Math.min(
          reach,
          Math.max(8, Math.min(object.width, object.height) * 0.28),
        )
      : reach
    let bestAnchor: CanvasAnchor | null = null
    let bestDist = Number.POSITIVE_INFINITY
    for (const anchor of CANVAS_ANCHORS) {
      const at = anchorPoint(object, anchor)
      const dist = Math.hypot(at.x - point.x, at.y - point.y)
      if (dist >= bestDist) continue
      if (isOccludedAbove(objects, index, at)) continue
      bestDist = dist
      bestAnchor = anchor
    }
    if (!bestAnchor) continue
    let candidateDist: number | null = null
    if (bestDist <= innerReach) {
      candidateDist = bestDist
    } else if (!inside) {
      const clampedX = Math.max(
        object.x,
        Math.min(point.x, object.x + object.width),
      )
      const clampedY = Math.max(
        object.y,
        Math.min(point.y, object.y + object.height),
      )
      if (!isOccludedAbove(objects, index, { x: clampedX, y: clampedY })) {
        const edgeDist = Math.hypot(point.x - clampedX, point.y - clampedY)
        if (edgeDist <= reach) candidateDist = edgeDist
      }
    }
    if (candidateDist !== null && (!winner || candidateDist < winner.dist)) {
      winner = { object, anchor: bestAnchor, dist: candidateDist }
    }
  }
  return winner ? { object: winner.object, anchor: winner.anchor } : null
}

export type ArrowEnd = { object: Outline; anchor: CanvasAnchor | null } | Point

interface Port {
  point: Point
  side: Side | null
  owner: Outline | null
}

function portsOf(end: ArrowEnd): Port[] {
  if (!('object' in end)) return [{ point: end, side: null, owner: null }]
  if (end.anchor) {
    const point = anchorPoint(end.object, end.anchor)
    const sides = ANCHOR_SIDES[end.anchor]
    const ports: Port[] = []
    for (let index = 0; index < sides.length; index += 1) {
      ports.push({
        point,
        side: sides[index] as Side,
        owner: end.object,
      })
    }
    return ports
  }
  return [
    { point: anchorPoint(end.object, 'n'), side: 'n', owner: end.object },
    { point: anchorPoint(end.object, 'e'), side: 'e', owner: end.object },
    { point: anchorPoint(end.object, 's'), side: 's', owner: end.object },
    { point: anchorPoint(end.object, 'w'), side: 'w', owner: end.object },
  ]
}
const ROUTE_STUB = 20
const ROUTE_CLEAR = 12
const ROUTE_TURN = 24
const ROUTE_HUG = 200
const ROUTE_FAULT = 100_000

const SIDE_CODE: Record<Side, number> = { n: 0, e: 1, s: 2, w: 3 }
const SIDE_DX = new Int8Array([0, 1, 0, -1])
const SIDE_DY = new Int8Array([-1, 0, 1, 0])

const ROUTE_RAW_X = new Float64Array(6)
const ROUTE_RAW_Y = new Float64Array(6)
const ROUTE_SIMP_X = new Float64Array(6)
const ROUTE_SIMP_Y = new Float64Array(6)
const ROUTE_BEST_X = new Float64Array(6)
const ROUTE_BEST_Y = new Float64Array(6)
const ROUTE_XS = new Float64Array(4)
const ROUTE_YS = new Float64Array(4)
const OBS_CX = new Float64Array(2)
const OBS_CY = new Float64Array(2)
const OBS_HW = new Float64Array(2)
const OBS_HH = new Float64Array(2)
const OBS_HW_CLEAR = new Float64Array(2)
const OBS_HH_CLEAR = new Float64Array(2)
const OBS_SHAPE = new Int8Array(2)

function sideOfXY(ax: number, ay: number, bx: number, by: number): number {
  if (ax === bx && ay === by) return -1
  const dx = bx - ax
  const dy = by - ay
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 1 : 3
  return dy > 0 ? 2 : 0
}

function crossesXY(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  halfWidth: number,
  halfHeight: number,
  shapeCode: number,
): boolean {
  if (halfWidth <= 0 || halfHeight <= 0) return false
  if (ay === by) {
    const across = Math.abs(ay - cy) / halfHeight
    if (across >= 1) return false
    let reach = halfWidth
    if (shapeCode === 1) reach *= Math.sqrt(1 - across * across)
    else if (shapeCode === 2) reach *= 1 - across
    const from = Math.min(ax, bx)
    const to = Math.max(ax, bx)
    return to > cx - reach + 0.5 && from < cx + reach - 0.5
  }
  const across = Math.abs(ax - cx) / halfWidth
  if (across >= 1) return false
  let reach = halfHeight
  if (shapeCode === 1) reach *= Math.sqrt(1 - across * across)
  else if (shapeCode === 2) reach *= 1 - across
  const from = Math.min(ay, by)
  const to = Math.max(ay, by)
  return to > cy - reach + 0.5 && from < cy + reach - 0.5
}

function simplifyRaw(rawLen: number): number {
  let kept = 0
  for (let index = 0; index < rawLen; index += 1) {
    const px = ROUTE_RAW_X[index] as number
    const py = ROUTE_RAW_Y[index] as number
    if (kept > 0) {
      const lx = ROUTE_SIMP_X[kept - 1] as number
      const ly = ROUTE_SIMP_Y[kept - 1] as number
      if (lx === px && ly === py) continue
      if (kept >= 2) {
        const bx = ROUTE_SIMP_X[kept - 2] as number
        const by = ROUTE_SIMP_Y[kept - 2] as number
        if (sideOfXY(bx, by, lx, ly) === sideOfXY(lx, ly, px, py)) {
          ROUTE_SIMP_X[kept - 1] = px
          ROUTE_SIMP_Y[kept - 1] = py
          continue
        }
      }
    }
    ROUTE_SIMP_X[kept] = px
    ROUTE_SIMP_Y[kept] = py
    kept += 1
  }
  return kept
}

function evaluateSimplified(
  simpLen: number,
  aSide: number,
  bSide: number,
  aOwnerMask: number,
  bOwnerMask: number,
  incoming: number,
  obsCount: number,
  lowest: number,
): number {
  const count = simpLen - 1
  if (count < 1) return ROUTE_FAULT * 10
  let cost = ROUTE_TURN * (count - 1)
  if (cost >= lowest) return cost
  if (aSide >= 0) {
    const firstSide = sideOfXY(
      ROUTE_SIMP_X[0] as number,
      ROUTE_SIMP_Y[0] as number,
      ROUTE_SIMP_X[1] as number,
      ROUTE_SIMP_Y[1] as number,
    )
    if (firstSide !== aSide) {
      cost += ROUTE_FAULT
      if (cost >= lowest) return cost
    }
  }
  if (bSide >= 0) {
    const lastSide = sideOfXY(
      ROUTE_SIMP_X[count - 1] as number,
      ROUTE_SIMP_Y[count - 1] as number,
      ROUTE_SIMP_X[count] as number,
      ROUTE_SIMP_Y[count] as number,
    )
    if (lastSide !== (bSide ^ 2)) {
      cost += ROUTE_FAULT
      if (cost >= lowest) return cost
    }
  }
  let previous = incoming
  for (let index = 0; index < count; index += 1) {
    const fx = ROUTE_SIMP_X[index] as number
    const fy = ROUTE_SIMP_Y[index] as number
    const tx = ROUTE_SIMP_X[index + 1] as number
    const ty = ROUTE_SIMP_Y[index + 1] as number
    const side = sideOfXY(fx, fy, tx, ty)
    cost += Math.abs(tx - fx) + Math.abs(ty - fy)
    if (previous >= 0 && side === (previous ^ 2)) cost += ROUTE_FAULT
    if (cost >= lowest) return cost
    previous = side
    for (let o = 0; o < obsCount; o += 1) {
      if (index === 0 && ((aOwnerMask >> o) & 1) !== 0) continue
      if (index === count - 1 && ((bOwnerMask >> o) & 1) !== 0) continue
      const cx = OBS_CX[o] as number
      const cy = OBS_CY[o] as number
      const shapeCode = OBS_SHAPE[o] as number
      if (
        crossesXY(
          fx,
          fy,
          tx,
          ty,
          cx,
          cy,
          OBS_HW[o] as number,
          OBS_HH[o] as number,
          shapeCode,
        )
      ) {
        cost += ROUTE_FAULT
        if (cost >= lowest) return cost
      } else if (
        crossesXY(
          fx,
          fy,
          tx,
          ty,
          cx,
          cy,
          OBS_HW_CLEAR[o] as number,
          OBS_HH_CLEAR[o] as number,
          shapeCode,
        )
      ) {
        cost += ROUTE_HUG
        if (cost >= lowest) return cost
      }
    }
  }
  return cost
}

function bestRoute(
  froms: readonly Port[],
  tos: readonly Port[],
  obstacles: readonly Outline[],
  incoming: number,
): Point[] {
  const obsCount = Math.min(2, obstacles.length)
  let hasAround = false
  let aroundLeft = 0
  let aroundRight = 0
  let aroundTop = 0
  let aroundBottom = 0
  if (obsCount > 0) {
    hasAround = true
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (let o = 0; o < obsCount; o += 1) {
      const obj = obstacles[o] as Outline
      const hw = obj.width * 0.5
      const hh = obj.height * 0.5
      OBS_CX[o] = obj.x + hw
      OBS_CY[o] = obj.y + hh
      OBS_HW[o] = hw
      OBS_HH[o] = hh
      OBS_HW_CLEAR[o] = hw + ROUTE_CLEAR
      OBS_HH_CLEAR[o] = hh + ROUTE_CLEAR
      OBS_SHAPE[o] =
        obj.shape === 'ellipse' ? 1 : obj.shape === 'diamond' ? 2 : 0
      if (obj.x < minX) minX = obj.x
      if (obj.y < minY) minY = obj.y
      const r = obj.x + obj.width
      const bot = obj.y + obj.height
      if (r > maxX) maxX = r
      if (bot > maxY) maxY = bot
    }
    aroundLeft = minX - ROUTE_STUB
    aroundRight = maxX + ROUTE_STUB
    aroundTop = minY - ROUTE_STUB
    aroundBottom = maxY + ROUTE_STUB
  }

  let bestLen = 0
  let lowest = Number.POSITIVE_INFINITY

  for (let fi = 0; fi < froms.length; fi += 1) {
    const a = froms[fi] as Port
    const ax = a.point.x
    const ay = a.point.y
    const aSide = a.side ? SIDE_CODE[a.side] : -1
    const aOutX = aSide >= 0 ? ax + (SIDE_DX[aSide] as number) * ROUTE_STUB : ax
    const aOutY = aSide >= 0 ? ay + (SIDE_DY[aSide] as number) * ROUTE_STUB : ay
    let aOwnerMask = 0
    if (a.owner !== null) {
      for (let o = 0; o < obsCount; o += 1) {
        if (obstacles[o] === a.owner) aOwnerMask |= 1 << o
      }
    }

    for (let ti = 0; ti < tos.length; ti += 1) {
      const b = tos[ti] as Port
      const bx = b.point.x
      const by = b.point.y
      const bSide = b.side ? SIDE_CODE[b.side] : -1
      const bOutX =
        bSide >= 0 ? bx + (SIDE_DX[bSide] as number) * ROUTE_STUB : bx
      const bOutY =
        bSide >= 0 ? by + (SIDE_DY[bSide] as number) * ROUTE_STUB : by
      let bOwnerMask = 0
      if (b.owner !== null) {
        for (let o = 0; o < obsCount; o += 1) {
          if (obstacles[o] === b.owner) bOwnerMask |= 1 << o
        }
      }

      const x0 = (ax + bx) * 0.5
      ROUTE_XS[0] = x0
      let xCount = 1
      const x1 = (aOutX + bOutX) * 0.5
      if (x1 !== x0) {
        ROUTE_XS[xCount] = x1
        xCount += 1
      }
      if (hasAround) {
        let dup = false
        for (let i = 0; i < xCount; i += 1) {
          if (ROUTE_XS[i] === aroundLeft) {
            dup = true
            break
          }
        }
        if (!dup) {
          ROUTE_XS[xCount] = aroundLeft
          xCount += 1
        }
        dup = false
        for (let i = 0; i < xCount; i += 1) {
          if (ROUTE_XS[i] === aroundRight) {
            dup = true
            break
          }
        }
        if (!dup) {
          ROUTE_XS[xCount] = aroundRight
          xCount += 1
        }
      }

      const y0 = (ay + by) * 0.5
      ROUTE_YS[0] = y0
      let yCount = 1
      const y1 = (aOutY + bOutY) * 0.5
      if (y1 !== y0) {
        ROUTE_YS[yCount] = y1
        yCount += 1
      }
      if (hasAround) {
        let dup = false
        for (let i = 0; i < yCount; i += 1) {
          if (ROUTE_YS[i] === aroundTop) {
            dup = true
            break
          }
        }
        if (!dup) {
          ROUTE_YS[yCount] = aroundTop
          yCount += 1
        }
        dup = false
        for (let i = 0; i < yCount; i += 1) {
          if (ROUTE_YS[i] === aroundBottom) {
            dup = true
            break
          }
        }
        if (!dup) {
          ROUTE_YS[yCount] = aroundBottom
          yCount += 1
        }
      }

      for (let pass = 0; pass < 2; pass += 1) {
        const fx = pass === 0 ? ax : aOutX
        const fy = pass === 0 ? ay : aOutY
        const tx = pass === 0 ? bx : bOutX
        const ty = pass === 0 ? by : bOutY

        let rawLen = 0
        if (pass === 0) {
          ROUTE_RAW_X[0] = ax
          ROUTE_RAW_Y[0] = ay
          ROUTE_RAW_X[1] = tx
          ROUTE_RAW_Y[1] = fy
          ROUTE_RAW_X[2] = bx
          ROUTE_RAW_Y[2] = by
          rawLen = 3
        } else {
          ROUTE_RAW_X[0] = ax
          ROUTE_RAW_Y[0] = ay
          ROUTE_RAW_X[1] = fx
          ROUTE_RAW_Y[1] = fy
          ROUTE_RAW_X[2] = tx
          ROUTE_RAW_Y[2] = fy
          ROUTE_RAW_X[3] = tx
          ROUTE_RAW_Y[3] = ty
          ROUTE_RAW_X[4] = bx
          ROUTE_RAW_Y[4] = by
          rawLen = 5
        }
        let simpLen = simplifyRaw(rawLen)
        let cost = evaluateSimplified(
          simpLen,
          aSide,
          bSide,
          aOwnerMask,
          bOwnerMask,
          incoming,
          obsCount,
          lowest,
        )
        if (cost < lowest) {
          lowest = cost
          bestLen = simpLen
          for (let k = 0; k < simpLen; k += 1) {
            ROUTE_BEST_X[k] = ROUTE_SIMP_X[k] as number
            ROUTE_BEST_Y[k] = ROUTE_SIMP_Y[k] as number
          }
        }

        if (pass === 0) {
          ROUTE_RAW_X[1] = fx
          ROUTE_RAW_Y[1] = ty
        } else {
          ROUTE_RAW_X[2] = fx
          ROUTE_RAW_Y[2] = ty
        }
        simpLen = simplifyRaw(rawLen)
        cost = evaluateSimplified(
          simpLen,
          aSide,
          bSide,
          aOwnerMask,
          bOwnerMask,
          incoming,
          obsCount,
          lowest,
        )
        if (cost < lowest) {
          lowest = cost
          bestLen = simpLen
          for (let k = 0; k < simpLen; k += 1) {
            ROUTE_BEST_X[k] = ROUTE_SIMP_X[k] as number
            ROUTE_BEST_Y[k] = ROUTE_SIMP_Y[k] as number
          }
        }

        const zLen = pass === 0 ? 4 : 6
        if (pass === 0) {
          ROUTE_RAW_X[0] = ax
          ROUTE_RAW_Y[0] = ay
          ROUTE_RAW_X[3] = bx
          ROUTE_RAW_Y[3] = by
        } else {
          ROUTE_RAW_X[0] = ax
          ROUTE_RAW_Y[0] = ay
          ROUTE_RAW_X[1] = fx
          ROUTE_RAW_Y[1] = fy
          ROUTE_RAW_X[4] = tx
          ROUTE_RAW_Y[4] = ty
          ROUTE_RAW_X[5] = bx
          ROUTE_RAW_Y[5] = by
        }
        const m1 = pass === 0 ? 1 : 2
        const m2 = pass === 0 ? 2 : 3

        ROUTE_RAW_Y[m1] = fy
        ROUTE_RAW_Y[m2] = ty
        for (let xi = 0; xi < xCount; xi += 1) {
          const x = ROUTE_XS[xi] as number
          ROUTE_RAW_X[m1] = x
          ROUTE_RAW_X[m2] = x
          simpLen = simplifyRaw(zLen)
          cost = evaluateSimplified(
            simpLen,
            aSide,
            bSide,
            aOwnerMask,
            bOwnerMask,
            incoming,
            obsCount,
            lowest,
          )
          if (cost < lowest) {
            lowest = cost
            bestLen = simpLen
            for (let k = 0; k < simpLen; k += 1) {
              ROUTE_BEST_X[k] = ROUTE_SIMP_X[k] as number
              ROUTE_BEST_Y[k] = ROUTE_SIMP_Y[k] as number
            }
          }
        }

        ROUTE_RAW_X[m1] = fx
        ROUTE_RAW_X[m2] = tx
        for (let yi = 0; yi < yCount; yi += 1) {
          const y = ROUTE_YS[yi] as number
          ROUTE_RAW_Y[m1] = y
          ROUTE_RAW_Y[m2] = y
          simpLen = simplifyRaw(zLen)
          cost = evaluateSimplified(
            simpLen,
            aSide,
            bSide,
            aOwnerMask,
            bOwnerMask,
            incoming,
            obsCount,
            lowest,
          )
          if (cost < lowest) {
            lowest = cost
            bestLen = simpLen
            for (let k = 0; k < simpLen; k += 1) {
              ROUTE_BEST_X[k] = ROUTE_SIMP_X[k] as number
              ROUTE_BEST_Y[k] = ROUTE_SIMP_Y[k] as number
            }
          }
        }
      }
    }
  }

  if (bestLen > 0) {
    const result = new Array<Point>(bestLen)
    for (let k = 0; k < bestLen; k += 1) {
      result[k] = {
        x: ROUTE_BEST_X[k] as number,
        y: ROUTE_BEST_Y[k] as number,
      }
    }
    return result
  }
  const from = froms[0]?.point ?? { x: 0, y: 0 }
  return [from, tos[0]?.point ?? from]
}

interface ArrowMidpoint {
  point: Point
  leg: number
  span: number
}

export interface ArrowRoute {
  path: Point[]
  legs: number[]

  svgPath?: string

  midpoints: ArrowMidpoint[]

  bounds: Rect | null

  segments: PathSegment[]
}

function directAnchorPort(
  end: ArrowEnd,
  toward: Point,
): {
  point: Point
  dir: Point | null
} {
  if (!('object' in end)) return { point: end, dir: null }
  if (end.anchor) {
    const facing = anchorFacing(end.anchor)
    const len = Math.hypot(facing.x, facing.y) || 1
    return {
      point: anchorPoint(end.object, end.anchor),
      dir: { x: facing.x / len, y: facing.y / len },
    }
  }
  const candidates = (['n', 'e', 's', 'w'] as const).map((anchor) => ({
    anchor,
    point: anchorPoint(end.object, anchor),
  }))
  let best = candidates[0] as { anchor: Side; point: Point }
  let bestDist = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    const dist = Math.hypot(
      candidate.point.x - toward.x,
      candidate.point.y - toward.y,
    )
    if (dist < bestDist) {
      bestDist = dist
      best = candidate
    }
  }
  const facing = SIDE_STEP[best.anchor]
  return { point: best.point, dir: facing }
}

function endReferencePoint(end: ArrowEnd): Point {
  if (!('object' in end)) return end
  if (end.anchor) return anchorPoint(end.object, end.anchor)
  return centerOf(end.object)
}

function cubicPoint(
  p0: Point,
  c1: Point,
  c2: Point,
  p3: Point,
  t: number,
): Point {
  const u = 1 - t
  const tt = t * t
  const uu = u * u
  const uuu = uu * u
  const ttt = tt * t
  return {
    x: uuu * p0.x + 3 * uu * t * c1.x + 3 * u * tt * c2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * c1.y + 3 * u * tt * c2.y + ttt * p3.y,
  }
}

function routeStraightArrow(
  start: ArrowEnd,
  dots: readonly Point[],
  end: ArrowEnd,
): ArrowRoute {
  const firstTarget = dots[0] ?? endReferencePoint(end)
  const lastTarget = dots[dots.length - 1] ?? endReferencePoint(start)
  let a = directAnchorPort(start, firstTarget).point
  let b = directAnchorPort(end, lastTarget).point
  if (
    dots.length === 0 &&
    'object' in start &&
    !start.anchor &&
    'object' in end &&
    !end.anchor
  ) {
    let bestDist = Number.POSITIVE_INFINITY
    for (const sa of ['n', 'e', 's', 'w'] as const) {
      const sp = anchorPoint(start.object, sa)
      for (const ea of ['n', 'e', 's', 'w'] as const) {
        const ep = anchorPoint(end.object, ea)
        const dist = Math.hypot(ep.x - sp.x, ep.y - sp.y)
        if (dist < bestDist) {
          bestDist = dist
          a = sp
          b = ep
        }
      }
    }
  }
  const raw = [a, ...dots, b]
  const path: Point[] = []
  const legs: number[] = []
  const midpoints: ArrowMidpoint[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const pt = raw[index] as Point
    const prev = path[path.length - 1]
    if (prev && prev.x === pt.x && prev.y === pt.y) continue
    if (prev) {
      const leg = index - 1
      legs.push(leg)
      midpoints.push({
        point: { x: (prev.x + pt.x) / 2, y: (prev.y + pt.y) / 2 },
        leg,
        span: Math.hypot(pt.x - prev.x, pt.y - prev.y),
      })
    }
    path.push(pt)
  }
  if (path.length === 1) path.push(b)
  return {
    path,
    legs,
    midpoints,
    bounds: pathBounds(path),
    segments: [],
  }
}

function formatCurvedSvgPath(
  coords: readonly number[],
  dx: number,
  dy: number,
): string {
  let out = `M ${roundCanvas((coords[0] as number) + dx)} ${roundCanvas((coords[1] as number) + dy)}`
  for (let i = 2; i < coords.length; i += 6) {
    out += ` C ${roundCanvas((coords[i] as number) + dx)} ${roundCanvas((coords[i + 1] as number) + dy)}, ${roundCanvas((coords[i + 2] as number) + dx)} ${roundCanvas((coords[i + 3] as number) + dy)}, ${roundCanvas((coords[i + 4] as number) + dx)} ${roundCanvas((coords[i + 5] as number) + dy)}`
  }
  return out
}

function routeCurvedArrowWithCoords(
  start: ArrowEnd,
  dots: readonly Point[],
  end: ArrowEnd,
): { route: ArrowRoute; curveCoords: number[] } {
  const firstTarget = dots[0] ?? endReferencePoint(end)
  const lastTarget = dots[dots.length - 1] ?? endReferencePoint(start)
  let startPort = directAnchorPort(start, firstTarget)
  let endPort = directAnchorPort(end, lastTarget)
  if (
    dots.length === 0 &&
    'object' in start &&
    !start.anchor &&
    'object' in end &&
    !end.anchor
  ) {
    let bestDist = Number.POSITIVE_INFINITY
    for (const sa of ['n', 'e', 's', 'w'] as const) {
      const sp = anchorPoint(start.object, sa)
      for (const ea of ['n', 'e', 's', 'w'] as const) {
        const ep = anchorPoint(end.object, ea)
        const dist = Math.hypot(ep.x - sp.x, ep.y - sp.y)
        if (dist < bestDist) {
          bestDist = dist
          startPort = { point: sp, dir: SIDE_STEP[sa] }
          endPort = { point: ep, dir: SIDE_STEP[ea] }
        }
      }
    }
  }

  const pts = [startPort.point, ...dots, endPort.point]
  const path: Point[] = [startPort.point]
  const legs: number[] = []
  const midpoints: ArrowMidpoint[] = []
  const curveCoords: number[] = [startPort.point.x, startPort.point.y]
  const STEPS = 16

  if (dots.length === 0) {
    const p0 = startPort.point
    const p3 = endPort.point
    const dist = Math.hypot(p3.x - p0.x, p3.y - p0.y)
    const offset = Math.max(36, Math.min(140, dist * 0.42))
    const fallbackDir =
      dist > 0
        ? { x: (p3.x - p0.x) / dist, y: (p3.y - p0.y) / dist }
        : { x: 1, y: 0 }
    const d0 = startPort.dir ?? fallbackDir
    const d3 = endPort.dir ?? { x: -fallbackDir.x, y: -fallbackDir.y }
    const c1 = { x: p0.x + d0.x * offset, y: p0.y + d0.y * offset }
    const c2 = { x: p3.x + d3.x * offset, y: p3.y + d3.y * offset }
    curveCoords.push(c1.x, c1.y, c2.x, c2.y, p3.x, p3.y)
    for (let step = 1; step <= STEPS; step += 1) {
      path.push(cubicPoint(p0, c1, c2, p3, step / STEPS))
      legs.push(0)
    }
    midpoints.push({
      point: cubicPoint(p0, c1, c2, p3, 0.5),
      leg: 0,
      span: dist,
    })
  } else {
    for (let leg = 0; leg < pts.length - 1; leg += 1) {
      const p0 = pts[Math.max(0, leg - 1)] as Point
      const p1 = pts[leg] as Point
      const p2 = pts[leg + 1] as Point
      const p3 = pts[Math.min(pts.length - 1, leg + 2)] as Point
      const segDist = Math.hypot(p2.x - p1.x, p2.y - p1.y)
      const c1 =
        leg === 0 && startPort.dir
          ? {
              x: p1.x + startPort.dir.x * Math.min(segDist * 0.35, 80),
              y: p1.y + startPort.dir.y * Math.min(segDist * 0.35, 80),
            }
          : {
              x: p1.x + (p2.x - p0.x) / 6,
              y: p1.y + (p2.y - p0.y) / 6,
            }
      const c2 =
        leg === pts.length - 2 && endPort.dir
          ? {
              x: p2.x + endPort.dir.x * Math.min(segDist * 0.35, 80),
              y: p2.y + endPort.dir.y * Math.min(segDist * 0.35, 80),
            }
          : {
              x: p2.x - (p3.x - p1.x) / 6,
              y: p2.y - (p3.y - p1.y) / 6,
            }
      curveCoords.push(c1.x, c1.y, c2.x, c2.y, p2.x, p2.y)
      for (let step = 1; step <= STEPS; step += 1) {
        path.push(cubicPoint(p1, c1, c2, p2, step / STEPS))
        legs.push(leg)
      }
      midpoints.push({
        point: cubicPoint(p1, c1, c2, p2, 0.5),
        leg,
        span: segDist,
      })
    }
  }
  return {
    route: {
      path,
      legs,
      svgPath: formatCurvedSvgPath(curveCoords, 0, 0),
      midpoints,
      bounds: pathBounds(path),
      segments: [],
    },
    curveCoords,
  }
}

export function routeArrow(
  start: ArrowEnd,
  dots: readonly Point[],
  end: ArrowEnd,
  arrowStyle: CanvasArrowStyle = 'elbow',
): ArrowRoute {
  if (arrowStyle === 'straight') return routeStraightArrow(start, dots, end)
  if (arrowStyle === 'curved') {
    return routeCurvedArrowWithCoords(start, dots, end).route
  }
  const obstacles: Outline[] = []
  if ('object' in start) obstacles.push(start.object)
  if ('object' in end) obstacles.push(end.object)
  const path: Point[] = []
  const legs: number[] = []
  let froms = portsOf(start)
  let incoming = -1
  const legCount = dots.length + 1
  for (let leg = 0; leg < legCount; leg += 1) {
    const tos: Port[] =
      leg < dots.length
        ? [{ point: dots[leg] as Point, side: null, owner: null }]
        : portsOf(end)
    const route = bestRoute(froms, tos, obstacles, incoming)
    if (path.length === 0 && route[0]) path.push(route[0])
    for (let index = 1; index < route.length; index += 1) {
      path.push(route[index] as Point)
      legs.push(leg)
    }
    const last = route[route.length - 1] as Point
    const prev = route[route.length - 2] ?? last
    const nextIncoming = sideOfXY(prev.x, prev.y, last.x, last.y)
    if (nextIncoming >= 0) incoming = nextIncoming
    froms = [{ point: last, side: null, owner: null }]
  }
  const midpoints: ArrowMidpoint[] = []
  for (let index = 0; index + 1 < path.length; index += 1) {
    const from = path[index] as Point
    const to = path[index + 1] as Point
    midpoints.push({
      point: { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 },
      leg: legs[index] ?? index,
      span: Math.abs(to.x - from.x) + Math.abs(to.y - from.y),
    })
  }
  return {
    path,
    legs,
    midpoints,
    bounds: pathBounds(path),
    segments: [],
  }
}

export function arrowRoute(
  arrow: {
    start: string | null
    end: string | null
    points: readonly Point[]
    start_anchor?: CanvasAnchor | null
    end_anchor?: CanvasAnchor | null
    arrow_style?: CanvasArrowStyle
  },
  objects: ReadonlyMap<string, Outline>,
): ArrowRoute | null {
  const start = arrow.start ? objects.get(arrow.start) : undefined
  const end = arrow.end ? objects.get(arrow.end) : undefined
  if (!start || !end || start.shape === 'arrow' || end.shape === 'arrow') {
    return null
  }
  return routeArrow(
    { object: start, anchor: arrow.start_anchor ?? null },
    arrow.points,
    { object: end, anchor: arrow.end_anchor ?? null },
    arrow.arrow_style ?? 'elbow',
  )
}

export function arrowPath(
  arrow: Parameters<typeof arrowRoute>[0],
  objects: ReadonlyMap<string, Outline>,
): Point[] | null {
  return arrowRoute(arrow, objects)?.path ?? null
}
interface CachedEndDeps {
  shape: CanvasShape
  x: number
  y: number
  width: number
  height: number
}

interface ArrowRouteDeps {
  start: CachedEndDeps | null
  end: CachedEndDeps | null
  startAnchor: CanvasAnchor | null
  endAnchor: CanvasAnchor | null
  arrowStyle: CanvasArrowStyle
  points: readonly Point[]
}

interface ArrowRouteCacheEntry {
  deps: ArrowRouteDeps
  route: ArrowRoute | null
  baseDeps: ArrowRouteDeps
  baseRoute: ArrowRoute | null
  baseCurve?: readonly number[]
  simplified: boolean
}

export type ArrowRouteCache = Map<string, ArrowRouteCacheEntry>

interface ResolveArrowRoutesOptions {
  zoom?: number
  detailIds?: ReadonlySet<string>
  previous?: Map<string, ArrowRoute> | null
}

function sameEndDeps(
  prev: CachedEndDeps | null,
  next: Outline | undefined,
): boolean {
  if (!prev) return !next
  if (!next) return false
  return (
    prev.shape === next.shape &&
    prev.x === next.x &&
    prev.y === next.y &&
    prev.width === next.width &&
    prev.height === next.height
  )
}

function sameRoutePoints(
  prev: readonly Point[],
  next: readonly Point[],
): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let index = 0; index < prev.length; index += 1) {
    if (
      prev[index]?.x !== next[index]?.x ||
      prev[index]?.y !== next[index]?.y
    ) {
      return false
    }
  }
  return true
}

function sameArrowRouteDeps(
  prev: ArrowRouteDeps,
  start: Outline | undefined,
  end: Outline | undefined,
  object: Pick<
    CanvasObject,
    'start_anchor' | 'end_anchor' | 'points' | 'arrow_style'
  >,
): boolean {
  return (
    prev.startAnchor === object.start_anchor &&
    prev.endAnchor === object.end_anchor &&
    prev.arrowStyle === object.arrow_style &&
    sameEndDeps(prev.start, start) &&
    sameEndDeps(prev.end, end) &&
    sameRoutePoints(prev.points, object.points)
  )
}

function rigidTranslationDelta(
  base: ArrowRouteDeps,
  start: Outline | undefined,
  end: Outline | undefined,
  object: Pick<
    CanvasObject,
    'start_anchor' | 'end_anchor' | 'points' | 'arrow_style'
  >,
): Point | null {
  if (!base.start || !base.end || !start || !end) return null
  if (
    base.startAnchor !== object.start_anchor ||
    base.endAnchor !== object.end_anchor ||
    base.arrowStyle !== object.arrow_style
  ) {
    return null
  }
  if (
    base.start.shape !== start.shape ||
    base.start.width !== start.width ||
    base.start.height !== start.height ||
    base.end.shape !== end.shape ||
    base.end.width !== end.width ||
    base.end.height !== end.height
  ) {
    return null
  }
  if (base.points.length !== object.points.length) return null
  const dx = start.x - base.start.x
  const dy = start.y - base.start.y
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null
  if (
    !(Math.abs(end.x - base.end.x - dx) <= 1e-9) ||
    !(Math.abs(end.y - base.end.y - dy) <= 1e-9)
  ) {
    return null
  }
  for (let index = 0; index < base.points.length; index += 1) {
    const bp = base.points[index] as Point
    const np = object.points[index] as Point
    if (
      !(Math.abs(np.x - bp.x - dx) <= 1e-9) ||
      !(Math.abs(np.y - bp.y - dy) <= 1e-9)
    ) {
      return null
    }
  }
  return { x: dx, y: dy }
}

function translateArrowRoute(
  base: ArrowRoute,
  dx: number,
  dy: number,
  baseCurve?: readonly number[],
): ArrowRoute {
  const path = new Array<Point>(base.path.length)
  for (let i = 0; i < base.path.length; i += 1) {
    const p = base.path[i] as Point
    path[i] = { x: p.x + dx, y: p.y + dy }
  }
  const midpoints = new Array<ArrowMidpoint>(base.midpoints.length)
  for (let i = 0; i < base.midpoints.length; i += 1) {
    const mp = base.midpoints[i] as ArrowMidpoint
    midpoints[i] = {
      point: { x: mp.point.x + dx, y: mp.point.y + dy },
      leg: mp.leg,
      span: mp.span,
    }
  }
  const bounds = base.bounds
    ? {
        x: base.bounds.x + dx,
        y: base.bounds.y + dy,
        width: base.bounds.width,
        height: base.bounds.height,
      }
    : null
  return {
    path,
    legs: base.legs,
    ...(baseCurve
      ? { svgPath: formatCurvedSvgPath(baseCurve, dx, dy) }
      : base.svgPath !== undefined
        ? { svgPath: base.svgPath }
        : {}),
    midpoints,
    bounds,
    segments: [],
  }
}

function snapshotEndDeps(end: Outline | undefined): CachedEndDeps | null {
  return end
    ? {
        shape: end.shape,
        x: end.x,
        y: end.y,
        width: end.width,
        height: end.height,
      }
    : null
}

function snapshotArrowDeps(
  start: Outline | undefined,
  end: Outline | undefined,
  object: Pick<
    CanvasObject,
    'start_anchor' | 'end_anchor' | 'arrow_style' | 'points'
  >,
): ArrowRouteDeps {
  return {
    start: snapshotEndDeps(start),
    end: snapshotEndDeps(end),
    startAnchor: object.start_anchor,
    endAnchor: object.end_anchor,
    arrowStyle: object.arrow_style,
    points: object.points.map((point) => ({ x: point.x, y: point.y })),
  }
}

function facingAnchors(
  start: Outline,
  startAnchor: CanvasAnchor | null,
  end: Outline,
  endAnchor: CanvasAnchor | null,
): { a: Point; b: Point } {
  let sa = startAnchor
  let ea = endAnchor
  if (!sa || !ea) {
    const scx = start.x + start.width / 2
    const scy = start.y + start.height / 2
    const ecx = end.x + end.width / 2
    const ecy = end.y + end.height / 2
    const dx = ecx - scx
    const dy = ecy - scy
    if (Math.abs(dx) >= Math.abs(dy)) {
      if (!sa) sa = dx >= 0 ? 'e' : 'w'
      if (!ea) ea = dx >= 0 ? 'w' : 'e'
    } else {
      if (!sa) sa = dy >= 0 ? 's' : 'n'
      if (!ea) ea = dy >= 0 ? 'n' : 's'
    }
  }
  return { a: anchorPoint(start, sa), b: anchorPoint(end, ea) }
}

export function arrowEndpointSpan(
  start: Outline,
  startAnchor: CanvasAnchor | null,
  end: Outline,
  endAnchor: CanvasAnchor | null,
): number {
  const { a, b } = facingAnchors(start, startAnchor, end, endAnchor)
  return Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y))
}

export function routeSimplifiedElbowArrow(
  start: Outline,
  startAnchor: CanvasAnchor | null,
  end: Outline,
  endAnchor: CanvasAnchor | null,
): ArrowRoute {
  const { a, b } = facingAnchors(start, startAnchor, end, endAnchor)
  const path: Point[] = [a, b]
  return {
    path,
    legs: [0],
    midpoints: [],
    bounds: pathBounds(path),
    segments: [],
  }
}

export function resolveCachedArrowRoutes(
  cache: ArrowRouteCache,
  objects: readonly Pick<
    CanvasObject,
    | 'id'
    | 'shape'
    | 'start'
    | 'end'
    | 'start_anchor'
    | 'end_anchor'
    | 'arrow_style'
    | 'points'
  >[],
  outlines: ReadonlyMap<string, Outline>,
  options?: ResolveArrowRoutesOptions,
): Map<string, ArrowRoute> {
  const previous = options?.previous ?? null
  let changed = previous === null
  let arrowCount = 0
  let routedCount = 0
  for (const object of objects) {
    if (object.shape !== 'arrow') continue
    arrowCount += 1
    const start = object.start ? outlines.get(object.start) : undefined
    const end = object.end ? outlines.get(object.end) : undefined
    let simplifyElbow = false
    if (
      options?.zoom !== undefined &&
      object.arrow_style === 'elbow' &&
      object.points.length === 0 &&
      start &&
      end &&
      start.shape !== 'arrow' &&
      end.shape !== 'arrow'
    ) {
      const preserveDetail = options.detailIds?.has(object.id) ?? false
      const span = arrowEndpointSpan(
        start,
        object.start_anchor ?? null,
        end,
        object.end_anchor ?? null,
      )
      simplifyElbow = resolveArrowElbowSimplified(
        span,
        false,
        options.zoom,
        preserveDetail,
      )
    }
    let cached = cache.get(object.id)
    if (
      !cached ||
      cached.simplified !== simplifyElbow ||
      !sameArrowRouteDeps(cached.deps, start, end, object)
    ) {
      changed = true
      const shift =
        cached?.baseRoute &&
        cached.simplified === simplifyElbow &&
        rigidTranslationDelta(cached.baseDeps, start, end, object)
      if (cached?.baseRoute && shift) {
        const translated = translateArrowRoute(
          cached.baseRoute,
          shift.x,
          shift.y,
          cached.baseCurve,
        )
        cached = {
          deps: snapshotArrowDeps(start, end, object),
          route: translated,
          baseDeps: cached.baseDeps,
          baseRoute: cached.baseRoute,
          ...(cached.baseCurve ? { baseCurve: cached.baseCurve } : {}),
          simplified: simplifyElbow,
        }
        cache.set(object.id, cached)
      } else {
        const deps = snapshotArrowDeps(start, end, object)
        let route: ArrowRoute | null = null
        let baseCurve: number[] | undefined
        if (start && end && start.shape !== 'arrow' && end.shape !== 'arrow') {
          if (simplifyElbow) {
            route = routeSimplifiedElbowArrow(
              start,
              object.start_anchor ?? null,
              end,
              object.end_anchor ?? null,
            )
          } else if (object.arrow_style === 'curved') {
            const curved = routeCurvedArrowWithCoords(
              { object: start, anchor: object.start_anchor ?? null },
              object.points,
              { object: end, anchor: object.end_anchor ?? null },
            )
            route = curved.route
            baseCurve = curved.curveCoords
          } else {
            route = routeArrow(
              { object: start, anchor: object.start_anchor ?? null },
              object.points,
              { object: end, anchor: object.end_anchor ?? null },
              object.arrow_style ?? 'elbow',
            )
          }
        }
        cached = {
          deps,
          route,
          baseDeps: deps,
          baseRoute: route,
          ...(baseCurve ? { baseCurve } : {}),
          simplified: simplifyElbow,
        }
        cache.set(object.id, cached)
      }
    }
    if (cached.route) {
      routedCount += 1
      if (!changed && previous !== null && previous.get(object.id) !== cached.route) {
        changed = true
      }
    }
  }
  if (cache.size > arrowCount) {
    changed = true
    const seen = new Set<string>()
    for (const object of objects) {
      if (object.shape === 'arrow') seen.add(object.id)
    }
    for (const id of cache.keys()) {
      if (!seen.has(id)) cache.delete(id)
    }
  }
  if (!changed && previous !== null && previous.size === routedCount) {
    return previous
  }
  const lines = new Map<string, ArrowRoute>()
  for (const object of objects) {
    if (object.shape !== 'arrow') continue
    const route = cache.get(object.id)?.route
    if (route) lines.set(object.id, route)
  }
  return lines
}

function distanceToSegment(a: Point, b: Point, point: Point): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lengthSquared = dx * dx + dy * dy
  const along =
    lengthSquared === 0
      ? 0
      : Math.min(
          1,
          Math.max(
            0,
            ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared,
          ),
        )
  return Math.hypot(point.x - (a.x + dx * along), point.y - (a.y + dy * along))
}

export function distanceToPath(path: readonly Point[], point: Point): number {
  let nearest = Number.POSITIVE_INFINITY
  for (let index = 0; index + 1 < path.length; index += 1) {
    nearest = Math.min(
      nearest,
      distanceToSegment(path[index] as Point, path[index + 1] as Point, point),
    )
  }
  return nearest
}

export interface PathSegment extends Point {
  length: number

  angle: number
}

export function pathSegments(path: readonly Point[]): PathSegment[] {
  const segments: PathSegment[] = []
  for (let index = 0; index + 1 < path.length; index += 1) {
    const a = path[index] as Point
    const b = path[index + 1] as Point
    segments.push({
      x: a.x,
      y: a.y,
      length: Math.hypot(b.x - a.x, b.y - a.y),
      angle: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI,
    })
  }
  return segments
}

export function arrowHead(
  path: readonly Point[],
  strokeWidth: number,
): PathSegment[] {
  const tip = path[path.length - 1]
  const before = path[path.length - 2]
  if (!tip || !before) return []
  const back = (Math.atan2(before.y - tip.y, before.x - tip.x) * 180) / Math.PI
  const length = 8 + strokeWidth * 2
  return [-26, 26].map((spread) => ({
    x: tip.x,
    y: tip.y,
    length,
    angle: back + spread,
  }))
}

export function arrowRenderStrokeWidth(
  strokeWidth: number,
  zoom: number,
): number {
  if (strokeWidth <= 0) return 0
  const safeZoom = Math.max(zoom, 0.01)
  const minScreenPx = 1 + Math.max(0, 1 - safeZoom) * 0.5
  return Math.max(strokeWidth, minScreenPx / safeZoom)
}

export function arrowDashArray(
  strokeStyle: 'solid' | 'dashed' | 'dotted' | 'none',
  strokeWidth: number,
): string | undefined {
  if (strokeStyle === 'dashed') {
    return `${strokeWidth * 3.5} ${strokeWidth * 2.5}`
  }
  if (strokeStyle === 'dotted') {
    return `${Math.max(0.1, strokeWidth * 0.1)} ${strokeWidth * 2.4}`
  }
  return undefined
}

export function arrowPolylineSvgPath(path: readonly Point[]): string {
  if (path.length === 0) return ''
  const first = path[0] as Point
  let out = `M ${first.x} ${first.y}`
  for (let index = 1; index < path.length; index += 1) {
    const point = path[index] as Point
    out += ` L ${point.x} ${point.y}`
  }
  return out
}

export function arrowHeadSvgPath(
  path: readonly Point[],
  strokeWidth: number,
): string {
  const tip = path[path.length - 1]
  const before = path[path.length - 2]
  if (!tip || !before) return ''
  const tipDx = tip.x - before.x
  const tipDy = tip.y - before.y
  if (Math.hypot(tipDx, tipDy) <= 0.001) return ''
  const rawLength = 8 + strokeWidth * 2
  const minTotal = rawLength / 0.75
  let totalLength = 0
  for (let index = 1; index < path.length; index += 1) {
    const prev = path[index - 1] as Point
    const curr = path[index] as Point
    totalLength += Math.hypot(curr.x - prev.x, curr.y - prev.y)
    if (totalLength >= minTotal) break
  }
  const back = Math.atan2(before.y - tip.y, before.x - tip.x)
  const spread = (26 * Math.PI) / 180
  const length = Math.min(rawLength, Math.max(8, totalLength * 0.75))
  const leftX = roundCanvas(tip.x + Math.cos(back - spread) * length)
  const leftY = roundCanvas(tip.y + Math.sin(back - spread) * length)
  const rightX = roundCanvas(tip.x + Math.cos(back + spread) * length)
  const rightY = roundCanvas(tip.y + Math.sin(back + spread) * length)
  return `M ${leftX} ${leftY} L ${roundCanvas(tip.x)} ${roundCanvas(tip.y)} L ${rightX} ${rightY}`
}

export function arrowSvgBox(bounds: Rect | null, strokeWidth: number): Rect {
  const pad = Math.ceil(12 + strokeWidth * 3)
  if (!bounds) {
    return { x: -pad, y: -pad, width: pad * 2, height: pad * 2 }
  }
  return {
    x: bounds.x - pad,
    y: bounds.y - pad,
    width: Math.max(1, bounds.width + pad * 2),
    height: Math.max(1, bounds.height + pad * 2),
  }
}

export const CANVAS_SNAP_TOLERANCE_PX = 6

export interface CanvasSnapGuide {
  axis: 'x' | 'y'
  at: number
  from: number
  to: number
}

interface CanvasSnapResult {
  dx: number
  dy: number
  guides: CanvasSnapGuide[]
}

function snapAxis(
  movingEdges: readonly [number, number],
  movingCenter: number,
  movingPerpStart: number,
  movingPerpEnd: number,
  targets: readonly Rect[],
  axis: 'x' | 'y',
  tolerance: number,
): { delta: number; at: number | null; matchedCenter: boolean } {
  let bestDist = tolerance + 0.001
  let bestGap = Number.POSITIVE_INFINITY
  let bestDelta = 0
  let bestAt: number | null = null
  let bestCenter = false

  for (const target of targets) {
    const targetStart = axis === 'x' ? target.x : target.y
    const targetSize = axis === 'x' ? target.width : target.height
    const targetEnd = targetStart + targetSize
    const targetCenter = targetStart + targetSize / 2
    const targetPerpStart = axis === 'x' ? target.y : target.x
    const targetPerpEnd =
      targetPerpStart + (axis === 'x' ? target.height : target.width)
    const gap = Math.max(
      0,
      movingPerpStart - targetPerpEnd,
      targetPerpStart - movingPerpEnd,
    )

    const tryCandidate = (
      movingCoord: number,
      targetCoord: number,
      isCenter: boolean,
    ): void => {
      const delta = targetCoord - movingCoord
      const dist = Math.abs(delta)
      if (dist > tolerance) return
      if (
        dist < bestDist - 0.01 ||
        (Math.abs(dist - bestDist) <= 0.01 && gap < bestGap)
      ) {
        bestDist = dist
        bestGap = gap
        bestDelta = delta
        bestAt = targetCoord
        bestCenter = isCenter
      }
    }

    tryCandidate(movingEdges[0], targetStart, false)
    tryCandidate(movingEdges[0], targetEnd, false)
    tryCandidate(movingEdges[1], targetStart, false)
    tryCandidate(movingEdges[1], targetEnd, false)
    tryCandidate(movingCenter, targetCenter, true)
  }

  return { delta: bestDelta, at: bestAt, matchedCenter: bestCenter }
}

export function snapRectToTargets(
  moving: Rect,
  targets: readonly Rect[],
  tolerance: number,
): CanvasSnapResult {
  if (targets.length === 0 || tolerance <= 0) {
    return { dx: 0, dy: 0, guides: [] }
  }
  const snapX = snapAxis(
    [moving.x, moving.x + moving.width],
    moving.x + moving.width / 2,
    moving.y,
    moving.y + moving.height,
    targets,
    'x',
    tolerance,
  )
  const snapY = snapAxis(
    [moving.y, moving.y + moving.height],
    moving.y + moving.height / 2,
    moving.x,
    moving.x + moving.width,
    targets,
    'y',
    tolerance,
  )

  const snappedX = moving.x + snapX.delta
  const snappedY = moving.y + snapY.delta
  const guides: CanvasSnapGuide[] = []
  const epsilon = 0.5

  if (snapX.at !== null) {
    let from = snappedY
    let to = snappedY + moving.height
    for (const target of targets) {
      const matches = snapX.matchedCenter
        ? Math.abs(target.x + target.width / 2 - snapX.at) <= epsilon
        : Math.abs(target.x - snapX.at) <= epsilon ||
          Math.abs(target.x + target.width - snapX.at) <= epsilon
      if (!matches) continue
      from = Math.min(from, target.y)
      to = Math.max(to, target.y + target.height)
    }
    guides.push({
      axis: 'x',
      at: roundCanvas(snapX.at),
      from: roundCanvas(from),
      to: roundCanvas(to),
    })
  }

  if (snapY.at !== null) {
    let from = snappedX
    let to = snappedX + moving.width
    for (const target of targets) {
      const matches = snapY.matchedCenter
        ? Math.abs(target.y + target.height / 2 - snapY.at) <= epsilon
        : Math.abs(target.y - snapY.at) <= epsilon ||
          Math.abs(target.y + target.height - snapY.at) <= epsilon
      if (!matches) continue
      from = Math.min(from, target.x)
      to = Math.max(to, target.x + target.width)
    }
    guides.push({
      axis: 'y',
      at: roundCanvas(snapY.at),
      from: roundCanvas(from),
      to: roundCanvas(to),
    })
  }

  return {
    dx: snapX.at !== null ? snapX.delta : 0,
    dy: snapY.at !== null ? snapY.delta : 0,
    guides,
  }
}

export function pathBounds(path: readonly Point[]): Rect | null {
  if (path.length === 0) return null
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const point of path) {
    if (point.x < left) left = point.x
    if (point.y < top) top = point.y
    if (point.x > right) right = point.x
    if (point.y > bottom) bottom = point.y
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

export function diamondClipPaths(
  width: number,
  height: number,
  strokeWidth: number,
): { stroke: string; fill: string | null } {
  const a = width / 2
  const b = height / 2
  const point = (x: number, y: number) =>
    `${roundCanvas(x)}px ${roundCanvas(y)}px`
  const outline = (inset: { x: number; y: number }) => [
    point(a, inset.y),
    point(width - inset.x, b),
    point(a, height - inset.y),
    point(inset.x, b),
  ]
  const outer = outline({ x: 0, y: 0 })
  const side = Math.hypot(a, b)
  const inset =
    a > 0 && b > 0
      ? { x: (strokeWidth * side) / b, y: (strokeWidth * side) / a }
      : { x: a, y: b }
  if (strokeWidth <= 0) {
    return { stroke: 'polygon(0 0)', fill: `polygon(${outer.join(', ')})` }
  }
  if (inset.x >= a || inset.y >= b) {
    return { stroke: `polygon(${outer.join(', ')})`, fill: null }
  }
  const inner = outline(inset)
  return {
    stroke: `polygon(evenodd, ${[...outer, outer[0], ...inner, inner[0]].join(', ')})`,
    fill: `polygon(${inner.join(', ')})`,
  }
}

export function resizeRect(
  rect: Rect,
  handle: CanvasHandle,
  dx: number,
  dy: number,
  keepAspect = false,
): Rect {
  let left = rect.x
  let top = rect.y
  let right = rect.x + rect.width
  let bottom = rect.y + rect.height
  if (handle.includes('w')) left = Math.min(left + dx, right - CANVAS_MIN_SIZE)
  if (handle.includes('e')) right = Math.max(right + dx, left + CANVAS_MIN_SIZE)
  if (handle.includes('n')) top = Math.min(top + dy, bottom - CANVAS_MIN_SIZE)
  if (handle.includes('s'))
    bottom = Math.max(bottom + dy, top + CANVAS_MIN_SIZE)
  if (keepAspect && handle.length === 2 && rect.width > 0 && rect.height > 0) {
    const scale = Math.max(
      (right - left) / rect.width,
      (bottom - top) / rect.height,
    )
    const width = rect.width * scale
    const height = rect.height * scale
    if (handle.includes('w')) left = right - width
    else right = left + width
    if (handle.includes('n')) top = bottom - height
    else bottom = top + height
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

export function atLeastSize(
  rect: Rect,
  min: { width: number; height: number },
  handle: CanvasHandle,
): Rect {
  const next = { ...rect }
  if (next.width < min.width) {
    if (handle.includes('w')) next.x = rect.x + rect.width - min.width
    next.width = min.width
  }
  if (next.height < min.height) {
    if (handle.includes('n')) next.y = rect.y + rect.height - min.height
    next.height = min.height
  }
  return next
}

export function scaleBlockRect(
  rect: Rect,
  handle: CanvasHandle,
  dx: number,
  dy: number,
  scales: readonly number[],
): { box: Rect; factor: number } {
  const dragged = resizeRect(rect, handle, dx, dy, true)
  let factor = rect.width > 0 ? dragged.width / rect.width : 1
  if (scales.length > 0) {
    factor = Math.min(
      CANVAS_MAX_SCALE / Math.max(...scales),
      Math.max(CANVAS_MIN_SCALE / Math.min(...scales), factor),
    )
  }
  const width = rect.width * factor
  const height = rect.height * factor
  return {
    box: {
      x: handle.includes('w') ? rect.x + rect.width - width : rect.x,
      y: handle.includes('n') ? rect.y + rect.height - height : rect.y,
      width,
      height,
    },
    factor,
  }
}

export function scaleBlockSideRect(
  rect: Rect,
  handle: 'n' | 'e' | 's' | 'w',
  dx: number,
  dy: number,
  scales: readonly number[],
): { box: Rect; factor: number } {
  const horizontal = handle === 'e' || handle === 'w'
  const rawSize = horizontal
    ? handle === 'e'
      ? rect.width + dx
      : rect.width - dx
    : handle === 's'
      ? rect.height + dy
      : rect.height - dy
  const baseSize = horizontal ? rect.width : rect.height
  const minFactor = Math.max(
    rect.width > 0 ? CANVAS_MIN_SIZE / rect.width : 0,
    rect.height > 0 ? CANVAS_MIN_SIZE / rect.height : 0,
  )
  let factor = baseSize > 0 ? Math.max(minFactor, rawSize / baseSize) : 1
  if (scales.length > 0) {
    factor = Math.min(
      CANVAS_MAX_SCALE / Math.max(...scales),
      Math.max(CANVAS_MIN_SCALE / Math.min(...scales), minFactor, factor),
    )
  }
  const width = rect.width * factor
  const height = rect.height * factor
  return {
    box: {
      x:
        handle === 'w'
          ? rect.x + rect.width - width
          : handle === 'e'
            ? rect.x
            : rect.x + (rect.width - width) / 2,
      y:
        handle === 'n'
          ? rect.y + rect.height - height
          : handle === 's'
            ? rect.y
            : rect.y + (rect.height - height) / 2,
      width,
      height,
    },
    factor,
  }
}

export function scaleRectInto(rect: Rect, from: Rect, to: Rect): Rect {
  const scaleX = from.width > 0 ? to.width / from.width : 1
  const scaleY = from.height > 0 ? to.height / from.height : 1
  return {
    x: to.x + (rect.x - from.x) * scaleX,
    y: to.y + (rect.y - from.y) * scaleY,
    width: Math.max(CANVAS_MIN_SIZE, rect.width * scaleX),
    height: Math.max(CANVAS_MIN_SIZE, rect.height * scaleY),
  }
}

export function fitTextBox(
  box: Rect,
  size: { width: number; height: number },
  align: CanvasValues['text_align'],
  valign: CanvasValues['text_valign'],
): Rect {
  const across = { left: 0, center: 0.5, right: 1 }[align]
  const down = { top: 0, middle: 0.5, bottom: 1 }[valign]
  return {
    x: box.x + (box.width - size.width) * across,
    y: box.y + (box.height - size.height) * down,
    width: size.width,
    height: size.height,
  }
}
