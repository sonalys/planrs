import { describe, expect, it } from 'vitest'
import { boundsOf } from './canvasGeometry'
import {
  CANVAS_TILE_GAP,
  rectsOverlapWithGap,
  shiftRectsAvoidingObstacles,
  tileRects,
} from './canvasTile'
import type { Rect } from './canvasTypes'

function assertNoPairwiseOverlap(rects: readonly Rect[], gap: number): void {
  for (let left = 0; left < rects.length; left += 1) {
    for (let right = left + 1; right < rects.length; right += 1) {
      expect(rectsOverlapWithGap(rects[left]!, rects[right]!, gap)).toBe(false)
    }
  }
}

describe('canvasTile', () => {
  it('centers a single item and tiles multiple mixed-aspect items without overlap', () => {
    expect(tileRects({ x: 500, y: 300 }, [{ width: 100, height: 60 }])).toEqual([
      { x: 450, y: 270, width: 100, height: 60 },
    ])

    const two = tileRects({ x: 500, y: 300 }, [
      { width: 480, height: 360 },
      { width: 270, height: 360 },
    ])
    expect(two).toHaveLength(2)
    assertNoPairwiseOverlap(two, CANVAS_TILE_GAP)
    expect(two[1]!.x - (two[0]!.x + two[0]!.width)).toBe(CANVAS_TILE_GAP)

    const five = tileRects({ x: 0, y: 0 }, [
      { width: 480, height: 360 },
      { width: 240, height: 360 },
      { width: 320, height: 240 },
      { width: 400, height: 300 },
      { width: 280, height: 104 },
    ])
    expect(five).toHaveLength(5)
    assertNoPairwiseOverlap(five, CANVAS_TILE_GAP)
    const box = boundsOf(five)!
    expect(Math.abs(box.x + box.width / 2)).toBeLessThanOrEqual(1)
    expect(Math.abs(box.y + box.height / 2)).toBeLessThanOrEqual(1)
  })

  it('shifts tiled groups cleanly around existing obstacles without breaking grid alignment', () => {
    const existing: Rect[] = [{ x: -240, y: -180, width: 480, height: 360 }]
    const group = tileRects({ x: 0, y: 0 }, [
      { width: 480, height: 360 },
      { width: 480, height: 360 },
    ])
    const shifted = shiftRectsAvoidingObstacles(group, existing, CANVAS_TILE_GAP)
    expect(shifted).toHaveLength(2)
    assertNoPairwiseOverlap([...existing, ...shifted], CANVAS_TILE_GAP)
    expect(shifted[1]!.x - (shifted[0]!.x + shifted[0]!.width)).toBe(
      CANVAS_TILE_GAP,
    )
    expect(shifted[0]!.y).toBe(shifted[1]!.y)

    const walled: Rect[] = [
      { x: 0, y: 0, width: 200, height: 200 },
      { x: 216, y: 0, width: 200, height: 200 },
      { x: -216, y: 0, width: 200, height: 200 },
      { x: 0, y: 216, width: 200, height: 200 },
      { x: 0, y: -216, width: 200, height: 200 },
    ]
    const single = [{ x: 0, y: 0, width: 200, height: 200 }]
    const escaped = shiftRectsAvoidingObstacles(single, walled, CANVAS_TILE_GAP)
    assertNoPairwiseOverlap([...walled, ...escaped], CANVAS_TILE_GAP)
  })
})
