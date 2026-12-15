import type { PluginCatalog, PluginFunction } from '@/lib/api/plugins'
import type { DslType } from '@/lib/models/automations/automations'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  edgeSourceSlot,
  effectivePortSlot,
  effectiveTransformSource,
  type FlowGraph,
  type FlowNode,
  fieldTypeOnListOrRecord,
  incomingDataEdges,
  isLoopContainerNode,
  loopContainerItemName,
  mapListDefaultLabel,
  type ObjectTransformField,
  pluginDisplayName,
  resolvePortOutputType,
  resolveSlotValueType,
  resolveValueRefType,
  slotShortSummary,
  transformDefaultLabel,
  type ValueRef,
  valueSourceDisplayLabel,
} from '@/lib/models/automations/flowGraph'

export interface WiredPortInfo {
  edgeId: string
  fromNodeId: string
  label: string
  type: DslType
}

export interface SourceFieldOption {
  kind: 'column' | 'field'
  id: string
  name: string
  type: DslType
}

export type QueryPluginOption = PluginCatalog['plugins'][number] & {
  queries: PluginFunction[]
}

export function listQueryPlugins(
  catalog: PluginCatalog | null,
): QueryPluginOption[] {
  return (catalog?.plugins ?? [])
    .map((p) => ({
      ...p,
      queries: p.functions.filter((f) => f.kind === 'query'),
    }))
    .filter((p) => p.queries.length > 0)
}

export function resolveWiredTransformPorts(
  graph: FlowGraph,
  nodeId: string,
  portId: string,
  values: ExpressionValues,
  catalog: PluginCatalog | null,
): WiredPortInfo[] {
  const edges = incomingDataEdges(graph, nodeId, portId)
  const out: WiredPortInfo[] = []
  for (const edge of edges) {
    const fromNode = graph.nodes[edge.fromNodeId]
    if (!fromNode) continue
    const slot = edgeSourceSlot(graph, edge)
    const outType =
      resolvePortOutputType(fromNode, edge.fromPortId, graph, values, catalog) ??
      (slot
        ? resolveSlotValueType(slot, graph, values, catalog)
        : { type: 'any' as const })
    let label: string
    if (fromNode.kind === 'value_source') {
      label = valueSourceDisplayLabel(fromNode, values, graph)
    } else if (fromNode.kind === 'transform') {
      label =
        fromNode.label?.trim() ||
        transformDefaultLabel(fromNode, values, graph, undefined, catalog)
    } else if (isLoopContainerNode(fromNode)) {
      label = mapListDefaultLabel(fromNode, values, graph)
    } else if (fromNode.kind === 'map_input') {
      const parent = graph.nodes[fromNode.parentLoopId]
      const pass = isLoopContainerNode(parent)
        ? (parent.passInputs ?? []).find((p) => p.id === fromNode.inputId)
        : undefined
      label = pass?.key.trim() || fromNode.inputId
    } else if (fromNode.kind === 'loop_start') {
      const parent = graph.nodes[fromNode.parentLoopId]
      const itemName = isLoopContainerNode(parent)
        ? loopContainerItemName(parent)
        : 'item'
      label =
        slot && slot.kind === 'ref'
          ? slotShortSummary(slot, values, graph)
          : itemName
    } else if (fromNode.kind === 'call') {
      label =
        fromNode.as.trim() ||
        `${pluginDisplayName(fromNode.pluginInstallationId, catalog)}.${fromNode.functionName}`
    } else if (slot) {
      label = slotShortSummary(slot, values, graph)
    } else {
      label = edge.fromNodeId
    }
    out.push({
      edgeId: edge.id,
      fromNodeId: edge.fromNodeId,
      label,
      type: outType,
    })
  }
  return out
}

export function resolveWiredTransformPort(
  graph: FlowGraph,
  nodeId: string,
  portId: string,
  values: ExpressionValues,
  catalog: PluginCatalog | null,
): WiredPortInfo | null {
  return (
    resolveWiredTransformPorts(graph, nodeId, portId, values, catalog)[0] ??
    null
  )
}

export function fieldsOfTransformSource(
  source: ValueRef | null,
  graph: FlowGraph,
  values: ExpressionValues,
  catalog: PluginCatalog | null,
): SourceFieldOption[] {
  if (!source) return []
  let rootRef: ValueRef | null = source
  const seen = new Set<string>()
  while (rootRef) {
    if (rootRef.kind === 'transform_output' && !seen.has(rootRef.nodeId)) {
      seen.add(rootRef.nodeId)
      const upstream: FlowNode | undefined = graph.nodes[rootRef.nodeId]
      if (upstream?.kind === 'filter_list') {
        const listSlot = effectivePortSlot(
          graph,
          upstream.id,
          'list',
          upstream.list,
        )
        rootRef = listSlot.kind === 'ref' ? listSlot.ref : null
      } else {
        rootRef =
          upstream?.kind === 'transform' &&
          upstream.config.kind === 'filter_rows'
            ? effectiveTransformSource(graph, upstream)
            : null
      }
      continue
    }
    if (
      rootRef.kind === 'item_field' &&
      rootRef.loopId &&
      !rootRef.field &&
      !rootRef.column &&
      !seen.has(`loop:${rootRef.loopId}`)
    ) {
      seen.add(`loop:${rootRef.loopId}`)
      const mapNode = graph.nodes[rootRef.loopId]
      if (isLoopContainerNode(mapNode)) {
        const listSlot = effectivePortSlot(
          graph,
          mapNode.id,
          'list',
          mapNode.list,
        )
        rootRef = listSlot.kind === 'ref' ? listSlot.ref : null
        continue
      }
    }
    break
  }
  if (rootRef?.kind === 'page_value' && rootRef.attrs.block) {
    const block = rootRef.attrs.block
    const cols = values.columns.filter((c) => c.table === block)
    if (cols.length > 0) {
      return cols.map((c) => ({
        kind: 'column' as const,
        id: c.attrs.id,
        name: c.name,
        type: fieldTypeOnListOrRecord(
          resolveValueRefType(source, graph, values, catalog),
          values,
          c.attrs.id,
          undefined,
        ),
      }))
    }
    const listType = resolveValueRefType(source, graph, values, catalog)
    if (listType.type === 'list' && listType.item?.type === 'record') {
      return Object.entries(listType.item.fields).map(([field, type]) => ({
        kind: 'field' as const,
        id: field,
        name: field,
        type,
      }))
    }
  }
  const resolved = resolveValueRefType(source, graph, values, catalog)
  if (resolved.type === 'list' && resolved.item?.type === 'record') {
    return Object.entries(resolved.item.fields).map(([field, type]) => ({
      kind: 'field' as const,
      id: field,
      name: field,
      type,
    }))
  }
  if (resolved.type === 'record') {
    return Object.entries(resolved.fields).map(([field, type]) => ({
      kind: 'field' as const,
      id: field,
      name: field,
      type,
    }))
  }
  return []
}

export function fieldsOfObjectSlot(
  srcType: DslType,
  srcRef: ValueRef | null,
  graph: FlowGraph,
  values: ExpressionValues,
  catalog: PluginCatalog | null,
): SourceFieldOption[] {
  if (srcRef) {
    const fromRef = fieldsOfTransformSource(srcRef, graph, values, catalog)
    if (fromRef.length > 0) return fromRef
  }
  const rec = srcType.type === 'list' ? srcType.item : srcType
  if (rec?.type === 'record') {
    return Object.entries(rec.fields).map(([field, type]) => ({
      kind: 'field' as const,
      id: field,
      name: field,
      type,
    }))
  }
  return []
}

export function nextObjectFieldId(
  fields: readonly ObjectTransformField[],
): string {
  const taken = new Set(fields.map((f) => f.id))
  let i = fields.length + 1
  while (taken.has(`f${i}`)) i += 1
  return `f${i}`
}
