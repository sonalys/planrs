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

describe('canvasLod single-threshold screen-space CSS pixel LOD', () => {
  it('applies exact single-threshold text LOD without hysteresis across mobile, desktop, and 4K sizes', () => {
    expect(resolveShapeTextHidden(16, 120, 70, 0.25, true, false)).toBe(false)
    expect(resolveShapeTextHidden(16, 120, 70, 0.2, true, false)).toBe(true)
    expect(resolveShapeTextHidden(16, 120, 70, 3.49 / 16, true, false)).toBe(
      true,
    )
    expect(resolveShapeTextHidden(16, 120, 70, 3.5 / 16, true, false)).toBe(
      false,
    )
    expect(resolveShapeTextHidden(16, 120, 70, 3.49 / 16, true, false)).toBe(
      true,
    )

    expect(resolveShapeTextHidden(30, 240, 120, 0.15, true, false)).toBe(false)
    expect(resolveShapeTextHidden(30, 240, 120, 0.1, true, false)).toBe(true)

    expect(resolveShapeTextHidden(30, 60, 30, 0.25, true, false)).toBe(true)
    expect(resolveShapeTextHidden(30, 60, 30, 0.25, false, false)).toBe(false)
    expect(resolveShapeTextHidden(30, 60, 30, 8 / 30, true, false)).toBe(false)
    expect(resolveShapeTextHidden(30, 40, 40, 11.9 / 40, true, false)).toBe(
      true,
    )
    expect(resolveShapeTextHidden(30, 40, 40, 12 / 40, true, false)).toBe(false)

    expect(resolveShapeTextHidden(13, 80, 40, 0.15, true, true)).toBe(false)
    expect(resolveShapeTextHidden(16, 120, 70, Number.NaN, true, false)).toBe(
      false,
    )
    expect(resolveShapeTextHidden(16, 120, 70, 0, true, false)).toBe(false)
  })

  it('skeletonizes rich blocks and images symmetrically at lowered CSS pixel thresholds across mobile, desktop, and 4K', () => {
    for (const kind of [
      'table',
      'checklist',
      'view',
      'list',
      'dict',
      'link',
    ] as const) {
      expect(resolveBlockSkeleton(kind, 120, 72, 1, false)).toBe(false)
      expect(resolveBlockSkeleton(kind, 120, 72, 0.6, false)).toBe(false)
      expect(resolveBlockSkeleton(kind, 120, 72, 0.59, false)).toBe(true)
      expect(resolveBlockSkeleton(kind, 120, 72, 0.6, false)).toBe(false)
    }

    expect(resolveBlockSkeleton('table', 320, 220, 0.3, false)).toBe(false)
    expect(resolveBlockSkeleton('table', 320, 220, 0.225, false)).toBe(false)
    expect(resolveBlockSkeleton('table', 320, 220, 0.22, false)).toBe(true)
    expect(resolveBlockSkeleton('table', 320, 220, 0.15, false)).toBe(true)
    expect(resolveBlockSkeleton('table', 320, 220, 0.225, false)).toBe(false)

    expect(resolveBlockSkeleton('table', 560, 360, 0.15, false)).toBe(false)
    expect(resolveBlockSkeleton('table', 560, 360, 0.1, false)).toBe(true)

    expect(resolveBlockSkeleton('checklist', 400, 160, 41.9 / 160, false)).toBe(
      true,
    )
    expect(resolveBlockSkeleton('checklist', 400, 160, 42 / 160, false)).toBe(
      false,
    )

    expect(resolveBlockSkeleton('image', 200, 140, 0.1, false)).toBe(false)
    expect(resolveBlockSkeleton('image', 120, 72, 0.17, false)).toBe(false)
    expect(resolveBlockSkeleton('image', 120, 72, 0.16, false)).toBe(true)
    expect(resolveBlockSkeleton('image', 100, 80, 0.15, false)).toBe(true)
    expect(resolveBlockSkeleton('image', 100, 80, 0.16, false)).toBe(false)

    expect(resolveBlockSkeleton('table', 320, 220, 0.15, true)).toBe(false)
    expect(resolveBlockSkeleton('table', 320, 220, Number.NaN, false)).toBe(
      false,
    )
  })

  it('applies exact single-threshold screen-space pixel limits to arrowheads, dasharrays, elbow spans, and micro-bends', () => {
    expect(resolveArrowHeadHidden(100, 2, 0.15, false)).toBe(true)
    expect(resolveArrowHeadHidden(100, 2, 0.16, false)).toBe(false)
    expect(resolveArrowHeadHidden(100, 2, 0.15, false)).toBe(true)
    expect(resolveArrowHeadHidden(400, 2, 0.12, false)).toBe(true)
    expect(resolveArrowHeadHidden(400, 2, 0.125, false)).toBe(false)
    expect(resolveArrowHeadHidden(90, 2, 0.12, true)).toBe(false)

    expect(resolveArrowDashHidden('dashed', 200, 1, 1, false)).toBe(false)
    expect(resolveArrowDashHidden('dotted', 200, 1, 1, false)).toBe(false)
    expect(resolveArrowDashHidden('dashed', 300, 4, 0.15, false)).toBe(false)
    expect(resolveArrowDashHidden('dashed', 300, 2, 0.23, false)).toBe(true)
    expect(resolveArrowDashHidden('dashed', 300, 2, 0.24, false)).toBe(false)
    expect(resolveArrowDashHidden('dotted', 300, 2, 0.27, false)).toBe(true)
    expect(resolveArrowDashHidden('dotted', 300, 2, 0.28, false)).toBe(false)
    expect(resolveArrowDashHidden('dashed', 100, 4, 0.13, false)).toBe(true)
    expect(resolveArrowDashHidden('dashed', 100, 4, 0.14, false)).toBe(false)
    expect(resolveArrowDashHidden('solid', 40, 1, 0.1, false)).toBe(false)
    expect(resolveArrowDashHidden('dashed', 40, 1, 0.1, true)).toBe(false)

    expect(resolveArrowElbowSimplified(100, false, 0.15, false)).toBe(true)
    expect(resolveArrowElbowSimplified(100, false, 0.16, false)).toBe(false)
    expect(resolveArrowElbowSimplified(100, false, 0.15, false)).toBe(true)
    expect(resolveArrowElbowSimplified(100, true, 0.12, false)).toBe(false)
    expect(resolveArrowElbowSimplified(100, false, 0.12, true)).toBe(false)

    const microBend = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 10 },
      { x: 200, y: 10 },
    ]
    const deviation = arrowPathMaxDeviation(microBend)
    expect(deviation).toBeGreaterThan(4)
    expect(deviation).toBeLessThan(6)
    expect(resolveArrowBendCollapsed(deviation, false, 0.39, false)).toBe(true)
    expect(resolveArrowBendCollapsed(deviation, false, 0.41, false)).toBe(false)
    expect(resolveArrowBendCollapsed(deviation, false, 0.39, false)).toBe(true)
    expect(resolveArrowBendCollapsed(deviation, true, 0.2, false)).toBe(false)
    expect(resolveArrowBendCollapsed(deviation, false, 0.2, true)).toBe(false)
  })

  it('tracks block skeleton deferral bits and prunes deleted object IDs', () => {
    const cache: CanvasLodCache = new Map()
    writeCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.blockSkeleton, true)
    writeCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.blockOffscreenSkeleton, true)
    writeCanvasLodBit(cache, 'b', CANVAS_LOD_BIT.blockSkeleton, true)
    expect(readCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.blockSkeleton)).toBe(
      true,
    )
    expect(
      readCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.blockOffscreenSkeleton),
    ).toBe(true)
    expect(readCanvasLodBit(cache, 'b', CANVAS_LOD_BIT.blockSkeleton)).toBe(
      true,
    )

    writeCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.blockSkeleton, false)
    expect(readCanvasLodBit(cache, 'a', CANVAS_LOD_BIT.blockSkeleton)).toBe(
      false,
    )
    expect(
      readCanvasLodBit(
        cache,
        'a',
        CANVAS_LOD_BIT.blockSkeleton | CANVAS_LOD_BIT.blockOffscreenSkeleton,
      ),
    ).toBe(true)
    writeCanvasLodBit(
      cache,
      'a',
      CANVAS_LOD_BIT.blockSkeleton | CANVAS_LOD_BIT.blockOffscreenSkeleton,
      false,
    )
    expect(cache.has('a')).toBe(false)

    pruneCanvasLodCache(cache, new Set(['other']))
    expect(cache.size).toBe(0)
  })
})
