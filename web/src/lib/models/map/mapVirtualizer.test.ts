import { describe, expect, it } from 'vitest'
import { mapObjectId } from '@/lib/models/ids'
import {
  clipSegmentToMapViewport,
  isPinVisibleInMapViewport,
  isPointInMapViewport,
  type MapCameraSnapshot,
  type MapScreenPoint,
  sameMapPinPoints,
  segmentIntersectsMapViewport,
  shouldRefreshMapMarkerCull,
} from './mapVirtualizer'

const VIEW = { width: 640, height: 420 }

describe('mapVirtualizer', () => {
  it('evaluates viewport point membership with margin and disables culling when unmeasured', () => {
    expect(isPointInMapViewport({ x: 100, y: 100 }, VIEW, 0)).toBe(true)
    expect(isPointInMapViewport({ x: -10, y: 100 }, VIEW, 0)).toBe(false)
    expect(isPointInMapViewport({ x: -10, y: 100 }, VIEW, 20)).toBe(true)
    expect(
      isPointInMapViewport({ x: -5000, y: 9000 }, { width: 0, height: 0 }, 0),
    ).toBe(true)
  })

  it('detects links crossing the viewport even when both endpoints are off-screen', () => {
    expect(
      segmentIntersectsMapViewport(
        { x: -300, y: 200 },
        { x: 900, y: 200 },
        VIEW,
        0,
      ),
    ).toBe(true)
    expect(
      segmentIntersectsMapViewport(
        { x: -200, y: -200 },
        { x: 800, y: 600 },
        VIEW,
        0,
      ),
    ).toBe(true)
    expect(
      segmentIntersectsMapViewport(
        { x: -300, y: -300 },
        { x: -150, y: 800 },
        VIEW,
        0,
      ),
    ).toBe(false)
    expect(
      segmentIntersectsMapViewport(
        { x: -100, y: 500 },
        { x: 100, y: 700 },
        VIEW,
        0,
      ),
    ).toBe(false)
    expect(
      segmentIntersectsMapViewport(
        { x: -40, y: 210 },
        { x: -20, y: 210 },
        VIEW,
        64,
      ),
    ).toBe(true)
  })

  it('applies mount/unmount overscan hysteresis and globe occlusion hysteresis', () => {
    const projectAt =
      (x: number, y: number) =>
      (_lngLat: [number, number]): MapScreenPoint => ({ x, y })
    const coords = { lat: 52.37, lng: 4.89 }

    expect(
      isPinVisibleInMapViewport(coords, projectAt(860, 200), VIEW, false, null),
    ).toBe(true)
    expect(
      isPinVisibleInMapViewport(coords, projectAt(920, 200), VIEW, false, null),
    ).toBe(false)
    expect(
      isPinVisibleInMapViewport(coords, projectAt(920, 200), VIEW, true, null),
    ).toBe(true)
    expect(
      isPinVisibleInMapViewport(coords, projectAt(1050, 200), VIEW, true, null),
    ).toBe(false)

    const antipode = { lat: -52.37, lng: -175.11 }
    expect(
      isPinVisibleInMapViewport(
        antipode,
        projectAt(320, 210),
        VIEW,
        false,
        coords,
      ),
    ).toBe(false)
    const justPastLimb = { lat: 0, lng: 96 }
    const origin = { lat: 0, lng: 0 }
    expect(
      isPinVisibleInMapViewport(
        justPastLimb,
        projectAt(320, 210),
        VIEW,
        false,
        origin,
      ),
    ).toBe(false)
    expect(
      isPinVisibleInMapViewport(
        justPastLimb,
        projectAt(320, 210),
        VIEW,
        true,
        origin,
      ),
    ).toBe(true)
  })

  it('triggers marker cull refresh only after meaningful pan, zoom, angle, or size drift', () => {
    const project = ([lng, lat]: [number, number]): MapScreenPoint => ({
      x: 320 + lng * 100,
      y: 210 - lat * 100,
    })
    const base: MapCameraSnapshot = {
      center: { lat: 0, lng: 0 },
      zoom: 10,
      bearing: 0,
      pitch: 0,
      width: 640,
      height: 420,
    }

    expect(shouldRefreshMapMarkerCull(null, base, project)).toBe(true)
    expect(shouldRefreshMapMarkerCull(base, { ...base }, project)).toBe(false)
    expect(
      shouldRefreshMapMarkerCull(
        base,
        { ...base, center: { lat: 0, lng: 0.2 } },
        project,
      ),
    ).toBe(false)
    expect(
      shouldRefreshMapMarkerCull(
        base,
        { ...base, center: { lat: 0, lng: 0.5 } },
        project,
      ),
    ).toBe(true)
    expect(
      shouldRefreshMapMarkerCull(base, { ...base, zoom: 10.2 }, project),
    ).toBe(true)
    expect(
      shouldRefreshMapMarkerCull(base, { ...base, bearing: 4 }, project),
    ).toBe(true)
    expect(
      shouldRefreshMapMarkerCull(
        { ...base, bearing: 179 },
        { ...base, bearing: -179 },
        project,
      ),
    ).toBe(false)
    expect(
      shouldRefreshMapMarkerCull(base, { ...base, width: 700 }, project),
    ).toBe(true)
  })

  it('compares projected pin point maps within subpixel tolerance', () => {
    const idA = mapObjectId('0190a000-0000-7000-8000-000000001001')
    const idB = mapObjectId('0190a000-0000-7000-8000-000000001002')
    const a = new Map<typeof idA, MapScreenPoint>([
      [idA, { x: 100, y: 200 }],
      [idB, { x: 300, y: 400 }],
    ])
    const sameWithinEps = new Map<typeof idA, MapScreenPoint>([
      [idA, { x: 100.02, y: 199.98 }],
      [idB, { x: 300.01, y: 400.01 }],
    ])
    const moved = new Map<typeof idA, MapScreenPoint>([
      [idA, { x: 101, y: 200 }],
      [idB, { x: 300, y: 400 }],
    ])
    expect(sameMapPinPoints(a, sameWithinEps)).toBe(true)
    expect(sameMapPinPoints(a, moved)).toBe(false)
  })

  it('clips long segments to the viewport bounds with exact parametric t0/t1', () => {
    const inside = clipSegmentToMapViewport(
      { x: 100, y: 120 },
      { x: 300, y: 240 },
      VIEW,
      0,
    )
    expect(inside).toEqual({
      x1: 100,
      y1: 120,
      x2: 300,
      y2: 240,
      t0: 0,
      t1: 1,
    })

    const halfOut = clipSegmentToMapViewport(
      { x: 320, y: 210 },
      { x: 200320, y: 210 },
      VIEW,
      96,
    )
    expect(halfOut).not.toBeNull()
    expect(halfOut?.x1).toBe(320)
    expect(halfOut?.y1).toBe(210)
    expect(halfOut?.x2).toBe(640 + 96)
    expect(halfOut?.y2).toBe(210)
    expect(halfOut?.t0).toBe(0)
    expect(halfOut?.t1).toBeCloseTo((640 + 96 - 320) / 200000, 8)

    const crossing = clipSegmentToMapViewport(
      { x: -1000, y: 210 },
      { x: 2000, y: 210 },
      VIEW,
      0,
    )
    expect(crossing).not.toBeNull()
    expect(crossing?.x1).toBe(0)
    expect(crossing?.x2).toBe(640)
    expect(crossing?.t0).toBeCloseTo(1000 / 3000, 8)
    expect(crossing?.t1).toBeCloseTo(1640 / 3000, 8)

    expect(
      clipSegmentToMapViewport(
        { x: -500, y: -500 },
        { x: -200, y: 900 },
        VIEW,
        96,
      ),
    ).toBeNull()

    const unmeasured = clipSegmentToMapViewport(
      { x: -5000, y: 0 },
      { x: 5000, y: 0 },
      { width: 0, height: 0 },
      0,
    )
    expect(unmeasured).toEqual({
      x1: -5000,
      y1: 0,
      x2: 5000,
      y2: 0,
      t0: 0,
      t1: 1,
    })

    expect(
      clipSegmentToMapViewport(
        { x: 100, y: 100 },
        { x: 100, y: 100 },
        VIEW,
        0,
      ),
    ).toEqual({ x1: 100, y1: 100, x2: 100, y2: 100, t0: 0, t1: 1 })
    expect(
      clipSegmentToMapViewport({ x: 0, y: 0 }, { x: 0, y: 0 }, VIEW, 0),
    ).toEqual({ x1: 0, y1: 0, x2: 0, y2: 0, t0: 0, t1: 1 })
    expect(
      clipSegmentToMapViewport(
        { x: -10, y: 100 },
        { x: -10, y: 100 },
        VIEW,
        0,
      ),
    ).toBeNull()

    const verticalEdge = clipSegmentToMapViewport(
      { x: 0, y: -100 },
      { x: 0, y: 500 },
      VIEW,
      0,
    )
    expect(verticalEdge).not.toBeNull()
    expect(verticalEdge?.x1).toBe(0)
    expect(verticalEdge?.y1).toBe(0)
    expect(verticalEdge?.x2).toBe(0)
    expect(verticalEdge?.y2).toBe(420)
    expect(verticalEdge?.t0).toBeCloseTo(100 / 600, 8)
    expect(verticalEdge?.t1).toBeCloseTo(520 / 600, 8)

    const horizontalEdge = clipSegmentToMapViewport(
      { x: -50, y: 420 },
      { x: 700, y: 420 },
      VIEW,
      0,
    )
    expect(horizontalEdge).not.toBeNull()
    expect(horizontalEdge?.x1).toBe(0)
    expect(horizontalEdge?.y1).toBe(420)
    expect(horizontalEdge?.x2).toBe(640)
    expect(horizontalEdge?.y2).toBe(420)

    const diagonal = clipSegmentToMapViewport(
      { x: -200, y: -200 },
      { x: 800, y: 800 },
      VIEW,
      0,
    )
    expect(diagonal).not.toBeNull()
    expect(diagonal?.x1).toBe(0)
    expect(diagonal?.y1).toBe(0)
    expect(diagonal?.x2).toBe(420)
    expect(diagonal?.y2).toBe(420)
    expect(diagonal?.t0).toBeCloseTo(200 / 1000, 8)
    expect(diagonal?.t1).toBeCloseTo(620 / 1000, 8)

    expect(
      clipSegmentToMapViewport(
        { x: Number.NaN, y: 100 },
        { x: 200, y: 100 },
        VIEW,
        0,
      ),
    ).toBeNull()
    expect(
      clipSegmentToMapViewport(
        { x: 100, y: Number.POSITIVE_INFINITY },
        { x: 200, y: 100 },
        VIEW,
        0,
      ),
    ).toBeNull()
    expect(
      clipSegmentToMapViewport(
        { x: 100, y: 100 },
        { x: Number.NEGATIVE_INFINITY, y: 100 },
        { width: 0, height: 0 },
        0,
      ),
    ).toBeNull()
  })
})
