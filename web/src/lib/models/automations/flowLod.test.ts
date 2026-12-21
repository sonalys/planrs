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

describe('flowLod screen-space pixel thresholds and hysteresis', () => {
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
    expect(desktopLod.nodeLod).toBe('skeleton')
    expect(desktopLod.edgeLod).toBe('minimal')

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

  it('keeps low zoom readable on 4K scaled typography/HiDPI where standard 1x desktop collapses to skeleton', () => {
    const desktopLowZoom = resolveFlowLod({
      zoom: 0.31,
      rootFontSizePx: 16,
      devicePixelRatio: 1,
    })
    expect(desktopLowZoom.nodeLod).toBe('skeleton')
    expect(desktopLowZoom.edgeLod).toBe('minimal')

    const fourKScaledLowZoom = resolveFlowLod({
      zoom: 0.31,
      rootFontSizePx: 22,
      devicePixelRatio: 2,
      nodeWidthPx: 264,
      nodeHeightPx: 96,
    })
    expect(fourKScaledLowZoom.metrics.titlePx).toBeGreaterThan(5.0)
    expect(fourKScaledLowZoom.nodeLod).toBe('compact')

    const fourKMidZoom = resolveFlowLod({
      zoom: 0.56,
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

  it('prevents boundary flicker via hysteresis deadbands on both node and edge LOD transitions', () => {
    let nodeLod: FlowNodeLod = 'full'
    let edgeLod: FlowEdgeLod = 'full'

    const enterCompact = resolveFlowLod(
      { zoom: 0.48, rootFontSizePx: 16, devicePixelRatio: 1 },
      { nodeLod, edgeLod },
    )
    nodeLod = enterCompact.nodeLod
    edgeLod = enterCompact.edgeLod
    expect(nodeLod).toBe('compact')
    expect(edgeLod).toBe('simplified')

    for (const z of [0.51, 0.54, 0.52, 0.55, 0.53]) {
      const m = computeFlowLodMetrics({
        zoom: z,
        rootFontSizePx: 16,
        devicePixelRatio: 1,
      })
      nodeLod = resolveNodeLod(m, nodeLod)
      edgeLod = resolveEdgeLod(m, edgeLod)
      expect(nodeLod).toBe('compact')
      expect(edgeLod).toBe('simplified')
    }

    const promoteToFull = resolveFlowLod(
      { zoom: 0.65, rootFontSizePx: 16, devicePixelRatio: 1 },
      { nodeLod, edgeLod },
    )
    nodeLod = promoteToFull.nodeLod
    edgeLod = promoteToFull.edgeLod
    expect(nodeLod).toBe('full')
    expect(edgeLod).toBe('full')

    const enterSkeleton = resolveFlowLod(
      { zoom: 0.28, rootFontSizePx: 16, devicePixelRatio: 1 },
      { nodeLod, edgeLod },
    )
    nodeLod = enterSkeleton.nodeLod
    edgeLod = enterSkeleton.edgeLod
    expect(nodeLod).toBe('skeleton')
    expect(edgeLod).toBe('minimal')

    for (const z of [0.33, 0.35, 0.34, 0.36]) {
      const m = computeFlowLodMetrics({
        zoom: z,
        rootFontSizePx: 16,
        devicePixelRatio: 1,
      })
      nodeLod = resolveNodeLod(m, nodeLod)
      edgeLod = resolveEdgeLod(m, edgeLod)
      expect(nodeLod).toBe('skeleton')
      expect(edgeLod).toBe('minimal')
    }

    const promoteToCompact = resolveFlowLod(
      { zoom: 0.4, rootFontSizePx: 16, devicePixelRatio: 1 },
      { nodeLod, edgeLod },
    )
    expect(promoteToCompact.nodeLod).toBe('compact')
    expect(promoteToCompact.edgeLod).toBe('simplified')
  })

  it('always promotes interacted nodes to full detail and builds exact straight simplified paths', () => {
    const base = { zoom: 0.25, rootFontSizePx: 16, devicePixelRatio: 1 }
    expect(resolveEffectiveNodeLod('skeleton', base)).toBe('skeleton')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, selected: true })).toBe('full')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, hovered: true })).toBe('full')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, focused: true })).toBe('full')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, dragging: true })).toBe('full')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, wireAnchor: true })).toBe('full')
    expect(resolveEffectiveNodeLod('compact', { ...base, traceFocused: true })).toBe('full')
    expect(resolveEffectiveNodeLod('skeleton', { ...base, errorFocused: true })).toBe('full')

    expect(simplifyEdgePath(100.14, 50.26, 420.0, 180.78)).toBe(
      'M 100.1 50.3 L 420 180.8',
    )
  })
})
