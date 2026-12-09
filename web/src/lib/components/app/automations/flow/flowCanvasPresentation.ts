import type { PluginCatalog } from '@/lib/api/plugins'
import {
  type AutomationProblem,
  scheduleDescription,
  scheduleTrigger,
} from '@/lib/models/automations/automations'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  compactTypeLabel,
  compareNodeIds,
  effectiveActionTarget,
  type FlowGraph,
  type FlowNode,
  type ForEachNode,
  findLoopEndNode,
  findLoopStartNode,
  flowTypeLabel,
  incomingDataEdge,
  isLoopContainerNode,
  loopContainerItemName,
  type MapListNode,
  mapListDefaultLabel,
  nodeSummary,
  resolveValueSourceType,
  targetDisplayName,
  valueSourceDisplayLabel,
} from '@/lib/models/automations/flowGraph'
import type { FlowIconName } from './FlowIcon.svelte'
import type { FlowCardCategory } from './flowCardTypes'

export function problemSummary(
  problems: readonly AutomationProblem[],
): string | null {
  if (problems.length === 0) return null
  const seen = new Set<string>()
  const messages: string[] = []
  for (const p of problems) {
    const msg = p.message.trim()
    const key = msg.toLowerCase()
    if (!msg || seen.has(key)) continue
    seen.add(key)
    messages.push(msg)
  }
  return messages.length > 0 ? messages.join(' • ') : null
}

export function containerInnerChildren(
  graph: FlowGraph,
  container: ForEachNode | MapListNode,
): FlowNode[] {
  const ordered: FlowNode[] = []
  const seen = new Set<string>()
  const pushNode = (node: FlowNode | undefined) => {
    if (
      !node ||
      node.parentLoopId !== container.id ||
      isLoopContainerNode(node)
    )
      return
    if (seen.has(node.id)) return
    seen.add(node.id)
    ordered.push(node)
  }

  pushNode(findLoopStartNode(graph, container.id))
  for (const node of Object.values(graph.nodes)
    .filter(
      (n) =>
        n.parentLoopId === container.id &&
        n.kind === 'value_source' &&
        !container.bodyNodeIds.includes(n.id),
    )
    .sort((a, b) => compareNodeIds(a.id, b.id))) {
    pushNode(node)
  }
  for (const bid of container.bodyNodeIds) {
    pushNode(graph.nodes[bid])
  }
  for (const node of Object.values(graph.nodes)
    .filter(
      (n) =>
        n.parentLoopId === container.id &&
        n.kind !== 'loop_start' &&
        n.kind !== 'loop_end' &&
        !isLoopContainerNode(n),
    )
    .sort((a, b) => compareNodeIds(a.id, b.id))) {
    pushNode(node)
  }
  pushNode(findLoopEndNode(graph, container.id))
  return ordered
}

export function isDeletableNode(graph: FlowGraph, node: FlowNode): boolean {
  if (
    node.kind === 'formula_source' ||
    node.kind === 'loop_start' ||
    node.kind === 'loop_end'
  ) {
    return false
  }
  if (node.kind === 'trigger') {
    const rootCount = Object.values(graph.nodes).filter(
      (n) => n.kind === 'trigger' || n.kind === 'formula_source',
    ).length
    return rootCount > 1
  }
  return true
}

export function cardCategory(
  graph: FlowGraph,
  node: FlowNode,
): FlowCardCategory {
  switch (node.kind) {
    case 'trigger':
      return 'trigger'
    case 'formula_source':
      return 'formula'
    case 'value_source':
      return 'value_source'
    case 'condition':
      return 'condition'
    case 'logic_gate':
      return 'logic_gate'
    case 'transform':
      return node.config.kind === 'plugin_query' ? 'plugin' : 'transform'
    case 'map_list':
      return 'transform'
    case 'for_each':
      return 'loop'
    case 'loop_start':
    case 'loop_end':
      return graph.nodes[node.parentLoopId]?.kind === 'map_list'
        ? 'map_anchor'
        : 'loop_anchor'
    case 'set':
    case 'append':
      return 'action'
    case 'call':
      return 'plugin'
  }
}

export function cardVariant(node: FlowNode): 'standard' | 'value' | 'gate' {
  if (node.kind === 'value_source') {
    return node.value?.kind === 'record' || node.value?.kind === 'template'
      ? 'standard'
      : 'value'
  }
  if (node.kind === 'logic_gate') return 'gate'
  return 'standard'
}

export function cardIcon(graph: FlowGraph, node: FlowNode): FlowIconName {
  switch (node.kind) {
    case 'trigger':
      return node.events.some((e) => e.kind === 'schedule')
        ? 'schedule'
        : 'trigger'
    case 'formula_source':
      return 'formula'
    case 'value_source':
      return node.value?.kind === 'template' ? 'text' : 'value'
    case 'condition':
      return 'condition'
    case 'logic_gate':
      return 'gate'
    case 'transform':
      return node.config.kind === 'plugin_query'
        ? 'plugin'
        : node.config.kind === 'date_calc'
          ? 'schedule'
          : node.config.kind === 'string_op'
            ? 'text'
            : 'transform'
    case 'map_list':
      return 'transform'
    case 'for_each':
      return 'loop'
    case 'loop_start':
      return 'play'
    case 'loop_end':
      return graph.nodes[node.parentLoopId]?.kind === 'map_list'
        ? 'transform'
        : 'loop'
    case 'set':
      return 'set'
    case 'append':
      return 'append'
    case 'call':
      return 'plugin'
  }
}

export function nodeKindLabel(graph: FlowGraph, node: FlowNode): string {
  switch (node.kind) {
    case 'trigger':
      return 'Trigger'
    case 'formula_source':
      return 'Formula'
    case 'value_source':
      return node.value?.kind === 'template' ? 'Template' : 'Value'
    case 'condition':
      return 'Condition'
    case 'logic_gate':
      return node.op.toUpperCase()
    case 'transform':
      return node.config.kind === 'plugin_query'
        ? 'Plugin Query'
        : node.config.kind === 'filter_rows'
          ? 'Filter'
          : node.config.kind === 'column_aggregate'
            ? 'Aggregate'
            : node.config.kind === 'list_item'
              ? 'List Item'
              : node.config.kind === 'object_transform'
                ? node.config.mode === 'extract'
                  ? 'Unpack'
                  : node.config.mode === 'list'
                    ? 'Compose List'
                    : node.config.mode === 'merge'
                      ? 'Update Object'
                      : 'Compose Object'
                : node.config.kind === 'math'
                  ? 'Math'
                  : node.config.kind === 'date_calc'
                    ? 'Date'
                    : node.config.kind === 'string_op'
                      ? 'Text'
                      : 'Expression'
    case 'map_list':
      return 'Map List'
    case 'for_each':
      return 'For Each'
    case 'loop_start':
      return graph.nodes[node.parentLoopId]?.kind === 'map_list'
        ? 'Map Start'
        : 'Loop Start'
    case 'loop_end':
      return graph.nodes[node.parentLoopId]?.kind === 'map_list'
        ? 'Map End'
        : 'Loop End'
    case 'set':
      return 'Set Value'
    case 'append':
      return 'Add to List'
    case 'call':
      return 'Plugin Call'
  }
}

export function nodeTitle(
  graph: FlowGraph,
  values: ExpressionValues,
  node: FlowNode,
): string {
  switch (node.kind) {
    case 'trigger': {
      if (node.events.length === 0) return 'Trigger'
      if (node.events.length === 1) {
        const ev = node.events[0]
        if (ev.kind === 'schedule') {
          if (ev.schedule.mode === 'cron') return `Cron ${ev.schedule.cron}`
          return scheduleDescription(ev.schedule)
        }
        if (ev.kind === 'value_change') {
          return `When ${nodeSummary(node, values, graph)}`
        }
        return 'Custom Trigger'
      }
      return 'Trigger'
    }
    case 'formula_source':
      return 'Auto-watched Inputs'
    case 'value_source':
      return valueSourceDisplayLabel(node, values, graph)
    case 'condition':
      return 'Condition'
    case 'logic_gate':
      return node.op === 'and'
        ? 'Match All'
        : node.op === 'or'
          ? 'Match Any'
          : 'Invert'
    case 'transform':
      if (node.config.kind === 'plugin_query') {
        return (
          node.label?.trim() ||
          (node.config.pluginAlias && node.config.functionName
            ? `${node.config.pluginAlias}.${node.config.functionName}`
            : 'Plugin Query')
        )
      }
      return node.label?.trim() || nodeKindLabel(graph, node)
    case 'map_list':
      return mapListDefaultLabel(node, values, graph)
    case 'for_each':
      return `Each ${node.item || 'item'}`
    case 'loop_start':
      return graph.nodes[node.parentLoopId]?.kind === 'map_list'
        ? 'Map Start'
        : 'Loop Start'
    case 'loop_end':
      return graph.nodes[node.parentLoopId]?.kind === 'map_list'
        ? 'Map End'
        : 'Loop End'
    case 'set':
      return 'Set Value'
    case 'append':
      return 'Add to List'
    case 'call':
      return node.pluginAlias && node.functionName
        ? `${node.pluginAlias}.${node.functionName}`
        : 'Plugin Call'
  }
}

export function edgeEndLabel(
  graph: FlowGraph,
  values: ExpressionValues,
  node: FlowNode | undefined,
): string {
  if (!node) return 'block'
  if (node.kind === 'value_source')
    return valueSourceDisplayLabel(node, values, graph)
  if (node.kind === 'logic_gate') {
    return node.op === 'and'
      ? 'Match All (AND)'
      : node.op === 'or'
        ? 'Match Any (OR)'
        : 'NOT'
  }
  return nodeTitle(graph, values, node)
}

export function cardSummary(
  graph: FlowGraph,
  values: ExpressionValues,
  node: FlowNode,
): string {
  if (node.kind === 'trigger') {
    if (node.events.length === 0) return 'Pick a trigger to start'
    const title = nodeTitle(graph, values, node)
    const raw = title === 'Trigger' ? nodeSummary(node, values, graph) : title
    return raw.replace(/^When\s+/, '')
  }
  if (node.kind === 'loop_start') {
    const parent = graph.nodes[node.parentLoopId]
    const itemName = isLoopContainerNode(parent)
      ? loopContainerItemName(parent)
      : 'item'
    return `Each ${itemName}`
  }
  if (node.kind === 'loop_end') {
    const parent = graph.nodes[node.parentLoopId]
    return parent?.kind === 'map_list' ? 'Mapped item' : 'Done'
  }
  if (node.kind === 'set' || node.kind === 'append') {
    const parentLoop = node.parentLoopId
      ? graph.nodes[node.parentLoopId]
      : undefined
    const itemName = isLoopContainerNode(parentLoop)
      ? loopContainerItemName(parentLoop)
      : 'item'
    const target = effectiveActionTarget(graph, node, values)
    if (incomingDataEdge(graph, node.id, 'value')) {
      return target
        ? targetDisplayName(target, values, itemName)
        : node.kind === 'append'
          ? 'Pick list'
          : 'Pick target'
    }
    const raw = nodeSummary(node, values, graph)
    if (node.kind === 'set') return raw.replace(/^Set\s+/, '')
    return raw.replace(/^Add\s+to\s+/, '')
  }
  return nodeSummary(node, values, graph)
}

export function cardOutputTypeLabel(
  graph: FlowGraph,
  values: ExpressionValues,
  catalog: PluginCatalog | null,
  node: FlowNode,
): string | null {
  if (node.kind === 'trigger' && node.events.length === 1) {
    const ev = node.events[0]
    if (ev.kind === 'schedule' && ev.schedule.mode !== 'cron') {
      const cron = scheduleTrigger(ev.schedule).cron?.trim()
      if (cron) return cron
    }
    return null
  }
  // FR-AUTO-252: multi-port cards (Transforms, Plugin Queries, and Record Value blocks)
  // already display output types on their right-hand ports; keep compact type badges
  // only on compact single-row Value cards.
  if (
    node.kind === 'value_source' &&
    node.value?.kind !== 'record' &&
    node.value?.kind !== 'template'
  ) {
    return compactTypeLabel(
      resolveValueSourceType(node, graph, values, catalog),
    )
  }
  return null
}

export function cardOutputTypeTitle(
  graph: FlowGraph,
  values: ExpressionValues,
  catalog: PluginCatalog | null,
  node: FlowNode,
): string | null {
  if (node.kind === 'trigger')
    return cardOutputTypeLabel(graph, values, catalog, node)
  if (
    node.kind === 'value_source' &&
    node.value?.kind !== 'record' &&
    node.value?.kind !== 'template'
  ) {
    return flowTypeLabel(resolveValueSourceType(node, graph, values, catalog))
  }
  return null
}

export function dataTypeAccentVars(typeName?: string): {
  fg: string
  bg: string
} {
  switch (typeName) {
    case 'string':
    case 'url':
      return { fg: 'var(--flow-type-text)', bg: 'var(--flow-type-text-bg)' }
    case 'integer':
    case 'float':
      return { fg: 'var(--flow-type-number)', bg: 'var(--flow-type-number-bg)' }
    case 'boolean':
      return {
        fg: 'var(--flow-type-boolean)',
        bg: 'var(--flow-type-boolean-bg)',
      }
    case 'time':
    case 'duration':
      return { fg: 'var(--flow-type-time)', bg: 'var(--flow-type-time-bg)' }
    case 'list':
      return { fg: 'var(--flow-type-list)', bg: 'var(--flow-type-list-bg)' }
    case 'record':
    case 'dict':
    case 'reference':
    case 'user':
    case 'coordinates':
    case 'color':
      return { fg: 'var(--flow-type-object)', bg: 'var(--flow-type-object-bg)' }
    default:
      return {
        fg: 'var(--flow-type-default)',
        bg: 'var(--flow-type-default-bg)',
      }
  }
}

export function cardValueTypeName(
  graph: FlowGraph,
  values: ExpressionValues,
  catalog: PluginCatalog | null,
  node: FlowNode,
): string | null {
  if (node.kind === 'value_source') {
    return resolveValueSourceType(node, graph, values, catalog).type
  }
  return null
}
