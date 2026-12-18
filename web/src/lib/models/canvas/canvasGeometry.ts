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

const OPPOSITE: Record<Side, Side> = { n: 's', e: 'w', s: 'n', w: 'e' }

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

function moved(point: Point, side: Side, distance: number): Point {
  const step = SIDE_STEP[side]
  return { x: point.x + step.x * distance, y: point.y + step.y * distance }
}

function portsOf(end: ArrowEnd): Port[] {
  if (!('object' in end)) return [{ point: end, side: null, owner: null }]
  const anchors = end.anchor ? [end.anchor] : (['n', 'e', 's', 'w'] as const)
  return anchors.flatMap((anchor) =>
    ANCHOR_SIDES[anchor].map((side) => ({
      point: anchorPoint(end.object, anchor),
      side,
      owner: end.object,
    })),
  )
}
const ROUTE_STUB = 20
const ROUTE_CLEAR = 12
const ROUTE_TURN = 24
const ROUTE_HUG = 200
const ROUTE_FAULT = 100_000

function sideOf(a: Point, b: Point): Side | null {
  if (a.x === b.x && a.y === b.y) return null
  if (Math.abs(b.x - a.x) >= Math.abs(b.y - a.y)) return b.x > a.x ? 'e' : 'w'
  return b.y > a.y ? 's' : 'n'
}

function simplified(route: readonly Point[]): Point[] {
  const kept: Point[] = []
  for (const point of route) {
    const last = kept[kept.length - 1]
    if (last && last.x === point.x && last.y === point.y) continue
    const before = kept[kept.length - 2]
    if (before && last && sideOf(before, last) === sideOf(last, point)) {
      kept[kept.length - 1] = point
      continue
    }
    kept.push(point)
  }
  return kept
}

function crosses(a: Point, b: Point, object: Outline, margin: number): boolean {
  const halfWidth = object.width / 2 + margin
  const halfHeight = object.height / 2 + margin
  if (halfWidth <= 0 || halfHeight <= 0) return false
  const center = centerOf(object)
  const horizontal = a.y === b.y
  const across = horizontal
    ? Math.abs(a.y - center.y) / halfHeight
    : Math.abs(a.x - center.x) / halfWidth
  if (across >= 1) return false
  let reach = horizontal ? halfWidth : halfHeight
  if (object.shape === 'ellipse') reach *= Math.sqrt(1 - across * across)
  else if (object.shape === 'diamond') reach *= 1 - across
  const middle = horizontal ? center.x : center.y
  const from = horizontal ? Math.min(a.x, b.x) : Math.min(a.y, b.y)
  const to = horizontal ? Math.max(a.x, b.x) : Math.max(a.y, b.y)
  const slack = 0.5
  return to > middle - reach + slack && from < middle + reach - slack
}

function candidateRoutes(a: Port, b: Port, around: Rect | null): Point[][] {
  const aOut = a.side ? moved(a.point, a.side, ROUTE_STUB) : a.point
  const bOut = b.side ? moved(b.point, b.side, ROUTE_STUB) : b.point
  const xs = new Set([(a.point.x + b.point.x) / 2, (aOut.x + bOut.x) / 2])
  const ys = new Set([(a.point.y + b.point.y) / 2, (aOut.y + bOut.y) / 2])
  if (around) {
    xs.add(around.x - ROUTE_STUB)
    xs.add(around.x + around.width + ROUTE_STUB)
    ys.add(around.y - ROUTE_STUB)
    ys.add(around.y + around.height + ROUTE_STUB)
  }
  const routes: Point[][] = []
  for (const [from, to] of [
    [a.point, b.point],
    [aOut, bOut],
  ] as const) {
    const inner: Point[][] = [
      [from, { x: to.x, y: from.y }, to],
      [from, { x: from.x, y: to.y }, to],
    ]
    for (const x of xs) inner.push([from, { x, y: from.y }, { x, y: to.y }, to])
    for (const y of ys) inner.push([from, { x: from.x, y }, { x: to.x, y }, to])
    for (const route of inner) {
      routes.push(simplified([a.point, ...route, b.point]))
    }
  }
  return routes
}

function routeCost(
  route: readonly Point[],
  a: Port,
  b: Port,
  obstacles: readonly Outline[],
  incoming: Side | null,
): number {
  const count = route.length - 1
  if (count < 1) return ROUTE_FAULT * 10
  let cost = ROUTE_TURN * (count - 1)
  let previous: Side | null = incoming
  for (let index = 0; index < count; index += 1) {
    const from = route[index] as Point
    const to = route[index + 1] as Point
    const side = sideOf(from, to) as Side
    cost += Math.abs(to.x - from.x) + Math.abs(to.y - from.y)
    if (index === 0 && a.side && side !== a.side) cost += ROUTE_FAULT
    if (index === count - 1 && b.side && side !== OPPOSITE[b.side]) {
      cost += ROUTE_FAULT
    }
    if (previous && side === OPPOSITE[previous]) cost += ROUTE_FAULT
    previous = side
    for (const object of obstacles) {
      if (index === 0 && object === a.owner) continue
      if (index === count - 1 && object === b.owner) continue
      if (crosses(from, to, object, 0)) cost += ROUTE_FAULT
      else if (crosses(from, to, object, ROUTE_CLEAR)) cost += ROUTE_HUG
    }
  }
  return cost
}

function bestRoute(
  froms: readonly Port[],
  tos: readonly Port[],
  obstacles: readonly Outline[],
  incoming: Side | null,
): Point[] {
  const around = boundsOf(obstacles)
  let best: Point[] | null = null
  let lowest = Number.POSITIVE_INFINITY
  for (const a of froms) {
    for (const b of tos) {
      for (const route of candidateRoutes(a, b, around)) {
        const cost = routeCost(route, a, b, obstacles, incoming)
        if (cost < lowest) {
          best = route
          lowest = cost
        }
      }
    }
  }
  const from = froms[0]?.point ?? { x: 0, y: 0 }
  return best ?? [from, tos[0]?.point ?? from]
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
    segments: pathSegments(path),
  }
}

function routeCurvedArrow(
  start: ArrowEnd,
  dots: readonly Point[],
  end: ArrowEnd,
): ArrowRoute {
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
  const commands: string[] = [
    `M ${roundCanvas(startPort.point.x)} ${roundCanvas(startPort.point.y)}`,
  ]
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
    commands.push(
      `C ${roundCanvas(c1.x)} ${roundCanvas(c1.y)}, ${roundCanvas(c2.x)} ${roundCanvas(c2.y)}, ${roundCanvas(p3.x)} ${roundCanvas(p3.y)}`,
    )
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
      commands.push(
        `C ${roundCanvas(c1.x)} ${roundCanvas(c1.y)}, ${roundCanvas(c2.x)} ${roundCanvas(c2.y)}, ${roundCanvas(p2.x)} ${roundCanvas(p2.y)}`,
      )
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
    path,
    legs,
    svgPath: commands.join(' '),
    midpoints,
    bounds: pathBounds(path),
    segments: [],
  }
}

export function routeArrow(
  start: ArrowEnd,
  dots: readonly Point[],
  end: ArrowEnd,
  arrowStyle: CanvasArrowStyle = 'elbow',
): ArrowRoute {
  if (arrowStyle === 'straight') return routeStraightArrow(start, dots, end)
  if (arrowStyle === 'curved') return routeCurvedArrow(start, dots, end)
  const obstacles = [start, end].flatMap((entry) =>
    'object' in entry ? [entry.object] : [],
  )
  const stops = [
    ...dots.map((dot) => [{ point: dot, side: null, owner: null }]),
    portsOf(end),
  ]
  const path: Point[] = []
  const legs: number[] = []
  let froms = portsOf(start)
  let incoming: Side | null = null
  stops.forEach((tos, leg) => {
    const route = bestRoute(froms, tos, obstacles, incoming)
    if (path.length === 0 && route[0]) path.push(route[0])
    for (let index = 1; index < route.length; index += 1) {
      path.push(route[index] as Point)
      legs.push(leg)
    }
    const last = route[route.length - 1] as Point
    incoming = sideOf(route[route.length - 2] ?? last, last) ?? incoming
    froms = [{ point: last, side: null, owner: null }]
  })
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
    segments: pathSegments(path),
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

export type ArrowRouteCache = Map<
  string,
  { deps: ArrowRouteDeps; route: ArrowRoute | null }
>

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
): Map<string, ArrowRoute> {
  const lines = new Map<string, ArrowRoute>()
  const seen = new Set<string>()
  for (const object of objects) {
    if (object.shape !== 'arrow') continue
    seen.add(object.id)
    const start = object.start ? outlines.get(object.start) : undefined
    const end = object.end ? outlines.get(object.end) : undefined
    let cached = cache.get(object.id)
    if (!cached || !sameArrowRouteDeps(cached.deps, start, end, object)) {
      cached = {
        deps: {
          start: snapshotEndDeps(start),
          end: snapshotEndDeps(end),
          startAnchor: object.start_anchor,
          endAnchor: object.end_anchor,
          arrowStyle: object.arrow_style,
          points: object.points.map((point) => ({ x: point.x, y: point.y })),
        },
        route: arrowRoute(object, outlines),
      }
      cache.set(object.id, cached)
    }
    if (cached.route) lines.set(object.id, cached.route)
  }
  for (const id of cache.keys()) {
    if (!seen.has(id)) cache.delete(id)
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
  return path
    .map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${point.y}`)
    .join(' ')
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
  let totalLength = 0
  for (let index = 1; index < path.length; index += 1) {
    const prev = path[index - 1] as Point
    const curr = path[index] as Point
    totalLength += Math.hypot(curr.x - prev.x, curr.y - prev.y)
  }
  const back = Math.atan2(before.y - tip.y, before.x - tip.x)
  const spread = (26 * Math.PI) / 180
  const rawLength = 8 + strokeWidth * 2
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

export function diamondCorners(rect: Rect, inset = 0): Point[] {
  const a = rect.width / 2
  const b = rect.height / 2
  const side = Math.hypot(a, b)
  const x = a > 0 && b > 0 ? Math.min(a, (inset * side) / b) : 0
  const y = a > 0 && b > 0 ? Math.min(b, (inset * side) / a) : 0
  return [
    { x: rect.x + a, y: rect.y + y },
    { x: rect.x + rect.width - x, y: rect.y + b },
    { x: rect.x + a, y: rect.y + rect.height - y },
    { x: rect.x + x, y: rect.y + b },
  ]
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
