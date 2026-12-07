/**
 * Deterministic left-to-right layered DAG auto-layout, Postman Flows-style
 * explicit named port geometry, and SVG cubic bezier wire routing for the
 * Visual Automation Flow Canvas v2 (DR-0076, FR-AUTO-229, FR-AUTO-231).
 *
 * Exports shared pixel constants (`NODE_HEADER_HEIGHT`, `PORT_ROW_HEIGHT`,
 * `NODE_PAD_BOTTOM`, `NODE_PORT_Y`, `LOOP_PORT_Y`, `VALUE_NODE_WIDTH`,
 * `GATE_NODE_WIDTH`, …) so Svelte node cards, loop containers, and SVG wires
 * share ONE mathematical source of truth with zero vertical port drift.
 */
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import { type DslType, typeLabel } from './automations'
import type { Point, Rect } from './canvas'
import {
  dateOpSpec,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  mathOpSpec,
  type NodePort,
  resolveValueRefType,
  targetExpectedType,
} from './flowGraph'

export const NODE_WIDTH = 264
export const NODE_HEIGHT = 96
export const VALUE_NODE_WIDTH = 216
export const VALUE_NODE_HEIGHT = 68
export const GATE_NODE_WIDTH = 176
export const GATE_NODE_HEIGHT = 76
export const NODE_HEADER_HEIGHT = 56
export const GATE_HEADER_HEIGHT = 34
export const PORT_ROW_HEIGHT = 28
export const NODE_PAD_BOTTOM = 12
export const NODE_PORT_Y = NODE_HEADER_HEIGHT + PORT_ROW_HEIGHT / 2

export const LOOP_HEADER_HEIGHT = 56
export const LOOP_PORT_Y = LOOP_HEADER_HEIGHT / 2
export const LOOP_PAD_X = 24
export const LOOP_PAD_TOP = 16
export const LOOP_PAD_BOTTOM = 24
export const LOOP_BODY_GAP = 56

const COL_GAP = 88
const ROW_GAP = 32
const DATA_ROW_GAP = 28
const VALUE_ROW_GAP = 20
const TRIGGER_GAP = 16
const LANE_GAP = 88
const CANVAS_ORIGIN_X = 48
const CANVAS_ORIGIN_Y = 48

export interface NodeRect extends Rect {
  id: string
  /** Primary port center offset from `y` (`NODE_PORT_Y`, `LOOP_PORT_Y`, or centered port). */
  portY: number
  /** Whether this node's position came from persisted manual `ui` coordinates. */
  manual: boolean
  /** Explicit Postman Flows-style named input & output ports with exact pixel `offsetY`. */
  ports: NodePort[]
}

export interface LaidOutEdge {
  edge: FlowEdge
  fromPortId: string
  toPortId: string
  from: Point
  to: Point
  /** SVG cubic bezier `d` path string. */
  d: string
  /** Midpoint on the curve for the inline `+` insert button or data wire badge. */
  mid: Point
}

export interface FlowLayout {
  nodes: Record<string, NodeRect>
  edges: LaidOutEdge[]
  /** Bounding box enclosing every node, for `revealViewport()` / Fit to view. */
  bounds: Rect
}

function r(n: number): number {
  return Math.round(n * 10) / 10
}

function portRowCenter(rowIndex: number): number {
  return r(
    NODE_HEADER_HEIGHT + rowIndex * PORT_ROW_HEIGHT + PORT_ROW_HEIGHT / 2,
  )
}

function gateRowCenter(rowIndex: number): number {
  return r(
    GATE_HEADER_HEIGHT + rowIndex * PORT_ROW_HEIGHT + PORT_ROW_HEIGHT / 2,
  )
}

/** Smooth horizontal cubic bezier curve between two ports (`from` -> `to`) plus midpoint at `t = 0.5`. */
export function cubicBezierPath(
  from: Point,
  to: Point,
): { d: string; mid: Point } {
  const dx = to.x - from.x
  const curve = Math.max(48, Math.min(220, Math.abs(dx) * 0.5 + 24))
  const c1x = from.x + curve
  const c1y = from.y
  const c2x = to.x - curve
  const c2y = to.y
  const d = `M ${r(from.x)} ${r(from.y)} C ${r(c1x)} ${r(c1y)}, ${r(c2x)} ${r(c2y)}, ${r(to.x)} ${r(to.y)}`
  const mid: Point = {
    x: r((from.x + 3 * c1x + 3 * c2x + to.x) / 8),
    y: r((from.y + 3 * c1y + 3 * c2y + to.y) / 8),
  }
  return { d, mid }
}

/**
 * Computes the exact Postman Flows-style named ports and vertical pixel
 * `offsetY` positions for any `FlowNode`.
 */
export function computeNodePorts(
  node: FlowNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): NodePort[] {
  const lane = graph.lanes[node.laneIndex]
  const isFirstGuardedAction = Boolean(
    lane &&
      !lane.isFormula &&
      !node.parentLoopId &&
      lane.actionNodeIds[0] === node.id &&
      (lane.conditionNodeIds.length > 0 || lane.logicGateNodeIds.length > 0),
  )

  switch (node.kind) {
    case 'trigger':
    case 'formula_source':
      return [
        {
          id: 'exec',
          side: 'out',
          kind: 'exec',
          label: 'Run',
          offsetY: portRowCenter(0),
        },
      ]

    case 'value_source': {
      const ty: DslType | null = values
        ? resolveValueRefType(node.ref, graph, values, catalog)
        : null
      return [
        {
          id: 'out',
          side: 'out',
          kind: 'data',
          label: ty ? typeLabel(ty) : 'Value',
          valueType: ty,
          offsetY: r(VALUE_NODE_HEIGHT / 2),
        },
      ]
    }

    case 'condition': {
      const ports: NodePort[] = [
        {
          id: 'left',
          side: 'in',
          kind: 'data',
          label: 'Input',
          valueType: null,
          offsetY: portRowCenter(0),
        },
      ]
      if (node.row.kind === 'compare' && node.row.right.kind === 'ref') {
        ports.push({
          id: 'right',
          side: 'in',
          kind: 'data',
          label: 'Compare to',
          valueType: null,
          offsetY: portRowCenter(1),
        })
      }
      ports.push({
        id: 'out',
        side: 'out',
        kind: 'bool',
        label: 'Match',
        valueType: { type: 'boolean' },
        offsetY: portRowCenter(0),
      })
      return ports
    }

    case 'logic_gate': {
      const ports: NodePort[] = []
      const count = node.inputs.length
      if (node.op === 'not') {
        ports.push({
          id: 'in:0',
          side: 'in',
          kind: 'bool',
          label: 'Input',
          valueType: { type: 'boolean' },
          offsetY: gateRowCenter(0),
        })
      } else {
        for (let i = 0; i < count; i += 1) {
          ports.push({
            id: `in:${i}`,
            side: 'in',
            kind: 'bool',
            label: `In ${i + 1}`,
            valueType: { type: 'boolean' },
            offsetY: gateRowCenter(i),
          })
        }
        ports.push({
          id: 'in:add',
          side: 'in',
          kind: 'bool',
          label: 'Add input',
          valueType: { type: 'boolean' },
          offsetY: gateRowCenter(count),
        })
      }
      const leftRows = ports.length
      ports.push({
        id: 'out',
        side: 'out',
        kind: 'bool',
        label: 'Out',
        valueType: { type: 'boolean' },
        offsetY: r(GATE_HEADER_HEIGHT + (leftRows * PORT_ROW_HEIGHT) / 2),
      })
      return ports
    }

    case 'transform': {
      const cfg = node.config
      const leftPorts: NodePort[] = []
      if (cfg.kind === 'filter_rows') {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'List',
          valueType: { type: 'list', item: { type: 'record', fields: {} } },
          offsetY: portRowCenter(0),
        })
        const hasPredWire = graph.edges.some(
          (e) =>
            e.kind === 'data' &&
            e.toNodeId === node.id &&
            e.toPortId === 'predicate',
        )
        if (hasPredWire) {
          leftPorts.push({
            id: 'predicate',
            side: 'in',
            kind: 'data',
            label: 'Filter data',
            valueType: null,
            offsetY: portRowCenter(1),
          })
        }
      } else if (cfg.kind === 'column_aggregate') {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'List',
          valueType: { type: 'list' },
          offsetY: portRowCenter(0),
        })
      } else if (cfg.kind === 'math') {
        leftPorts.push({
          id: 'left',
          side: 'in',
          kind: 'data',
          label: 'Left',
          valueType: { type: 'float' },
          offsetY: portRowCenter(0),
        })
        const arity = mathOpSpec(cfg.op).arity
        if (arity === 'binary') {
          leftPorts.push({
            id: 'right',
            side: 'in',
            kind: 'data',
            label: 'Right',
            valueType: { type: 'float' },
            offsetY: portRowCenter(1),
          })
        } else if (arity === 'ternary') {
          leftPorts.push(
            {
              id: 'min',
              side: 'in',
              kind: 'data',
              label: 'Min',
              valueType: { type: 'float' },
              offsetY: portRowCenter(1),
            },
            {
              id: 'max',
              side: 'in',
              kind: 'data',
              label: 'Max',
              valueType: { type: 'float' },
              offsetY: portRowCenter(2),
            },
          )
        }
      } else if (cfg.kind === 'date_calc') {
        leftPorts.push({
          id: 'base',
          side: 'in',
          kind: 'data',
          label: 'Date',
          valueType: { type: 'time' },
          offsetY: portRowCenter(0),
        })
        if (dateOpSpec(cfg.op).takesAmount && cfg.amount?.kind === 'ref') {
          leftPorts.push({
            id: 'amount',
            side: 'in',
            kind: 'data',
            label: 'Amount',
            valueType: { type: 'integer' },
            offsetY: portRowCenter(1),
          })
        }
      } else if (cfg.kind === 'string_op') {
        leftPorts.push({
          id: 'input',
          side: 'in',
          kind: 'data',
          label: 'Text',
          valueType: { type: 'string' },
          offsetY: portRowCenter(0),
        })
      } else {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'Input',
          valueType: null,
          offsetY: portRowCenter(0),
        })
      }
      return [
        ...leftPorts,
        {
          id: 'out',
          side: 'out',
          kind: 'data',
          label: 'Result',
          valueType: node.outputType,
          offsetY: portRowCenter(0),
        },
      ]
    }

    case 'set':
    case 'append': {
      const leftPorts: NodePort[] = [
        {
          id: 'exec',
          side: 'in',
          kind: 'exec',
          label: 'Run',
          offsetY: portRowCenter(0),
        },
      ]
      if (isFirstGuardedAction) {
        leftPorts.push({
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(leftPorts.length),
        })
      }
      leftPorts.push({
        id: 'value',
        side: 'in',
        kind: 'data',
        label: 'Value',
        valueType: values
          ? targetExpectedType(node.target, node.kind, values)
          : null,
        offsetY: portRowCenter(leftPorts.length),
      })
      return [
        ...leftPorts,
        {
          id: 'exec',
          side: 'out',
          kind: 'exec',
          label: 'Next',
          offsetY: portRowCenter(0),
        },
      ]
    }

    case 'call': {
      const leftPorts: NodePort[] = [
        {
          id: 'exec',
          side: 'in',
          kind: 'exec',
          label: 'Run',
          offsetY: portRowCenter(0),
        },
      ]
      if (isFirstGuardedAction) {
        leftPorts.push({
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(leftPorts.length),
        })
      }
      const plugin = catalog?.plugins.find((p) => p.alias === node.pluginAlias)
      const fn = plugin?.functions.find((f) => f.name === node.functionName)
      const argCount = Math.max(node.args.length, fn?.params.length ?? 0)
      for (let i = 0; i < argCount; i += 1) {
        const param = fn?.params[i]
        leftPorts.push({
          id: `arg:${i}`,
          side: 'in',
          kind: 'data',
          label: param?.name ?? `Arg ${i + 1}`,
          valueType: param?.type ?? null,
          offsetY: portRowCenter(leftPorts.length),
        })
      }
      const rightPorts: NodePort[] = [
        {
          id: 'exec',
          side: 'out',
          kind: 'exec',
          label: 'Next',
          offsetY: portRowCenter(0),
        },
      ]
      if (node.as.trim() !== '') {
        rightPorts.push({
          id: 'result',
          side: 'out',
          kind: 'data',
          label: node.as.trim(),
          valueType: fn?.returns ?? null,
          offsetY: portRowCenter(1),
        })
      }
      return [...leftPorts, ...rightPorts]
    }

    case 'for_each': {
      const ports: NodePort[] = [
        {
          id: 'exec',
          side: 'in',
          kind: 'exec',
          label: 'Run',
          offsetY: LOOP_PORT_Y,
        },
      ]
      let nextRow = 0
      if (isFirstGuardedAction) {
        ports.push({
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: r(
            LOOP_HEADER_HEIGHT +
              nextRow * PORT_ROW_HEIGHT +
              PORT_ROW_HEIGHT / 2,
          ),
        })
        nextRow += 1
      }
      ports.push({
        id: 'list',
        side: 'in',
        kind: 'data',
        label: 'List',
        valueType: { type: 'list' },
        offsetY: r(
          LOOP_HEADER_HEIGHT + nextRow * PORT_ROW_HEIGHT + PORT_ROW_HEIGHT / 2,
        ),
      })
      ports.push({
        id: 'exec',
        side: 'out',
        kind: 'exec',
        label: 'Next',
        offsetY: LOOP_PORT_Y,
      })
      return ports
    }
  }
}

function primaryPortY(node: FlowNode, ports: readonly NodePort[]): number {
  if (node.kind === 'for_each') return LOOP_PORT_Y
  if (node.kind === 'value_source') return r(VALUE_NODE_HEIGHT / 2)
  if (node.kind === 'logic_gate') {
    return (
      ports.find((p) => p.side === 'out')?.offsetY ?? r(GATE_NODE_HEIGHT / 2)
    )
  }
  return ports[0]?.offsetY ?? NODE_PORT_Y
}

/** Computes exact pixel dimensions of a single node from its ports and (for loops) inner children. */
function computeNodeSize(
  node: FlowNode,
  ports: readonly NodePort[],
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): { width: number; height: number } {
  if (node.kind === 'value_source') {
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
  if (node.kind === 'for_each') {
    const lane = graph.lanes[node.laneIndex]
    const localValIds = (lane?.valueSourceNodeIds ?? []).filter(
      (vid) => graph.nodes[vid]?.parentLoopId === node.id,
    )
    const bodyCount = Math.max(1, node.bodyNodeIds.length)
    let maxBodyHeight = NODE_HEIGHT
    for (const bid of node.bodyNodeIds) {
      const bn = graph.nodes[bid]
      if (!bn) continue
      const bPorts = computeNodePorts(bn, graph, values, catalog)
      const bSize = computeNodeSize(bn, bPorts, graph, values, catalog)
      if (bSize.height > maxBodyHeight) maxBodyHeight = bSize.height
    }
    const localValHeight =
      localValIds.length > 0
        ? localValIds.length * VALUE_NODE_HEIGHT +
          Math.max(0, localValIds.length - 1) * VALUE_ROW_GAP
        : 0
    const leftExtraWidth =
      localValIds.length > 0 ? VALUE_NODE_WIDTH + LOOP_BODY_GAP : 0
    const bodyWidth =
      bodyCount * NODE_WIDTH + Math.max(0, bodyCount - 1) * LOOP_BODY_GAP
    const width = Math.max(
      NODE_WIDTH + LOOP_PAD_X * 2,
      LOOP_PAD_X * 2 + leftExtraWidth + bodyWidth,
    )
    const minPortHeight =
      LOOP_HEADER_HEIGHT +
      ports.filter((p) => p.side === 'in' && p.id !== 'exec').length *
        PORT_ROW_HEIGHT +
      LOOP_PAD_BOTTOM
    const innerHeight = Math.max(maxBodyHeight, localValHeight)
    const height = Math.max(
      minPortHeight,
      LOOP_HEADER_HEIGHT + LOOP_PAD_TOP + innerHeight + LOOP_PAD_BOTTOM,
    )
    return { width, height }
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

/**
 * Computes true topological left-to-right layered DAG layout merged with
 * persisted manual `graph.ui.nodes`, exposing exact `NodePort` offsets on
 * every `NodeRect` and exact endpoint coordinates on every `LaidOutEdge`.
 */
export function computeFlowLayout(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowLayout {
  const rects: Record<string, NodeRect> = {}
  const portsByNode: Record<string, NodePort[]> = {}
  const sizeByNode: Record<string, { width: number; height: number }> = {}

  for (const node of Object.values(graph.nodes)) {
    const ports = computeNodePorts(node, graph, values, catalog)
    portsByNode[node.id] = ports
    sizeByNode[node.id] = computeNodeSize(node, ports, graph, values, catalog)
  }

  let cursorY = CANVAS_ORIGIN_Y
  const loopOffsetY = NODE_PORT_Y - LOOP_PORT_Y

  for (const lane of graph.lanes) {
    const laneTop = cursorY
    const triggerIds =
      lane.triggerNodeIds.length > 0
        ? lane.triggerNodeIds
        : [lane.triggerNodeId]
    const laneValIds = (lane.valueSourceNodeIds ?? []).filter(
      (vid) =>
        graph.nodes[vid]?.kind === 'value_source' &&
        !graph.nodes[vid]?.parentLoopId,
    )

    // 1. Compute topological column index for every non-action node in this branch
    //    Col 0: Trigger(s) + lane-level ValueSource blocks
    //    Col 1+: Conditions, Transforms, Logic Gates (strictly left-to-right!)
    const colOf = new Map<string, number>()
    for (const tid of triggerIds) colOf.set(tid, 0)
    for (const vid of laneValIds) colOf.set(vid, 0)

    const middleIds = [
      ...lane.conditionNodeIds,
      ...lane.transformNodeIds,
      ...(lane.logicGateNodeIds ?? []),
    ].filter((id) => Boolean(graph.nodes[id]))
    const middleSet = new Set(middleIds)

    const upstreamOf = new Map<string, string[]>()
    for (const id of middleIds) upstreamOf.set(id, [])
    for (const edge of graph.edges) {
      if (edge.kind === 'exec') continue
      if (!middleSet.has(edge.toNodeId)) continue
      if (middleSet.has(edge.fromNodeId)) {
        upstreamOf.get(edge.toNodeId)?.push(edge.fromNodeId)
      }
    }

    const visiting = new Set<string>()
    const computeCol = (id: string): number => {
      const cached = colOf.get(id)
      if (cached !== undefined) return cached
      if (visiting.has(id)) return 1
      visiting.add(id)
      const node = graph.nodes[id]
      let col = node?.kind === 'logic_gate' ? 2 : 1
      for (const upId of upstreamOf.get(id) ?? []) {
        col = Math.max(col, computeCol(upId) + 1)
      }
      visiting.delete(id)
      colOf.set(id, col)
      return col
    }
    for (const id of middleIds) computeCol(id)

    let maxNonActionCol = 0
    for (const col of colOf.values()) {
      if (col > maxNonActionCol) maxNonActionCol = col
    }
    const actionStartCol = maxNonActionCol + 1

    lane.actionNodeIds.forEach((aid, idx) => {
      if (graph.nodes[aid]) colOf.set(aid, actionStartCol + idx)
    })

    // 2. Compute dynamic X coordinate of every column from max node width in that column
    const colWidths = new Map<number, number>()
    for (const [id, col] of colOf.entries()) {
      const w = sizeByNode[id]?.width ?? NODE_WIDTH
      colWidths.set(col, Math.max(colWidths.get(col) ?? 0, w))
    }
    const maxCol = Math.max(
      actionStartCol + Math.max(0, lane.actionNodeIds.length - 1),
      maxNonActionCol,
    )
    const colX = new Map<number, number>()
    let curX = CANVAS_ORIGIN_X
    for (let c = 0; c <= maxCol; c += 1) {
      colX.set(c, r(curX))
      const w = colWidths.get(c)
      if (w !== undefined) curX += w + COL_GAP
    }

    const place = (
      id: string,
      autoX: number,
      autoY: number,
      deltaX = 0,
      deltaY = 0,
    ): NodeRect => {
      const node = graph.nodes[id]
      const size = sizeByNode[id] ?? { width: NODE_WIDTH, height: NODE_HEIGHT }
      const ports = portsByNode[id] ?? []
      const portY = node ? primaryPortY(node, ports) : NODE_PORT_Y
      const saved = graph.ui.nodes[id]
      const rect: NodeRect = saved
        ? {
            id,
            x: saved.x,
            y: saved.y,
            width: size.width,
            height: size.height,
            portY,
            manual: true,
            ports,
          }
        : {
            id,
            x: r(autoX + deltaX),
            y: r(autoY + deltaY),
            width: size.width,
            height: size.height,
            portY,
            manual: false,
            ports,
          }
      rects[id] = rect
      return rect
    }

    let laneAutoBottom = laneTop + NODE_HEIGHT

    // 3. Place Trigger(s) stacked at the top of Col 0
    let triggerY = laneTop
    for (const tid of triggerIds) {
      if (!graph.nodes[tid]) continue
      const size = sizeByNode[tid] ?? { width: NODE_WIDTH, height: NODE_HEIGHT }
      place(tid, colX.get(0) ?? CANVAS_ORIGIN_X, triggerY)
      triggerY += size.height + TRIGGER_GAP
    }
    const triggersBottom = Math.max(
      laneTop + NODE_HEIGHT,
      triggerY - TRIGGER_GAP,
    )
    laneAutoBottom = Math.max(laneAutoBottom, triggersBottom)

    const dataStartY = triggersBottom + ROW_GAP

    // 4. Place Actions along the top corridor (collinear `exec` port with Trigger!)
    const autoYOf = new Map<string, number>()
    for (const aid of lane.actionNodeIds) {
      const node = graph.nodes[aid]
      if (!node) continue
      const col = colOf.get(aid) ?? actionStartCol
      const ax = colX.get(col) ?? CANVAS_ORIGIN_X
      const size = sizeByNode[aid] ?? { width: NODE_WIDTH, height: NODE_HEIGHT }
      const autoY = node.kind === 'for_each' ? laneTop + loopOffsetY : laneTop
      const rect = place(aid, ax, autoY)
      autoYOf.set(aid, autoY)
      laneAutoBottom = Math.max(laneAutoBottom, autoY + size.height)

      if (node.kind === 'for_each') {
        const dx = rect.x - ax
        const dy = rect.y - autoY
        const localValIds = (lane.valueSourceNodeIds ?? []).filter(
          (vid) => graph.nodes[vid]?.parentLoopId === node.id,
        )
        let innerX = ax + LOOP_PAD_X
        const innerTop = autoY + LOOP_HEADER_HEIGHT + LOOP_PAD_TOP
        if (localValIds.length > 0) {
          let valY = innerTop
          for (const vid of localValIds) {
            place(vid, innerX, valY, dx, dy)
            valY += VALUE_NODE_HEIGHT + VALUE_ROW_GAP
          }
          innerX += VALUE_NODE_WIDTH + LOOP_BODY_GAP
        }
        for (const bid of node.bodyNodeIds) {
          if (!graph.nodes[bid]) continue
          place(bid, innerX, innerTop, dx, dy)
          autoYOf.set(bid, innerTop)
          innerX += NODE_WIDTH + LOOP_BODY_GAP
        }
      }
    }

    // 5. Place middle columns (Col 1 .. maxNonActionCol) left-to-right with barycenter alignment
    for (let c = 1; c <= maxNonActionCol; c += 1) {
      const idsInCol = middleIds.filter((id) => colOf.get(id) === c)
      if (idsInCol.length === 0) continue

      const x = colX.get(c) ?? CANVAS_ORIGIN_X
      if (c === 1) {
        idsInCol.sort((a, b) => {
          const na = graph.nodes[a]
          const nb = graph.nodes[b]
          const ka = na?.kind === 'condition' ? 0 : 1
          const kb = nb?.kind === 'condition' ? 0 : 1
          if (ka !== kb) return ka - kb
          return (na?.orderIndex ?? 0) - (nb?.orderIndex ?? 0)
        })
        let curY = dataStartY
        for (const id of idsInCol) {
          const size = sizeByNode[id] ?? {
            width: NODE_WIDTH,
            height: NODE_HEIGHT,
          }
          place(id, x, curY)
          autoYOf.set(id, curY)
          curY += size.height + DATA_ROW_GAP
          laneAutoBottom = Math.max(laneAutoBottom, curY - DATA_ROW_GAP)
        }
      } else {
        const desired = idsInCol.map((id) => {
          const size = sizeByNode[id] ?? {
            width: NODE_WIDTH,
            height: NODE_HEIGHT,
          }
          const incomingYs: number[] = []
          for (const edge of graph.edges) {
            if (edge.toNodeId !== id || edge.kind === 'exec') continue
            const upAutoY = autoYOf.get(edge.fromNodeId)
            if (upAutoY === undefined) continue
            const upPort = portsByNode[edge.fromNodeId]?.find(
              (p) => p.side === 'out' && p.id === edge.fromPortId,
            )
            incomingYs.push(
              upAutoY +
                (upPort?.offsetY ??
                  (sizeByNode[edge.fromNodeId]?.height ?? NODE_HEIGHT) / 2),
            )
          }
          const avgInY =
            incomingYs.length > 0
              ? incomingYs.reduce((a, b) => a + b, 0) / incomingYs.length
              : dataStartY + size.height / 2
          const idealY = Math.max(dataStartY, avgInY - size.height / 2)
          return {
            id,
            idealY,
            height: size.height,
            order: graph.nodes[id]?.orderIndex ?? 0,
          }
        })
        desired.sort((a, b) => a.idealY - b.idealY || a.order - b.order)
        let minNextY = dataStartY
        for (const item of desired) {
          const placedY = r(Math.max(minNextY, item.idealY))
          place(item.id, x, placedY)
          autoYOf.set(item.id, placedY)
          minNextY = placedY + item.height + DATA_ROW_GAP
          laneAutoBottom = Math.max(laneAutoBottom, placedY + item.height)
        }
      }
    }

    // 6. Place Col 0 `value_source` blocks aligned directly to their target input ports!
    if (laneValIds.length > 0) {
      const x = colX.get(0) ?? CANVAS_ORIGIN_X
      const desiredVals = laneValIds.map((vid) => {
        const targetPortYs: number[] = []
        for (const edge of graph.edges) {
          if (edge.fromNodeId !== vid || edge.kind !== 'data') continue
          const targetAutoY = autoYOf.get(edge.toNodeId)
          if (targetAutoY === undefined) continue
          const toPort = portsByNode[edge.toNodeId]?.find(
            (p) => p.side === 'in' && p.id === edge.toPortId,
          )
          targetPortYs.push(
            targetAutoY +
              (toPort?.offsetY ??
                (sizeByNode[edge.toNodeId]?.height ?? NODE_HEIGHT) / 2),
          )
        }
        const avgTargetY =
          targetPortYs.length > 0
            ? targetPortYs.reduce((a, b) => a + b, 0) / targetPortYs.length
            : dataStartY + VALUE_NODE_HEIGHT / 2
        const idealY = Math.max(dataStartY, avgTargetY - VALUE_NODE_HEIGHT / 2)
        return {
          id: vid,
          idealY,
          order: graph.nodes[vid]?.orderIndex ?? 0,
        }
      })
      desiredVals.sort((a, b) => a.idealY - b.idealY || a.order - b.order)
      let minNextY = dataStartY
      for (const item of desiredVals) {
        const placedY = r(Math.max(minNextY, item.idealY))
        place(item.id, x, placedY)
        minNextY = placedY + VALUE_NODE_HEIGHT + VALUE_ROW_GAP
        laneAutoBottom = Math.max(laneAutoBottom, placedY + VALUE_NODE_HEIGHT)
      }
    }

    cursorY = r(laneAutoBottom + LANE_GAP)
  }

  // Build SVG cubic bezier paths anchored to exact port coordinates (0px drift!)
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
    laidEdges.push({
      edge,
      fromPortId: fromPort?.id ?? edge.fromPortId,
      toPortId: toPort?.id ?? edge.toPortId,
      from,
      to,
      d,
      mid,
    })
  }

  // Total bounding box for Fit-to-View (`revealViewport`).
  const all = Object.values(rects)
  let bounds: Rect = {
    x: 0,
    y: 0,
    width: NODE_WIDTH + CANVAS_ORIGIN_X * 2,
    height: NODE_HEIGHT + CANVAS_ORIGIN_Y * 2,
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
