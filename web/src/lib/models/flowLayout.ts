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
  edgeSourceSlot,
  effectiveActionTarget,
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
  targetExpectedType,
  transformDefaultLabel,
  valueSourceDisplayLabel,
  valueSourceFieldKeys,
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

/**
 * Smooth horizontal cubic bezier curve between two ports (`from` -> `to`) plus
 * midpoint at `t = 0.5`.
 *
 * Finishes with an 18px horizontal lead-in segment (`L to.x to.y`) whose C1
 * tangent matches the Bezier entry control point `c2 = (entryX - curve, to.y)`.
 * Because the SVG arrowhead marker spans `15px` back from `to.x` along the
 * horizontal end tangent, ending on a true horizontal stub guarantees the wire
 * enters the dead center of the arrowhead's base even on arbitrarily steep or
 * backward-looping wires.
 */
export function cubicBezierPath(
  from: Point,
  to: Point,
): { d: string; mid: Point } {
  const leadIn = 18
  const entryX = to.x - leadIn
  const dx = entryX - from.x
  const dy = to.y - from.y
  const curve = Math.max(
    36,
    Math.min(180, Math.abs(dx) * 0.48 + Math.min(72, Math.abs(dy) * 0.16) + 20),
  )
  const c1x = from.x + curve
  const c1y = from.y
  const c2x = entryX - curve
  const c2y = to.y
  const d = `M ${r(from.x)} ${r(from.y)} C ${r(c1x)} ${r(c1y)}, ${r(c2x)} ${r(c2y)}, ${r(entryX)} ${r(to.y)} L ${r(to.x)} ${r(to.y)}`
  const mid: Point = {
    x: r((from.x + 3 * c1x + 3 * c2x + entryX) / 8),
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
      const ty = resolvePortOutputType(node, 'out', graph, values, catalog)
      if (node.value?.kind === 'record') {
        const keys = valueSourceFieldKeys(graph, node)
        const leftPorts: NodePort[] = keys.map((key, idx) => ({
          id: `field:${key}`,
          side: 'in',
          kind: 'data',
          label: key,
          valueType:
            node.recordType?.type === 'record'
              ? (node.recordType.fields[key] ?? null)
              : null,
          offsetY: portRowCenter(idx),
        }))
        return [
          ...leftPorts,
          {
            id: 'out',
            side: 'out',
            kind: 'data',
            label: ty ? typeLabel(ty) : 'Object',
            valueType: ty,
            offsetY: portRowCenter(0),
          },
        ]
      }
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
              const rSlot = edgeSourceSlot(graph, rightEdge)
              if (rSlot) {
                const rt = resolveSlotValueType(rSlot, graph, values, catalog)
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
      ports.push(
        {
          id: 'out',
          side: 'out',
          kind: 'bool',
          label: 'Match',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
        {
          id: 'else',
          side: 'out',
          kind: 'bool',
          label: 'Not match',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(1),
        },
      )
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
      } else if (cfg.kind === 'list_item') {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'List',
          valueType: { type: 'list' },
          offsetY: portRowCenter(0),
        })
        if (cfg.mode === 'index') {
          leftPorts.push({
            id: 'index',
            side: 'in',
            kind: 'data',
            label: 'Index',
            valueType: { type: 'integer' },
            offsetY: portRowCenter(1),
          })
        }
      } else if (cfg.kind === 'object_transform') {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'Input',
          valueType: null,
          offsetY: portRowCenter(0),
        })
        if (cfg.mode === 'object' || cfg.mode === 'merge') {
          for (const row of cfg.fields) {
            const portId = `field:${row.id}`
            const wired = Boolean(incomingDataEdge(graph, node.id, portId))
            if ((!row.fromField && !row.fromColumn) || wired) {
              leftPorts.push({
                id: portId,
                side: 'in',
                kind: 'data',
                label: row.key.trim() || 'Field',
                valueType: null,
                offsetY: portRowCenter(leftPorts.length),
              })
            }
          }
        }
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
          label: cfg.kind === 'list_item' ? 'Item' : 'Result',
          valueType: outType,
          offsetY: portRowCenter(0),
        },
      ]
    }

    case 'set':
    case 'append': {
      const effTarget = effectiveActionTarget(graph, node, values)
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
          id: 'target',
          side: 'in',
          kind: 'data',
          label: node.kind === 'append' ? 'List' : 'Target',
          valueType: node.kind === 'append' ? { type: 'list' } : null,
          offsetY: portRowCenter(1),
        },
        {
          id: 'value',
          side: 'in',
          kind: 'data',
          label: node.kind === 'append' ? 'Item' : 'Value',
          valueType: values
            ? targetExpectedType(effTarget, node.kind, values)
            : null,
          offsetY: portRowCenter(2),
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
  if (node.kind === 'value_source' && node.value?.kind !== 'record') {
    return r(VALUE_NODE_HEIGHT / 2)
  }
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
  if (node.kind === 'value_source' && node.value?.kind !== 'record') {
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
    let localValHeight = 0
    let localValMaxWidth = 0
    for (let i = 0; i < localValIds.length; i += 1) {
      const vn = graph.nodes[localValIds[i]]
      if (!vn) continue
      const vPorts = computeNodePorts(vn, graph, values, catalog)
      const vSize = computeNodeSize(
        vn,
        vPorts,
        graph,
        values,
        catalog,
        nextVisited,
      )
      localValHeight += vSize.height + (i > 0 ? VALUE_ROW_GAP : 0)
      if (vSize.width > localValMaxWidth) localValMaxWidth = vSize.width
    }
    const leftExtraWidth =
      localValIds.length > 0 ? localValMaxWidth + LOOP_BODY_GAP : 0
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
  const fromNode = graph.nodes[edge.fromNodeId]
  if (edge.kind === 'bool') {
    const label =
      fromNode?.kind === 'condition' && edge.fromPortId === 'else'
        ? 'Not match'
        : edge.toPortId === 'gate'
          ? 'When'
          : undefined
    return {
      label,
      dataType: 'boolean',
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
      let maxValW = VALUE_NODE_WIDTH
      for (const vid of localValIds) {
        const vn = graph.nodes[vid]
        if (!vn) continue
        const ports = portsByNode[vid] ?? []
        const sz = sizeByNode[vid] ?? {
          width: VALUE_NODE_WIDTH,
          height: VALUE_NODE_HEIGHT,
        }
        if (sz.width > maxValW) maxValW = sz.width
        rects[vid] = {
          id: vid,
          x: r(innerX),
          y: r(valY),
          width: sz.width,
          height: sz.height,
          portY: primaryPortY(vn, ports),
          ports,
        }
        valY += sz.height + VALUE_ROW_GAP
      }
      innerX += maxValW + LOOP_BODY_GAP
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

  const isSourceKind = (k: FlowNode['kind']): boolean =>
    k === 'trigger' || k === 'formula_source' || k === 'value_source'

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

    // 2. Pull every trigger & input (`trigger`, `formula_source`, `value_source`)
    // forward to the column immediately before the first place it is used!
    // Process right-to-left (highest column first) so chained inputs (e.g. a
    // value feeding a record value feeding an action) pull forward together.
    const byColDesc = [...comp].sort(
      (a, b) =>
        (colOf.get(b) ?? 0) - (colOf.get(a) ?? 0) || compareNodeIds(a, b),
    )
    for (const id of byColDesc) {
      const node = graph.nodes[id]
      if (!node || !isSourceKind(node.kind)) continue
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

    // 3. Assign discrete grid rows (`row = 0, 1, 2, ...`) per column:
    //    - Core pipeline nodes first, left-to-right (`Match` above `Not match`)
    //    - Triggers & inputs next, right-to-left, on the exact row of their
    //      first use (or the next free row if already taken).
    const rowOf = new Map<string, number>()
    const occupied = new Map<number, Set<number>>()
    const claimRow = (col: number, preferredRow: number): number => {
      let row = Math.max(0, preferredRow)
      let taken = occupied.get(col)
      if (!taken) {
        taken = new Set<number>()
        occupied.set(col, taken)
      }
      while (taken.has(row)) row += 1
      taken.add(row)
      return row
    }

    // 3a. Pipeline nodes left-to-right
    for (let c = 0; c <= maxCol; c += 1) {
      const pipeIds = comp.filter(
        (id) => colOf.get(id) === c && !isSourceKind(graph.nodes[id].kind),
      )
      if (pipeIds.length === 0) continue

      const ranked = pipeIds.map((id) => {
        const inc = inEdges.get(id) ?? []
        let minPredRow = Number.POSITIVE_INFINITY
        let hasElseIn = false
        let hasMatchIn = false
        for (const e of inc) {
          if (e.kind === 'bool' && e.fromPortId === 'else') hasElseIn = true
          if (e.kind === 'bool' && e.fromPortId === 'out') hasMatchIn = true
          const pr = rowOf.get(e.from)
          if (pr !== undefined && pr < minPredRow) minPredRow = pr
        }
        const preferredRow = Number.isFinite(minPredRow)
          ? minPredRow + (hasElseIn && !hasMatchIn ? 1 : 0)
          : 0
        const branchRank = hasElseIn && !hasMatchIn ? 1 : 0
        return { id, preferredRow, branchRank }
      })

      ranked.sort(
        (a, b) =>
          a.preferredRow - b.preferredRow ||
          a.branchRank - b.branchRank ||
          compareNodeIds(a.id, b.id),
      )

      for (const item of ranked) {
        rowOf.set(item.id, claimRow(c, item.preferredRow))
      }
    }

    // 3b. Triggers & inputs right-to-left: column before first use, same row as
    // first use (or next free row if already taken).
    for (let c = maxCol; c >= 0; c -= 1) {
      const sourceIds = comp.filter(
        (id) => colOf.get(id) === c && isSourceKind(graph.nodes[id].kind),
      )
      if (sourceIds.length === 0) continue

      const ranked = sourceIds.map((id) => {
        const node = graph.nodes[id]
        const outs = outEdges.get(id) ?? []
        let bestCol = Number.POSITIVE_INFINITY
        let bestRow = Number.POSITIVE_INFINITY
        let bestPort = Number.POSITIVE_INFINITY

        for (const e of outs) {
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

        const firstUseRow = Number.isFinite(bestRow) ? bestRow : 0
        const kindRank =
          node.kind === 'trigger' || node.kind === 'formula_source' ? 0 : 1
        return { id, firstUseRow, kindRank, bestPort }
      })

      ranked.sort(
        (a, b) =>
          a.firstUseRow - b.firstUseRow ||
          a.kindRank - b.kindRank ||
          a.bestPort - b.bestPort ||
          compareNodeIds(a.id, b.id),
      )

      for (const item of ranked) {
        rowOf.set(item.id, claimRow(c, item.firstUseRow))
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
