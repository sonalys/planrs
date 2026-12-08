/**
 * Concise 1-line canvas card summaries for `FlowNode`s (`DR-0077`).
 */

import type { ExpressionValues } from './expressionValues'
import { type DslType, scheduleDescription } from './automations'
import {
  type ConditionOperator,
  effectiveActionTarget,
  effectivePortSlot,
  findVariableByAttrs,
  type FlowGraph,
  type FlowNode,
  incomingDataEdge,
  isLoopContainerNode,
  isXmlEmpty,
  loopContainerItemName,
  operatorSpec,
  resolveSlotValueType,
  slotShortSummary,
  targetDisplayName,
  transformDefaultLabel,
  valueSourceDisplayLabel,
} from './flowCatalog'

// ---------------------------------------------------------------------------
// Card 1-line summaries
// ---------------------------------------------------------------------------

function compactConditionOp(op: ConditionOperator, leftType?: DslType): string {
  return operatorSpec(op, leftType).label
}

/** Concise 1-line preview shown directly on a canvas node card. */
export function nodeSummary(
  node: FlowNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
): string {
  switch (node.kind) {
    case 'trigger': {
      if (node.events.length === 0) return 'Pick an event or schedule'
      return node.events
        .map((e) => {
          if (e.kind === 'schedule') return scheduleDescription(e.schedule)
          if (e.kind === 'expr') return 'Custom trigger'
          const base = values
            ? `#${findVariableByAttrs(e.attrs, values)?.exprValue.name ?? 'Missing value'}`
            : 'Value'
          if (e.column) {
            const col =
              values?.columns.find((c) => c.attrs.id === e.column)?.name ??
              'column'
            return `${base}.#${col} ${e.event}`
          }
          if (e.field) return `${base}.${e.field} ${e.event}`
          if (e.keys?.length) return `${base}.${e.keys.join('.')} ${e.event}`
          return `${base} ${e.event}`
        })
        .join(' or ')
    }
    case 'formula_source':
      return node.watches.length > 0
        ? `Watches ${node.watches.join(', ')}`
        : 'Updates automatically when inputs change'
    case 'value_source':
      return valueSourceDisplayLabel(node, values, graph)
    case 'condition': {
      const row = node.row
      if (row.kind === 'expr') {
        return isXmlEmpty(row.xml)
          ? 'Write condition expression'
          : 'Custom expression'
      }
      const leftEdge = graph
        ? incomingDataEdge(graph, node.id, 'left')
        : undefined
      const leftSlot = graph
        ? effectivePortSlot(graph, node.id, 'left', row.left)
        : row.left
      if (leftSlot.kind === 'empty') return 'Pick input & condition'
      const rightSlot = graph
        ? effectivePortSlot(graph, node.id, 'right', row.right)
        : row.right
      const leftType =
        graph && values
          ? resolveSlotValueType(leftSlot, graph, values)
          : undefined
      const opText = compactConditionOp(row.operator, leftType)
      const takesRight = operatorSpec(row.operator, leftType).takesRight
      const predicate = takesRight
        ? `${opText} ${slotShortSummary(rightSlot, values, graph)}`
        : opText
      return leftEdge
        ? predicate
        : `${slotShortSummary(leftSlot, values, graph)} ${predicate}`
    }
    case 'logic_gate':
      if (node.op === 'and') return 'Match All (AND)'
      if (node.op === 'or') return 'Match Any (OR)'
      return 'NOT'
    case 'transform':
      return node.label?.trim() || transformDefaultLabel(node, values, graph)
    case 'for_each': {
      const listSlot = graph
        ? effectivePortSlot(graph, node.id, 'list', node.list)
        : node.list
      return `For each ${node.item || 'item'} in ${slotShortSummary(listSlot, values, graph)}`
    }
    case 'map_list': {
      const listSlot = graph
        ? effectivePortSlot(graph, node.id, 'list', node.list)
        : node.list
      return `Map each ${loopContainerItemName(node)} in ${slotShortSummary(listSlot, values, graph)}`
    }
    case 'loop_start': {
      const parent = graph?.nodes[node.parentLoopId]
      const itemName = isLoopContainerNode(parent)
        ? loopContainerItemName(parent)
        : 'item'
      return parent?.kind === 'map_list'
        ? `Each ${itemName}`
        : `Start (${itemName})`
    }
    case 'loop_end': {
      const parent = graph?.nodes[node.parentLoopId]
      if (parent?.kind === 'map_list') {
        const resSlot = graph
          ? effectivePortSlot(graph, node.id, 'result', node.result)
          : (node.result ?? { kind: 'empty' as const })
        return resSlot.kind !== 'empty'
          ? `Output ${slotShortSummary(resSlot, values, graph)}`
          : 'Mapped output'
      }
      return 'End of iteration'
    }
    case 'set': {
      const parentLoop = node.parentLoopId
        ? graph?.nodes[node.parentLoopId]
        : undefined
      const itemName =
        parentLoop?.kind === 'for_each' ? parentLoop.item : 'item'
      const target = graph
        ? effectiveActionTarget(graph, node, values)
        : node.target
      const valSlot = graph
        ? effectivePortSlot(graph, node.id, 'value', node.value)
        : node.value
      return `Set ${targetDisplayName(target, values, itemName)} = ${slotShortSummary(valSlot, values, graph)}`
    }
    case 'append': {
      const parentLoop = node.parentLoopId
        ? graph?.nodes[node.parentLoopId]
        : undefined
      const itemName =
        parentLoop?.kind === 'for_each' ? parentLoop.item : 'item'
      const target = graph
        ? effectiveActionTarget(graph, node, values)
        : node.target
      const valSlot = graph
        ? effectivePortSlot(graph, node.id, 'value', node.value)
        : node.value
      return `Add ${slotShortSummary(valSlot, values, graph)} to ${targetDisplayName(target, values, itemName)}`
    }
    case 'call':
      if (!node.pluginAlias || !node.functionName) {
        return 'Pick a plugin command'
      }
      return `${node.pluginAlias}.${node.functionName}(…)${node.as ? ` → ${node.as}` : ''}`
  }
}
