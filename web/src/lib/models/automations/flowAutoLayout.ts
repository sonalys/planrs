import type { Point, Rect } from '@/lib/models/canvas/canvas'
import type { DslType, PluginCatalog } from './automations'
import type { ExpressionValues } from './expressionValues'
import {
  compareNodeIds,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  flowTypeLabel,
  isControlFlowEdge,
  isLoopContainerNode,
  isNodeInScope,
  isReferenceWriteGate,
  loopContainerItemName,
  MAX_UI_COORD,
  MIN_UI_COORD,
  mapListDefaultLabel,
  type NodePort,
  type NodePosition,
  resolvePortOutputType,
  transformDefaultLabel,
  valueSourceDisplayLabel,
} from './flowCatalog'
import {
  computeNodePorts,
  cubicBezierPath,
  type EdgeDetourChannel,
  FLOW_GRID_SIZE,
  GATE_HEADER_HEIGHT,
  GATE_NODE_HEIGHT,
  GATE_NODE_WIDTH,
  LOOP_ANCHOR_WIDTH,
  MAP_SUMMARY_HEIGHT,
  NODE_HEADER_HEIGHT,
  NODE_HEIGHT,
  NODE_PAD_BOTTOM,
  NODE_WIDTH,
  PORT_ROW_HEIGHT,
  primaryPortY,
  r,
  snapToFlowGrid,
  snapUpGrid,
  VALUE_NODE_HEIGHT,
  VALUE_NODE_WIDTH,
} from './flowGeometry'

const LOOP_ANCHOR_HEIGHT = 96
const TIDY_ORIGIN_X = 40
const TIDY_ORIGIN_Y = 40
const TIDY_COL_GAP = 80
const TIDY_ROW_GAP = 20
const TIDY_COMPONENT_GAP = 80
const FREE_POS_MARGIN = 20

interface NodeRect extends Rect {
  id: string

  portY: number

  ports: NodePort[]
}

interface LaidOutEdge {
  edge: FlowEdge
  fromPortId: string
  toPortId: string
  from: Point
  to: Point

  d: string

  mid: Point

  tooltipPlacement?: 'above' | 'below'

  label?: string
  dataType?: string
  valueType?: DslType | null
}

export interface FlowLayout {
  nodes: Record<string, NodeRect>
  edges: LaidOutEdge[]

  bounds: Rect
}

function computeNodeSize(
  node: FlowNode,
  ports: readonly NodePort[],
): { width: number; height: number } {
  if (
    node.kind === 'value_source' &&
    node.value?.kind !== 'record' &&
    node.value?.kind !== 'template' &&
    !ports.some((p) => p.side === 'in')
  ) {
    return { width: VALUE_NODE_WIDTH, height: VALUE_NODE_HEIGHT }
  }
  if (node.kind === 'logic_gate') {
    const leftCount = ports.filter((p) => p.side === 'in').length
    const height = Math.max(
      GATE_NODE_HEIGHT,
      GATE_HEADER_HEIGHT +
        Math.max(1, leftCount) * PORT_ROW_HEIGHT +
        NODE_PAD_BOTTOM,
    )
    return { width: GATE_NODE_WIDTH, height }
  }
  if (node.kind === 'loop_start' || node.kind === 'loop_end') {
    const leftCount = ports.filter((p) => p.side === 'in').length
    const rightCount = ports.filter((p) => p.side === 'out').length
    const rows = Math.max(1, leftCount, rightCount)
    const height = Math.max(
      LOOP_ANCHOR_HEIGHT,
      NODE_HEADER_HEIGHT + rows * PORT_ROW_HEIGHT + NODE_PAD_BOTTOM,
    )
    return { width: LOOP_ANCHOR_WIDTH, height }
  }
  if (node.kind === 'map_input') {
    const rightCount = ports.filter((p) => p.side === 'out').length
    const rows = Math.max(1, rightCount)
    const height = Math.max(
      LOOP_ANCHOR_HEIGHT,
      NODE_HEADER_HEIGHT + rows * PORT_ROW_HEIGHT + NODE_PAD_BOTTOM,
    )
    return { width: VALUE_NODE_WIDTH, height }
  }
  if (isLoopContainerNode(node)) {
    const leftCount = ports.filter((p) => p.side === 'in').length
    const rightCount = ports.filter((p) => p.side === 'out').length
    const rows = Math.max(1, leftCount, rightCount)
    const height = Math.max(
      NODE_HEIGHT + MAP_SUMMARY_HEIGHT,
      NODE_HEADER_HEIGHT +
        rows * PORT_ROW_HEIGHT +
        MAP_SUMMARY_HEIGHT +
        NODE_PAD_BOTTOM,
    )
    return { width: NODE_WIDTH, height }
  }

  const leftCount = ports.filter((p) => p.side === 'in').length
  const rightCount = ports.filter((p) => p.side === 'out').length
  const rows = Math.max(1, leftCount, rightCount)
  const height = Math.max(
    NODE_HEIGHT,
    NODE_HEADER_HEIGHT + rows * PORT_ROW_HEIGHT + NODE_PAD_BOTTOM,
  )
  return { width: NODE_WIDTH, height }
}

function edgeDisplayMeta(
  edge: FlowEdge,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): { label?: string; dataType?: string; valueType?: DslType | null } {
  const fromNode = graph.nodes[edge.fromNodeId]
  if (edge.kind === 'bool') {
    const toNode = graph.nodes[edge.toNodeId]
    const isRootConditionalPredicate =
      toNode?.kind === 'transform' &&
      toNode.config.kind === 'conditional' &&
      !toNode.parentLoopId &&
      edge.toPortId === 'when'
    const label =
      fromNode?.kind === 'condition' && edge.fromPortId === 'else'
        ? 'Not match'
        : toNode?.kind === 'loop_end' && edge.toPortId === 'keep'
          ? 'Keep'
          : toNode?.kind === 'loop_end' && edge.toPortId === 'discard'
            ? 'Discard'
            : isRootConditionalPredicate
              ? 'Condition'
              : edge.toPortId === 'gate' || edge.toPortId === 'when'
                ? 'When'
                : undefined
    return {
      label,
      dataType: 'bool',
      valueType: { type: 'boolean' },
    }
  }
  if (!fromNode) return {}
  const valueType = resolvePortOutputType(
    fromNode,
    edge.fromPortId,
    graph,
    values,
    catalog,
  )
  let label: string | undefined
  if (fromNode.kind === 'value_source') {
    label = valueSourceDisplayLabel(fromNode, values, graph)
  } else if (fromNode.kind === 'transform') {
    const base =
      fromNode.label?.trim() || transformDefaultLabel(fromNode, values, graph)
    if (edge.fromPortId.startsWith('field_out:')) {
      label = `${base}.${edge.fromPortId.slice('field_out:'.length)}`
    } else if (edge.fromPortId.startsWith('col_out:')) {
      const colId = edge.fromPortId.slice('col_out:'.length)
      const colName =
        values?.columns.find((c) => c.attrs.id === colId)?.name ?? 'column'
      label = `${base}.#${colName}`
    } else {
      label = base
    }
  } else if (isLoopContainerNode(fromNode)) {
    label =
      fromNode.label?.trim() || mapListDefaultLabel(fromNode, values, graph)
  } else if (fromNode.kind === 'loop_start') {
    const parent = graph.nodes[fromNode.parentLoopId]
    const itemName = isLoopContainerNode(parent)
      ? loopContainerItemName(parent)
      : 'item'
    if (edge.fromPortId === 'item') {
      label = itemName
    } else if (edge.fromPortId.startsWith('field_out:')) {
      label = `${itemName}.${edge.fromPortId.slice('field_out:'.length)}`
    } else if (edge.fromPortId.startsWith('col_out:')) {
      const colId = edge.fromPortId.slice('col_out:'.length)
      const colName =
        values?.columns.find((c) => c.attrs.id === colId)?.name ?? 'column'
      label = `${itemName}.#${colName}`
    }
  } else if (fromNode.kind === 'map_input') {
    const parent = graph.nodes[fromNode.parentLoopId]
    const pass = isLoopContainerNode(parent)
      ? parent.passInputs?.find((p) => p.id === fromNode.inputId)
      : undefined
    const base = pass?.key.trim() || fromNode.inputId
    if (edge.fromPortId.startsWith('field_out:')) {
      label = `${base}.${edge.fromPortId.slice('field_out:'.length)}`
    } else if (edge.fromPortId.startsWith('col_out:')) {
      const colId = edge.fromPortId.slice('col_out:'.length)
      const colName =
        values?.columns.find((c) => c.attrs.id === colId)?.name ?? 'column'
      label = `${base}.#${colName}`
    } else {
      label = base
    }
  } else if (fromNode.kind === 'call') {
    label = fromNode.as.trim() || undefined
  }
  return {
    label,
    dataType: valueType ? flowTypeLabel(valueType) : undefined,
    valueType,
  }
}

interface FlowLayoutNodeSpec {
  id: string
  width: number
  height: number
  portY: number
  ports: NodePort[]
}

interface FlowLayoutEdgeSpec {
  edge: FlowEdge
  fromPortId: string
  toPortId: string
  fromOffsetY: number
  toOffsetY: number
  label?: string
  dataType?: string
  valueType?: DslType | null
}

export interface FlowLayoutStructure {
  nodes: readonly FlowLayoutNodeSpec[]
  edges: readonly FlowLayoutEdgeSpec[]
}

export function computeFlowLayoutStructure(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  scopeId: string | null = null,
): FlowLayoutStructure {
  const nodes: FlowLayoutNodeSpec[] = []
  const nodeSpecById = new Map<string, FlowLayoutNodeSpec>()

  for (const node of Object.values(graph.nodes)) {
    if (!isNodeInScope(node, scopeId)) continue
    const ports = computeNodePorts(node, graph, values, catalog)
    const size = computeNodeSize(node, ports)
    const spec: FlowLayoutNodeSpec = {
      id: node.id,
      width: size.width,
      height: size.height,
      portY: primaryPortY(node, ports),
      ports,
    }
    nodes.push(spec)
    nodeSpecById.set(node.id, spec)
  }

  const edges: FlowLayoutEdgeSpec[] = []
  for (const edge of graph.edges) {
    const fromSpec = nodeSpecById.get(edge.fromNodeId)
    const toSpec = nodeSpecById.get(edge.toNodeId)
    if (!fromSpec || !toSpec) continue

    const fromPort =
      fromSpec.ports.find(
        (p) => p.side === 'out' && p.id === edge.fromPortId,
      ) ?? fromSpec.ports.find((p) => p.side === 'out')
    const toPort =
      toSpec.ports.find((p) => p.side === 'in' && p.id === edge.toPortId) ??
      toSpec.ports.find((p) => p.side === 'in')
    const meta = edgeDisplayMeta(edge, graph, values, catalog)
    edges.push({
      edge,
      fromPortId: fromPort?.id ?? edge.fromPortId,
      toPortId: toPort?.id ?? edge.toPortId,
      fromOffsetY: fromPort?.offsetY ?? fromSpec.portY,
      toOffsetY: toPort?.offsetY ?? toSpec.portY,
      ...meta,
    })
  }

  return { nodes, edges }
}

interface CachedEdgeRoute {
  minX: number
  minY: number
  maxX: number
  maxY: number
  channel: EdgeDetourChannel | null
}

const edgeRouteCache = new WeakMap<LaidOutEdge, CachedEdgeRoute>()

function computeEdgeRouteBounds(
  from: Point,
  to: Point,
  mid: Point,
  channel: EdgeDetourChannel | null,
): CachedEdgeRoute {
  const entryX = to.x - 18
  const curve = Math.max(
    36,
    Math.min(
      180,
      Math.abs(entryX - from.x) * 0.48 +
        Math.min(72, Math.abs(to.y - from.y) * 0.16) +
        20,
    ),
  )
  const pad = 56
  let minX = Math.min(from.x, entryX - curve, to.x, mid.x - 100)
  let maxX = Math.max(from.x + curve, entryX, to.x, mid.x + 100)
  let minY = Math.min(from.y, to.y, mid.y - 52)
  let maxY = Math.max(from.y, to.y, mid.y + 52)
  if (channel) {
    if (channel.minX < minX) minX = channel.minX
    if (channel.maxX > maxX) maxX = channel.maxX
    if (channel.y < minY) minY = channel.y
    if (channel.y > maxY) maxY = channel.y
  }
  return {
    minX: minX - pad,
    minY: minY - pad,
    maxX: maxX + pad,
    maxY: maxY + pad,
    channel,
  }
}

function routeIntersectsAnyRect(
  route: CachedEdgeRoute,
  rects: readonly Rect[],
): boolean {
  for (let i = 0; i < rects.length; i += 1) {
    const o = rects[i]
    if (
      route.maxX >= o.x &&
      route.minX <= o.x + o.width &&
      route.maxY >= o.y &&
      route.minY <= o.y + o.height
    ) {
      return true
    }
  }
  return false
}

function detourChannelConflicts(
  used: readonly EdgeDetourChannel[],
  candidate: EdgeDetourChannel,
): boolean {
  for (let i = 0; i < used.length; i += 1) {
    const ch = used[i]
    if (
      ch.minX <= candidate.maxX &&
      ch.maxX >= candidate.minX &&
      Math.abs(ch.y - candidate.y) < 16
    ) {
      return true
    }
  }
  return false
}

export function computeFlowLayoutWithStructure(
  structure: FlowLayoutStructure,
  graph: FlowGraph,
  prevLayout?: FlowLayout | null,
): FlowLayout {
  const rects: Record<string, NodeRect> = {}
  const allNodeRects: NodeRect[] = []
  const prevNodes = prevLayout?.nodes
  const changedRects: Rect[] = []
  let sameNodeSet =
    prevNodes !== undefined &&
    Object.keys(prevNodes).length === structure.nodes.length

  for (let i = 0; i < structure.nodes.length; i += 1) {
    const spec = structure.nodes[i]
    const liveNode = graph.nodes[spec.id]
    const x = r(liveNode?.pos.x ?? 0)
    const y = r(liveNode?.pos.y ?? 0)
    const prev = prevNodes?.[spec.id]
    if (!prev) sameNodeSet = false
    const reused =
      prev &&
      prev.x === x &&
      prev.y === y &&
      prev.width === spec.width &&
      prev.height === spec.height &&
      prev.portY === spec.portY &&
      prev.ports === spec.ports
    const rect: NodeRect = reused
      ? prev
      : {
          id: spec.id,
          x,
          y,
          width: spec.width,
          height: spec.height,
          portY: spec.portY,
          ports: spec.ports,
        }
    if (!reused) {
      if (prev) changedRects.push(prev)
      changedRects.push(rect)
    }
    rects[spec.id] = rect
    allNodeRects.push(rect)
  }

  const prevEdges = prevLayout?.edges
  const canSkipUnchangedRoutes =
    sameNodeSet &&
    prevEdges !== undefined &&
    prevEdges.length === structure.edges.length &&
    changedRects.length <= 8
  const usedDetourChannels: EdgeDetourChannel[] = []
  const laidEdges: LaidOutEdge[] = []
  for (let i = 0; i < structure.edges.length; i += 1) {
    const spec = structure.edges[i]
    const fromRect = rects[spec.edge.fromNodeId]
    const toRect = rects[spec.edge.toNodeId]
    if (!fromRect || !toRect) continue

    const from: Point = {
      x: r(fromRect.x + fromRect.width),
      y: r(fromRect.y + spec.fromOffsetY),
    }
    const to: Point = {
      x: r(toRect.x),
      y: r(toRect.y + spec.toOffsetY),
    }
    const prev = prevEdges?.[i]
    const prevMetaMatches =
      prev !== undefined &&
      prev.edge === spec.edge &&
      prev.fromPortId === spec.fromPortId &&
      prev.toPortId === spec.toPortId &&
      prev.from.x === from.x &&
      prev.from.y === from.y &&
      prev.to.x === to.x &&
      prev.to.y === to.y &&
      prev.label === spec.label &&
      prev.dataType === spec.dataType &&
      prev.valueType === spec.valueType

    if (canSkipUnchangedRoutes && prevMetaMatches && prev) {
      const cached = edgeRouteCache.get(prev)
      if (
        cached &&
        (changedRects.length === 0 ||
          !routeIntersectsAnyRect(cached, changedRects)) &&
        (!cached.channel ||
          !detourChannelConflicts(usedDetourChannels, cached.channel))
      ) {
        if (cached.channel) usedDetourChannels.push(cached.channel)
        laidEdges.push(prev)
        continue
      }
    }

    const channelsBefore = usedDetourChannels.length
    const { d, mid, tooltipPlacement } = cubicBezierPath(
      from,
      to,
      allNodeRects,
      usedDetourChannels,
      [fromRect, toRect],
    )
    const addedChannel =
      usedDetourChannels.length > channelsBefore
        ? usedDetourChannels[channelsBefore]
        : null
    const route = computeEdgeRouteBounds(from, to, mid, addedChannel)

    if (
      prevMetaMatches &&
      prev &&
      prev.d === d &&
      prev.mid.x === mid.x &&
      prev.mid.y === mid.y &&
      prev.tooltipPlacement === tooltipPlacement
    ) {
      edgeRouteCache.set(prev, route)
      laidEdges.push(prev)
    } else {
      const created: LaidOutEdge = {
        edge: spec.edge,
        fromPortId: spec.fromPortId,
        toPortId: spec.toPortId,
        from,
        to,
        d,
        mid,
        tooltipPlacement,
        label: spec.label,
        dataType: spec.dataType,
        valueType: spec.valueType,
      }
      edgeRouteCache.set(created, route)
      laidEdges.push(created)
    }
  }

  let bounds: Rect = {
    x: 0,
    y: 0,
    width: NODE_WIDTH + TIDY_ORIGIN_X * 2,
    height: NODE_HEIGHT + TIDY_ORIGIN_Y * 2,
  }
  if (allNodeRects.length > 0) {
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (let i = 0; i < allNodeRects.length; i += 1) {
      const rect = allNodeRects[i]
      if (rect.x < minX) minX = rect.x
      if (rect.y < minY) minY = rect.y
      if (rect.x + rect.width > maxX) maxX = rect.x + rect.width
      if (rect.y + rect.height > maxY) maxY = rect.y + rect.height
    }
    bounds = {
      x: r(minX),
      y: r(minY),
      width: r(Math.max(1, maxX - minX)),
      height: r(Math.max(1, maxY - minY)),
    }
  }

  return { nodes: rects, edges: laidEdges, bounds }
}

export function computeFlowLayout(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  scopeId: string | null = null,
): FlowLayout {
  return computeFlowLayoutWithStructure(
    computeFlowLayoutStructure(graph, values, catalog, scopeId),
    graph,
  )
}

function rectsOverlap(a: Rect, b: Rect, pad: number): boolean {
  return (
    a.x < b.x + b.width + pad &&
    a.x + a.width + pad > b.x &&
    a.y < b.y + b.height + pad &&
    a.y + a.height + pad > b.y
  )
}

export function findFreeNodePosition(
  graph: FlowGraph,
  preferred: NodePosition,
  size: { width: number; height: number },
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  scopeId: string | null = null,
): NodePosition {
  const base = snapToFlowGrid(preferred)
  const existing: Rect[] = []
  for (const node of Object.values(graph.nodes)) {
    if (!isNodeInScope(node, scopeId)) continue
    const ports = computeNodePorts(node, graph, values, catalog)
    const sz = computeNodeSize(node, ports)
    existing.push({
      x: node.pos.x,
      y: node.pos.y,
      width: sz.width,
      height: sz.height,
    })
  }

  const fits = (x: number, y: number): boolean => {
    if (
      x < MIN_UI_COORD ||
      x > MAX_UI_COORD ||
      y < MIN_UI_COORD ||
      y > MAX_UI_COORD
    ) {
      return false
    }
    const candidate: Rect = { x, y, width: size.width, height: size.height }
    return !existing.some((rect) =>
      rectsOverlap(candidate, rect, FREE_POS_MARGIN),
    )
  }

  if (fits(base.x, base.y)) return base

  const minX = base.x >= 0 ? TIDY_ORIGIN_X : MIN_UI_COORD
  const minY = base.y >= 0 ? TIDY_ORIGIN_Y : MIN_UI_COORD
  const stepY = snapUpGrid(size.height + FREE_POS_MARGIN)
  const stepX = snapUpGrid(size.width + FREE_POS_MARGIN)
  for (let row = 1; row <= 12; row += 1) {
    const downY = base.y + row * stepY
    if (fits(base.x, downY)) return { x: base.x, y: downY }
    const upY = base.y - row * stepY
    if (upY >= minY && fits(base.x, upY)) return { x: base.x, y: upY }
  }

  for (let ring = 1; ring <= 24; ring += 1) {
    for (let dx = -ring; dx <= ring; dx += 1) {
      for (let dy = -ring; dy <= ring; dy += 1) {
        if (Math.abs(dx) !== ring && Math.abs(dy) !== ring) continue
        const cx = base.x + dx * FLOW_GRID_SIZE * 2
        const cy = base.y + dy * FLOW_GRID_SIZE * 2
        if (cx < minX || cy < minY) continue
        if (fits(cx, cy)) return { x: cx, y: cy }
      }
    }
  }
  let maxRight = TIDY_ORIGIN_X
  for (const rect of existing) {
    if (rect.x + rect.width > maxRight) maxRight = rect.x + rect.width
  }
  return snapToFlowGrid({
    x: Math.max(base.x, maxRight + stepX),
    y: Math.max(minY, base.y),
  })
}

export function computeTidyPositions(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  scopeId: string | null = null,
): Record<string, NodePosition> {
  const positions: Record<string, NodePosition> = {}
  const scopeNodes = Object.values(graph.nodes)
    .filter((n) => isNodeInScope(n, scopeId))
    .sort((a, b) => compareNodeIds(a.id, b.id))

  if (scopeNodes.length === 0) return positions

  const scopeSet = new Set(scopeNodes.map((n) => n.id))
  const portsByNode: Record<string, NodePort[]> = {}
  const sizeByNode: Record<string, { width: number; height: number }> = {}
  for (const node of scopeNodes) {
    const ports = computeNodePorts(node, graph, values, catalog)
    portsByNode[node.id] = ports
    sizeByNode[node.id] = computeNodeSize(node, ports)
  }
  if (scopeId !== null) {
    const predsOf = new Map<string, string[]>()
    for (const n of scopeNodes) predsOf.set(n.id, [])
    for (const edge of graph.edges) {
      if (!scopeSet.has(edge.fromNodeId) || !scopeSet.has(edge.toNodeId)) {
        continue
      }
      const fromNode = graph.nodes[edge.fromNodeId]
      const toNode = graph.nodes[edge.toNodeId]
      if (toNode?.kind === 'loop_start' || fromNode?.kind === 'loop_end') {
        continue
      }
      const list = predsOf.get(edge.toNodeId)
      if (list && !list.includes(edge.fromNodeId)) list.push(edge.fromNodeId)
    }

    const isColZeroSource = (n: FlowNode | undefined): boolean =>
      n?.kind === 'loop_start' ||
      n?.kind === 'map_input' ||
      (n?.kind === 'value_source' && (predsOf.get(n.id)?.length ?? 0) === 0)

    const colOf = new Map<string, number>()
    const visitingCol = new Set<string>()
    const computeCol = (id: string): number => {
      const node = graph.nodes[id]
      if (isColZeroSource(node)) return 0
      const cached = colOf.get(id)
      if (cached !== undefined) return cached
      if (visitingCol.has(id)) return 1
      visitingCol.add(id)
      let col = 1
      for (const pred of predsOf.get(id) ?? []) {
        col = Math.max(col, computeCol(pred) + 1)
      }
      visitingCol.delete(id)
      colOf.set(id, col)
      return col
    }

    let maxMiddleCol = 0
    for (const n of scopeNodes) {
      if (isColZeroSource(n)) {
        colOf.set(n.id, 0)
      } else if (n.kind !== 'loop_end') {
        const c = computeCol(n.id)
        if (c > maxMiddleCol) maxMiddleCol = c
      }
    }
    const endCol = maxMiddleCol > 0 ? maxMiddleCol + 1 : 1
    for (const n of scopeNodes) {
      if (n.kind === 'loop_end') colOf.set(n.id, endCol)
    }

    const byCol = new Map<number, FlowNode[]>()
    for (const n of scopeNodes) {
      const c = colOf.get(n.id) ?? 1
      const bucket = byCol.get(c)
      if (bucket) bucket.push(n)
      else byCol.set(c, [n])
    }

    let curX = TIDY_ORIGIN_X
    for (const c of [...byCol.keys()].sort((a, b) => a - b)) {
      const bucket = byCol.get(c) ?? []
      bucket.sort((a, b) => {
        const rank = (k: FlowNode['kind']) =>
          k === 'loop_start'
            ? 0
            : k === 'map_input'
              ? 1
              : k === 'value_source'
                ? 2
                : 3
        return rank(a.kind) - rank(b.kind) || compareNodeIds(a.id, b.id)
      })
      let colW = 0
      let curY = TIDY_ORIGIN_Y
      for (const n of bucket) {
        const sz = sizeByNode[n.id] ?? {
          width: NODE_WIDTH,
          height: NODE_HEIGHT,
        }
        if (sz.width > colW) colW = sz.width
        positions[n.id] = snapToFlowGrid({ x: curX, y: curY })
        curY = snapUpGrid(curY + sz.height + TIDY_ROW_GAP)
      }
      curX = snapUpGrid(curX + colW + TIDY_COL_GAP)
    }
    return positions
  }

  const topNodes = scopeNodes
  const topSet = scopeSet
  const undirected = new Map<string, Set<string>>()
  const inEdges = new Map<
    string,
    Array<{
      from: string
      fromPortId: string
      toPortId: string
      kind: FlowEdge['kind']
      isControlFlow: boolean
    }>
  >()
  const outEdges = new Map<
    string,
    Array<{
      to: string
      fromPortId: string
      toPortId: string
      kind: FlowEdge['kind']
      isControlFlow: boolean
    }>
  >()
  for (const n of topNodes) {
    undirected.set(n.id, new Set())
    inEdges.set(n.id, [])
    outEdges.set(n.id, [])
  }

  for (const edge of graph.edges) {
    const u = topSet.has(edge.fromNodeId) ? edge.fromNodeId : null
    const v = topSet.has(edge.toNodeId) ? edge.toNodeId : null
    if (!u || !v || u === v) continue
    const isControlFlow = isControlFlowEdge(graph, edge)
    undirected.get(u)?.add(v)
    undirected.get(v)?.add(u)
    inEdges.get(v)?.push({
      from: u,
      fromPortId: edge.fromPortId,
      toPortId: edge.toPortId,
      kind: edge.kind,
      isControlFlow,
    })
    outEdges.get(u)?.push({
      to: v,
      fromPortId: edge.fromPortId,
      toPortId: edge.toPortId,
      kind: edge.kind,
      isControlFlow,
    })
  }
  const visitedComp = new Set<string>()
  const components: string[][] = []
  for (const n of topNodes) {
    if (visitedComp.has(n.id)) continue
    const comp: string[] = []
    const queue = [n.id]
    visitedComp.add(n.id)
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      comp.push(cur)
      for (const nxt of undirected.get(cur) ?? []) {
        if (!visitedComp.has(nxt)) {
          visitedComp.add(nxt)
          queue.push(nxt)
        }
      }
    }
    comp.sort(compareNodeIds)
    components.push(comp)
  }
  const compSortKey = (comp: string[]): [number, string] => {
    const roots = comp.filter((id) => {
      const k = graph.nodes[id]?.kind
      return k === 'trigger' || k === 'formula_source'
    })
    if (roots.length > 0) return [0, roots[0]]
    return [1, comp[0]]
  }
  components.sort((a, b) => {
    const [ta, ia] = compSortKey(a)
    const [tb, ib] = compSortKey(b)
    if (ta !== tb) return ta - tb
    return compareNodeIds(ia, ib)
  })

  const inPortOrderByNode = new Map<string, Map<string, number>>()
  for (const node of scopeNodes) {
    const map = new Map<string, number>()
    const ports = portsByNode[node.id] ?? []
    for (let i = 0; i < ports.length; i += 1) {
      const p = ports[i]
      if (p.side === 'in' && !map.has(p.id)) map.set(p.id, i)
    }
    inPortOrderByNode.set(node.id, map)
  }
  const portOrderOn = (nodeId: string, portId: string): number =>
    inPortOrderByNode.get(nodeId)?.get(portId) ?? 999

  let cursorY = TIDY_ORIGIN_Y

  for (const comp of components) {
    const compTop = cursorY
    const colOf = new Map<string, number>()
    const visiting = new Set<string>()
    const computeCol = (id: string): number => {
      const cached = colOf.get(id)
      if (cached !== undefined) return cached
      if (visiting.has(id)) return 1
      visiting.add(id)
      let col = 0
      for (const e of inEdges.get(id) ?? []) {
        col = Math.max(col, computeCol(e.from) + 1)
      }
      visiting.delete(id)
      colOf.set(id, col)
      return col
    }

    for (const id of comp) computeCol(id)
    const byColDesc = [...comp].sort(
      (a, b) =>
        (colOf.get(b) ?? 0) - (colOf.get(a) ?? 0) || compareNodeIds(a, b),
    )
    for (const id of byColDesc) {
      const node = graph.nodes[id]
      if (
        node?.kind !== 'value_source' ||
        isReferenceWriteGate(graph, node, values)
      ) {
        continue
      }
      const outs = outEdges.get(id) ?? []
      if (outs.length === 0) continue
      let minTargetCol = Number.POSITIVE_INFINITY
      for (const e of outs) {
        const tc = colOf.get(e.to)
        if (tc !== undefined && tc < minTargetCol) minTargetCol = tc
      }
      if (Number.isFinite(minTargetCol)) {
        const desiredCol = minTargetCol - 1
        let minAllowedCol = 0
        for (const e of inEdges.get(id) ?? []) {
          minAllowedCol = Math.max(minAllowedCol, (colOf.get(e.from) ?? 0) + 1)
        }
        colOf.set(id, Math.max(minAllowedCol, desiredCol))
      }
    }
    let minCol = Number.POSITIVE_INFINITY
    let maxCol = 0
    for (const c of colOf.values()) {
      if (c < minCol) minCol = c
    }
    if (Number.isFinite(minCol) && minCol !== 0) {
      for (const id of comp) {
        colOf.set(id, (colOf.get(id) ?? 0) - minCol)
      }
    }
    for (const c of colOf.values()) {
      if (c > maxCol) maxCol = c
    }
    const isTriggerKind = (k: FlowNode['kind']): boolean =>
      k === 'trigger' || k === 'formula_source'
    const hasControlFlowWire = (id: string): boolean =>
      (inEdges.get(id) ?? []).some((e) => e.isControlFlow) ||
      (outEdges.get(id) ?? []).some((e) => e.isControlFlow)
    const isDataNode = (id: string): boolean => {
      const n = graph.nodes[id]
      if (!n) return false
      if (n.kind === 'value_source') {
        return (
          !hasControlFlowWire(id) && !isReferenceWriteGate(graph, n, values)
        )
      }
      if (n.kind === 'transform' || isLoopContainerNode(n)) {
        return !hasControlFlowWire(id)
      }
      return false
    }

    const boolOut = (id: string) =>
      (outEdges.get(id) ?? [])
        .filter((e) => e.isControlFlow)
        .sort(
          (a, b) =>
            (a.fromPortId === 'else' ? 1 : 0) -
              (b.fromPortId === 'else' ? 1 : 0) || compareNodeIds(a.to, b.to),
        )

    const branchesOf = new Map<string, Set<number>>()
    const minBranch = new Map<string, number>()
    const maxBranch = new Map<string, number>()
    for (const id of comp) branchesOf.set(id, new Set())
    const reachedForward = new Set<string>()
    let nextBranchId = 0

    const markBranch = (id: string, b: number): boolean => {
      const set = branchesOf.get(id)
      if (!set || set.has(b)) return false
      if (set.size >= 2) {
        const curMin = minBranch.get(id) ?? b
        const curMax = maxBranch.get(id) ?? b
        if (b >= curMin && b <= curMax) return false
      }
      set.add(b)
      const curMin = minBranch.get(id)
      if (curMin === undefined || b < curMin) minBranch.set(id, b)
      const curMax = maxBranch.get(id)
      if (curMax === undefined || b > curMax) maxBranch.set(id, b)
      return true
    }

    const boolOutCache = new Map<string, ReturnType<typeof boolOut>>()
    const cachedBoolOut = (id: string) => {
      let cached = boolOutCache.get(id)
      if (!cached) {
        cached = boolOut(id)
        boolOutCache.set(id, cached)
      }
      return cached
    }

    const propagateBranch = (startId: string, branchId: number): void => {
      if (!markBranch(startId, branchId)) return
      const queue = [startId]
      for (let head = 0; head < queue.length; head += 1) {
        const cur = queue[head]
        for (const e of cachedBoolOut(cur)) {
          if (markBranch(e.to, branchId)) {
            queue.push(e.to)
          }
        }
      }
    }

    const walkFlow = (
      id: string,
      branchId: number,
      activePath: Set<string>,
    ): void => {
      if (reachedForward.has(id)) {
        propagateBranch(id, branchId)
        return
      }
      reachedForward.add(id)
      markBranch(id, branchId)
      activePath.add(id)
      const outs = cachedBoolOut(id)
      let usedSameBranch = false
      for (const e of outs) {
        if (activePath.has(e.to)) continue
        let targetBranch: number
        if (!usedSameBranch && e.fromPortId !== 'else') {
          usedSameBranch = true
          targetBranch = branchId
        } else {
          targetBranch = nextBranchId
          nextBranchId += 1
        }
        walkFlow(e.to, targetBranch, activePath)
      }
      activePath.delete(id)
    }

    const propagateBackward = (): void => {
      let changed = true
      let guard = 0
      while (changed && guard < comp.length + 4) {
        changed = false
        guard += 1
        for (const id of comp) {
          if (reachedForward.has(id)) continue
          const set = branchesOf.get(id)
          if (!set) continue
          for (const e of outEdges.get(id) ?? []) {
            const targetBranches = branchesOf.get(e.to)
            if (!targetBranches) continue
            for (const b of targetBranches) {
              if (markBranch(id, b)) {
                changed = true
              }
            }
          }
        }
      }
    }

    const triggers = comp
      .filter((id) => isTriggerKind(graph.nodes[id].kind))
      .sort(compareNodeIds)

    for (const tid of triggers) {
      reachedForward.add(tid)
      const outs = cachedBoolOut(tid)
      if (outs.length === 0) {
        markBranch(tid, nextBranchId)
        nextBranchId += 1
        continue
      }
      const firstBranch = nextBranchId
      nextBranchId += 1
      markBranch(tid, firstBranch)
      outs.forEach((e, idx) => {
        const branchId =
          idx === 0 && e.fromPortId !== 'else' ? firstBranch : nextBranchId++
        markBranch(tid, branchId)
        const activePath = new Set([tid])
        walkFlow(e.to, branchId, activePath)
      })
    }

    propagateBackward()
    const unreachedPipeRoots = comp
      .filter((id) => {
        if ((branchesOf.get(id)?.size ?? 0) > 0) return false
        if (isDataNode(id)) return false
        return !(inEdges.get(id) ?? []).some((e) => e.isControlFlow)
      })
      .sort(compareNodeIds)

    for (const rid of unreachedPipeRoots) {
      if ((branchesOf.get(rid)?.size ?? 0) > 0) continue
      const b = nextBranchId
      nextBranchId += 1
      walkFlow(rid, b, new Set())
    }
    propagateBackward()
    for (const id of comp) {
      if ((branchesOf.get(id)?.size ?? 0) > 0) continue
      if (isDataNode(id)) continue
      const b = nextBranchId
      nextBranchId += 1
      walkFlow(id, b, new Set())
    }
    propagateBackward()

    const minBranchOf = (id: string): number =>
      minBranch.get(id) ?? Number.POSITIVE_INFINITY

    const maxBranchOf = (id: string): number =>
      maxBranch.get(id) ?? Number.POSITIVE_INFINITY

    const rowOf = new Map<string, number>()
    const occupied = new Map<number, Set<number>>()
    const triggerRows = new Set<number>()
    const claimRow = (
      col: number,
      preferredRow: number,
      forbidTriggerRows = false,
    ): number => {
      let row = Math.max(0, preferredRow)
      let taken = occupied.get(col)
      if (!taken) {
        taken = new Set<number>()
        occupied.set(col, taken)
      }
      while (taken.has(row) || (forbidTriggerRows && triggerRows.has(row))) {
        row += 1
      }
      taken.add(row)
      return row
    }

    const firstConsumerMetrics = (
      id: string,
      fallbackRow: number,
    ): { row: number; port: number } => {
      let bestCol = Number.POSITIVE_INFINITY
      let bestRow = Number.POSITIVE_INFINITY
      let bestPort = Number.POSITIVE_INFINITY
      for (const e of outEdges.get(id) ?? []) {
        const tc = colOf.get(e.to)
        const tr = rowOf.get(e.to)
        if (tc === undefined || tr === undefined) continue
        const tp = portOrderOn(e.to, e.toPortId)
        if (
          tc < bestCol ||
          (tc === bestCol && tr < bestRow) ||
          (tc === bestCol && tr === bestRow && tp < bestPort)
        ) {
          bestCol = tc
          bestRow = tr
          bestPort = tp
        }
      }
      return {
        row: Number.isFinite(bestRow) ? bestRow : fallbackRow,
        port: Number.isFinite(bestPort) ? bestPort : 999,
      }
    }

    const isDataNodeCache = new Map<string, boolean>()
    const cachedIsDataNode = (id: string): boolean => {
      let cached = isDataNodeCache.get(id)
      if (cached === undefined) {
        cached = isDataNode(id)
        isDataNodeCache.set(id, cached)
      }
      return cached
    }
    const branchPipeByMin = new Map<number, string[]>()
    const exclDataByBranch = new Map<number, Map<number, string[]>>()
    const sharedDataByBranch = new Map<number, Map<number, string[]>>()
    const triggerIdsInComp: string[] = []
    const pushBucket = (
      map: Map<number, Map<number, string[]>>,
      b: number,
      c: number,
      id: string,
    ) => {
      let byCol = map.get(b)
      if (!byCol) {
        byCol = new Map()
        map.set(b, byCol)
      }
      const list = byCol.get(c)
      if (list) list.push(id)
      else byCol.set(c, [id])
    }
    for (const id of comp) {
      const isTrig = isTriggerKind(graph.nodes[id].kind)
      if (isTrig) {
        triggerIdsInComp.push(id)
        continue
      }
      const bSet = branchesOf.get(id)
      const minB = minBranchOf(id)
      const c = colOf.get(id) ?? 0
      if (cachedIsDataNode(id)) {
        if (bSet && bSet.size === 1) {
          pushBucket(exclDataByBranch, minB, c, id)
        } else if (bSet && bSet.size > 1 && Number.isFinite(minB)) {
          pushBucket(sharedDataByBranch, minB, c, id)
        }
      } else if (Number.isFinite(minB)) {
        const list = branchPipeByMin.get(minB)
        if (list) list.push(id)
        else branchPipeByMin.set(minB, [id])
      }
    }

    let nextBranchRow = 0

    for (let b = 0; b < nextBranchId; b += 1) {
      const leadRow = nextBranchRow
      let maxPlacedInBranch = -1
      let maxExclusiveDataRow = -1

      const placeNode = (
        id: string,
        preferredRow: number,
        isExclusiveData = false,
        forbidTriggerRows = false,
      ): number => {
        const col = colOf.get(id) ?? 0
        const assigned = claimRow(col, preferredRow, forbidTriggerRows)
        rowOf.set(id, assigned)
        if (isTriggerKind(graph.nodes[id].kind)) {
          triggerRows.add(assigned)
        }
        if (assigned > maxPlacedInBranch) maxPlacedInBranch = assigned
        if (isExclusiveData && assigned > maxExclusiveDataRow) {
          maxExclusiveDataRow = assigned
        }
        return assigned
      }
      const branchPipe = (branchPipeByMin.get(b) ?? [])
        .filter((id) => !rowOf.has(id))
        .sort((a, d) => {
          const ca = colOf.get(a) ?? 0
          const cd = colOf.get(d) ?? 0
          if (ca !== cd) return ca - cd
          const sa = (branchesOf.get(a)?.size ?? 1) > 1 ? 1 : 0
          const sd = (branchesOf.get(d)?.size ?? 1) > 1 ? 1 : 0
          if (sa !== sd) return sa - sd
          return compareNodeIds(a, d)
        })

      for (const pid of branchPipe) {
        let minPredRow = Number.POSITIVE_INFINITY
        for (const e of inEdges.get(pid) ?? []) {
          const pr = rowOf.get(e.from)
          if (pr !== undefined && pr >= leadRow && pr < minPredRow) {
            minPredRow = pr
          }
        }
        const preferred = Number.isFinite(minPredRow) ? minPredRow : leadRow
        placeNode(pid, Math.max(leadRow, preferred), false, true)
      }
      const readyTriggers: Array<{ id: string; preferredRow: number }> = []
      for (const id of triggerIdsInComp) {
        if (rowOf.has(id)) continue
        const outs = outEdges.get(id) ?? []
        if (outs.length === 0) {
          if (minBranchOf(id) === b) {
            readyTriggers.push({ id, preferredRow: leadRow })
          }
          continue
        }
        let minConsumerRow = Number.POSITIVE_INFINITY
        for (const e of outs) {
          const tr = rowOf.get(e.to)
          if (tr !== undefined && tr < minConsumerRow) minConsumerRow = tr
        }
        if (Number.isFinite(minConsumerRow)) {
          readyTriggers.push({ id, preferredRow: minConsumerRow })
        }
      }
      readyTriggers.sort(
        (a, d) => a.preferredRow - d.preferredRow || compareNodeIds(a.id, d.id),
      )
      for (const trig of readyTriggers) {
        placeNode(trig.id, trig.preferredRow, false, true)
      }
      const exclByCol = exclDataByBranch.get(b)
      if (exclByCol) {
        for (let c = maxCol; c >= 0; c -= 1) {
          const exclData = (exclByCol.get(c) ?? []).filter(
            (id) => !rowOf.has(id),
          )
          if (exclData.length === 0) continue
          const ranked = exclData.map((id) => ({
            id,
            ...firstConsumerMetrics(id, leadRow),
          }))
          ranked.sort(
            (a, d) =>
              a.row - d.row || a.port - d.port || compareNodeIds(a.id, d.id),
          )
          for (const item of ranked) {
            placeNode(item.id, Math.max(leadRow, item.row), true, true)
          }
        }
      }
      const sharedFloor =
        maxPlacedInBranch >= leadRow
          ? Math.max(leadRow + 1, maxExclusiveDataRow + 1)
          : leadRow

      const sharedByCol = sharedDataByBranch.get(b)
      if (sharedByCol) {
        for (let c = maxCol; c >= 0; c -= 1) {
          const sharedData = (sharedByCol.get(c) ?? []).filter(
            (id) => !rowOf.has(id),
          )
          if (sharedData.length === 0) continue
          const ranked = sharedData.map((id) => ({
            id,
            maxB: maxBranchOf(id),
            ...firstConsumerMetrics(id, sharedFloor),
          }))
          ranked.sort(
            (a, d) =>
              a.maxB - d.maxB || a.port - d.port || compareNodeIds(a.id, d.id),
          )
          for (const item of ranked) {
            placeNode(item.id, sharedFloor, false, true)
          }
        }
      }

      if (maxPlacedInBranch >= leadRow) {
        nextBranchRow = maxPlacedInBranch + 1
      }
    }
    const restByCol = new Map<number, string[]>()
    for (const id of comp) {
      if (rowOf.has(id)) continue
      const c = colOf.get(id) ?? 0
      const list = restByCol.get(c)
      if (list) list.push(id)
      else restByCol.set(c, [id])
    }
    for (let c = 0; c <= maxCol; c += 1) {
      const rest = (restByCol.get(c) ?? []).sort(compareNodeIds)
      for (const id of rest) {
        rowOf.set(id, claimRow(c, nextBranchRow, true))
      }
    }
    const colWidths = new Map<number, number>()
    const rowHeights = new Map<number, number>()
    let maxRow = 0
    for (const id of comp) {
      const c = colOf.get(id) ?? 0
      const row = rowOf.get(id) ?? 0
      if (row > maxRow) maxRow = row
      const sz = sizeByNode[id] ?? { width: NODE_WIDTH, height: NODE_HEIGHT }
      colWidths.set(c, Math.max(colWidths.get(c) ?? 0, sz.width))
      rowHeights.set(row, Math.max(rowHeights.get(row) ?? 0, sz.height))
    }

    const colX = new Map<number, number>()
    let curX = TIDY_ORIGIN_X
    for (let c = 0; c <= maxCol; c += 1) {
      colX.set(c, curX)
      const w = colWidths.get(c)
      if (w !== undefined) curX = snapUpGrid(curX + w + TIDY_COL_GAP)
    }

    const rowY = new Map<number, number>()
    let curY = compTop
    for (let row = 0; row <= maxRow; row += 1) {
      rowY.set(row, curY)
      const h = rowHeights.get(row)
      if (h !== undefined) curY = snapUpGrid(curY + h + TIDY_ROW_GAP)
    }

    let compBottom = compTop + NODE_HEIGHT
    for (const id of comp) {
      const c = colOf.get(id) ?? 0
      const row = rowOf.get(id) ?? 0
      const pos = snapToFlowGrid({
        x: colX.get(c) ?? TIDY_ORIGIN_X,
        y: rowY.get(row) ?? compTop,
      })
      positions[id] = pos
      const h = sizeByNode[id]?.height ?? NODE_HEIGHT
      if (pos.y + h > compBottom) compBottom = pos.y + h
    }

    cursorY = snapUpGrid(compBottom + TIDY_COMPONENT_GAP)
  }

  return positions
}
