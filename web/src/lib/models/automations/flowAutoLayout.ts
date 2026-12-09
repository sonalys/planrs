/**
 * Graph-First visual flow auto-layout: `computeFlowLayout`, anchored
 * `ForEach`/`MapList` container inner sizing, free-spot placement, and
 * on-demand layered DAG Tidy positioning (`DR-0077`, `FR-AUTO-229`,
 * `FR-AUTO-231`, `FR-AUTO-237`).
 */

import type { Point, Rect } from '@/lib/models/canvas/canvas'
import type { DslType, PluginCatalog } from './automations'
import type { ExpressionValues } from './expressionValues'
import {
  compareNodeIds,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  flowTypeLabel,
  isLoopContainerNode,
  isNodeInScope,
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
  /** Primary port center offset from `y` (`NODE_PORT_Y` or centered port). */
  portY: number
  /** Explicit Postman Flows-style named input & output ports with exact pixel `offsetY`. */
  ports: NodePort[]
}

interface LaidOutEdge {
  edge: FlowEdge
  fromPortId: string
  toPortId: string
  from: Point
  to: Point
  /** SVG cubic bezier `d` path string. */
  d: string
  /** Midpoint on the curve for the inline `+` insert button or data wire badge. */
  mid: Point
  /** Derived display metadata for wire badges and per-type color tinting. */
  label?: string
  dataType?: string
  valueType?: DslType | null
}

export interface FlowLayout {
  nodes: Record<string, NodeRect>
  edges: LaidOutEdge[]
  /** Bounding box enclosing every node, for `revealViewport()` / Fit to view. */
  bounds: Rect
}

/** Computes exact pixel dimensions of any `FlowNode` from its ports (`DR-0087`). */
function computeNodeSize(
  node: FlowNode,
  ports: readonly NodePort[],
): { width: number; height: number } {
  if (
    node.kind === 'value_source' &&
    node.value?.kind !== 'record' &&
    node.value?.kind !== 'template'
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
  if (node.kind === 'map_list') {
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
    const label =
      fromNode?.kind === 'condition' && edge.fromPortId === 'else'
        ? 'Not match'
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
  } else if (fromNode.kind === 'map_list') {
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
    const pass =
      parent?.kind === 'map_list'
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

/**
 * Scope-aware Graph-First layout (`DR-0077`, `DR-0087`, `FR-AUTO-237`,
 * `FR-AUTO-261`):
 * - Uses every node in `scopeId` (`null` = root canvas, or a `map_list` ID)
 *   at its exact persisted `node.pos` (**never moves cards**).
 * - Routes every explicit `FlowEdge` within `scopeId` between exact port centers (0px drift).
 */
export function computeFlowLayout(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  scopeId: string | null = null,
): FlowLayout {
  const rects: Record<string, NodeRect> = {}

  for (const node of Object.values(graph.nodes)) {
    if (!isNodeInScope(node, scopeId)) continue
    const ports = computeNodePorts(node, graph, values, catalog)
    const size = computeNodeSize(node, ports)
    rects[node.id] = {
      id: node.id,
      x: r(node.pos.x),
      y: r(node.pos.y),
      width: size.width,
      height: size.height,
      portY: primaryPortY(node, ports),
      ports,
    }
  }

  // Route every explicit `FlowEdge` within `scopeId` between exact port coordinates (0px drift!)
  const laidEdges: LaidOutEdge[] = []
  for (const edge of graph.edges) {
    const fromRect = rects[edge.fromNodeId]
    const toRect = rects[edge.toNodeId]
    if (!fromRect || !toRect) continue

    const fromPort =
      fromRect.ports.find(
        (p) => p.side === 'out' && p.id === edge.fromPortId,
      ) ?? fromRect.ports.find((p) => p.side === 'out')
    const toPort =
      toRect.ports.find((p) => p.side === 'in' && p.id === edge.toPortId) ??
      toRect.ports.find((p) => p.side === 'in')

    const from: Point = {
      x: r(fromRect.x + fromRect.width),
      y: r(fromRect.y + (fromPort?.offsetY ?? fromRect.portY)),
    }
    const to: Point = {
      x: r(toRect.x),
      y: r(toRect.y + (toPort?.offsetY ?? toRect.portY)),
    }
    const { d, mid } = cubicBezierPath(from, to)
    const meta = edgeDisplayMeta(edge, graph, values, catalog)
    laidEdges.push({
      edge,
      fromPortId: fromPort?.id ?? edge.fromPortId,
      toPortId: toPort?.id ?? edge.toPortId,
      from,
      to,
      d,
      mid,
      ...meta,
    })
  }

  // Total bounding box for Fit-to-View (`revealViewport`).
  const all = Object.values(rects)
  let bounds: Rect = {
    x: 0,
    y: 0,
    width: NODE_WIDTH + TIDY_ORIGIN_X * 2,
    height: NODE_HEIGHT + TIDY_ORIGIN_Y * 2,
  }
  if (all.length > 0) {
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const rect of all) {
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

function rectsOverlap(a: Rect, b: Rect, pad: number): boolean {
  return (
    a.x < b.x + b.width + pad &&
    a.x + a.width + pad > b.x &&
    a.y < b.y + b.height + pad &&
    a.y + a.height + pad > b.y
  )
}

/**
 * Finds the closest non-overlapping 20px-grid-snapped position to `preferred`
 * inside `scopeId` without moving any existing node (`DR-0077`, `DR-0087`).
 */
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

  // Prefer neat vertical shifts directly below preferred first, then expanding grid spirals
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

  // Deterministic fallback to the right of all existing nodes
  let maxRight = TIDY_ORIGIN_X
  for (const rect of existing) {
    if (rect.x + rect.width > maxRight) maxRight = rect.x + rect.width
  }
  return snapToFlowGrid({
    x: Math.max(base.x, maxRight + stepX),
    y: Math.max(minY, base.y),
  })
}

/**
 * Computes fresh 20px-grid-snapped left-to-right layered DAG positions for
 * every node directly inside `scopeId` (`null` = root canvas, or a `map_list`
 * ID; used by explicit **Tidy** and one-time legacy import; `DR-0077`, `DR-0087`).
 */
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

  // Dedicated tidy pass for an expanded `Map List` canvas (`FR-AUTO-261`, `FR-AUTO-262`):
  // anchors `loop_start` + `map_input` on col 0, layers inner transforms/nested maps in middle
  // columns, and anchors `loop_end` on the rightmost column in clean local coordinates.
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
        const sz = sizeByNode[n.id] ?? { width: NODE_WIDTH, height: NODE_HEIGHT }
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

  // Build undirected adjacency for connected-component grouping + directed edges for layering
  const undirected = new Map<string, Set<string>>()
  const inEdges = new Map<
    string,
    Array<{
      from: string
      fromPortId: string
      toPortId: string
      kind: FlowEdge['kind']
    }>
  >()
  const outEdges = new Map<
    string,
    Array<{
      to: string
      fromPortId: string
      toPortId: string
      kind: FlowEdge['kind']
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
    undirected.get(u)?.add(v)
    undirected.get(v)?.add(u)
    inEdges.get(v)?.push({
      from: u,
      fromPortId: edge.fromPortId,
      toPortId: edge.toPortId,
      kind: edge.kind,
    })
    outEdges.get(u)?.push({
      to: v,
      fromPortId: edge.fromPortId,
      toPortId: edge.toPortId,
      kind: edge.kind,
    })
  }

  // Partition into connected components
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

  // Components with Trigger/FormulaSource come first, ordered by lowest root ID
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

  const portOrderOn = (nodeId: string, portId: string): number => {
    const ports = portsByNode[nodeId] ?? []
    const idx = ports.findIndex((p) => p.side === 'in' && p.id === portId)
    return idx >= 0 ? idx : 999
  }

  let cursorY = TIDY_ORIGIN_Y

  for (const comp of components) {
    const compTop = cursorY
    const colOf = new Map<string, number>()
    const visiting = new Set<string>()

    // 1. Longest-path left-to-right column index per node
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

    // 2. Pull pure data inputs (`value_source`) forward to the column
    // immediately before the first place they are used. Triggers and formula
    // roots ALWAYS remain in the leftmost column (col 0; FR-AUTO-247).
    // Process right-to-left (highest column first) so chained inputs (e.g. a
    // value feeding a record value feeding an action) pull forward together.
    const byColDesc = [...comp].sort(
      (a, b) =>
        (colOf.get(b) ?? 0) - (colOf.get(a) ?? 0) || compareNodeIds(a, b),
    )
    for (const id of byColDesc) {
      const node = graph.nodes[id]
      if (node?.kind !== 'value_source') continue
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

    // Normalize columns so the leftmost column in this component starts at 0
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

    // 3. Branch-grouped discrete grid rows (`row = 0, 1, 2, ...`, FR-AUTO-247):
    //    - Identify logical branches from Trigger / Formula entry points (forked
    //      outputs & Condition `Not match` edges form subsequent branches).
    //    - Propagate branch membership backward into pure guards & data inputs
    //      so we know which inputs are exclusive to a branch vs shared across
    //      branches.
    //    - Lay out branch-by-branch:
    //        1. Triggers ALWAYS claim `leadRow` FIRST on the line they are used.
    //        2. Branch pipeline nodes claim `leadRow` left-to-right.
    //        3. Inputs exclusive to this branch come FIRST (right-to-left).
    //        4. Inputs shared with later branches come NEXT (after exclusives,
    //           strictly before the next logical branch).
    //        5. The next logical branch starts on the row after the shared band.
    const isTriggerKind = (k: FlowNode['kind']): boolean =>
      k === 'trigger' || k === 'formula_source'
    const isGatedPluginQuery = (id: string): boolean => {
      const n = graph.nodes[id]
      return (
        n?.kind === 'transform' &&
        n.config.kind === 'plugin_query' &&
        (inEdges.get(id) ?? []).some((e) => e.kind === 'bool')
      )
    }
    const isDataNode = (id: string): boolean => {
      const n = graph.nodes[id]
      if (!n) return false
      if (isGatedPluginQuery(id)) return false
      return (
        n.kind === 'value_source' ||
        n.kind === 'transform' ||
        n.kind === 'map_list'
      )
    }

    const boolOut = (id: string) =>
      (outEdges.get(id) ?? [])
        .filter((e) => e.kind === 'bool')
        .sort(
          (a, b) =>
            (a.fromPortId === 'else' ? 1 : 0) -
              (b.fromPortId === 'else' ? 1 : 0) ||
            (isGatedPluginQuery(a.to) ? 1 : 0) -
              (isGatedPluginQuery(b.to) ? 1 : 0) ||
            compareNodeIds(a.to, b.to),
        )

    const branchesOf = new Map<string, Set<number>>()
    for (const id of comp) branchesOf.set(id, new Set())
    const reachedForward = new Set<string>()
    let nextBranchId = 0

    const markBranch = (id: string, b: number): void => {
      branchesOf.get(id)?.add(b)
    }

    /** Finds downstream control-flow nodes fed via `data` from a gated `plugin_query` that have no `bool` input of their own (`FR-AUTO-257`). */
    const pluginQueryDataFlowTargets = (pqId: string): string[] => {
      const targets: string[] = []
      const seen = new Set<string>([pqId])
      const queue = [pqId]
      while (queue.length > 0) {
        const cur = queue.shift()
        if (cur === undefined) break
        for (const e of outEdges.get(cur) ?? []) {
          if (e.kind !== 'data' || seen.has(e.to)) continue
          seen.add(e.to)
          if (!isDataNode(e.to) && !isTriggerKind(graph.nodes[e.to].kind)) {
            const hasOwnBool = (inEdges.get(e.to) ?? []).some(
              (ie) => ie.kind === 'bool',
            )
            if (!hasOwnBool) targets.push(e.to)
          } else {
            queue.push(e.to)
          }
        }
      }
      return targets.sort(compareNodeIds)
    }

    const walkFlow = (
      id: string,
      branchId: number,
      path: Set<string>,
    ): void => {
      reachedForward.add(id)
      markBranch(id, branchId)
      const outs = boolOut(id)
      let usedSameBranch = false
      for (const e of outs) {
        if (path.has(e.to)) continue
        let targetBranch: number
        if (!usedSameBranch && e.fromPortId !== 'else') {
          usedSameBranch = true
          targetBranch = branchId
        } else {
          targetBranch = nextBranchId
          nextBranchId += 1
        }
        const nextPath = new Set(path)
        nextPath.add(e.to)
        walkFlow(e.to, targetBranch, nextPath)
      }
      if (isGatedPluginQuery(id)) {
        for (const targetId of pluginQueryDataFlowTargets(id)) {
          if (path.has(targetId)) continue
          const targetBranch = !usedSameBranch ? branchId : nextBranchId++
          usedSameBranch = true
          const nextPath = new Set(path)
          nextPath.add(targetId)
          walkFlow(targetId, targetBranch, nextPath)
        }
      }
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
              if (!set.has(b)) {
                set.add(b)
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
      const outs = boolOut(tid)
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
        walkFlow(e.to, branchId, new Set([tid, e.to]))
      })
    }

    propagateBackward()

    // Seed any control-flow subgraphs not connected to a trigger (e.g. draft conditions/actions)
    const unreachedPipeRoots = comp
      .filter((id) => {
        if ((branchesOf.get(id)?.size ?? 0) > 0) return false
        if (isDataNode(id)) return false
        return !(inEdges.get(id) ?? []).some((e) => e.kind === 'bool')
      })
      .sort(compareNodeIds)

    for (const rid of unreachedPipeRoots) {
      if ((branchesOf.get(rid)?.size ?? 0) > 0) continue
      const b = nextBranchId
      nextBranchId += 1
      walkFlow(rid, b, new Set([rid]))
    }
    propagateBackward()

    // Fallback for any remaining non-data nodes (e.g. bool cycle without a root)
    for (const id of comp) {
      if ((branchesOf.get(id)?.size ?? 0) > 0) continue
      if (isDataNode(id)) continue
      const b = nextBranchId
      nextBranchId += 1
      walkFlow(id, b, new Set([id]))
    }
    propagateBackward()

    const minBranchOf = (id: string): number => {
      const set = branchesOf.get(id)
      if (!set || set.size === 0) return Number.POSITIVE_INFINITY
      let min = Number.POSITIVE_INFINITY
      for (const b of set) {
        if (b < min) min = b
      }
      return min
    }

    const maxBranchOf = (id: string): number => {
      const set = branchesOf.get(id)
      if (!set || set.size === 0) return Number.POSITIVE_INFINITY
      let max = -1
      for (const b of set) {
        if (b > max) max = b
      }
      return max
    }

    const rowOf = new Map<string, number>()
    const occupied = new Map<number, Set<number>>()
    // FR-AUTO-247: every row claimed by a trigger is exclusive to that trigger
    // and its directly connected control-flow counterparts; no other trigger,
    // unrelated branch, or pure data/transform/map_list node may share that row
    // in ANY column (`0..maxCol`).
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

      // 3a. Control-flow pipeline nodes of branch `b` (exclusive first, then converged) left-to-right.
      const branchPipe = comp
        .filter(
          (id) =>
            !rowOf.has(id) &&
            !isTriggerKind(graph.nodes[id].kind) &&
            !isDataNode(id) &&
            minBranchOf(id) === b,
        )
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

      // 3b. Triggers stay in the leftmost column (col 0) and claim the topmost
      // row matching where they are used (sharing that row only with their connected
      // control-flow counterpart(s)), ahead of branch data inputs (`FR-AUTO-247`).
      const readyTriggers: Array<{ id: string; preferredRow: number }> = []
      for (const id of comp) {
        if (rowOf.has(id) || !isTriggerKind(graph.nodes[id].kind)) continue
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

      // 3c. Inputs & pure transforms EXCLUSIVE to branch `b` come FIRST (right-to-left),
      // strictly avoiding every trigger row across all columns (`FR-AUTO-247`).
      for (let c = maxCol; c >= 0; c -= 1) {
        const exclData = comp.filter(
          (id) =>
            !rowOf.has(id) &&
            colOf.get(id) === c &&
            isDataNode(id) &&
            (branchesOf.get(id)?.size ?? 0) === 1 &&
            branchesOf.get(id)?.has(b),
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

      // 3d. Inputs & pure transforms SHARED between branch `b` and later branches
      // come AFTER branch `b`'s exclusive inputs and BEFORE branch `b + 1`.
      const sharedFloor =
        maxPlacedInBranch >= leadRow
          ? Math.max(leadRow + 1, maxExclusiveDataRow + 1)
          : leadRow

      for (let c = maxCol; c >= 0; c -= 1) {
        const sharedData = comp.filter(
          (id) =>
            !rowOf.has(id) &&
            colOf.get(id) === c &&
            isDataNode(id) &&
            (branchesOf.get(id)?.size ?? 0) > 1 &&
            minBranchOf(id) === b,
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

      if (maxPlacedInBranch >= leadRow) {
        nextBranchRow = maxPlacedInBranch + 1
      }
    }

    // 3e. Any remaining unplaced nodes (e.g. completely isolated data blocks)
    for (let c = 0; c <= maxCol; c += 1) {
      const rest = comp
        .filter((id) => !rowOf.has(id) && colOf.get(id) === c)
        .sort(compareNodeIds)
      for (const id of rest) {
        rowOf.set(id, claimRow(c, nextBranchRow, true))
      }
    }

    // 4. Compute grid column X and row Y coordinates snapped to 20px grid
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
