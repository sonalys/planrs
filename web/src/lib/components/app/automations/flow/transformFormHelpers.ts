import type { PluginCatalog, PluginFunction } from '@/lib/api/plugins'
import type { DslType } from '@/lib/models/automations/automations'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  edgeSourceSlot,
  effectiveTransformSource,
  type FlowGraph,
  type FlowNode,
  fieldTypeOnListOrRecord,
  incomingDataEdge,
  mapListDefaultLabel,
  type ObjectTransformField,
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

export function resolveWiredTransformPort(
  graph: FlowGraph,
  nodeId: string,
  portId: string,
  values: ExpressionValues,
  catalog: PluginCatalog | null,
): WiredPortInfo | null {
  const edge = incomingDataEdge(graph, nodeId, portId)
  if (!edge) return null
  const fromNode = graph.nodes[edge.fromNodeId]
  if (!fromNode) return null
  const slot = edgeSourceSlot(graph, edge)
  const outType =
    resolvePortOutputType(fromNode, edge.fromPortId, graph, values, catalog) ??
    (slot
      ? resolveSlotValueType(slot, graph, values, catalog)
      : { type: 'any' as const })
  const label =
    fromNode.kind === 'value_source'
      ? valueSourceDisplayLabel(fromNode, values, graph)
      : fromNode.kind === 'transform'
        ? fromNode.label?.trim() ||
          transformDefaultLabel(fromNode, values, graph)
        : fromNode.kind === 'map_list'
          ? mapListDefaultLabel(fromNode, values, graph)
          : fromNode.kind === 'call'
            ? fromNode.as.trim() ||
              `${fromNode.pluginAlias}.${fromNode.functionName}`
            : slot
              ? slotShortSummary(slot, values, graph)
              : edge.fromNodeId
  return {
    edgeId: edge.id,
    fromNodeId: edge.fromNodeId,
    label,
    type: outType,
  }
}

/** Finds table columns or checklist fields available on a list source ref. */
export function fieldsOfTransformSource(
  source: ValueRef | null,
  graph: FlowGraph,
  values: ExpressionValues,
  catalog: PluginCatalog | null,
): SourceFieldOption[] {
  if (!source) return []
  // Unwrap filter_rows transform (including wired sources) to find underlying table/checklist block.
  let rootRef: ValueRef | null = source
  const seen = new Set<string>()
  while (rootRef?.kind === 'transform_output' && !seen.has(rootRef.nodeId)) {
    seen.add(rootRef.nodeId)
    const upstream: FlowNode | undefined = graph.nodes[rootRef.nodeId]
    rootRef =
      upstream?.kind === 'transform' && upstream.config.kind === 'filter_rows'
        ? effectiveTransformSource(graph, upstream)
        : null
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

export function pillValueKey(ref: ValueRef | null): string {
  if (!ref) return ''
  return JSON.stringify(ref)
}
