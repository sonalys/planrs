/**
 * Graph-First visual flow geometry constants, 20px grid snapping, SVG cubic
 * bezier curve routing, and explicit named port layout (`DR-0077`,
 * `FR-AUTO-229`, `FR-AUTO-231`, `FR-AUTO-237`).
 */

import type { Point } from '@/lib/models/canvas/canvas'
import type { DslType, PluginCatalog } from './automations'
import type { ExpressionValues } from './expressionValues'
import {
  dateOpSpec,
  dslTypeOfExpressionValue,
  edgeSourceSlot,
  effectiveActionTarget,
  effectivePortSlot,
  type FlowGraph,
  type FlowNode,
  fieldTypeOnListOrRecord,
  flowTypeLabel,
  incomingDataEdge,
  isAppendableReferenceNode,
  isLoopContainerNode,
  isWritableReferenceNode,
  loopContainerItemName,
  loopItemFieldOutputs,
  mapInputFieldOutputs,
  MAX_UI_COORD,
  MIN_UI_COORD,
  mathOpSpec,
  type NodePort,
  type NodePosition,
  operatorSpec,
  resolveLoopItemType,
  resolveMapInputType,
  resolveMapListOutputType,
  resolvePluginTriggerPayload,
  resolvePortExpectedType,
  resolvePortOutputType,
  resolveSlotValueType,
  resolveTransformOutputType,
  targetExpectedType,
  transformFieldOutputs,
  triggerPayloadFieldOutputs,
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

export const LOOP_ANCHOR_WIDTH = 220
export const MAP_SUMMARY_HEIGHT = 28

export function r(n: number): number {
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

export function snapUpGrid(v: number): number {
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

    case 'trigger': {
      const leftPorts: NodePort[] = []
      const rightPorts: NodePort[] = [
        {
          id: 'out',
          side: 'out',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        },
      ]
      if (
        node.events.length === 1 &&
        node.events[0].kind === 'plugin_trigger'
      ) {
        const ev = node.events[0]
        const info = resolvePluginTriggerPayload(node, catalog)
        // FR-AUTO-280: expose typed left-hand input ports (`arg:0..N`) for parameterized plugin triggers.
        let maxWiredArg = -1
        for (const e of graph.edges) {
          if (e.kind !== 'data' || e.toNodeId !== node.id) continue
          const m = /^arg:(\d+)$/.exec(e.toPortId)
          if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
        }
        const params = info?.trigger.params ?? []
        const argCount = info
          ? params.length
          : Math.max(ev.args?.length ?? 0, maxWiredArg + 1)
        for (let i = 0; i < argCount; i += 1) {
          const param = params[i]
          leftPorts.push({
            id: `arg:${i}`,
            side: 'in',
            kind: 'data',
            label: param?.name ?? `Arg ${i + 1}`,
            valueType: param?.type ?? null,
            offsetY: portRowCenter(leftPorts.length),
          })
        }

        const payloadType = info?.trigger.payload ?? { type: 'any' as const }
        const seenPortIds = new Set<string>(['out', 'payload'])
        rightPorts.push({
          id: 'payload',
          side: 'out',
          kind: 'data',
          label: 'trigger',
          valueType: payloadType,
          offsetY: portRowCenter(rightPorts.length),
        })
        for (const fo of triggerPayloadFieldOutputs(node, catalog)) {
          if (seenPortIds.has(fo.portId)) continue
          seenPortIds.add(fo.portId)
          rightPorts.push({
            id: fo.portId,
            side: 'out',
            kind: 'data',
            label: fo.label,
            valueType: fo.type,
            offsetY: portRowCenter(rightPorts.length),
          })
        }
        // Preserve already-wired `field_out:*` ports while catalog is unavailable/offline.
        if (!info) {
          for (const e of graph.edges) {
            if (e.kind !== 'data' || e.fromNodeId !== node.id) continue
            if (
              !e.fromPortId.startsWith('field_out:') ||
              seenPortIds.has(e.fromPortId)
            ) {
              continue
            }
            seenPortIds.add(e.fromPortId)
            rightPorts.push({
              id: e.fromPortId,
              side: 'out',
              kind: 'data',
              label: e.fromPortId.slice('field_out:'.length),
              valueType: { type: 'any' },
              offsetY: portRowCenter(rightPorts.length),
            })
          }
        }
      }
      return [...leftPorts, ...rightPorts]
    }

    case 'value_source': {
      const ty = resolvePortOutputType(node, 'out', graph, values, catalog)
      if (node.value?.kind === 'record') {
        const keys = valueSourceFieldKeys(graph, node)
        const leftPorts: NodePort[] = keys.map((key, idx) => {
          let fieldType: DslType | null =
            node.recordType?.type === 'record'
              ? (node.recordType.fields[key] ?? null)
              : null
          if (!fieldType && node.value?.kind === 'record') {
            const wiredEdge = incomingDataEdge(graph, node.id, `field:${key}`)
            const slot = wiredEdge
              ? edgeSourceSlot(graph, wiredEdge)
              : node.value.fields[key]
            if (slot && slot.kind !== 'empty') {
              const resolved = resolveSlotValueType(
                slot,
                graph,
                values ?? { variables: [], values: [], columns: [] },
                catalog,
              )
              if (resolved.type !== 'any') fieldType = resolved
            }
          }
          return {
            id: `field:${key}`,
            side: 'in',
            kind: 'data',
            label: key,
            valueType: fieldType,
            offsetY: portRowCenter(idx),
          }
        })
        return [
          ...leftPorts,
          {
            id: 'out',
            side: 'out',
            kind: 'data',
            label: 'Value',
            valueType: ty,
            offsetY: portRowCenter(0),
          },
        ]
      }
      if (node.value?.kind === 'template') {
        const inputs = node.value.inputs ?? []
        const leftPorts: NodePort[] = [
          {
            id: 'input:__add__',
            side: 'in',
            kind: 'data',
            label: '+ Drop input',
            valueType: null,
            offsetY: portRowCenter(0),
          },
        ]
        inputs.forEach((inp) => {
          const portId = `input:${inp.id}`
          const wiredEdge = incomingDataEdge(graph, node.id, portId)
          let portType: DslType | null = null
          if (wiredEdge && values) {
            const slot = edgeSourceSlot(graph, wiredEdge)
            if (slot) {
              const resolved = resolveSlotValueType(
                slot,
                graph,
                values,
                catalog,
              )
              if (resolved.type !== 'any') portType = resolved
            }
          }
          leftPorts.push({
            id: portId,
            side: 'in',
            kind: 'data',
            label: inp.key,
            valueType: portType,
            offsetY: portRowCenter(leftPorts.length),
            editable: true,
          })
        })
        return [
          ...leftPorts,
          {
            id: 'out',
            side: 'out',
            kind: 'data',
            label: 'Text',
            valueType: { type: 'string' },
            offsetY: portRowCenter(0),
          },
        ]
      }
      if (isWritableReferenceNode(node, values)) {
        const setExpected = resolvePortExpectedType(
          node,
          'set',
          graph,
          values,
          catalog,
        )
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
            id: 'set',
            side: 'in',
            kind: 'data',
            label: 'Set',
            valueType: setExpected ?? ty,
            offsetY: portRowCenter(1),
          },
        ]
        if (isAppendableReferenceNode(node, graph.mode, values, graph)) {
          const appendExpected = resolvePortExpectedType(
            node,
            'append',
            graph,
            values,
            catalog,
          )
          leftPorts.push({
            id: 'append',
            side: 'in',
            kind: 'data',
            label: 'Add item',
            valueType: appendExpected,
            offsetY: portRowCenter(2),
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
          {
            id: 'out',
            side: 'out',
            kind: 'data',
            label: 'Value',
            valueType: ty,
            offsetY: portRowCenter(1),
          },
        ]
        return [...leftPorts, ...rightPorts]
      }
      return [
        {
          id: 'out',
          side: 'out',
          kind: 'data',
          label: ty ? flowTypeLabel(ty) : 'Value',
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
      const hasCausality = !node.parentLoopId
      const leftPorts: NodePort[] = []
      // FR-AUTO-267 (DR-0089): every root-canvas transform (including Plugin Query and If / Else)
      // accepts `When` (`gate`) at Row 0 and passes causality out via `Then` (`then`) at Row 0;
      // `Map List` interiors remain pure data-flow.
      if (hasCausality) {
        leftPorts.push({
          id: 'gate',
          side: 'in',
          kind: 'bool',
          label: 'When',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(leftPorts.length),
        })
      }
      if (cfg.kind === 'filter_rows') {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'List',
          valueType: { type: 'list', item: { type: 'record', fields: {} } },
          offsetY: portRowCenter(leftPorts.length),
        })
        if (incomingDataEdge(graph, node.id, 'predicate')) {
          leftPorts.push({
            id: 'predicate',
            side: 'in',
            kind: 'data',
            label: 'Filter data',
            valueType: null,
            offsetY: portRowCenter(leftPorts.length),
          })
        }
      } else if (cfg.kind === 'column_aggregate') {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'List',
          valueType: { type: 'list' },
          offsetY: portRowCenter(leftPorts.length),
        })
      } else if (cfg.kind === 'list_item') {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'List',
          valueType: { type: 'list' },
          offsetY: portRowCenter(leftPorts.length),
        })
        if (cfg.mode === 'index') {
          leftPorts.push({
            id: 'index',
            side: 'in',
            kind: 'data',
            label: 'Index',
            valueType: { type: 'integer' },
            offsetY: portRowCenter(leftPorts.length),
          })
        }
      } else if (cfg.kind === 'object_transform') {
        if (cfg.mode === 'extract') {
          leftPorts.push({
            id: 'source',
            side: 'in',
            kind: 'data',
            label: 'Input',
            valueType: null,
            offsetY: portRowCenter(leftPorts.length),
          })
        } else {
          if (cfg.mode === 'merge') {
            leftPorts.push({
              id: 'source',
              side: 'in',
              kind: 'data',
              label: 'Base',
              valueType: null,
              offsetY: portRowCenter(leftPorts.length),
            })
          }
          // Persistent topmost drop-in input: connecting any wire spawns a new field/item port below while leaving this port unchanged (FR-AUTO-246).
          leftPorts.push({
            id: 'field:__add__',
            side: 'in',
            kind: 'data',
            label: cfg.mode === 'list' ? '+ Drop item' : '+ Drop field',
            valueType: null,
            offsetY: portRowCenter(leftPorts.length),
          })
          cfg.fields.forEach((row, idx) => {
            const portId = `field:${row.id}`
            const wiredEdge = incomingDataEdge(graph, node.id, portId)
            if ((!row.fromField && !row.fromColumn) || wiredEdge) {
              let portType: DslType | null = null
              if (values) {
                if (wiredEdge) {
                  const slot = edgeSourceSlot(graph, wiredEdge)
                  if (slot) {
                    const resolved = resolveSlotValueType(
                      slot,
                      graph,
                      values,
                      catalog,
                    )
                    if (resolved.type !== 'any') portType = resolved
                  }
                } else {
                  const expected = resolvePortExpectedType(
                    node,
                    portId,
                    graph,
                    values,
                    catalog,
                  )
                  if (expected && expected.type !== 'any') {
                    portType = expected
                  } else if (row.value.kind !== 'empty') {
                    const resolved = resolveSlotValueType(
                      row.value,
                      graph,
                      values,
                      catalog,
                    )
                    if (resolved.type !== 'any') portType = resolved
                  }
                }
              }
              leftPorts.push({
                id: portId,
                side: 'in',
                kind: 'data',
                label: cfg.mode === 'list' ? `Item ${idx + 1}` : row.key,
                valueType: portType,
                offsetY: portRowCenter(leftPorts.length),
                ...(cfg.mode !== 'list' ? { editable: true } : {}),
              })
            }
          })
          if (
            cfg.mode !== 'merge' &&
            (cfg.source !== null ||
              Boolean(incomingDataEdge(graph, node.id, 'source')))
          ) {
            leftPorts.push({
              id: 'source',
              side: 'in',
              kind: 'data',
              label: 'Input',
              valueType: null,
              offsetY: portRowCenter(leftPorts.length),
            })
          }
        }
      } else if (cfg.kind === 'math') {
        leftPorts.push({
          id: 'left',
          side: 'in',
          kind: 'data',
          label: 'Left',
          valueType: { type: 'float' },
          offsetY: portRowCenter(leftPorts.length),
        })
        const arity = mathOpSpec(cfg.op).arity
        if (arity === 'binary') {
          leftPorts.push({
            id: 'right',
            side: 'in',
            kind: 'data',
            label: 'Right',
            valueType: { type: 'float' },
            offsetY: portRowCenter(leftPorts.length),
          })
        } else if (arity === 'ternary') {
          leftPorts.push(
            {
              id: 'min',
              side: 'in',
              kind: 'data',
              label: 'Min',
              valueType: { type: 'float' },
              offsetY: portRowCenter(leftPorts.length),
            },
            {
              id: 'max',
              side: 'in',
              kind: 'data',
              label: 'Max',
              valueType: { type: 'float' },
              offsetY: portRowCenter(leftPorts.length + 1),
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
          offsetY: portRowCenter(leftPorts.length),
        })
        if (dateOpSpec(cfg.op).takesAmount) {
          leftPorts.push({
            id: 'amount',
            side: 'in',
            kind: 'data',
            label: 'Amount',
            valueType: { type: 'integer' },
            offsetY: portRowCenter(leftPorts.length),
          })
        }
      } else if (cfg.kind === 'string_op') {
        leftPorts.push({
          id: 'input',
          side: 'in',
          kind: 'data',
          label: 'Text',
          valueType: { type: 'string' },
          offsetY: portRowCenter(leftPorts.length),
        })
      } else if (cfg.kind === 'conditional') {
        const thenSlot = effectivePortSlot(graph, node.id, 'then', cfg.whenTrue)
        const elseSlot = effectivePortSlot(
          graph,
          node.id,
          'else',
          cfg.whenFalse,
        )
        const thenType =
          values && thenSlot.kind !== 'empty'
            ? resolveSlotValueType(thenSlot, graph, values, catalog)
            : null
        const elseType =
          values && elseSlot.kind !== 'empty'
            ? resolveSlotValueType(elseSlot, graph, values, catalog)
            : null
        const baseIdx = leftPorts.length
        leftPorts.push(
          {
            id: 'when',
            side: 'in',
            kind: 'bool',
            label: hasCausality ? 'Condition' : 'When',
            valueType: { type: 'boolean' },
            offsetY: portRowCenter(baseIdx),
          },
          {
            id: 'then',
            side: 'in',
            kind: 'data',
            label: 'Then',
            valueType: thenType && thenType.type !== 'any' ? thenType : null,
            offsetY: portRowCenter(baseIdx + 1),
          },
          {
            id: 'else',
            side: 'in',
            kind: 'data',
            label: 'Else',
            valueType:
              elseType && elseType.type !== 'any'
                ? elseType
                : thenType && thenType.type !== 'any'
                  ? thenType
                  : null,
            offsetY: portRowCenter(baseIdx + 2),
          },
        )
      } else if (cfg.kind === 'plugin_query') {
        const plugin = catalog?.plugins.find(
          (p) => p.id === cfg.pluginInstallationId,
        )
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
            offsetY: portRowCenter(leftPorts.length),
          })
        }
      } else {
        leftPorts.push({
          id: 'source',
          side: 'in',
          kind: 'data',
          label: 'Input',
          valueType: null,
          offsetY: portRowCenter(leftPorts.length),
        })
      }
      const outType = resolveTransformOutputType(node, graph, values, catalog)
      const outLabel =
        cfg.kind === 'list_item'
          ? 'Item'
          : cfg.kind === 'object_transform'
            ? cfg.mode === 'list'
              ? 'List'
              : cfg.mode === 'object' || cfg.mode === 'merge'
                ? 'Object'
                : 'Result'
            : 'Result'
      const rightPorts: NodePort[] = []
      if (hasCausality) {
        rightPorts.push({
          id: 'then',
          side: 'out',
          kind: 'bool',
          label: 'Then',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(rightPorts.length),
        })
      }
      rightPorts.push({
        id: 'out',
        side: 'out',
        kind: 'data',
        label: outLabel,
        valueType: outType,
        offsetY: portRowCenter(rightPorts.length),
      })
      const fieldOutputs = transformFieldOutputs(node, graph, values, catalog)
      fieldOutputs.forEach((fo) => {
        rightPorts.push({
          id: fo.portId,
          side: 'out',
          kind: 'data',
          label: fo.label,
          valueType: fo.valueType,
          offsetY: portRowCenter(rightPorts.length),
        })
      })
      return [...leftPorts, ...rightPorts]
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
      const plugin = catalog?.plugins.find(
        (p) => p.id === node.pluginInstallationId,
      )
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

    case 'map_list':
    case 'filter_list': {
      const hasCausality = !node.parentLoopId
      const outType = resolveMapListOutputType(node, graph, values, catalog)
      const listSlot = effectivePortSlot(graph, node.id, 'list', node.list)
      const listType =
        values && listSlot.kind !== 'empty'
          ? resolveSlotValueType(listSlot, graph, values, catalog)
          : { type: 'list' as const }
      const leftPorts: NodePort[] = []
      if (hasCausality) {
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
        id: 'list',
        side: 'in',
        kind: 'data',
        label: 'List',
        valueType: listType.type === 'list' ? listType : { type: 'list' },
        offsetY: portRowCenter(leftPorts.length),
      })
      for (const inp of node.passInputs ?? []) {
        const passType = resolveMapInputType(
          node.id,
          inp.id,
          graph,
          values,
          catalog,
        )
        leftPorts.push({
          id: `pass:${inp.id}`,
          side: 'in',
          kind: 'data',
          label: inp.key.trim() || inp.id,
          valueType: passType.type !== 'any' ? passType : null,
          offsetY: portRowCenter(leftPorts.length),
          editable: true,
        })
      }
      leftPorts.push({
        id: 'pass:__add__',
        side: 'in',
        kind: 'data',
        label: '+ Drop input',
        valueType: null,
        offsetY: portRowCenter(leftPorts.length),
      })
      const rightPorts: NodePort[] = []
      if (hasCausality) {
        rightPorts.push({
          id: 'then',
          side: 'out',
          kind: 'bool',
          label: 'Then',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(rightPorts.length),
        })
      }
      rightPorts.push({
        id: 'out',
        side: 'out',
        kind: 'data',
        label: 'Result',
        valueType: outType,
        offsetY: portRowCenter(rightPorts.length),
      })
      return [...leftPorts, ...rightPorts]
    }

    case 'map_input': {
      const parent = graph.nodes[node.parentLoopId]
      const pass = isLoopContainerNode(parent)
        ? parent.passInputs?.find((p) => p.id === node.inputId)
        : undefined
      const label = pass?.key.trim() || node.inputId
      const inputType = resolveMapInputType(
        node.parentLoopId,
        node.inputId,
        graph,
        values,
        catalog,
      )
      const ports: NodePort[] = [
        {
          id: 'out',
          side: 'out',
          kind: 'data',
          label,
          valueType: inputType,
          offsetY: portRowCenter(0),
        },
      ]
      const seenPortIds = new Set<string>(['out'])
      for (const fo of mapInputFieldOutputs(node, graph, values, catalog)) {
        if (seenPortIds.has(fo.portId)) continue
        seenPortIds.add(fo.portId)
        ports.push({
          id: fo.portId,
          side: 'out',
          kind: 'data',
          label: fo.label,
          valueType: fo.type,
          offsetY: portRowCenter(ports.length),
        })
      }
      return ports
    }

    case 'loop_start': {
      const parent = graph.nodes[node.parentLoopId]
      const container = isLoopContainerNode(parent) ? parent : undefined
      const itemName = container ? loopContainerItemName(container) : 'item'
      const itemType = container
        ? resolveLoopItemType(container, graph, values, catalog)
        : undefined
      const ports: NodePort[] = []
      if (container?.kind === 'filter_list') {
        ports.push({
          id: 'always',
          side: 'out',
          kind: 'bool',
          label: 'Always',
          valueType: { type: 'boolean' },
          offsetY: portRowCenter(0),
        })
      }
      ports.push({
        id: 'item',
        side: 'out',
        kind: 'data',
        label: itemName,
        valueType: itemType ?? { type: 'any' },
        offsetY: portRowCenter(ports.length),
      })
      const seenPortIds = new Set(ports.map((p) => p.id))
      if (container) {
        for (const fo of loopItemFieldOutputs(
          container,
          graph,
          values,
          catalog,
        )) {
          if (seenPortIds.has(fo.portId)) continue
          seenPortIds.add(fo.portId)
          ports.push({
            id: fo.portId,
            side: 'out',
            kind: 'data',
            label: fo.label,
            valueType: fo.type,
            offsetY: portRowCenter(ports.length),
          })
        }
      }
      // Preserve existing wired field_out/col_out ports when schema (`values`) is unavailable or untyped
      if (!values || !itemType || itemType.type === 'any') {
        for (const e of graph.edges) {
          if (e.kind !== 'data' || e.fromNodeId !== node.id) continue
          if (seenPortIds.has(e.fromPortId)) continue
          if (e.fromPortId.startsWith('field_out:')) {
            const field = e.fromPortId.slice('field_out:'.length)
            seenPortIds.add(e.fromPortId)
            ports.push({
              id: e.fromPortId,
              side: 'out',
              kind: 'data',
              label: field,
              valueType: fieldTypeOnListOrRecord(
                itemType ?? { type: 'any' },
                values ?? { variables: [], values: [], columns: [] },
                undefined,
                field,
              ),
              offsetY: portRowCenter(ports.length),
            })
          } else if (e.fromPortId.startsWith('col_out:')) {
            const colId = e.fromPortId.slice('col_out:'.length)
            const col = values?.columns.find((c) => c.attrs.id === colId)
            seenPortIds.add(e.fromPortId)
            ports.push({
              id: e.fromPortId,
              side: 'out',
              kind: 'data',
              label: col ? `#${col.name}` : '#column',
              valueType:
                col && values
                  ? dslTypeOfExpressionValue(col, values)
                  : { type: 'any' },
              offsetY: portRowCenter(ports.length),
            })
          }
        }
      }
      return ports
    }

    case 'loop_end': {
      const parent = graph.nodes[node.parentLoopId]
      if (parent?.kind === 'filter_list') {
        return [
          {
            id: 'keep',
            side: 'in',
            kind: 'bool',
            label: 'Keep',
            valueType: { type: 'boolean' },
            offsetY: portRowCenter(0),
          },
          {
            id: 'discard',
            side: 'in',
            kind: 'bool',
            label: 'Discard',
            valueType: { type: 'boolean' },
            offsetY: portRowCenter(1),
          },
        ]
      }
      let resultType: DslType | null = null
      if (values) {
        const resSlot = effectivePortSlot(
          graph,
          node.id,
          'result',
          node.result,
        )
        if (resSlot.kind !== 'empty') {
          const resolved = resolveSlotValueType(
            resSlot,
            graph,
            values,
            catalog,
          )
          if (resolved.type !== 'any') resultType = resolved
        }
      }
      return [
        {
          id: 'result',
          side: 'in',
          kind: 'data',
          label: 'Output',
          valueType: resultType,
          offsetY: portRowCenter(0),
        },
      ]
    }
  }
}

export function primaryPortY(
  node: FlowNode,
  ports: readonly NodePort[],
): number {
  if (
    node.kind === 'value_source' &&
    node.value?.kind !== 'record' &&
    node.value?.kind !== 'template' &&
    !ports.some((p) => p.side === 'in')
  ) {
    return r(VALUE_NODE_HEIGHT / 2)
  }
  if (node.kind === 'logic_gate') {
    return (
      ports.find((p) => p.side === 'out')?.offsetY ?? r(GATE_NODE_HEIGHT / 2)
    )
  }
  return ports[0]?.offsetY ?? NODE_PORT_Y
}
