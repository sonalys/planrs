import { describe, expect, it } from 'vitest'
import {
  arrowPathMaxDeviation,
  CANVAS_LOD_BIT,
  type CanvasLodCache,
  pruneCanvasLodCache,
  readCanvasLodBit,
  resolveArrowBendCollapsed,
  resolveArrowDashHidden,
  resolveArrowElbowSimplified,
  resolveArrowHeadHidden,
  resolveBlockSkeleton,
  resolveShapeTextHidden,
  writeCanvasLodBit,
} from './canvasLod'

describe('canvasLod screen-space CSS pixel LOD and hysteresis', () => {
  it('hides unreadable shape text by CSS pixel size while keeping large 4K xl text visible at the same zoom', () => {
    const zoom = 0.25
    expect(
      resolveShapeTextHidden(false, 16, 120, 70, zoom, true, false),
    ).toBe(true)
    expect(
      resolveShapeTextHidden(false, 30, 240, 120, zoom, true, false),
    ).toBe(false)
    expect(
      resolveShapeTextHidden(false, 30, 60, 30, zoom, true, false),
    ).toBe(true)
    expect(
      resolveShapeTextHidden(false, 30, 60, 30, zoom, false, false),
    ).toBe(false)

    expect(
      resolveShapeTextHidden(false, 16, 120, 70, 5.4 / 16, true, false),
    ).toBe(false)
    expect(
      resolveShapeTextHidden(true, 16, 120, 70, 5.4 / 16, true, false),
    ).toBe(true)
    expect(
      resolveShapeTextHidden(true, 16, 120, 70, 6.1 / 16, true, false),
    ).toBe(false)

    expect(
      resolveShapeTextHidden(true, 13, 80, 40, 0.15, true, true),
    ).toBe(false)
    expect(
      resolveShapeTextHidden(false, 16, 120, 70, Number.NaN, true, false),
    ).toBe(false)
  })

  it('skeletonizes tiny rich blocks on mobile/overview while keeping large 4K blocks and image thumbnails rendered', () => {
    expect(
      resolveBlockSkeleton(false, 'table', 120, 72, 1, false),
    ).toBe(false)
    expect(
      resolveBlockSkeleton(false, 'table', 120, 72, 0.5, false),
    ).toBe(true)
    expect(
      resolveBlockSkeleton(true, 'table', 120, 72, 1, false),
    ).toBe(false)

    expect(
      resolveBlockSkeleton(false, 'table', 320, 220, 0.3, false),
    ).toBe(true)
    expect(
      resolveBlockSkeleton(false, 'table', 560, 360, 0.3, false),
    ).toBe(false)
    expect(
      resolveBlockSkeleton(false, 'table', 560, 360, 0.15, false),
    ).toBe(true)

    expect(
      resolveBlockSkeleton(false, 'checklist', 320, 220, 0.35, false),
    ).toBe(false)
    expect(
      resolveBlockSkeleton(true, 'checklist', 320, 220, 0.35, false),
    ).toBe(true)
    expect(
      resolveBlockSkeleton(true, 'checklist', 320, 220, 0.38, false),
    ).toBe(false)

    expect(
      resolveBlockSkeleton(false, 'image', 200, 140, 0.25, false),
    ).toBe(false)
    expect(
      resolveBlockSkeleton(false, 'image', 200, 140, 0.1, false),
    ).toBe(true)
    expect(
      resolveBlockSkeleton(true, 'image', 200, 140, 0.14, false),
    ).toBe(true)
    expect(
      resolveBlockSkeleton(true, 'image', 200, 140, 0.18, false),
    ).toBe(false)

    expect(
      resolveBlockSkeleton(true, 'table', 320, 220, 0.15, true),
    ).toBe(false)
  })

  it('applies screen-space pixel thresholds with hysteresis to arrowheads, dasharrays, elbow spans, and micro-bends', () => {
    expect(resolveArrowHeadHidden(false, 90, 2, 0.18, false)).toBe(true)
    expect(resolveArrowHeadHidden(false, 90, 2, 0.35, false)).toBe(false)
    expect(resolveArrowHeadHidden(false, 100, 2, 0.27, false)).toBe(false)
    expect(resolveArrowHeadHidden(true, 100, 2, 0.27, false)).toBe(true)
    expect(resolveArrowHeadHidden(true, 100, 2, 0.31, false)).toBe(false)
    expect(resolveArrowHeadHidden(true, 90, 2, 0.18, true)).toBe(false)

    expect(
      resolveArrowDashHidden(false, 'dashed', 200, 1, 1, false),
    ).toBe(false)
    expect(
      resolveArrowDashHidden(false, 'dotted', 200, 1, 1, false),
    ).toBe(false)
    expect(
      resolveArrowDashHidden(false, 'dashed', 300, 4, 0.3, false),
    ).toBe(false)
    expect(
      resolveArrowDashHidden(false, 'dashed', 300, 2, 0.18, false),
    ).toBe(true)
    expect(
      resolveArrowDashHidden(false, 'dotted', 300, 2, 0.18, false),
    ).toBe(true)
    expect(
      resolveArrowDashHidden(true, 'dashed', 300, 2, 0.32, false),
    ).toBe(true)
    expect(
      resolveArrowDashHidden(true, 'dashed', 300, 2, 0.36, false),
    ).toBe(false)
    expect(
      resolveArrowDashHidden(true, 'solid', 40, 1, 0.1, false),
    ).toBe(false)
    expect(
      resolveArrowDashHidden(true, 'dashed', 40, 1, 0.1, true),
    ).toBe(false)

    expect(resolveArrowElbowSimplified(false, 100, false, 0.18, false)).toBe(
      true,
    )
    expect(resolveArrowElbowSimplified(false, 100, false, 0.4, false)).toBe(
      false,
    )
    expect(resolveArrowElbowSimplified(false, 100, false, 0.28, false)).toBe(
      false,
    )
    expect(resolveArrowElbowSimplified(true, 100, false, 0.28, false)).toBe(
      true,
    )
    expect(resolveArrowElbowSimplified(true, 100, false, 0.33, false)).toBe(
      false,
    )
    expect(resolveArrowElbowSimplified(true, 100, true, 0.18, false)).toBe(
      false,
    )
    expect(resolveArrowElbowSimplified(true, 100, false, 0.18, true)).toBe(
      false,
    )

    const microBend = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 10 },
      { x: 200, y: 10 },
    ]
    const deviation = arrowPathMaxDeviation(microBend)
    expect(deviation).toBeGreaterThan(4)
    expect(deviation).toBeLessThan(6)
    expect(
      resolveArrowBendCollapsed(false, deviation, false, 0.2, false),
    ).toBe(true)
    expect(
      resolveArrowBendCollapsed(false, deviation, false, 1, false),
    ).toBe(false)
    expect(
      resolveArrowBendCollapsed(true, deviation, false, 0.75, false),
    ).toBe(true)
    expect(
      resolveArrowBendCollapsed(true, deviation, false, 1, false),
    ).toBe(false)
    expect(
      resolveArrowBendCollapsed(true, deviation, true, 0.2, false),
    ).toBe(false)
    expect(
      resolveArrowBendCollapsed(true, deviation, false, 0.2, true),
    ).toBe(false)
  })

  it('tracks bitmask LOD state and prunes deleted object IDs', () => {
    const cache: CanvasLodCache = new Map()
    writeCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.textHidden, true)
    writeCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.arrowHeadHidden, true)
    writeCanvasLodBit(cache, 'b', CANVAS_LOD_BIT.blockSkeleton, true)
    expect(readCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.textHidden)).toBe(true)
    expect(readCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.arrowHeadHidden)).toBe(
      true,
    )
    expect(readCanvasLodBit(cache, 'b', CANVAS_LOD_BIT.blockSkeleton)).toBe(
      true,
    )

    writeCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.textHidden, false)
    expect(readCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.textHidden)).toBe(false)
    expect(readCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.arrowHeadHidden)).toBe(
      true,
    )
    writeCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.arrowHeadHidden, false)
    expect(cache.has('a')).toBe(false)

    pruneCanvasLodCache(cache, new Set(['other']))
    expect(cache.size).toBe(0)
  })
})
