/**
 * Graph-First visual flow layout, 20px grid snapping, Postman Flows-style
 * explicit named port geometry, non-overlapping free-spot placement, on-demand
 * layered DAG Tidy coordinates, and SVG cubic bezier wire routing
 * (`DR-0077`, `FR-AUTO-229`, `FR-AUTO-231`, `FR-AUTO-237`).
 *
 * Key Graph-First invariant: `computeFlowLayout` NEVER moves any top-level
 * node — every top-level node renders at its own `node.pos` while `ForEach`
 * body nodes position relative to their enclosing `ForEach` container.
 */
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import { type DslType, typeLabel } from './automations'
import type { Point, Rect } from './canvas'
import {
  compareNodeIds,
  dateOpSpec,
  edgeSourceValueRef,
  effectivePortSlot,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  incomingDataEdge,
  MAX_UI_COORD,
  MIN_UI_COORD,
  mathOpSpec,
  type NodePort,
  type NodePosition,
  operatorSpec,
  resolvePortOutputType,
  resolveSlotValueType,
  resolveTransformOutputType,
  resolveValueRefType,
  targetExpectedType,
  transformDefaultLabel,
  valueRefLabel,
} from './flowCatalog'

export const FLOW_GRID_SIZE = 20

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
const LOOP_PAD_X = 24
const LOOP_PAD_TOP = 16
const LOOP_PAD_BOTTOM = 24
const LOOP_BODY_GAP = 56
const VALUE_ROW_GAP = 20

const TIDY_ORIGIN_X = 40
const TIDY_ORIGIN_Y = 40
const TIDY_COL_GAP = 80
const TIDY_ROW_GAP = 20
const TIDY_COMPONENT_GAP = 80
const FREE_POS_MARGIN = 20

interface NodeRect extends Rect {
  id: string
  /** Primary port center offset from `y` (`NODE_PORT_Y`, `LOOP_PORT_Y`, or centered port). */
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

function r(n: number): number {
  const rounded = Math.round(n * 10) / 10
  return Object.is(rounded, -0) ? 0 : rounded
}

function clampCoord(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.max(MIN_UI_COORD, Math.min(MAX_UI_COORD, n))
}

/** Snaps any canvas coordinate to the 20px dot grid (matching `CanvasBlock`). */
export function snapToFlowGrid(pos: NodePosition): NodePosition {
  const snap = (v: number): number => {
    const s = Math.round(clampCoord(v) / FLOW_GRID_SIZE) * FLOW_GRID_SIZE
    return Object.is(s, -0) ? 0 : s
  }
  return { x: snap(pos.x), y: snap(pos.y) }
}

function snapUpGrid(v: number): number {
  const s = Math.ceil(v / FLOW_GRID_SIZE) * FLOW_GRID_SIZE
  return Object.is(s, -0) ? 0 : s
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
 * `offsetY` positions for any `FlowNode` (`DR-0077`).
 *
 * - Unified `When` (`bool`) flow replaces the separate `Run` (`exec`) arrow:
 *   Triggers and Formula Sources emit `When` (`out`), Conditions optionally
 *   accept `When` (`gate`) and emit `Match` (`out`), Logic Gates combine `bool`
 *   inputs (`in:0..N`), and Actions accept `When` (`gate`) and emit `Then` (`then`).
 * - `condition.left` resolves its live `valueType` from its incoming `data`
 *   edge (or inline ref) so the port dot tints with the connected type accent.
 * - `condition.right` (`Compare to`) appears whenever `operatorSpec.takesRight`
 *   (or wired) so a 2nd Value block can plug in directly.
 * - `logic_gate` shows `inputCount` input ports (`in:0..inputCount-1`) plus
 *   `in:add` for `and`/`or` (`in:0` for `not`).
 */
export function computeNodePorts(
  node: FlowNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): NodePort[] {
  const showConditionGate = !node.parentLoopId && graph.mode !== 'formula'

  switch (node.kind) {
    case 'trigger':
    case 'formula_source':
      return [
        {
          id: 'out',
          side: 'out',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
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
      let leftType: DslType | null = null
      if (node.row.kind === 'compare' && values) {
        const leftSlot = effectivePortSlot(
          graph,
          node.id,
          'left',
          node.row.left,
        )
        if (leftSlot.kind !== 'empty') {
          const resolved = resolveSlotValueType(
            leftSlot,
            graph,
            values,
            catalog,
          )
          if (resolved.type !== 'any') leftType = resolved
        }
      }
      const ports: NodePort[] = []
      if (showConditionGate) {
        ports.push({
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(ports.length),
        })
      }
      ports.push({
        id: 'left',
        side: 'in',
        kind: 'data',
        label: 'Input',
        valueType: leftType,
        offsetY: portRowCenter(ports.length),
      })
      if (node.row.kind === 'compare') {
        const spec = operatorSpec(
          node.row.operator,
          leftType ?? { type: 'any' },
        )
        const rightEdge = incomingDataEdge(graph, node.id, 'right')
        if (spec.takesRight) {
          let rightType: DslType | null = null
          if (values) {
            if (rightEdge) {
              const rRef = edgeSourceValueRef(graph, rightEdge)
              if (rRef) {
                const rt = resolveValueRefType(rRef, graph, values, catalog)
                if (rt.type !== 'any') rightType = rt
              }
            }
            if (!rightType && leftType) {
              if (spec.rightKind === 'text') rightType = { type: 'string' }
              else if (spec.rightKind === 'item') {
                rightType =
                  leftType.type === 'list' ? (leftType.item ?? null) : null
              } else if (spec.rightKind === 'same') {
                rightType = leftType
              }
            }
          }
          ports.push({
            id: 'right',
            side: 'in',
            kind: 'data',
            label: 'Compare to',
            valueType: rightType,
            offsetY: portRowCenter(ports.length),
          })
        }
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
        const count = Math.max(2, node.inputCount)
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
        if (incomingDataEdge(graph, node.id, 'predicate')) {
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
        if (dateOpSpec(cfg.op).takesAmount) {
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
      } else if (cfg.kind === 'plugin_query') {
        const plugin = catalog?.plugins.find((p) => p.alias === cfg.pluginAlias)
        const fn = plugin?.functions.find(
          (f) => f.name === cfg.functionName && f.kind === 'query',
        )
        let maxWiredArg = -1
        for (const e of graph.edges) {
          if (e.kind !== 'data' || e.toNodeId !== node.id) continue
          const m = /^arg:(\d+)$/.exec(e.toPortId)
          if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
        }
        const argCount = fn
          ? fn.params.length
          : Math.max(cfg.args.length, maxWiredArg + 1)
        for (let i = 0; i < argCount; i += 1) {
          const param = fn?.params[i]
          leftPorts.push({
            id: `arg:${i}`,
            side: 'in',
            kind: 'data',
            label: param?.name ?? `Arg ${i + 1}`,
            valueType: param?.type ?? null,
            offsetY: portRowCenter(i),
          })
        }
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
      const outType = resolveTransformOutputType(node, graph, values, catalog)
      return [
        ...leftPorts,
        {
          id: 'out',
          side: 'out',
          kind: 'data',
          label: 'Result',
          valueType: outType,
          offsetY: portRowCenter(0),
        },
      ]
    }

    case 'set':
    case 'append': {
      const leftPorts: NodePort[] = [
        {
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
        {
          id: 'value',
          side: 'in',
          kind: 'data',
          label: 'Value',
          valueType: values
            ? targetExpectedType(node.target, node.kind, values)
            : null,
          offsetY: portRowCenter(1),
        },
      ]
      return [
        ...leftPorts,
        {
          id: 'then',
          side: 'out',
          kind: 'bool',
          label: 'Then',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
      ]
    }

    case 'call': {
      const leftPorts: NodePort[] = [
        {
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
      ]
      const plugin = catalog?.plugins.find((p) => p.alias === node.pluginAlias)
      const fn = plugin?.functions.find((f) => f.name === node.functionName)
      let maxWiredArg = -1
      for (const e of graph.edges) {
        if (e.kind !== 'data' || e.toNodeId !== node.id) continue
        const m = /^arg:(\d+)$/.exec(e.toPortId)
        if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
      }
      const argCount = fn
        ? fn.params.length
        : Math.max(node.args.length, maxWiredArg + 1)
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
          id: 'then',
          side: 'out',
          kind: 'bool',
          label: 'Then',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
      ]
      if (node.as.trim() !== '' && fn?.returns.type !== 'nothing') {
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
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: LOOP_PORT_Y,
        },
        {
          id: 'list',
          side: 'in',
          kind: 'data',
          label: 'List',
          valueType: { type: 'list', item: { type: 'record', fields: {} } },
          offsetY: r(LOOP_HEADER_HEIGHT + PORT_ROW_HEIGHT / 2),
        },
        {
          id: 'then',
          side: 'out',
          kind: 'bool',
          label: 'Then',
          valueType: { type: 'boolean' },
          offsetY: LOOP_PORT_Y,
        },
      ]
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

function localLoopValueIds(graph: FlowGraph, loopId: string): string[] {
  return Object.values(graph.nodes)
    .filter((n) => n.kind === 'value_source' && n.parentLoopId === loopId)
    .sort((a, b) => compareNodeIds(a.id, b.id))
    .map((n) => n.id)
}

/** Computes exact pixel dimensions of any `FlowNode` from its ports and (for loops) inner children. */
function computeNodeSize(
  node: FlowNode,
  ports: readonly NodePort[],
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: ReadonlySet<string> = new Set(),
): { width: number; height: number } {
  if (visited.has(node.id)) {
    return { width: NODE_WIDTH, height: NODE_HEIGHT }
  }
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
    const nextVisited = new Set(visited)
    nextVisited.add(node.id)
    const localValIds = localLoopValueIds(graph, node.id)
    const bodyIds = node.bodyNodeIds.filter((bid) => {
      if (bid === node.id || nextVisited.has(bid)) return false
      const bn = graph.nodes[bid]
      return Boolean(bn && bn.kind !== 'for_each')
    })
    const bodyCount = Math.max(1, bodyIds.length)
    let maxBodyHeight = NODE_HEIGHT
    for (const bid of bodyIds) {
      const bn = graph.nodes[bid]
      if (!bn) continue
      const bPorts = computeNodePorts(bn, graph, values, catalog)
      const bSize = computeNodeSize(
        bn,
        bPorts,
        graph,
        values,
        catalog,
        nextVisited,
      )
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
      ports.filter((p) => p.side === 'in' && p.id !== 'gate').length *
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

function edgeDisplayMeta(
  edge: FlowEdge,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): { label?: string; dataType?: string; valueType?: DslType | null } {
  if (edge.kind === 'bool') {
    return {
      label: edge.toPortId === 'gate' ? 'When' : undefined,
      dataType: 'boolean',
      valueType: { type: 'boolean' },
    }
  }
  const fromNode = graph.nodes[edge.fromNodeId]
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
    label = valueRefLabel(fromNode.ref, values, graph)
  } else if (fromNode.kind === 'transform') {
    label =
      fromNode.label?.trim() || transformDefaultLabel(fromNode, values, graph)
  } else if (fromNode.kind === 'call') {
    label = fromNode.as.trim() || undefined
  }
  return {
    label,
    dataType: valueType ? typeLabel(valueType) : undefined,
    valueType,
  }
}

/**
 * Graph-First layout (`DR-0077`, `FR-AUTO-237`):
 * - Uses every top-level node's explicit `node.pos` directly (**never moves cards**).
 * - Places `ForEach` inner loop children relative to `loop.pos`.
 * - Routes every explicit `FlowEdge` in `graph.edges` between exact port centers (0px drift).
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

  // 1. Place all top-level nodes at their exact persisted `node.pos`
  for (const node of Object.values(graph.nodes)) {
    if (node.parentLoopId && graph.nodes[node.parentLoopId]) continue
    const size = sizeByNode[node.id] ?? {
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
    }
    const ports = portsByNode[node.id] ?? []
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

  // 2. Place `ForEach` inner loop children cleanly relative to `loop.pos`
  for (const node of Object.values(graph.nodes)) {
    if (node.kind !== 'for_each') continue
    const loopRect = rects[node.id]
    if (!loopRect) continue
    const localValIds = localLoopValueIds(graph, node.id)
    let innerX = loopRect.x + LOOP_PAD_X
    const innerTop = loopRect.y + LOOP_HEADER_HEIGHT + LOOP_PAD_TOP

    if (localValIds.length > 0) {
      let valY = innerTop
      for (const vid of localValIds) {
        const vn = graph.nodes[vid]
        if (!vn) continue
        const ports = portsByNode[vid] ?? []
        rects[vid] = {
          id: vid,
          x: r(innerX),
          y: r(valY),
          width: VALUE_NODE_WIDTH,
          height: VALUE_NODE_HEIGHT,
          portY: primaryPortY(vn, ports),
          ports,
        }
        valY += VALUE_NODE_HEIGHT + VALUE_ROW_GAP
      }
      innerX += VALUE_NODE_WIDTH + LOOP_BODY_GAP
    }

    for (const bid of node.bodyNodeIds) {
      const bn = graph.nodes[bid]
      if (!bn) continue
      const size = sizeByNode[bid] ?? { width: NODE_WIDTH, height: NODE_HEIGHT }
      const ports = portsByNode[bid] ?? []
      rects[bid] = {
        id: bid,
        x: r(innerX),
        y: r(innerTop),
        width: size.width,
        height: size.height,
        portY: primaryPortY(bn, ports),
        ports,
      }
      innerX += size.width + LOOP_BODY_GAP
    }
  }

  // 3. Route every explicit `FlowEdge` between exact port coordinates (0px drift!)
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

  // 4. Total bounding box for Fit-to-View (`revealViewport`).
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
 * for a newly created node without moving any existing node (`DR-0077`).
 */
export function findFreeNodePosition(
  graph: FlowGraph,
  preferred: NodePosition,
  size: { width: number; height: number },
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): NodePosition {
  const base = snapToFlowGrid(preferred)
  const existing: Rect[] = []
  for (const node of Object.values(graph.nodes)) {
    if (node.parentLoopId && graph.nodes[node.parentLoopId]) continue
    const ports = computeNodePorts(node, graph, values, catalog)
    const sz = computeNodeSize(node, ports, graph, values, catalog)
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
 * every top-level node in `graph` (used by explicit **Tidy** and one-time
 * legacy import; `DR-0077`).
 */
export function computeTidyPositions(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): Record<string, NodePosition> {
  const positions: Record<string, NodePosition> = {}
  const topNodes = Object.values(graph.nodes)
    .filter((n) => !(n.parentLoopId && graph.nodes[n.parentLoopId]))
    .sort((a, b) => compareNodeIds(a.id, b.id))

  if (topNodes.length === 0) return positions

  const topSet = new Set(topNodes.map((n) => n.id))
  const portsByNode: Record<string, NodePort[]> = {}
  const sizeByNode: Record<string, { width: number; height: number }> = {}
  for (const node of topNodes) {
    const ports = computeNodePorts(node, graph, values, catalog)
    portsByNode[node.id] = ports
    sizeByNode[node.id] = computeNodeSize(node, ports, graph, values, catalog)
  }

  // Lift edges incident to loop-body nodes up to their enclosing top-level `ForEach`
  const liftToTop = (id: string): string | null => {
    const n = graph.nodes[id]
    if (!n) return null
    if (topSet.has(n.id)) return n.id
    if (n.parentLoopId && topSet.has(n.parentLoopId)) return n.parentLoopId
    return null
  }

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
    const u = liftToTop(edge.fromNodeId)
    const v = liftToTop(edge.toNodeId)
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

  const isActionKind = (k: FlowNode['kind']): boolean =>
    k === 'set' || k === 'append' || k === 'for_each' || k === 'call'

  let cursorY = TIDY_ORIGIN_Y

  for (const comp of components) {
    const compTop = cursorY
    const colOf = new Map<string, number>()
    const visiting = new Set<string>()

    // 1. Compute longest-path left-to-right column index per node
    const computeCol = (id: string): number => {
      const cached = colOf.get(id)
      if (cached !== undefined) return cached
      if (visiting.has(id)) return 1
      visiting.add(id)
      const node = graph.nodes[id]
      let col = 0
      if (node.kind === 'trigger' || node.kind === 'formula_source') {
        col = 0
      } else if (node.kind === 'value_source') {
        col = 0
      } else if (node.kind === 'condition' || node.kind === 'transform') {
        col = 1
      } else if (node.kind === 'logic_gate') {
        col = 2
      } else {
        col = 1
      }

      for (const e of inEdges.get(id) ?? []) {
        col = Math.max(col, computeCol(e.from) + 1)
      }
      visiting.delete(id)
      colOf.set(id, col)
      return col
    }

    for (const id of comp) computeCol(id)

    // Ensure actions sit to the right of all non-action nodes in this component when there are gates/conditions
    let maxCol = 0
    for (const c of colOf.values()) {
      if (c > maxCol) maxCol = c
    }

    // 2. Compute column X coordinates snapped to 20px grid
    const colWidths = new Map<number, number>()
    for (const id of comp) {
      const c = colOf.get(id) ?? 0
      const w = sizeByNode[id]?.width ?? NODE_WIDTH
      colWidths.set(c, Math.max(colWidths.get(c) ?? 0, w))
    }
    const colX = new Map<number, number>()
    let curX = TIDY_ORIGIN_X
    for (let c = 0; c <= maxCol; c += 1) {
      colX.set(c, curX)
      const w = colWidths.get(c)
      if (w !== undefined) curX = snapUpGrid(curX + w + TIDY_COL_GAP)
    }

    const colBottom = new Map<number, number>()
    let compBottom = compTop + NODE_HEIGHT

    const assign = (id: string, x: number, y: number): void => {
      const pos = snapToFlowGrid({ x, y })
      positions[id] = pos
      const c = colOf.get(id) ?? 0
      const h = sizeByNode[id]?.height ?? NODE_HEIGHT
      const bottom = pos.y + h
      colBottom.set(c, Math.max(colBottom.get(c) ?? compTop, bottom))
      if (bottom > compBottom) compBottom = bottom
    }

    // 3. Place Triggers / FormulaSource stacked at top of Col 0
    const triggerIds = comp.filter((id) => {
      const k = graph.nodes[id]?.kind
      return k === 'trigger' || k === 'formula_source'
    })
    let trigY = compTop
    for (const tid of triggerIds) {
      assign(tid, colX.get(0) ?? TIDY_ORIGIN_X, trigY)
      const h = sizeByNode[tid]?.height ?? NODE_HEIGHT
      trigY = snapUpGrid(trigY + h + TIDY_ROW_GAP)
    }
    const triggersBottom =
      triggerIds.length > 0
        ? Math.max(compTop + NODE_HEIGHT, trigY - TIDY_ROW_GAP)
        : compTop
    const dataStartY =
      triggerIds.length > 0 ? snapUpGrid(triggersBottom + 40) : compTop

    // 4. Place Actions along top corridor left-to-right (aligned with trigger exec corridor!)
    for (let c = 0; c <= maxCol; c += 1) {
      const actionsInCol = comp.filter(
        (id) => colOf.get(id) === c && isActionKind(graph.nodes[id].kind),
      )
      if (actionsInCol.length === 0) continue
      let actY = compTop
      for (const aid of actionsInCol) {
        const node = graph.nodes[aid]
        const h = sizeByNode[aid]?.height ?? NODE_HEIGHT
        const idealY =
          actY === compTop && node.kind === 'for_each'
            ? snapUpGrid(compTop + (NODE_PORT_Y - LOOP_PORT_Y))
            : actY
        assign(aid, colX.get(c) ?? TIDY_ORIGIN_X, idealY)
        actY = snapUpGrid(positions[aid].y + h + TIDY_ROW_GAP)
      }
    }

    // 5. Place middle data/bool nodes (Conditions, Transforms, Logic Gates) left-to-right
    for (let c = 1; c <= maxCol; c += 1) {
      const midIds = comp.filter((id) => {
        const k = graph.nodes[id].kind
        return (
          colOf.get(id) === c &&
          (k === 'condition' || k === 'transform' || k === 'logic_gate')
        )
      })
      if (midIds.length === 0) continue
      const x = colX.get(c) ?? TIDY_ORIGIN_X
      const existingBottom = colBottom.get(c)
      const hasInlineWhenNode = midIds.some((id) =>
        (inEdges.get(id) ?? []).some((e) => {
          const fk = graph.nodes[e.from]?.kind
          return (
            e.kind === 'bool' &&
            (fk === 'trigger' ||
              fk === 'formula_source' ||
              (fk !== undefined && isActionKind(fk)))
          )
        }),
      )
      const baseLaneY = hasInlineWhenNode ? compTop : dataStartY
      let minNextY =
        existingBottom !== undefined
          ? Math.max(baseLaneY, snapUpGrid(existingBottom + TIDY_ROW_GAP))
          : baseLaneY

      const desired = midIds.map((id) => {
        const h = sizeByNode[id]?.height ?? NODE_HEIGHT
        const upYs: number[] = []
        for (const e of inEdges.get(id) ?? []) {
          const upPos = positions[e.from]
          if (!upPos) continue
          const upPort = portsByNode[e.from]?.find(
            (p) => p.side === 'out' && p.id === e.fromPortId,
          )
          upYs.push(
            upPos.y +
              (upPort?.offsetY ??
                (sizeByNode[e.from]?.height ?? NODE_HEIGHT) / 2),
          )
        }
        const avgY =
          upYs.length > 0
            ? upYs.reduce((a, b) => a + b, 0) / upYs.length
            : minNextY + h / 2
        const idealY = Math.max(minNextY, avgY - h / 2)
        return { id, idealY, height: h }
      })
      desired.sort((a, b) => a.idealY - b.idealY || compareNodeIds(a.id, b.id))

      for (const item of desired) {
        const placedY = snapUpGrid(Math.max(minNextY, item.idealY))
        assign(item.id, x, placedY)
        minNextY = snapUpGrid(positions[item.id].y + item.height + TIDY_ROW_GAP)
      }
    }

    // 6. Place Col 0 `value_source` blocks aligned horizontally to their downstream target ports
    const valIds = comp.filter((id) => graph.nodes[id].kind === 'value_source')
    if (valIds.length > 0) {
      const x = colX.get(0) ?? TIDY_ORIGIN_X
      let minNextY = dataStartY
      const desiredVals = valIds.map((vid) => {
        const targetYs: number[] = []
        for (const e of outEdges.get(vid) ?? []) {
          if (e.kind !== 'data') continue
          const targetPos = positions[e.to]
          if (!targetPos) continue
          const toPort = portsByNode[e.to]?.find(
            (p) => p.side === 'in' && p.id === e.toPortId,
          )
          targetYs.push(
            targetPos.y +
              (toPort?.offsetY ??
                (sizeByNode[e.to]?.height ?? NODE_HEIGHT) / 2),
          )
        }
        const avgY =
          targetYs.length > 0
            ? targetYs.reduce((a, b) => a + b, 0) / targetYs.length
            : minNextY + VALUE_NODE_HEIGHT / 2
        const idealY = Math.max(minNextY, avgY - VALUE_NODE_HEIGHT / 2)
        return { id: vid, idealY }
      })
      desiredVals.sort(
        (a, b) => a.idealY - b.idealY || compareNodeIds(a.id, b.id),
      )
      for (const item of desiredVals) {
        const placedY = snapUpGrid(Math.max(minNextY, item.idealY))
        assign(item.id, x, placedY)
        minNextY = snapUpGrid(
          positions[item.id].y + VALUE_NODE_HEIGHT + VALUE_ROW_GAP,
        )
      }
    }

    cursorY = snapUpGrid(compBottom + TIDY_COMPONENT_GAP)
  }

  return positions
}
