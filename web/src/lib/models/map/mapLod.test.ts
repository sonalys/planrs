import { describe, expect, it } from 'vitest'
import { mapObjectId } from '@/lib/models/ids'
import {
  buildMapLodLabelObstacles,
  computeMapLinkLabels,
  computeMapLod,
  computeMapLodLabels,
  MAP_LOD_CLUSTER_MIN_COUNT,
  MAP_LOD_CLUSTER_RADIUS_PX,
  MAP_LOD_DOT_DISTANCE_PX,
  MAP_LOD_LABEL_PADDING_PX,
  MAP_LOD_LINK_LABEL_MIN_SEGMENT_PX,
  type MapLodLinkLabelInput,
  type MapLodObstacle,
  type MapLodPinInput,
  resolveMapLinksForLod,
} from './mapLod'
import type { MapLinkObject } from './mapTypes'

const VIEW_SMALL = { width: 380, height: 360 }
const VIEW_DESKTOP = { width: 900, height: 460 }
const VIEW_4K = { width: 2800, height: 1200 }

function makePin(
  idx: number,
  x: number,
  y: number,
  overrides: Partial<MapLodPinInput> = {},
): MapLodPinInput {
  return {
    id: mapObjectId(`0190a000-0000-7000-8000-${String(idx).padStart(12, '0')}`),
    x,
    y,
    lat: overrides.lat ?? 52 + idx * 0.01,
    lng: overrides.lng ?? 4 + idx * 0.01,
    name: overrides.name ?? `Pin ${idx}`,
    color: overrides.color ?? 'blue',
    protected: overrides.protected ?? false,
  }
}

function makeLink(
  idx: number,
  start: ReturnType<typeof mapObjectId>,
  end: ReturnType<typeof mapObjectId>,
  name = '',
): MapLinkObject {
  return {
    id: mapObjectId(`0190b000-0000-7000-8000-${String(idx).padStart(12, '0')}`),
    kind: 'link',
    start,
    end,
    name,
    color: 'indigo',
    stroke_style: 'solid',
    arrow: 'end',
    links: {},
    locked: [],
  }
}

function makeLinkLabelCandidate(
  key: string,
  midX: number,
  midY: number,
  name: string,
  overrides: Partial<MapLodLinkLabelInput> = {},
): MapLodLinkLabelInput {
  return {
    key,
    midX,
    midY,
    name,
    fullLength: overrides.fullLength ?? 220,
    clippedLength: overrides.clippedLength ?? overrides.fullLength ?? 220,
    protected: overrides.protected ?? false,
  }
}

function projectWorldMercator(
  lat: number,
  lng: number,
  width: number,
  height: number,
): { x: number; y: number } {
  const x = ((lng + 180) / 360) * width
  const rad = (lat * Math.PI) / 180
  const mercY = Math.log(Math.tan(Math.PI / 4 + rad / 2))
  const y = (0.5 - mercY / (2 * Math.PI)) * height
  return { x, y }
}

function rectsOverlap(a: MapLodObstacle, b: MapLodObstacle): boolean {
  return (
    a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY
  )
}

describe('mapLod', () => {
  it('adapts clustering, dot fallback, and labels by CSS pixel density across small, desktop, and 4K screens', () => {
    const geoPins: Array<{ lat: number; lng: number; name: string }> = [
      { lat: 52.37, lng: 4.89, name: 'Amsterdam 1' },
      { lat: 52.38, lng: 4.91, name: 'Amsterdam 2' },
      { lat: 52.36, lng: 4.88, name: 'Amsterdam 3' },
      { lat: 52.39, lng: 4.92, name: 'Amsterdam 4' },
      { lat: 51.5, lng: -0.12, name: 'London' },
      { lat: 48.85, lng: 2.35, name: 'Paris' },
      { lat: 52.52, lng: 13.4, name: 'Berlin' },
      { lat: 40.41, lng: -3.7, name: 'Madrid' },
      { lat: 41.9, lng: 12.49, name: 'Rome' },
      { lat: 59.33, lng: 18.06, name: 'Stockholm' },
      { lat: 40.71, lng: -74.0, name: 'New York' },
      { lat: 42.36, lng: -71.05, name: 'Boston' },
      { lat: 38.9, lng: -77.03, name: 'Washington' },
      { lat: 34.05, lng: -118.24, name: 'Los Angeles' },
      { lat: 37.77, lng: -122.41, name: 'San Francisco' },
      { lat: 35.68, lng: 139.65, name: 'Tokyo' },
      { lat: 34.69, lng: 135.5, name: 'Osaka' },
      { lat: -33.86, lng: 151.2, name: 'Sydney' },
      { lat: -37.81, lng: 144.96, name: 'Melbourne' },
      { lat: -23.55, lng: -46.63, name: 'Sao Paulo' },
    ]

    const runAtViewport = (size: { width: number; height: number }) => {
      const inputs = geoPins.map((g, i) => {
        const pt = projectWorldMercator(g.lat, g.lng, size.width, size.height)
        return makePin(i + 1, pt.x, pt.y, {
          lat: g.lat,
          lng: g.lng,
          name: g.name,
        })
      })
      return computeMapLod(inputs, size, true)
    }

    const small = runAtViewport(VIEW_SMALL)
    const desktop = runAtViewport(VIEW_DESKTOP)
    const fourK = runAtViewport(VIEW_4K)

    const countFull = (res: ReturnType<typeof computeMapLod>) =>
      [...res.visiblePinModes.values()].filter((m) => m === 'full').length

    expect(small.clusterPinIds.size).toBeGreaterThan(fourK.clusterPinIds.size)
    expect(countFull(fourK)).toBeGreaterThan(countFull(desktop))
    expect(countFull(desktop)).toBeGreaterThanOrEqual(countFull(small))
    expect(fourK.labeledPinIds.size).toBeGreaterThan(desktop.labeledPinIds.size)
    expect(fourK.clusters.length).toBeGreaterThanOrEqual(1)
  })

  it('clusters >= 3 close pins with lowered single deterministic threshold, preserves IDs across pan, merges colliding clusters, and handles antimeridian', () => {
    const pairOnly = computeMapLod(
      [makePin(1, 100, 100), makePin(2, 112, 100)],
      VIEW_DESKTOP,
      true,
    )
    expect(pairOnly.clusters).toHaveLength(0)
    expect(pairOnly.dotPinIds.size).toBe(2)

    const tight = [
      makePin(1, 200, 200, { lat: 52.37, lng: 4.89, color: 'red' }),
      makePin(2, 218, 200, { lat: 52.38, lng: 4.9, color: 'red' }),
      makePin(3, 209, 216, { lat: 52.39, lng: 4.91, color: 'blue' }),
    ]
    const clustered = computeMapLod(tight, VIEW_DESKTOP, true)
    expect(clustered.clusters).toHaveLength(1)
    const cluster = clustered.clusters[0]
    expect(cluster?.count).toBe(MAP_LOD_CLUSTER_MIN_COUNT)
    expect(cluster?.ariaLabel).toBe('Cluster of 3 pins')
    expect(cluster?.color).toBe('red')
    expect(clustered.clusterPinIds.size).toBe(3)
    expect(clustered.visiblePinModes.size).toBe(0)

    const panned = tight.map((p) => ({ ...p, x: p.x + 137, y: p.y - 89 }))
    const afterPan = computeMapLod(panned, VIEW_DESKTOP, true)
    expect(afterPan.clusters).toHaveLength(1)
    expect(afterPan.clusters[0]?.id).toBe(cluster?.id)

    const justPastRadius = MAP_LOD_CLUSTER_RADIUS_PX + 4
    const spreadPins = [
      makePin(1, 200 - justPastRadius, 200),
      makePin(2, 200 + justPastRadius, 200),
      makePin(3, 200, 200 + justPastRadius),
    ]
    const expanded = computeMapLod(spreadPins, VIEW_DESKTOP, true)
    expect(expanded.clusters).toHaveLength(0)
    expect(expanded.visiblePinModes.size).toBe(3)
    expect(expanded.dotPinIds.size).toBe(0)

    const zoomedOutAgain = computeMapLod(tight, VIEW_DESKTOP, true)
    expect(zoomedOutAgain.clusters).toHaveLength(1)
    expect(zoomedOutAgain.clusters[0]?.id).toBe(cluster?.id)

    const twoClusters = computeMapLod(
      [
        makePin(10, 100, 100),
        makePin(11, 108, 100),
        makePin(12, 104, 108),
        makePin(13, 106, 104),
        makePin(20, 240, 100),
        makePin(21, 248, 100),
        makePin(22, 244, 108),
      ],
      VIEW_DESKTOP,
      true,
    )
    expect(twoClusters.clusters).toHaveLength(2)
    const firstClusterId = twoClusters.clusters.find((c) => c.count === 4)?.id

    const zoomedOutTwo = [
      makePin(10, 150, 100),
      makePin(11, 154, 100),
      makePin(12, 152, 104),
      makePin(13, 153, 102),
      makePin(20, 165, 100),
      makePin(21, 169, 100),
      makePin(22, 167, 104),
    ]
    const merged = computeMapLod(zoomedOutTwo, VIEW_DESKTOP, true)
    expect(merged.clusters).toHaveLength(1)
    expect(merged.clusters[0]?.count).toBe(7)
    expect(merged.clusters[0]?.id).toBe(firstClusterId)

    const pacific = computeMapLod(
      [
        makePin(30, 300, 200, { lat: 0, lng: 179.6 }),
        makePin(31, 305, 200, { lat: 0, lng: 179.8 }),
        makePin(32, 310, 200, { lat: 0, lng: -179.7 }),
      ],
      VIEW_DESKTOP,
      true,
    )
    expect(pacific.clusters).toHaveLength(1)
    expect(Math.abs(pacific.clusters[0]?.lng ?? 0)).toBeGreaterThan(179)
  })

  it('never clusters or simplifies protected pins (selected, hovered, focused, dragged, link source)', () => {
    const pins = [
      makePin(1, 200, 200, { protected: true, name: 'Selected Hub' }),
      makePin(2, 202, 200, { name: 'Neighbor A' }),
      makePin(3, 204, 200, { name: 'Neighbor B' }),
      makePin(4, 206, 200, { name: 'Neighbor C' }),
    ]
    const result = computeMapLod(pins, VIEW_DESKTOP, true)
    const selectedId = pins[0]?.id
    expect(selectedId).toBeDefined()
    if (!selectedId) return
    expect(result.clusterPinIds.has(selectedId)).toBe(false)
    expect(result.visiblePinModes.get(selectedId)).toBe('full')
    expect(result.labeledPinIds.has(selectedId)).toBe(true)
    expect(result.clusters).toHaveLength(1)
    expect(result.clusters[0]?.count).toBe(3)
  })

  it('applies lowered single-threshold dot tier symmetrically without hysteresis deadband and promotes protected pins', () => {
    const p1 = makePin(1, 200, 200)
    const p2Below = makePin(2, 200 + MAP_LOD_DOT_DISTANCE_PX - 1, 200)
    const p2At = makePin(2, 200 + MAP_LOD_DOT_DISTANCE_PX, 200)
    const p2Mid = makePin(2, 200 + MAP_LOD_DOT_DISTANCE_PX + 4, 200)

    const dotState = computeMapLod([p1, p2Below], VIEW_DESKTOP, true)
    expect(dotState.visiblePinModes.get(p1.id)).toBe('dot')
    expect(dotState.visiblePinModes.get(p2Below.id)).toBe('dot')
    expect(dotState.labeledPinIds.size).toBe(0)

    const atThreshold = computeMapLod([p1, p2At], VIEW_DESKTOP, true)
    expect(atThreshold.visiblePinModes.get(p1.id)).toBe('full')
    expect(atThreshold.visiblePinModes.get(p2At.id)).toBe('full')

    const keepsFullAtOldDotBand = computeMapLod([p1, p2Mid], VIEW_DESKTOP, true)
    expect(keepsFullAtOldDotBand.visiblePinModes.get(p1.id)).toBe('full')
    expect(keepsFullAtOldDotBand.visiblePinModes.get(p2Mid.id)).toBe('full')

    const zoomBackOut = computeMapLod([p1, p2Below], VIEW_DESKTOP, true)
    expect(zoomBackOut.visiblePinModes.get(p1.id)).toBe('dot')
    expect(zoomBackOut.visiblePinModes.get(p2Below.id)).toBe('dot')

    const p1Protected = makePin(1, 200, 200, { protected: true })
    const p2Near = makePin(2, 215, 200)
    const protectedRes = computeMapLod(
      [p1Protected, p2Near],
      VIEW_DESKTOP,
      true,
    )
    expect(protectedRes.visiblePinModes.get(p1Protected.id)).toBe('full')
    expect(protectedRes.visiblePinModes.get(p2Near.id)).toBe('dot')
  })

  it('culls overlapping pin labels deterministically without hysteresis, prioritizing protected pins and respecting pinLabels toggle', () => {
    const p1 = makePin(1, 200, 200, { name: 'Alpha Station' })
    const p2 = makePin(2, 250, 200, { name: 'Beta Station' })
    const p3 = makePin(3, 500, 200, { name: 'Gamma Station' })

    const off = computeMapLod([p1, p2, p3], VIEW_DESKTOP, false)
    expect(off.labeledPinIds.size).toBe(0)

    const on = computeMapLod([p1, p2, p3], VIEW_DESKTOP, true)
    expect(on.labeledPinIds.has(p1.id)).toBe(true)
    expect(on.labeledPinIds.has(p2.id)).toBe(false)
    expect(on.labeledPinIds.has(p3.id)).toBe(true)

    const p2Protected = { ...p2, protected: true }
    const prioritized = computeMapLod([p1, p2Protected, p3], VIEW_DESKTOP, true)
    expect(prioritized.labeledPinIds.has(p2.id)).toBe(true)
    expect(prioritized.labeledPinIds.has(p1.id)).toBe(false)

    const a = makePin(4, 200, 200, { name: 'PinA' })
    const bTight = makePin(5, 245, 200, { name: 'PinB' })
    const bClear = makePin(
      5,
      200 + 44 + MAP_LOD_LABEL_PADDING_PX + 2,
      200,
      { name: 'PinB' },
    )
    const tightLabels = computeMapLodLabels([a, bTight], [], VIEW_DESKTOP, true)
    const clearLabels = computeMapLodLabels([a, bClear], [], VIEW_DESKTOP, true)
    const tightAgain = computeMapLodLabels([a, bTight], [], VIEW_DESKTOP, true)
    expect(tightLabels.has(a.id)).toBe(true)
    expect(tightLabels.has(bTight.id)).toBe(false)
    expect(clearLabels.has(a.id)).toBe(true)
    expect(clearLabels.has(bClear.id)).toBe(true)
    expect(tightAgain.has(bTight.id)).toBe(false)

    const offscreen = makePin(6, -300, 200, { name: 'Offscreen' })
    const labels = computeMapLodLabels([p3, offscreen], [], VIEW_DESKTOP, true)
    expect(labels.has(p3.id)).toBe(true)
    expect(labels.has(offscreen.id)).toBe(false)
  })

  it('culls link labels on short segments, avoids pins/dots/clusters/pin-labels/other-link-labels, honors protected override, and scales across viewports', () => {
    const shortSeg = makeLinkLabelCandidate('short', 300, 200, 'SAO-RIO', {
      fullLength: MAP_LOD_LINK_LABEL_MIN_SEGMENT_PX - 10,
    })
    const clippedShortSeg = makeLinkLabelCandidate(
      'clipped-short',
      500,
      200,
      'AMS-RTM',
      { fullLength: 260, clippedLength: 55 },
    )
    const longSeg = makeLinkLabelCandidate('long', 700, 200, 'NYC-LON', {
      fullLength: 260,
    })
    const selectedShort = makeLinkLabelCandidate(
      'selected-short',
      300,
      200,
      'SAO-RIO',
      {
        fullLength: 36,
        protected: true,
      },
    )

    const lengthCulled = computeMapLinkLabels(
      [shortSeg, clippedShortSeg, longSeg],
      [],
      VIEW_DESKTOP,
    )
    expect(lengthCulled.has('short')).toBe(false)
    expect(lengthCulled.has('clipped-short')).toBe(false)
    expect(lengthCulled.has('long')).toBe(true)

    const protectedShort = computeMapLinkLabels(
      [selectedShort, longSeg],
      [],
      VIEW_DESKTOP,
    )
    expect(protectedShort.has('selected-short')).toBe(true)
    expect(protectedShort.has('long')).toBe(true)

    const obstacles = buildMapLodLabelObstacles(
      [
        { x: 200, y: 200, mode: 'full', label: 'Sao Paulo Hub' },
        { x: 400, y: 200, mode: 'dot', label: '' },
      ],
      [{ x: 600, y: 200, count: 14 }],
    )
    const onFullTeardrop = makeLinkLabelCandidate('hit-full', 200, 180, 'L1')
    const onPinLabel = makeLinkLabelCandidate('hit-pin-lbl', 200, 214, 'L2')
    const onDot = makeLinkLabelCandidate('hit-dot', 400, 200, 'L3')
    const onCluster = makeLinkLabelCandidate('hit-cluster', 600, 200, 'L4')
    const clearA = makeLinkLabelCandidate('clear-a', 300, 320, 'BUE-SCL')
    const overlapA = makeLinkLabelCandidate('overlap-a', 320, 320, 'LIM-BOG')
    const clearB = makeLinkLabelCandidate('clear-b', 700, 320, 'TYO-SEL')

    const culled = computeMapLinkLabels(
      [
        onFullTeardrop,
        onPinLabel,
        onDot,
        onCluster,
        clearA,
        overlapA,
        clearB,
      ],
      obstacles,
      VIEW_DESKTOP,
    )
    expect(culled.has('hit-full')).toBe(false)
    expect(culled.has('hit-pin-lbl')).toBe(false)
    expect(culled.has('hit-dot')).toBe(false)
    expect(culled.has('hit-cluster')).toBe(false)
    expect(culled.has('clear-a')).toBe(true)
    expect(culled.has('overlap-a')).toBe(false)
    expect(culled.has('clear-b')).toBe(true)

    const protectedOverlap = computeMapLinkLabels(
      [
        clearA,
        { ...overlapA, protected: true },
        { ...onCluster, protected: true },
      ],
      obstacles,
      VIEW_DESKTOP,
    )
    expect(protectedOverlap.has('overlap-a')).toBe(true)
    expect(protectedOverlap.has('clear-a')).toBe(false)
    expect(protectedOverlap.has('hit-cluster')).toBe(true)

    const runCorridors = (size: { width: number; height: number }) => {
      const pairs: Array<[number, number, number, number, string]> = [
        [-23.55, -46.63, -22.9, -43.17, 'SAO-RIO'],
        [52.37, 4.89, 51.92, 4.48, 'AMS-RTM'],
        [-34.6, -58.38, -33.45, -70.66, 'BUE-SCL'],
        [40.71, -74.0, 51.5, -0.12, 'NYC-LON'],
        [48.85, 2.35, 52.52, 13.4, 'PAR-BER'],
        [35.68, 139.65, -33.86, 151.2, 'TYO-SYD'],
        [37.77, -122.41, 40.71, -74.0, 'SFO-NYC'],
        [40.41, -3.7, 41.9, 12.49, 'MAD-ROM'],
      ]
      const pinInputs: MapLodPinInput[] = []
      const linkInputs: MapLodLinkLabelInput[] = []
      let idx = 1
      for (const [lat1, lng1, lat2, lng2, name] of pairs) {
        const p1 = projectWorldMercator(lat1, lng1, size.width, size.height)
        const p2 = projectWorldMercator(lat2, lng2, size.width, size.height)
        pinInputs.push(
          makePin(idx++, p1.x, p1.y, { lat: lat1, lng: lng1, name: `P${idx}` }),
          makePin(idx++, p2.x, p2.y, { lat: lat2, lng: lng2, name: `P${idx}` }),
        )
        const len = Math.hypot(p2.x - p1.x, p2.y - p1.y)
        linkInputs.push(
          makeLinkLabelCandidate(
            name,
            (p1.x + p2.x) / 2,
            (p1.y + p2.y) / 2,
            name,
            { fullLength: len, clippedLength: len },
          ),
        )
      }
      const lod = computeMapLod(pinInputs, size, true)
      const obsPins = pinInputs
        .filter((p) => !lod.clusterPinIds.has(p.id))
        .map((p) => {
          const mode = lod.visiblePinModes.get(p.id) ?? 'full'
          return {
            x: p.x,
            y: p.y,
            mode,
            label:
              mode === 'full' && lod.labeledPinIds.has(p.id) ? p.name : '',
          }
        })
      const obs = buildMapLodLabelObstacles(obsPins, lod.clusters)
      const visible = computeMapLinkLabels(linkInputs, obs, size)
      const placedRects: MapLodObstacle[] = []
      for (const candidate of linkInputs) {
        if (!visible.has(candidate.key)) continue
        const w = Math.max(
          36,
          Math.min(156, Math.ceil(candidate.name.length * 7.2) + 18),
        )
        const rect: MapLodObstacle = {
          minX: candidate.midX - w / 2,
          minY: candidate.midY - 11,
          maxX: candidate.midX + w / 2,
          maxY: candidate.midY + 11,
        }
        for (const o of obs) {
          expect(rectsOverlap(rect, o)).toBe(false)
        }
        for (const prev of placedRects) {
          expect(rectsOverlap(rect, prev)).toBe(false)
        }
        placedRects.push(rect)
      }
      return visible
    }

    const smallVisible = runCorridors(VIEW_SMALL)
    const desktopVisible = runCorridors(VIEW_DESKTOP)
    const fourKVisible = runCorridors(VIEW_4K)
    expect(fourKVisible.size).toBeGreaterThanOrEqual(desktopVisible.size)
    expect(desktopVisible.size).toBeGreaterThanOrEqual(smallVisible.size)
    expect(fourKVisible.size).toBeGreaterThan(smallVisible.size)

    const unmeasured = computeMapLinkLabels(
      [shortSeg, onFullTeardrop],
      obstacles,
      { width: 0, height: 0 },
    )
    expect(unmeasured.size).toBe(2)
  })

  it('hides intra-cluster links, reroutes cluster edges, deduplicates parallel bundles, and preserves selection', () => {
    const a1 = mapObjectId('0190a000-0000-7000-8000-000000000001')
    const a2 = mapObjectId('0190a000-0000-7000-8000-000000000002')
    const b1 = mapObjectId('0190a000-0000-7000-8000-000000000003')
    const b2 = mapObjectId('0190a000-0000-7000-8000-000000000004')
    const solo1 = mapObjectId('0190a000-0000-7000-8000-000000000005')
    const solo2 = mapObjectId('0190a000-0000-7000-8000-000000000006')

    const pinClusterIds = new Map([
      [a1, 'cluster:A'],
      [a2, 'cluster:A'],
      [b1, 'cluster:B'],
      [b2, 'cluster:B'],
    ])

    const intra = makeLink(1, a1, a2, 'Intra')
    const inter1 = makeLink(2, a1, b1, 'Inter 1')
    const inter2 = makeLink(3, b2, a2, 'Inter 2')
    const singleClusterEdge = makeLink(4, a1, solo1, 'Hub to Solo')
    const directEdge = makeLink(5, solo1, solo2, 'Direct')

    const resolved = resolveMapLinksForLod(
      [intra, inter1, inter2, singleClusterEdge, directEdge],
      pinClusterIds,
      new Set([inter2.id]),
    )

    expect(resolved).toHaveLength(3)
    expect(resolved.find((r) => r.link.id === intra.id)).toBeUndefined()

    const bundle = resolved.find((r) => r.aggregated)
    expect(bundle).toBeDefined()
    expect(bundle?.count).toBe(2)
    expect(bundle?.selected).toBe(true)
    expect(bundle?.link.id).toBe(inter2.id)
    expect(bundle?.startTarget.kind).toBe('cluster')
    expect(bundle?.endTarget.kind).toBe('cluster')

    const single = resolved.find((r) => r.link.id === singleClusterEdge.id)
    expect(single?.aggregated).toBe(false)
    expect(single?.count).toBe(1)
    expect(single?.startTarget).toEqual({ kind: 'cluster', id: 'cluster:A' })
    expect(single?.endTarget).toEqual({ kind: 'pin', id: solo1 })

    const direct = resolved.find((r) => r.link.id === directEdge.id)
    expect(direct?.aggregated).toBe(false)
    expect(direct?.startTarget).toEqual({ kind: 'pin', id: solo1 })
    expect(direct?.endTarget).toEqual({ kind: 'pin', id: solo2 })
  })

  it('bypasses LOD culling cleanly when viewport dimensions are unmeasured', () => {
    const pins = [
      makePin(1, 100, 100, { name: 'One' }),
      makePin(2, 100, 100, { name: 'Two' }),
      makePin(3, 100, 100, { name: 'Three' }),
    ]
    const res = computeMapLod(pins, { width: 0, height: 0 }, true)
    expect(res.clusters).toHaveLength(0)
    expect(res.dotPinIds.size).toBe(0)
    expect(res.visiblePinModes.size).toBe(3)
    expect(res.labeledPinIds.size).toBe(3)
  })
})
