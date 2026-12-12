import type { PluginCatalog } from '@/lib/api/plugins'
import {
  type AutomationProblem,
  scheduleDescription,
  scheduleTrigger,
} from '@/lib/models/automations/automations'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  compactTypeLabel,
  effectiveActionTarget,
  type FlowGraph,
  type FlowNode,
  flowTypeLabel,
  incomingDataEdge,
  isLoopContainerNode,
  isReferenceWriteGate,
  isWritableReferenceNode,
  listContainerTargetLabel,
  type LoopContainerNode,
  loopContainerItemName,
  mapListDefaultLabel,
  nodeSummary,
  pluginDisplayName,
  referenceWriteActionKind,
  resolveMapInputType,
  resolveValueSourceType,
  summarizeMapListChain,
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

export function isDeletableNode(graph: FlowGraph, node: FlowNode): boolean {
  if (
    node.kind === 'formula_source' ||
    node.kind === 'loop_start' ||
    node.kind === 'loop_end' ||
    node.kind === 'map_input'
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
  values?: ExpressionValues,
): FlowCardCategory {
  switch (node.kind) {
    case 'trigger':
    case 'loop_start':
      return 'trigger'
    case 'formula_source':
      return 'formula'
    case 'value_source':
      return isReferenceWriteGate(graph, node, values)
        ? 'action'
        : 'value_source'
    case 'map_input':
      return 'value_source'
    case 'condition':
      return 'condition'
    case 'logic_gate':
      return 'logic_gate'
    case 'transform':
      return node.config.kind === 'plugin_query' ? 'plugin' : 'transform'
    case 'map_list':
    case 'filter_list':
      return 'transform'
    case 'loop_end':
      return 'map_anchor'
    case 'set':
    case 'append':
      return 'action'
    case 'call':
      return 'plugin'
  }
}

export function cardVariant(
  node: FlowNode,
  values?: ExpressionValues,
  mode: FlowGraph['mode'] = 'rules',
): 'standard' | 'value' | 'gate' {
  if (node.kind === 'value_source') {
    return node.value?.kind === 'record' ||
      node.value?.kind === 'template' ||
      isWritableReferenceNode(node, values, mode)
      ? 'standard'
      : 'value'
  }
  if (node.kind === 'logic_gate') return 'gate'
  return 'standard'
}

export function cardIcon(
  graph: FlowGraph,
  node: FlowNode,
  values?: ExpressionValues,
): FlowIconName {
  switch (node.kind) {
    case 'trigger':
      return node.events.some(
        (e) =>
          e.kind === 'schedule' ||
          (e.kind === 'value_change' && e.event === 'deadline'),
      )
        ? 'schedule'
        : node.events.some((e) => e.kind === 'plugin_trigger')
          ? 'plugin'
          : 'trigger'
    case 'formula_source':
      return 'formula'
    case 'value_source':
      if (isReferenceWriteGate(graph, node, values)) {
        return referenceWriteActionKind(graph, node) === 'append'
          ? 'append'
          : 'set'
      }
      return node.value?.kind === 'template' ? 'text' : 'value'
    case 'map_input':
      return 'value'
    case 'condition':
      return 'condition'
    case 'logic_gate':
      return 'gate'
    case 'transform':
      return node.config.kind === 'plugin_query'
        ? 'plugin'
        : node.config.kind === 'conditional'
          ? 'condition'
          : node.config.kind === 'date_calc'
            ? 'schedule'
            : node.config.kind === 'string_op'
              ? 'text'
              : 'transform'
    case 'map_list':
    case 'filter_list':
      return 'transform'
    case 'loop_start':
      return 'play'
    case 'loop_end':
      return 'transform'
    case 'set':
      return 'set'
    case 'append':
      return 'append'
    case 'call':
      return 'plugin'
  }
}

export function nodeKindLabel(
  graph: FlowGraph,
  node: FlowNode,
  values?: ExpressionValues,
): string {
  switch (node.kind) {
    case 'trigger':
      return 'Trigger'
    case 'formula_source':
      return 'Formula'
    case 'value_source':
      if (isReferenceWriteGate(graph, node, values)) {
        return referenceWriteActionKind(graph, node) === 'append'
          ? 'Add to List'
          : 'Set Value'
      }
      return node.value?.kind === 'template' ? 'Template' : 'Read Value'
    case 'map_input':
      return 'Input'
    case 'condition':
      return 'Condition'
    case 'logic_gate':
      return node.op.toUpperCase()
    case 'transform':
      return node.config.kind === 'plugin_query'
        ? 'Plugin Query'
        : node.config.kind === 'conditional'
          ? 'If / Else'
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
    case 'filter_list':
      return 'Filter List'
    case 'loop_start':
      return graph.nodes[node.parentLoopId]?.kind === 'filter_list'
        ? 'Filter Input'
        : 'Map Input'
    case 'loop_end':
      return graph.nodes[node.parentLoopId]?.kind === 'filter_list'
        ? 'Filter Output'
        : 'Map Output'
    case 'set':
      return 'Set Value'
    case 'append':
      return 'Add to List'
    case 'call':
      return 'Plugin Call'
  }
}

export function mapScopeBreadcrumbLabel(
  node: LoopContainerNode,
  values: ExpressionValues,
  graph: FlowGraph,
): string {
  return mapListDefaultLabel(node, values, graph)
    .replace(/#(?:Checklist|Table|Comments|Poll):\s*/gi, '')
    .replace(/#(?=[A-Za-z_0-9])/g, '')
}

export function nodeTitle(
  graph: FlowGraph,
  values: ExpressionValues,
  node: FlowNode,
  catalog?: PluginCatalog | null,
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
          return `When ${nodeSummary(node, values, graph, catalog)}`
        }
        if (ev.kind === 'plugin_trigger') {
          return ev.pluginInstallationId && ev.triggerName
            ? `${pluginDisplayName(ev.pluginInstallationId, catalog)}.${ev.triggerName}`
            : 'Plugin Trigger'
        }
        return 'Custom Trigger'
      }
      return 'Trigger'
    }
    case 'formula_source':
      return 'Auto-watched Inputs'
    case 'value_source':
      return valueSourceDisplayLabel(node, values, graph)
    case 'map_input': {
      const parent = graph.nodes[node.parentLoopId]
      const pass = isLoopContainerNode(parent)
        ? parent.passInputs?.find((p) => p.id === node.inputId)
        : undefined
      return pass?.key.trim() || node.inputId
    }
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
          (node.config.pluginInstallationId && node.config.functionName
            ? `${pluginDisplayName(node.config.pluginInstallationId, catalog)}.${node.config.functionName}`
            : 'Plugin Query')
        )
      }
      return node.label?.trim() || nodeKindLabel(graph, node)
    case 'map_list':
    case 'filter_list':
      return node.label?.trim() || listContainerTargetLabel(node, values, graph)
    case 'loop_start':
      return 'Each item'
    case 'loop_end':
      return graph.nodes[node.parentLoopId]?.kind === 'filter_list'
        ? 'Keep or Discard'
        : 'Mapped item'
    case 'set':
      return 'Set Value'
    case 'append':
      return 'Add to List'
    case 'call':
      return node.pluginInstallationId && node.functionName
        ? `${pluginDisplayName(node.pluginInstallationId, catalog)}.${node.functionName}`
        : 'Plugin Call'
  }
}

export function edgeEndLabel(
  graph: FlowGraph,
  values: ExpressionValues,
  node: FlowNode | undefined,
  catalog?: PluginCatalog | null,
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
  if (isLoopContainerNode(node)) {
    return node.label?.trim() || mapListDefaultLabel(node, values, graph)
  }
  return nodeTitle(graph, values, node, catalog)
}

export function cardSummary(
  graph: FlowGraph,
  values: ExpressionValues,
  node: FlowNode,
  catalog?: PluginCatalog | null,
): string {
  if (node.kind === 'trigger') {
    if (node.events.length === 0) return 'Pick a trigger to start'
    const title = nodeTitle(graph, values, node, catalog)
    const raw =
      title === 'Trigger' ? nodeSummary(node, values, graph, catalog) : title
    return raw.replace(/^When\s+/, '')
  }
  if (isLoopContainerNode(node)) {
    return node.label?.trim() || listContainerTargetLabel(node, values, graph)
  }
  if (node.kind === 'loop_start') {
    const parent = graph.nodes[node.parentLoopId]
    const itemName = isLoopContainerNode(parent)
      ? loopContainerItemName(parent)
      : 'item'
    return `Each ${itemName}`
  }
  if (node.kind === 'map_input') {
    return nodeTitle(graph, values, node, catalog)
  }
  if (node.kind === 'loop_end') {
    if (graph.nodes[node.parentLoopId]?.kind === 'filter_list') {
      return nodeSummary(node, values, graph, catalog)
    }
    return 'Mapped item'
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
    const raw = nodeSummary(node, values, graph, catalog)
    if (node.kind === 'set') return raw.replace(/^Set\s+/, '')
    return raw.replace(/^Add\s+to\s+/, '')
  }
  return nodeSummary(node, values, graph, catalog)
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
  // FR-AUTO-252: multi-port cards (Transforms, Plugin Queries, Record/Template Value
  // blocks, and writable reference blocks with write-gate ports) already display
  // output types on their right-hand ports; keep compact type badges only on
  // compact single-row Value cards.
  if (
    node.kind === 'value_source' &&
    cardVariant(node, values, graph.mode) === 'value'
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
    cardVariant(node, values, graph.mode) === 'value'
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

export function cardMapSummary(
  graph: FlowGraph,
  values: ExpressionValues,
  node: FlowNode,
): string | null {
  if (!isLoopContainerNode(node)) return null
  return summarizeMapListChain(node, graph, values)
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
  if (node.kind === 'map_input') {
    return resolveMapInputType(node.parentLoopId, node.inputId, graph, values, catalog).type
  }
  return null
}
