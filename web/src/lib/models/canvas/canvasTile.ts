import { boundsOf } from './canvasGeometry'
import { type Point, type Rect, roundCanvas } from './canvasTypes'

export const CANVAS_TILE_GAP = 16

const OVERLAP_EPS = 1e-4

export function rectsOverlapWithGap(a: Rect, b: Rect, gap = 0): boolean {
  return (
    a.x < b.x + b.width + gap - OVERLAP_EPS &&
    a.x + a.width + gap - OVERLAP_EPS > b.x &&
    a.y < b.y + b.height + gap - OVERLAP_EPS &&
    a.y + a.height + gap - OVERLAP_EPS > b.y
  )
}

export function tileRects(
  center: Point,
  sizes: ReadonlyArray<{ width: number; height: number }>,
  gap = CANVAS_TILE_GAP,
): Rect[] {
  if (sizes.length === 0) return []
  if (sizes.length === 1) {
    const only = sizes[0]
    return [
      {
        x: roundCanvas(center.x - only.width / 2),
        y: roundCanvas(center.y - only.height / 2),
        width: only.width,
        height: only.height,
      },
    ]
  }

  const cols = Math.ceil(Math.sqrt(sizes.length))
  const rows: Array<{
    sizes: ReadonlyArray<{ width: number; height: number }>
    width: number
    height: number
  }> = []

  for (let start = 0; start < sizes.length; start += cols) {
    const slice = sizes.slice(start, start + cols)
    let width = 0
    let height = 0
    for (let index = 0; index < slice.length; index += 1) {
      const item = slice[index]
      width += item.width
      if (index > 0) width += gap
      if (item.height > height) height = item.height
    }
    rows.push({ sizes: slice, width, height })
  }

  let totalHeight = 0
  for (let index = 0; index < rows.length; index += 1) {
    totalHeight += rows[index].height
    if (index > 0) totalHeight += gap
  }

  const out: Rect[] = []
  let rowY = roundCanvas(center.y - totalHeight / 2)
  for (const row of rows) {
    let cursorX = roundCanvas(center.x - row.width / 2)
    for (const size of row.sizes) {
      out.push({
        x: cursorX,
        y: roundCanvas(rowY + (row.height - size.height) / 2),
        width: size.width,
        height: size.height,
      })
      cursorX = roundCanvas(cursorX + size.width + gap)
    }
    rowY = roundCanvas(rowY + row.height + gap)
  }
  return out
}

function anyRectOverlaps(
  rects: readonly Rect[],
  dx: number,
  dy: number,
  obstacles: readonly Rect[],
  gap: number,
): boolean {
  for (const rect of rects) {
    const moved: Rect = {
      x: rect.x + dx,
      y: rect.y + dy,
      width: rect.width,
      height: rect.height,
    }
    for (const obstacle of obstacles) {
      if (rectsOverlapWithGap(moved, obstacle, gap)) return true
    }
  }
  return false
}

function directionRank(dx: number, dy: number): number {
  if (dx > 0 && Math.abs(dy) < OVERLAP_EPS) return 0
  if (Math.abs(dx) < OVERLAP_EPS && dy > 0) return 1
  if (dx < 0 && Math.abs(dy) < OVERLAP_EPS) return 2
  if (Math.abs(dx) < OVERLAP_EPS && dy < 0) return 3
  return 4
}

export function shiftRectsAvoidingObstacles(
  rects: readonly Rect[],
  obstacles: readonly Rect[],
  gap = CANVAS_TILE_GAP,
): Rect[] {
  if (rects.length === 0 || obstacles.length === 0) return [...rects]
  if (!anyRectOverlaps(rects, 0, 0, obstacles, gap)) return [...rects]

  const box = boundsOf(rects)
  if (!box) return [...rects]

  const candidates: Array<{ dx: number; dy: number; distSq: number }> = []
  const seen = new Set<string>()
  const addCandidate = (rawDx: number, rawDy: number): void => {
    const dx = roundCanvas(rawDx)
    const dy = roundCanvas(rawDy)
    const key = `${dx},${dy}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ dx, dy, distSq: dx * dx + dy * dy })
  }

  for (const obs of obstacles) {
    const rightDx = obs.x + obs.width + gap - box.x
    const leftDx = obs.x - gap - box.width - box.x
    const belowDy = obs.y + obs.height + gap - box.y
    const aboveDy = obs.y - gap - box.height - box.y
    const topAlignDy = obs.y - box.y
    const bottomAlignDy = obs.y + obs.height - box.height - box.y
    const leftAlignDx = obs.x - box.x
    const rightAlignDx = obs.x + obs.width - box.width - box.x

    addCandidate(rightDx, 0)
    addCandidate(0, belowDy)
    addCandidate(leftDx, 0)
    addCandidate(0, aboveDy)

    addCandidate(rightDx, topAlignDy)
    addCandidate(rightDx, bottomAlignDy)
    addCandidate(leftDx, topAlignDy)
    addCandidate(leftDx, bottomAlignDy)
    addCandidate(leftAlignDx, belowDy)
    addCandidate(rightAlignDx, belowDy)
    addCandidate(leftAlignDx, aboveDy)
    addCandidate(rightAlignDx, aboveDy)
  }

  candidates.sort((left, right) => {
    if (Math.abs(left.distSq - right.distSq) > 1e-3) {
      return left.distSq - right.distSq
    }
    const rankDiff =
      directionRank(left.dx, left.dy) - directionRank(right.dx, right.dy)
    if (rankDiff !== 0) return rankDiff
    if (left.dy !== right.dy) return left.dy - right.dy
    return left.dx - right.dx
  })

  for (const candidate of candidates) {
    if (!anyRectOverlaps(rects, candidate.dx, candidate.dy, obstacles, gap)) {
      return rects.map((rect) => ({
        x: roundCanvas(rect.x + candidate.dx),
        y: roundCanvas(rect.y + candidate.dy),
        width: rect.width,
        height: rect.height,
      }))
    }
  }

  const obsBounds = boundsOf(obstacles)
  if (!obsBounds) return [...rects]

  const fallbacks = [
    { dx: roundCanvas(obsBounds.x + obsBounds.width + gap - box.x), dy: 0 },
    { dx: 0, dy: roundCanvas(obsBounds.y + obsBounds.height + gap - box.y) },
    { dx: roundCanvas(obsBounds.x - gap - box.width - box.x), dy: 0 },
    { dx: 0, dy: roundCanvas(obsBounds.y - gap - box.height - box.y) },
  ]
  fallbacks.sort((left, right) => {
    const leftDist = left.dx * left.dx + left.dy * left.dy
    const rightDist = right.dx * right.dx + right.dy * right.dy
    if (Math.abs(leftDist - rightDist) > 1e-3) return leftDist - rightDist
    return directionRank(left.dx, left.dy) - directionRank(right.dx, right.dy)
  })
  const chosen = fallbacks[0]
  return rects.map((rect) => ({
    x: roundCanvas(rect.x + chosen.dx),
    y: roundCanvas(rect.y + chosen.dy),
    width: rect.width,
    height: rect.height,
  }))
}
