import { NODE_HEIGHT, NODE_WIDTH, r } from './flowGeometry'

export type FlowNodeLod = 'full' | 'compact' | 'skeleton'
export type FlowEdgeLod = 'full' | 'simplified' | 'minimal'

interface FlowLodMetricsInput {
  zoom: number
  rootFontSizePx?: number
  devicePixelRatio?: number
  nodeWidthPx?: number
  nodeHeightPx?: number
}

interface FlowLodMetrics {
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

interface FlowLodState {
  readonly nodeLod: FlowNodeLod
  readonly edgeLod: FlowEdgeLod
  readonly metrics: FlowLodMetrics
}

interface FlowEffectiveNodeLodOptions {
  selected?: boolean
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

const FLOW_LOD_DEFAULTS = Object.freeze({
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

const FLOW_LOD_THRESHOLDS = Object.freeze({
  nodeCompact: Object.freeze({
    portPx: 5.0,
    subtitlePx: 4.2,
    cardHeightPx: 38,
  }),
  nodeSkeleton: Object.freeze({
    titlePx: 2.2,
    cardWidthPx: 40,
    cardHeightPx: 16,
  }),
  edgeSimplified: Object.freeze({
    dashPeriodPx: 3.6,
    portPx: 5.0,
  }),
  edgeMinimal: Object.freeze({
    detourClearancePx: 3.7,
    titlePx: 2.2,
    cardWidthPx: 40,
    cardHeightPx: 16,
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

function meetsNodeSkeleton(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.nodeSkeleton
  return (
    m.titlePx < t.titlePx ||
    m.cardWidthPx < t.cardWidthPx ||
    m.cardHeightPx < t.cardHeightPx
  )
}

function meetsNodeCompact(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.nodeCompact
  return (
    m.portPx < t.portPx ||
    m.subtitlePx < t.subtitlePx ||
    m.cardHeightPx < t.cardHeightPx
  )
}

export function resolveNodeLod(
  metrics: FlowLodMetrics,
  prev?: FlowNodeLod,
  deferFullUpgrade = false,
): FlowNodeLod {
  let next: FlowNodeLod
  if (meetsNodeSkeleton(metrics)) next = 'skeleton'
  else if (meetsNodeCompact(metrics)) next = 'compact'
  else next = 'full'
  if (
    deferFullUpgrade &&
    next === 'full' &&
    prev !== undefined &&
    prev !== 'full'
  ) {
    return 'compact'
  }
  return next
}

function meetsEdgeMinimal(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.edgeMinimal
  return (
    m.detourClearancePx < t.detourClearancePx ||
    m.titlePx < t.titlePx ||
    m.cardWidthPx < t.cardWidthPx ||
    m.cardHeightPx < t.cardHeightPx
  )
}

function meetsEdgeSimplified(m: FlowLodMetrics): boolean {
  const t = FLOW_LOD_THRESHOLDS.edgeSimplified
  return m.dashPeriodPx < t.dashPeriodPx || m.portPx < t.portPx
}

export function resolveEdgeLod(
  metrics: FlowLodMetrics,
  prev?: FlowEdgeLod,
  deferFullUpgrade = false,
): FlowEdgeLod {
  let next: FlowEdgeLod
  if (meetsEdgeMinimal(metrics)) next = 'minimal'
  else if (meetsEdgeSimplified(metrics)) next = 'simplified'
  else next = 'full'
  if (
    deferFullUpgrade &&
    next === 'full' &&
    prev !== undefined &&
    prev !== 'full'
  ) {
    return 'simplified'
  }
  return next
}

export function resolveFlowLod(
  input: FlowLodMetricsInput,
  prev?: { nodeLod: FlowNodeLod; edgeLod: FlowEdgeLod },
  deferFullUpgrade = false,
): FlowLodState {
  const metrics = computeFlowLodMetrics(input)
  return {
    nodeLod: resolveNodeLod(metrics, prev?.nodeLod, deferFullUpgrade),
    edgeLod: resolveEdgeLod(metrics, prev?.edgeLod, deferFullUpgrade),
    metrics,
  }
}

export function resolveEffectiveNodeLod(
  baseLod: FlowNodeLod,
  opts: FlowEffectiveNodeLodOptions,
): FlowNodeLod {
  if (
    opts.selected ||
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
    if (!meetsNodeSkeleton(cardMetrics)) {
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
