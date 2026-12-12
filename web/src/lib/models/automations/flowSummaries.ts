/**
 * Concise 1-line canvas card summaries for `FlowNode`s (`DR-0077`).
 */

import type { ExpressionValues } from './expressionValues'
import {
  type DslType,
  type PluginCatalog,
  scheduleDescription,
} from './automations'
import {
  type ConditionOperator,
  effectiveActionTarget,
  effectivePortSlot,
  exprValueDisplayName,
  findLoopEndNode,
  findLoopStartNode,
  findVariableByAttrs,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  incomingDataEdge,
  isLoopContainerNode,
  isXmlEmpty,
  type LoopContainerNode,
  loopContainerItemName,
  operatorSpec,
  pluginDisplayName,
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

/**
 * Concise 1-line summary of the inner transform pipeline inside a collapsed
 * `Map List` card (`FR-AUTO-261`, DR-0087), e.g. `item → Uppercase → Lowercase`.
 */
export function summarizeMapListChain(
  node: LoopContainerNode,
  graph?: FlowGraph,
  values?: ExpressionValues,
): string {
  const itemName = loopContainerItemName(node)
  if (!graph) return `Each ${itemName}`
  const startNode = findLoopStartNode(graph, node.id)
  const endNode = findLoopEndNode(graph, node.id)
  const innerWorkNodes = Object.values(graph.nodes).filter(
    (n) =>
      n.parentLoopId === node.id &&
      n.kind !== 'loop_start' &&
      n.kind !== 'loop_end' &&
      n.kind !== 'map_input',
  )
  if (node.kind === 'filter_list') {
    const keepEdge = endNode
      ? graph.edges.find(
          (e) =>
            e.kind === 'bool' &&
            e.toNodeId === endNode.id &&
            e.toPortId === 'keep',
        )
      : undefined
    const discardEdge = endNode
      ? graph.edges.find(
          (e) =>
            e.kind === 'bool' &&
            e.toNodeId === endNode.id &&
            e.toPortId === 'discard',
        )
      : undefined
    const predEdge = keepEdge ?? discardEdge
    const modeLabel = discardEdge ? 'Discard' : 'Keep'
    if (!predEdge) {
      return innerWorkNodes.length > 0
        ? `${innerWorkNodes.length} ${innerWorkNodes.length === 1 ? 'step' : 'steps'}`
        : `Each ${itemName}`
    }
    if (
      graph.nodes[predEdge.fromNodeId]?.kind === 'loop_start' &&
      predEdge.fromPortId === 'always'
    ) {
      return discardEdge ? 'Discard all' : 'Keep all (identity)'
    }
    if (innerWorkNodes.length === 1) {
      const predNode = graph.nodes[predEdge.fromNodeId]
      if (predNode?.kind === 'condition') {
        const condText = nodeSummary(predNode, values, graph)
        return `${modeLabel}: ${condText}`
      }
    }
    const stepWord = innerWorkNodes.length === 1 ? 'step' : 'steps'
    return `${modeLabel} · ${innerWorkNodes.length} ${stepWord}`
  }
  if (innerWorkNodes.length === 0) {
    const resEdge = endNode
      ? incomingDataEdge(graph, endNode.id, 'result')
      : undefined
    if (resEdge && startNode && resEdge.fromNodeId === startNode.id) {
      if (resEdge.fromPortId.startsWith('field_out:')) {
        return `${itemName}.${resEdge.fromPortId.slice('field_out:'.length)}`
      }
      if (resEdge.fromPortId.startsWith('col_out:')) {
        const colId = resEdge.fromPortId.slice('col_out:'.length)
        const col = values?.columns.find((c) => c.attrs.id === colId)
        return `${itemName}.#${col?.name ?? 'column'}`
      }
      return `${itemName} (identity)`
    }
    return `Each ${itemName}`
  }

  // Walk backwards from `loop_end:result` when linear, else summarize count + nested maps.
  const chain: string[] = []
  const visited = new Set<string>()
  let curEdge = endNode
    ? incomingDataEdge(graph, endNode.id, 'result')
    : undefined
  let linear = Boolean(curEdge)
  while (curEdge && chain.length < 4) {
    const src = graph.nodes[curEdge.fromNodeId]
    if (!src || visited.has(src.id) || src.parentLoopId !== node.id) {
      linear = false
      break
    }
    visited.add(src.id)
    if (src.kind === 'loop_start') {
      break
    }
    if (src.kind === 'map_input') {
      const pass = node.passInputs?.find((p) => p.id === src.inputId)
      chain.unshift(pass?.key.trim() || src.inputId)
      break
    }
    if (src.kind === 'transform') {
      chain.unshift(src.label?.trim() || transformDefaultLabel(src, values, graph))
    } else if (isLoopContainerNode(src)) {
      chain.unshift(
        `${src.kind === 'filter_list' ? 'Filter' : 'Map'} ${loopContainerItemName(src)}`,
      )
    } else if (src.kind === 'value_source') {
      chain.unshift(valueSourceDisplayLabel(src, values, graph))
    } else {
      chain.unshift(src.kind)
    }
    const incoming = graph.edges.filter(
      (e) => e.toNodeId === src.id && graph.nodes[e.fromNodeId]?.parentLoopId === node.id,
    )
    if (incoming.length === 1) {
      curEdge = incoming[0]
    } else {
      linear = incoming.length === 0
      break
    }
  }

  if (linear && chain.length > 0 && chain.length === innerWorkNodes.length) {
    return `${itemName} → ${chain.join(' → ')}`
  }
  const nestedCount = innerWorkNodes.filter(isLoopContainerNode).length
  const stepWord = innerWorkNodes.length === 1 ? 'step' : 'steps'
  return nestedCount > 0
    ? `${innerWorkNodes.length} ${stepWord} · ${nestedCount} nested ${nestedCount === 1 ? 'sub-canvas' : 'sub-canvases'}`
    : `${innerWorkNodes.length} ${stepWord}`
}

/** Concise 1-line preview shown directly on a canvas node card. */
export function nodeSummary(
  node: FlowNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
  catalog?: PluginCatalog | null,
): string {
  switch (node.kind) {
    case 'trigger': {
      if (node.events.length === 0) return 'Pick an event or schedule'
      return node.events
        .map((e) => {
          if (e.kind === 'schedule') return scheduleDescription(e.schedule)
          if (e.kind === 'plugin_trigger') {
            if (!e.pluginInstallationId || !e.triggerName) {
              return 'Pick a plugin trigger'
            }
            const base = `${pluginDisplayName(e.pluginInstallationId, catalog)}.${e.triggerName}`
            const argSummaries: string[] = []
            let maxArg = (e.args?.length ?? 0) - 1
            if (graph) {
              for (const edge of graph.edges) {
                if (edge.kind !== 'data' || edge.toNodeId !== node.id) continue
                const m = /^arg:(\d+)$/.exec(edge.toPortId)
                if (m) maxArg = Math.max(maxArg, Number.parseInt(m[1], 10))
              }
            }
            for (let i = 0; i <= maxArg; i += 1) {
              const slot = graph
                ? effectivePortSlot(graph, node.id, `arg:${i}`, e.args?.[i])
                : (e.args?.[i] ?? { kind: 'empty' as const })
              if (slot.kind !== 'empty') {
                argSummaries.push(slotShortSummary(slot, values, graph))
              }
            }
            return argSummaries.length > 0
              ? `${base}(${argSummaries.join(', ')})`
              : base
          }
          if (e.kind === 'expr') return 'Custom trigger'
          const hit = values ? findVariableByAttrs(e.attrs, values) : undefined
          const base = values
            ? `#${hit ? exprValueDisplayName(hit.exprValue) : 'Missing value'}`
            : 'Value'
          if (e.column) {
            const col =
              values?.columns.find((c) => c.attrs.id === e.column)?.name ??
              'column'
            return `${base}.#${col} ${e.event}`
          }
          if (e.field) return `${base}.${e.field} ${e.event}`
          if (e.keys?.length) return `${base}.${e.keys.join('.')} ${e.event}`
          const eventLabels: Readonly<Record<string, string>> = {
            comment_added: 'comment added',
            reply_added: 'reply added',
            reaction_added: 'reaction added',
            reaction_removed: 'reaction removed',
            like_added: 'like added',
            like_removed: 'like removed',
            dislike_added: 'dislike added',
            dislike_removed: 'dislike removed',
            vote_added: 'vote added',
            vote_removed: 'vote removed',
            closed: 'closed',
            deadline: 'deadline reached',
          }
          const evLabel = Object.hasOwn(eventLabels, e.event)
            ? eventLabels[e.event]
            : e.event
          return `${base} ${evLabel}`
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
      return (
        node.label?.trim() ||
        transformDefaultLabel(node, values, graph, undefined, catalog)
      )
    case 'map_list':
    case 'filter_list': {
      return summarizeMapListChain(node, graph, values)
    }
    case 'loop_start': {
      const parent = graph?.nodes[node.parentLoopId]
      const itemName = isLoopContainerNode(parent)
        ? loopContainerItemName(parent)
        : 'item'
      return `Each ${itemName}`
    }
    case 'map_input': {
      const parent = graph?.nodes[node.parentLoopId]
      const pass = isLoopContainerNode(parent)
        ? parent.passInputs?.find((p) => p.id === node.inputId)
        : undefined
      return pass?.key.trim() || node.inputId
    }
    case 'loop_end': {
      const parent = graph?.nodes[node.parentLoopId]
      if (parent?.kind === 'filter_list') {
        const keepEdge = graph?.edges.find(
          (e) =>
            e.kind === 'bool' &&
            e.toNodeId === node.id &&
            e.toPortId === 'keep',
        )
        const discardEdge = graph?.edges.find(
          (e) =>
            e.kind === 'bool' &&
            e.toNodeId === node.id &&
            e.toPortId === 'discard',
        )
        const isIdentity = (edge: FlowEdge | undefined) =>
          Boolean(
            edge &&
              graph?.nodes[edge.fromNodeId]?.kind === 'loop_start' &&
              edge.fromPortId === 'always',
          )
        if (keepEdge && !discardEdge) {
          return isIdentity(keepEdge) ? 'Keep all' : 'Keep matching'
        }
        if (discardEdge && !keepEdge) {
          return isIdentity(discardEdge) ? 'Discard all' : 'Discard matching'
        }
        return 'Keep or Discard'
      }
      const resSlot = graph
        ? effectivePortSlot(graph, node.id, 'result', node.result)
        : (node.result ?? { kind: 'empty' as const })
      return resSlot.kind !== 'empty'
        ? `Output ${slotShortSummary(resSlot, values, graph)}`
        : 'Mapped output'
    }
    case 'set': {
      const target = graph
        ? effectiveActionTarget(graph, node, values)
        : node.target
      const valSlot = graph
        ? effectivePortSlot(graph, node.id, 'value', node.value)
        : node.value
      return `Set ${targetDisplayName(target, values, 'item')} = ${slotShortSummary(valSlot, values, graph)}`
    }
    case 'append': {
      const target = graph
        ? effectiveActionTarget(graph, node, values)
        : node.target
      const valSlot = graph
        ? effectivePortSlot(graph, node.id, 'value', node.value)
        : node.value
      return `Add ${slotShortSummary(valSlot, values, graph)} to ${targetDisplayName(target, values, 'item')}`
    }
    case 'call':
      if (!node.pluginInstallationId || !node.functionName) {
        return 'Pick a plugin command'
      }
      return `${pluginDisplayName(node.pluginInstallationId, catalog)}.${node.functionName}(…)${node.as ? ` → ${node.as}` : ''}`
  }
}
