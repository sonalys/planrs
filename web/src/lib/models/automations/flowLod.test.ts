import { describe, expect, it } from 'vitest'
import { revealViewport } from '@/lib/models/canvas/canvas'
import {
  computeFlowLodMetrics,
  type FlowEdgeLod,
  type FlowNodeLod,
  resolveEdgeLod,
  resolveEffectiveNodeLod,
  resolveFlowLod,
  resolveNodeLod,
  simplifyEdgePath,
} from './flowLod'

describe('flowLod single-threshold screen-space pixel tiers and zoom burst deferral', () => {
  it('adapts naturally across small mobile (414x896), desktop (1440x900), and 4K (3840x2160) viewports', () => {
    const stressBounds = { x: 40, y: 40, width: 3100, height: 2100 }
    const origin = { x: 0, y: 0, zoom: 1 }

    const mobileFit = revealViewport(
      origin,
      stressBounds,
      { width: 414, height: 760 },
      16,
      16,
    )
    const mobileLod = resolveFlowLod({
      zoom: mobileFit.zoom,
      rootFontSizePx: 16,
      devicePixelRatio: 2,
    })
    expect(mobileLod.nodeLod).toBe('skeleton')
    expect(mobileLod.edgeLod).toBe('minimal')

    const desktopFit = revealViewport(
      origin,
      stressBounds,
      { width: 1180, height: 740 },
      32,
      24,
    )
    const desktopLod = resolveFlowLod({
      zoom: desktopFit.zoom,
      rootFontSizePx: 16,
      devicePixelRatio: 1,
    })
    expect(desktopLod.nodeLod).toBe('compact')
    expect(desktopLod.edgeLod).toBe('simplified')

    const fourKFit = revealViewport(
      origin,
      stressBounds,
      { width: 3560, height: 2000 },
      32,
      24,
    )
    const fourKLod = resolveFlowLod({
      zoom: fourKFit.zoom,
      rootFontSizePx: 16,
      devicePixelRatio: 1,
    })
    expect(fourKLod.nodeLod).toBe('full')
    expect(fourKLod.edgeLod).toBe('full')
  })

  it('keeps 0.22x desktop in compact, drops to skeleton below ~0.17x, holds full down to 0.42x, and keeps 4K readable even deeper', () => {
    const desktopFullEdge = resolveFlowLod({
      zoom: 0.42,
      rootFontSizePx: 16,
      devicePixelRatio: 1,
    })
    expect(desktopFullEdge.nodeLod).toBe('full')
    expect(desktopFullEdge.edgeLod).toBe('full')

    const desktopCompactHigh = resolveFlowLod({
      zoom: 0.41,
      rootFontSizePx: 16,
      devicePixelRatio: 1,
    })
    expect(desktopCompactHigh.nodeLod).toBe('compact')
    expect(desktopCompactHigh.edgeLod).toBe('simplified')

    const desktopOverview = resolveFlowLod({
      zoom: 0.22,
      rootFontSizePx: 16,
      devicePixelRatio: 1,
    })
    expect(desktopOverview.nodeLod).toBe('compact')
    expect(desktopOverview.edgeLod).toBe('simplified')

    const desktopCompactLow = resolveFlowLod({
      zoom: 0.17,
      rootFontSizePx: 16,
      devicePixelRatio: 1,
    })
    expect(desktopCompactLow.nodeLod).toBe('compact')
    expect(desktopCompactLow.edgeLod).toBe('simplified')

    const desktopSkeleton = resolveFlowLod({
      zoom: 0.16,
      rootFontSizePx: 16,
      devicePixelRatio: 1,
    })
    expect(desktopSkeleton.nodeLod).toBe('skeleton')
    expect(desktopSkeleton.edgeLod).toBe('minimal')

    const fourKScaledLowZoom = resolveFlowLod({
      zoom: 0.17,
      rootFontSizePx: 22,
      devicePixelRatio: 2,
      nodeWidthPx: 264,
      nodeHeightPx: 96,
    })
    expect(fourKScaledLowZoom.metrics.titlePx).toBeGreaterThan(3.0)
    expect(fourKScaledLowZoom.nodeLod).toBe('compact')
    expect(fourKScaledLowZoom.edgeLod).toBe('simplified')

    const fourKMidZoom = resolveFlowLod({
      zoom: 0.42,
      rootFontSizePx: 22,
      devicePixelRatio: 2,
      nodeWidthPx: 264,
      nodeHeightPx: 96,
    })
    expect(fourKMidZoom.nodeLod).toBe('full')
    expect(fourKMidZoom.edgeLod).toBe('full')

    const fourKDeepZoomOut = resolveFlowLod({
      zoom: 0.14,
      rootFontSizePx: 22,
      devicePixelRatio: 2,
    })
    expect(fourKDeepZoomOut.nodeLod).toBe('skeleton')
    expect(fourKDeepZoomOut.edgeLod).toBe('minimal')
  })

  it('transitions symmetrically on zoom-out and zoom-in at identical pixel thresholds without hysteresis deadbands', () => {
    const samples = [0.12, 0.16, 0.17, 0.22, 0.35, 0.41, 0.42, 0.65, 1.0]

    let downNode: FlowNodeLod = 'full'
    let downEdge: FlowEdgeLod = 'full'
    const descending = new Map<
      number,
      { nodeLod: FlowNodeLod; edgeLod: FlowEdgeLod }
    >()
    for (const zoom of [...samples].reverse()) {
      const m = computeFlowLodMetrics({
        zoom,
        rootFontSizePx: 16,
        devicePixelRatio: 1,
      })
      downNode = resolveNodeLod(m, downNode)
      downEdge = resolveEdgeLod(m, downEdge)
      descending.set(zoom, { nodeLod: downNode, edgeLod: downEdge })
    }

    let upNode: FlowNodeLod = 'skeleton'
    let upEdge: FlowEdgeLod = 'minimal'
    for (const zoom of samples) {
      const m = computeFlowLodMetrics({
        zoom,
        rootFontSizePx: 16,
        devicePixelRatio: 1,
      })
      upNode = resolveNodeLod(m, upNode)
      upEdge = resolveEdgeLod(m, upEdge)
      expect({ nodeLod: upNode, edgeLod: upEdge }).toEqual(
        descending.get(zoom),
      )
    }
  })

  it('defers only expensive -> full upgrades during active zoom bursts while keeping downgrades and skeleton -> compact immediate', () => {
    const outToCompact = resolveFlowLod(
      { zoom: 0.3, rootFontSizePx: 16, devicePixelRatio: 1 },
      { nodeLod: 'full', edgeLod: 'full' },
      true,
    )
    expect(outToCompact.nodeLod).toBe('compact')
    expect(outToCompact.edgeLod).toBe('simplified')

    const outToSkeleton = resolveFlowLod(
      { zoom: 0.14, rootFontSizePx: 16, devicePixelRatio: 1 },
      { nodeLod: 'compact', edgeLod: 'simplified' },
      true,
    )
    expect(outToSkeleton.nodeLod).toBe('skeleton')
    expect(outToSkeleton.edgeLod).toBe('minimal')

    const inToCompact = resolveFlowLod(
      { zoom: 0.25, rootFontSizePx: 16, devicePixelRatio: 1 },
      { nodeLod: 'skeleton', edgeLod: 'minimal' },
      true,
    )
    expect(inToCompact.nodeLod).toBe('compact')
    expect(inToCompact.edgeLod).toBe('simplified')

    const deferredFromCompact = resolveFlowLod(
      { zoom: 0.9, rootFontSizePx: 16, devicePixelRatio: 1 },
      { nodeLod: 'compact', edgeLod: 'simplified' },
      true,
    )
    expect(deferredFromCompact.nodeLod).toBe('compact')
    expect(deferredFromCompact.edgeLod).toBe('simplified')

    const deferredFromSkeleton = resolveFlowLod(
      { zoom: 0.9, rootFontSizePx: 16, devicePixelRatio: 1 },
      { nodeLod: 'skeleton', edgeLod: 'minimal' },
      true,
    )
    expect(deferredFromSkeleton.nodeLod).toBe('compact')
    expect(deferredFromSkeleton.edgeLod).toBe('simplified')

    const settledFull = resolveFlowLod(
      { zoom: 0.9, rootFontSizePx: 16, devicePixelRatio: 1 },
      {
        nodeLod: deferredFromCompact.nodeLod,
        edgeLod: deferredFromCompact.edgeLod,
      },
      false,
    )
    expect(settledFull.nodeLod).toBe('full')
    expect(settledFull.edgeLod).toBe('full')

    const alreadyFull = resolveFlowLod(
      { zoom: 1.5, rootFontSizePx: 16, devicePixelRatio: 1 },
      { nodeLod: 'full', edgeLod: 'full' },
      true,
    )
    expect(alreadyFull.nodeLod).toBe('full')
    expect(alreadyFull.edgeLod).toBe('full')
  })

  it('always promotes interacted nodes to full detail and builds exact straight simplified paths', () => {
    const base = { zoom: 0.14, rootFontSizePx: 16, devicePixelRatio: 1 }
    expect(resolveEffectiveNodeLod('skeleton', base)).toBe('skeleton')
    expect(resolveEffectiveNodeLod('compact', base)).toBe('compact')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, selected: true })).toBe('full')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, focused: true })).toBe('full')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, dragging: true })).toBe('full')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, wireAnchor: true })).toBe('full')
    expect(resolveEffectiveNodeLod('compact', { ...base, traceFocused: true })).toBe('full')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, errorFocused: true })).toBe('full')

    expect(simplifyEdgePath(100.14, 50.26, 420.0, 180.78)).toBe(
      'M 100.1 50.3 L 420 180.8',
    )
  })

  it('sanitizes non-finite or non-positive inputs and promotes tall cards from skeleton to compact at single threshold', () => {
    for (const badZoom of [0, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const m = computeFlowLodMetrics({
        zoom: badZoom,
        rootFontSizePx: Number.NaN,
        devicePixelRatio: Number.NEGATIVE_INFINITY,
        nodeWidthPx: -10,
        nodeHeightPx: Number.NaN,
      })
      expect(m.zoom).toBe(1)
      expect(m.rootFontSizePx).toBe(8)
      expect(m.devicePixelRatio).toBe(1)
      expect(Number.isFinite(m.cardWidthPx)).toBe(true)
      expect(Number.isFinite(m.cardHeightPx)).toBe(true)

      const resolved = resolveFlowLod({ zoom: badZoom })
      expect(resolved.nodeLod).toBe('full')
      expect(resolved.edgeLod).toBe('full')
    }

    const baseLod = resolveFlowLod({
      zoom: 0.16,
      rootFontSizePx: 16,
      devicePixelRatio: 2,
    })
    expect(baseLod.nodeLod).toBe('skeleton')

    expect(
      resolveEffectiveNodeLod(baseLod.nodeLod, {
        zoom: 0.16,
        rootFontSizePx: 16,
        devicePixelRatio: 2,
        widthPx: 264,
        heightPx: 96,
      }),
    ).toBe('skeleton')

    expect(
      resolveEffectiveNodeLod(baseLod.nodeLod, {
        zoom: 0.16,
        rootFontSizePx: 16,
        devicePixelRatio: 2,
        widthPx: 264,
        heightPx: 140,
      }),
    ).toBe('compact')
  })
})
