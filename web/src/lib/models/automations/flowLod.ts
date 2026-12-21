import { NODE_HEIGHT, NODE_WIDTH, r } from './flowGeometry'

export type FlowNodeLod = 'full' | 'compact' | 'skeleton'
export type FlowEdgeLod = 'full' | 'simplified' | 'minimal'

export interface FlowLodMetricsInput {
  zoom: number
  rootFontSizePx?: number
  devicePixelRatio?: number
  nodeWidthPx?: number
  nodeHeightPx?: number
}

export interface FlowLodMetrics {
  readonly zoom: number
  readonly rootFontSizePx: number
  readonly devicePixelRatio: number
  readonly readabilityBoost: number
  readonly portPx: number
  readonly titlePx: number
  readonly subtitlePx: number
  readonly cardWidthPx: number
  readonly cardHeightPx: number
  readonly dashPeriodPx: number
  readonly edgeStrokePx: number
  readonly detourClearancePx: number
}

export interface FlowLodState {
  readonly nodeLod: FlowNodeLod
  readonly edgeLod: FlowEdgeLod
  readonly metrics: FlowLodMetrics
}

export interface FlowEffectiveNodeLodOptions {
  selected?: boolean
  hovered?: boolean
  focused?: boolean
  dragging?: boolean
  wireAnchor?: boolean
  traceFocused?: boolean
  errorFocused?: boolean
  widthPx?: number
  heightPx?: number
  zoom: number
  rootFontSizePx?: number
  devicePixelRatio?: number
}

export const FLOW_LOD_DEFAULTS = Object.freeze({
  rootFontSizePx: 16,
  titleFontRem: 0.8125,
  subtitleFontRem: 0.625,
  portDiameterPx: 12,
  nodeWidthPx: NODE_WIDTH,
  nodeHeightPx: NODE_HEIGHT,
  edgeDashPeriodPx: 9,
  edgeStrokePx: 2,
  detourClearancePx: 22,
})

export const FLOW_LOD_THRESHOLDS = Object.freeze({
  nodeCompactEnter: Object.freeze({
    portPx: 6.0,
    subtitlePx: 5.5,
    cardHeightPx: 44,
  }),
  nodeCompactExit: Object.freeze({
    portPx: 7.0,
    subtitlePx: 6.4,
    cardHeightPx: 52,
  }),
  nodeSkeletonEnter: Object.freeze({
    titlePx: 4.2,
    cardWidthPx: 64,
    cardHeightPx: 24,
  }),
  nodeSkeletonExit: Object.freeze({
    titlePx: 5.0,
    cardWidthPx: 74,
    cardHeightPx: 29,
  }),
  edgeSimplifiedEnter: Object.freeze({
    dashPeriodPx: 4.5,
    portPx: 6.0,
  }),
  edgeSimplifiedExit: Object.freeze({
    dashPeriodPx: 5.2,
    portPx: 7.0,
  }),
  edgeMinimalEnter: Object.freeze({
    detourClearancePx: 6.8,
    titlePx: 4.2,
    cardWidthPx: 64,
    cardHeightPx: 24,
  }),
  edgeMinimalExit: Object.freeze({
    detourClearancePx: 8.0,
    titlePx: 5.0,
    cardWidthPx: 74,
    cardHeightPx: 29,
  }),
})

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

export function computeFlowLodMetrics(
  input: FlowLodMetricsInput,
): FlowLodMetrics {
  const zoom = Number.isFinite(input.zoom) && input.zoom > 0 ? input.zoom : 1
  const rootFontSizePx = clampNumber(
    input.rootFontSizePx ?? FLOW_LOD_DEFAULTS.rootFontSizePx,
    8,
    48,
  )
  const devicePixelRatio = clampNumber(input.devicePixelRatio ?? 1, 1, 2)
  const readabilityBoost = 1 + (devicePixelRatio - 1) * 0.15
  const nodeWidthPx =
    Number.isFinite(input.nodeWidthPx) && (input.nodeWidthPx ?? 0) > 0
      ? (input.nodeWidthPx as number)
      : FLOW_LOD_DEFAULTS.nodeWidthPx
  const nodeHeightPx =
    Number.isFinite(input.nodeHeightPx) && (input.nodeHeightPx ?? 0) > 0
      ? (input.nodeHeightPx as number)
      : FLOW_LOD_DEFAULTS.nodeHeightPx

  return {
    zoom,
    rootFontSizePx,
    devicePixelRatio,
    readabilityBoost,
    portPx: FLOW_LOD_DEFAULTS.portDiameterPx * zoom,
    titlePx:
      rootFontSizePx *
      FLOW_LOD_DEFAULTS.titleFontRem *
      zoom *
      readabilityBoost,
    subtitlePx:
      rootFontSizePx *
      FLOW_LOD_DEFAULTS.subtitleFontRem *
      zoom *
      readabilityBoost,
    cardWidthPx: nodeWidthPx * zoom,
    cardHeightPx: nodeHeightPx * zoom,
    dashPeriodPx: FLOW_LOD_DEFAULTS.edgeDashPeriodPx * zoom,
    edgeStrokePx: FLOW_LOD_DEFAULTS.edgeStrokePx * zoom,
    detourClearancePx: FLOW_LOD_DEFAULTS.detourClearancePx * zoom,
  }
}

function meetsNodeSkeletonEnter(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.nodeSkeletonEnter
  return (
    m.titlePx < t.titlePx ||
    m.cardWidthPx < t.cardWidthPx ||
    m.cardHeightPx < t.cardHeightPx
  )
}

function meetsNodeSkeletonExit(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.nodeSkeletonExit
  return (
    m.titlePx >= t.titlePx &&
    m.cardWidthPx >= t.cardWidthPx &&
    m.cardHeightPx >= t.cardHeightPx
  )
}

function meetsNodeCompactEnter(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.nodeCompactEnter
  return (
    m.portPx < t.portPx ||
    m.subtitlePx < t.subtitlePx ||
    m.cardHeightPx < t.cardHeightPx
  )
}

function meetsNodeCompactExit(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.nodeCompactExit
  return (
    m.portPx >= t.portPx &&
    m.subtitlePx >= t.subtitlePx &&
    m.cardHeightPx >= t.cardHeightPx
  )
}

export function resolveNodeLod(
  metrics: FlowLodMetrics,
  prev?: FlowNodeLod,
): FlowNodeLod {
  if (prev === 'skeleton') {
    if (meetsNodeSkeletonExit(metrics) && meetsNodeCompactExit(metrics)) {
      return 'full'
    }
    if (meetsNodeSkeletonExit(metrics)) return 'compact'
    return 'skeleton'
  }
  if (prev === 'compact') {
    if (meetsNodeSkeletonEnter(metrics)) return 'skeleton'
    if (meetsNodeCompactExit(metrics)) return 'full'
    return 'compact'
  }
  if (meetsNodeSkeletonEnter(metrics)) return 'skeleton'
  if (meetsNodeCompactEnter(metrics)) return 'compact'
  return 'full'
}

function meetsEdgeMinimalEnter(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.edgeMinimalEnter
  return (
    m.detourClearancePx < t.detourClearancePx ||
    m.titlePx < t.titlePx ||
    m.cardWidthPx < t.cardWidthPx ||
    m.cardHeightPx < t.cardHeightPx
  )
}

function meetsEdgeMinimalExit(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.edgeMinimalExit
  return (
    m.detourClearancePx >= t.detourClearancePx &&
    m.titlePx >= t.titlePx &&
    m.cardWidthPx >= t.cardWidthPx &&
    m.cardHeightPx >= t.cardHeightPx
  )
}

function meetsEdgeSimplifiedEnter(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.edgeSimplifiedEnter
  return m.dashPeriodPx < t.dashPeriodPx || m.portPx < t.portPx
}

function meetsEdgeSimplifiedExit(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.edgeSimplifiedExit
  return m.dashPeriodPx >= t.dashPeriodPx && m.portPx >= t.portPx
}

export function resolveEdgeLod(
  metrics: FlowLodMetrics,
  prev?: FlowEdgeLod,
): FlowEdgeLod {
  if (prev === 'minimal') {
    if (meetsEdgeMinimalExit(metrics) && meetsEdgeSimplifiedExit(metrics)) {
      return 'full'
    }
    if (meetsEdgeMinimalExit(metrics)) return 'simplified'
    return 'minimal'
  }
  if (prev === 'simplified') {
    if (meetsEdgeMinimalEnter(metrics)) return 'minimal'
    if (meetsEdgeSimplifiedExit(metrics)) return 'full'
    return 'simplified'
  }
  if (meetsEdgeMinimalEnter(metrics)) return 'minimal'
  if (meetsEdgeSimplifiedEnter(metrics)) return 'simplified'
  return 'full'
}

export function resolveFlowLod(
  input: FlowLodMetricsInput,
  prev?: { nodeLod: FlowNodeLod; edgeLod: FlowEdgeLod },
): FlowLodState {
  const metrics = computeFlowLodMetrics(input)
  return {
    nodeLod: resolveNodeLod(metrics, prev?.nodeLod),
    edgeLod: resolveEdgeLod(metrics, prev?.edgeLod),
    metrics,
  }
}

export function resolveEffectiveNodeLod(
  baseLod: FlowNodeLod,
  opts: FlowEffectiveNodeLodOptions,
): FlowNodeLod {
  if (
    opts.selected ||
    opts.hovered ||
    opts.focused ||
    opts.dragging ||
    opts.wireAnchor ||
    opts.traceFocused ||
    opts.errorFocused
  ) {
    return 'full'
  }
  if (
    baseLod === 'skeleton' &&
    ((opts.widthPx !== undefined && opts.widthPx > FLOW_LOD_DEFAULTS.nodeWidthPx) ||
      (opts.heightPx !== undefined &&
        opts.heightPx > FLOW_LOD_DEFAULTS.nodeHeightPx))
  ) {
    const cardMetrics = computeFlowLodMetrics({
      zoom: opts.zoom,
      rootFontSizePx: opts.rootFontSizePx,
      devicePixelRatio: opts.devicePixelRatio,
      nodeWidthPx: Math.max(
        FLOW_LOD_DEFAULTS.nodeWidthPx,
        opts.widthPx ?? FLOW_LOD_DEFAULTS.nodeWidthPx,
      ),
      nodeHeightPx: Math.max(
        FLOW_LOD_DEFAULTS.nodeHeightPx,
        opts.heightPx ?? FLOW_LOD_DEFAULTS.nodeHeightPx,
      ),
    })
    if (meetsNodeSkeletonExit(cardMetrics)) {
      return 'compact'
    }
  }
  return baseLod
}

export function simplifyEdgePath(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): string {
  return `M ${r(fromX)} ${r(fromY)} L ${r(toX)} ${r(toY)}`
}
