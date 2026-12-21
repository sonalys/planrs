import type { ExpressionValues } from './expressionValues'
import { type DslType, handleType, type PluginCatalog } from './automations'
import {
  canReadOldFromRef,
  canReadOldLoopItem,
  changeOfsForParts,
  COMMENT_APPEND_RECORD_TYPE,
  compactTypeLabel,
  compareNodeIds,
  type DataPill,
  dslTypeOfExpressionValue,
  effectiveTransformSource,
  fieldTypeOnListOrRecord,
  findLoopStartNode,
  findMapInputNodes,
  type FlowGraph,
  type FlowNode,
  flowTypeLabel,
  getFlowEdgeIndex,
  isLoopContainerNode,
  isLoopReadOnly,
  isPositionalAggregateOp,
  isTriggerSpecificRef,
  isTypeCompatible,
  listBlockFromRef,
  type LiteralValueType,
  loopContainerItemName,
  loopItemFieldOutputs,
  mapInputFieldOutputs,
  mapListDefaultLabel,
  pluginDisplayName,
  precedingCallNodes,
  RECURRING_TASK_APPEND_RECORD_TYPE,
  RECURRING_TASK_SCHEDULE_RECORD_TYPE,
  recordShapeOf,
  resolveBranchTriggerPayload,
  resolveLoopItemType,
  resolveMapInputType,
  resolveMapListOutputType,
  resolvePortExpectedType,
  resolveTransformOutputType,
  resolveValueRefType,
  singleTriggerScope,
  type SlotValue,
  transformDefaultLabel,
  transformFieldOutputs,
  type TransformNode,
  type TriggerNode,
  triggerScopeOf,
  upstreamTriggerIds,
  type ValueRef,
  valueRefToRuleTarget,
} from './flowCatalog'
import { computeNodePorts } from './flowLayout'
import {
  canAddNodeKind,
  canConnectPorts,
  invalidTriggerInputReason,
} from './flowGraphMutations'
import type { DroppableStep } from './flowGraphWireDrop'

function reachableDataDescendants(
  graph: FlowGraph,
  startId: string,
): Set<string> {
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  const seen = new Set<string>()
  const queue = [startId]
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    const outgoing = edgeIndex.outByNode.get(cur)
    if (!outgoing) continue
    for (const edge of outgoing) {
      if (!seen.has(edge.toNodeId)) {
        seen.add(edge.toNodeId)
        queue.push(edge.toNodeId)
      }
    }
  }
  return seen
}

export function availableDataPills(
  graph: FlowGraph,
  nodeId: string,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
): DataPill[] {
  const node = graph.nodes[nodeId]
  if (!node) return []
  const pills: DataPill[] = []
  const reached = upstreamTriggerIds(graph, nodeId)
  let scope = triggerScopeOf(graph, nodeId, values)
  if (!scope && reached.length === 0 && graph.mode === 'rules') {
    const allTriggers = Object.values(graph.nodes).filter(
      (n): n is TriggerNode => n.kind === 'trigger' && !n.parentLoopId,
    )
    if (allTriggers.length === 1) {
      scope = singleTriggerScope(allTriggers[0], values)
    }
  }

  if (scope) {
    const { attrs, label, parts, type, triggerNodeId } = scope
    pills.push({
      id: 'trigger:current',
      label: `#${label}`,
      group: 'trigger',
      detail: 'Triggered value (current)',
      type,
      typeLabel: flowTypeLabel(type),
      ref: { kind: 'page_value', attrs },
      sourceNodeId: triggerNodeId,
    })
    for (const of of changeOfsForParts(parts)) {
      const ofType =
        (of === 'added' || of === 'removed') && type.type === 'dict'
          ? ({ type: 'list', item: { type: 'string' } } as DslType)
          : type
      const desc =
        of === 'old'
          ? 'Value before the change'
          : of === 'added'
            ? 'Items/rows added by the change'
            : of === 'removed'
              ? 'Items/rows removed by the change'
              : 'Items/rows edited by the change'
      pills.push({
        id: `trigger:${of}`,
        label: `${of}(#${label})`,
        group: 'trigger',
        detail: desc,
        type: ofType,
        typeLabel: flowTypeLabel(ofType),
        ref: { kind: 'page_value', attrs, of },
        sourceNodeId: triggerNodeId,
      })
    }
  }
  const branchPayload = resolveBranchTriggerPayload(graph, nodeId, catalog)
  if (branchPayload && branchPayload.payload.type !== 'nothing') {
    pills.push({
      id: `trigger:payload:${branchPayload.nodeId}`,
      label: 'trigger',
      group: 'trigger',
      detail: `${branchPayload.label} event payload`,
      type: branchPayload.payload,
      typeLabel: flowTypeLabel(branchPayload.payload),
      ref: { kind: 'trigger_payload', nodeId: branchPayload.nodeId },
      sourceNodeId: branchPayload.nodeId,
    })
  }
  const emitItemFieldPills = (
    listBlock: string | null,
    itemName: string,
    allowOld: boolean,
    sourceNodeId: string,
    detailSuffix: string,
  ): void => {
    const listVar = listBlock
      ? values.variables.find(
          (v) => v.handle.kind === 'list' && v.handle.block === listBlock,
        )
      : undefined
    if (listVar?.handle.kind !== 'list') return
    const { fields, source } = listVar.handle
    const fullListType = handleType(listVar.handle)
    const wholeItemType =
      fullListType.type === 'list' && fullListType.item
        ? fullListType.item
        : ({ type: 'record', fields: {} } as DslType)
    if (detailSuffix === 'loop item') {
      pills.push({
        id: `loop:__whole__`,
        label: itemName,
        group: 'loop',
        detail: `Whole ${listVar.name} entry (${detailSuffix})`,
        type: wholeItemType,
        typeLabel: flowTypeLabel(wholeItemType),
        ref: { kind: 'item_field', item: itemName },
        sourceNodeId,
      })
    }
    for (const fieldKey of Object.keys(fields)) {
      const colId = source?.columns?.[fieldKey]
      const fieldName = source?.fields?.[fieldKey] ?? fieldKey
      const itemType = fieldTypeOnListOrRecord(
        handleType(listVar.handle),
        values,
        colId,
        colId ? undefined : fieldKey,
      )
      const ref: ValueRef = colId
        ? { kind: 'item_field', item: itemName, column: colId }
        : { kind: 'item_field', item: itemName, field: fieldKey }
      pills.push({
        id: `loop:${colId ?? fieldKey}`,
        label: `${itemName}.${colId ? `#${fieldName}` : fieldName}`,
        group: 'loop',
        detail: `${listVar.name} (${detailSuffix})`,
        type: itemType,
        typeLabel: flowTypeLabel(itemType),
        ref,
        sourceNodeId,
      })
      if (allowOld) {
        pills.push({
          id: `loop:old:${colId ?? fieldKey}`,
          label: `old(${itemName}.${colId ? `#${fieldName}` : fieldName})`,
          group: 'loop',
          detail: `Before change (${listVar.name})`,
          type: itemType,
          typeLabel: flowTypeLabel(itemType),
          ref: { ...ref, old: true },
          sourceNodeId,
        })
      }
    }
  }

  if (node.parentLoopId) {
    const loop = graph.nodes[node.parentLoopId]
    if (isLoopContainerNode(loop)) {
      const itemName = loopContainerItemName(loop)
      const itemType = resolveLoopItemType(loop, graph, values, catalog) ?? {
        type: 'any' as const,
      }
      const startNode = findLoopStartNode(graph, loop.id)
      const sourceNodeId = startNode?.id ?? loop.id
      const allowOld = canReadOldLoopItem(loop, scope, graph)
      pills.push({
        id: 'loop:__whole__',
        label: itemName,
        group: 'loop',
        detail: 'Current item (map item)',
        type: itemType,
        typeLabel: flowTypeLabel(itemType),
        ref: { kind: 'item_field', item: itemName, loopId: loop.id },
        sourceNodeId,
      })
      for (const fo of loopItemFieldOutputs(loop, graph, values, catalog)) {
        const ref: ValueRef = fo.column
          ? {
              kind: 'item_field',
              item: itemName,
              column: fo.column,
              loopId: loop.id,
            }
          : {
              kind: 'item_field',
              item: itemName,
              field: fo.field,
              loopId: loop.id,
            }
        pills.push({
          id: `loop:${fo.column ?? fo.field ?? fo.portId}`,
          label: `${itemName}.${fo.label}`,
          group: 'loop',
          detail: 'Map item field',
          type: fo.type,
          typeLabel: flowTypeLabel(fo.type),
          ref,
          sourceNodeId,
        })
        if (allowOld) {
          pills.push({
            id: `loop:old:${fo.column ?? fo.field ?? fo.portId}`,
            label: `old(${itemName}.${fo.label})`,
            group: 'loop',
            detail: 'Before change (map item)',
            type: fo.type,
            typeLabel: flowTypeLabel(fo.type),
            ref: { ...ref, old: true },
            sourceNodeId,
          })
        }
      }
      for (const mi of findMapInputNodes(graph, loop.id)) {
        if (mi.id === nodeId) continue
        const pass = loop.passInputs?.find((p) => p.id === mi.inputId)
        const baseLabel = pass?.key.trim() || mi.inputId
        const inputType = resolveMapInputType(
          loop.id,
          mi.inputId,
          graph,
          values,
          catalog,
        )
        pills.push({
          id: `map_input:${mi.inputId}`,
          label: baseLabel,
          group: 'loop',
          detail: 'Passed-through map input',
          type: inputType,
          typeLabel: flowTypeLabel(inputType),
          ref: { kind: 'map_input', mapNodeId: loop.id, inputId: mi.inputId },
          sourceNodeId: mi.id,
        })
        for (const fo of mapInputFieldOutputs(mi, graph, values, catalog)) {
          const ref: ValueRef = fo.column
            ? {
                kind: 'map_input',
                mapNodeId: loop.id,
                inputId: mi.inputId,
                column: fo.column,
              }
            : {
                kind: 'map_input',
                mapNodeId: loop.id,
                inputId: mi.inputId,
                field: fo.field,
              }
          pills.push({
            id: `map_input:${mi.inputId}:${fo.portId}`,
            label: `${baseLabel}.${fo.label}`,
            group: 'loop',
            detail: 'Passed-through map input field',
            type: fo.type,
            typeLabel: flowTypeLabel(fo.type),
            ref,
            sourceNodeId: mi.id,
          })
        }
      }
    }
  } else if (node.kind === 'transform' && node.config.kind === 'filter_rows') {
    const src = effectiveTransformSource(graph, node)
    emitItemFieldPills(
      listBlockFromRef(src, graph),
      node.config.itemName.trim() || 'row',
      canReadOldFromRef(src, scope, graph),
      node.id,
      'filter row',
    )
  }
  const descendants = reachableDataDescendants(graph, nodeId)
  const parentDescendants = node.parentLoopId
    ? reachableDataDescendants(graph, node.parentLoopId)
    : new Set<string>()
  const transforms = Object.values(graph.nodes)
    .filter((n): n is TransformNode => n.kind === 'transform')
    .sort((a, b) => compareNodeIds(a.id, b.id))
  for (const tx of transforms) {
    if (tx.id === nodeId || descendants.has(tx.id)) continue
    if ((tx.parentLoopId ?? null) !== (node.parentLoopId ?? null)) continue
    if (parentDescendants.has(tx.id)) continue
    const baseLabel =
      tx.label?.trim() || transformDefaultLabel(tx, values, graph)
    const outType = resolveTransformOutputType(tx, graph, values, catalog)
    pills.push({
      id: `tx:${tx.id}`,
      label: baseLabel,
      group: 'upstream',
      detail: 'Transform output',
      type: outType,
      typeLabel: flowTypeLabel(outType),
      ref: { kind: 'transform_output', nodeId: tx.id },
      sourceNodeId: tx.id,
    })
    for (const fo of transformFieldOutputs(tx, graph, values, catalog)) {
      const ref: ValueRef = fo.portId.startsWith('col_out:')
        ? {
            kind: 'transform_output',
            nodeId: tx.id,
            column: fo.portId.slice('col_out:'.length),
          }
        : {
            kind: 'transform_output',
            nodeId: tx.id,
            field: fo.portId.slice('field_out:'.length),
          }
      pills.push({
        id: `tx:${tx.id}:${fo.portId}`,
        label: `${baseLabel}.${fo.label}`,
        group: 'upstream',
        detail: `${baseLabel} field output`,
        type: fo.valueType,
        typeLabel: flowTypeLabel(fo.valueType),
        ref,
        sourceNodeId: tx.id,
      })
    }
  }
  const mapLists = Object.values(graph.nodes)
    .filter(isLoopContainerNode)
    .sort((a, b) => compareNodeIds(a.id, b.id))
  for (const ml of mapLists) {
    if (
      ml.id === nodeId ||
      ml.id === node.parentLoopId ||
      (ml.parentLoopId ?? null) !== (node.parentLoopId ?? null) ||
      descendants.has(ml.id) ||
      parentDescendants.has(ml.id)
    ) {
      continue
    }
    const baseLabel = ml.label?.trim() || mapListDefaultLabel(ml, values, graph)
    const outType = resolveMapListOutputType(ml, graph, values, catalog)
    pills.push({
      id: `tx:${ml.id}`,
      label: baseLabel,
      group: 'upstream',
      detail:
        ml.kind === 'filter_list' ? 'Filter List output' : 'Map List output',
      type: outType,
      typeLabel: flowTypeLabel(outType),
      ref: { kind: 'transform_output', nodeId: ml.id },
      sourceNodeId: ml.id,
    })
  }
  for (const call of precedingCallNodes(graph, nodeId)) {
    const alias = call.as.trim()
    if (!alias) continue
    const retType = resolveValueRefType(
      { kind: 'call_result', alias },
      graph,
      values,
      catalog,
    )
    const owner = pluginDisplayName(call.pluginInstallationId, catalog)
    pills.push({
      id: `call:${call.id}`,
      label: alias,
      group: 'upstream',
      detail: `${owner}.${call.functionName}() result`,
      type: retType,
      typeLabel: flowTypeLabel(retType),
      ref: { kind: 'call_result', alias },
      sourceNodeId: call.id,
    })
    if (retType.type === 'record') {
      for (const [field, fieldTy] of Object.entries(retType.fields)) {
        pills.push({
          id: `call:${call.id}:${field}`,
          label: `${alias}.${field}`,
          group: 'upstream',
          detail: `${owner}.${call.functionName}() field`,
          type: fieldTy,
          typeLabel: flowTypeLabel(fieldTy),
          ref: { kind: 'call_result', alias, field },
          sourceNodeId: call.id,
        })
      }
    }
  }
  pills.push(
    {
      id: 'clock:today',
      label: 'today',
      group: 'time',
      detail: 'Start of today (UTC midnight)',
      type: { type: 'time' },
      typeLabel: 'date',
      ref: { kind: 'clock', which: 'today' },
    },
    {
      id: 'clock:now',
      label: 'now',
      group: 'time',
      detail: 'Current date and time',
      type: { type: 'time' },
      typeLabel: 'date',
      ref: { kind: 'clock', which: 'now' },
    },
  )
  for (const entry of values.values) {
    if (entry.node !== 'value') continue
    const ty = dslTypeOfExpressionValue(entry, values)
    pills.push({
      id: `page:${entry.key ?? JSON.stringify(entry.attrs)}`,
      label: `#${entry.name}`,
      group: 'page',
      detail: entry.path.join(' › ') || 'This page',
      type: ty,
      typeLabel: flowTypeLabel(ty),
      ref: { kind: 'page_value', attrs: entry.attrs },
      variableKey: entry.key,
    })
    if (entry.type === 'table' && entry.attrs.block) {
      const cols = values.columns.filter((c) => c.table === entry.attrs.block)
      for (const col of cols) {
        const colTy = dslTypeOfExpressionValue(col, values)
        const listTy: DslType = { type: 'list', item: colTy, unordered: true }
        pills.push({
          id: `page:${entry.attrs.block}:col:${col.attrs.id}`,
          label: `#${entry.name}.#${col.name}`,
          group: 'page',
          detail: `Column of ${entry.name}`,
          type: listTy,
          typeLabel: flowTypeLabel(listTy),
          ref: {
            kind: 'page_value',
            attrs: entry.attrs,
            column: col.attrs.id,
          },
        })
      }
    }
  }

  return pills
}

export interface ValuePortCreateOption {
  id: string
  title: string
  detail: string
  typeLabel: string
  fullTypeLabel: string
  valueTypeName: string
  action:
    | { kind: 'value'; slotValue: SlotValue; recordType?: DslType }
    | { kind: 'drop'; step: DroppableStep }
  keywords: string
}

function isObjectTransformSourcePort(node: FlowNode, portId: string): boolean {
  return (
    node.kind === 'transform' &&
    node.config.kind === 'object_transform' &&
    portId === 'source' &&
    (node.config.mode === 'merge' || node.config.mode === 'extract')
  )
}

function fitsObjectTransformSourceType(ty: DslType): boolean {
  return (
    ty.type === 'any' ||
    ty.type === 'record' ||
    ty.type === 'dict' ||
    ty.type === 'coordinates' ||
    (ty.type === 'list' &&
      (!ty.item ||
        ty.item.type === 'any' ||
        ty.item.type === 'record' ||
        ty.item.type === 'dict' ||
        ty.item.type === 'coordinates'))
  )
}

function defaultLiteralSpecForType(ty: DslType | null): {
  slot: SlotValue
  typeName: string
  label: string
  aliases: string
} | null {
  switch (ty?.type) {
    case 'integer':
      return {
        slot: { kind: 'literal', valueType: 'integer', value: 0 },
        typeName: 'integer',
        label: 'int',
        aliases: 'int integer whole number',
      }
    case 'float':
      return {
        slot: { kind: 'literal', valueType: 'float', value: 0 },
        typeName: 'float',
        label: 'float',
        aliases: 'float decimal number',
      }
    case 'boolean':
      return {
        slot: { kind: 'literal', valueType: 'boolean', value: false },
        typeName: 'boolean',
        label: 'bool',
        aliases: 'bool boolean yes no true false',
      }
    case 'time':
      return {
        slot: { kind: 'literal', valueType: 'date', value: '' },
        typeName: 'time',
        label: 'date',
        aliases: 'date time',
      }
    case 'user':
      return {
        slot: { kind: 'literal', valueType: 'user', value: '' },
        typeName: 'user',
        label: 'user',
        aliases: 'user person member',
      }
    case 'string':
      return {
        slot: {
          kind: 'literal',
          valueType: 'string' as LiteralValueType,
          value: '',
        },
        typeName: 'string',
        label: 'string',
        aliases: 'string text',
      }
    case 'url':
      return {
        slot: {
          kind: 'literal',
          valueType: 'url' as LiteralValueType,
          value: '',
        },
        typeName: 'url',
        label: 'url',
        aliases: 'url link http https website endpoint',
      }
    default:
      return null
  }
}

function seedSlotValueForType(ty: DslType, depth = 0): SlotValue {
  if (depth > 4) return { kind: 'empty' }
  const shape = recordShapeOf(ty)
  if (shape) {
    const fields: Record<string, SlotValue> = {}
    for (const [k, fieldType] of Object.entries(shape.fields)) {
      fields[k] = seedSlotValueForType(fieldType, depth + 1)
    }
    return { kind: 'record', fields }
  }
  if (ty.type === 'dict') {
    return { kind: 'record', fields: {} }
  }
  const lit = defaultLiteralSpecForType(ty)
  if (lit) return lit.slot
  return { kind: 'empty' }
}

function seedRecordFieldsForType(
  recordType: Extract<DslType, { type: 'record' }>,
): Record<string, SlotValue> {
  const fields: Record<string, SlotValue> = {}
  for (const [k, fieldType] of Object.entries(recordType.fields)) {
    fields[k] = seedSlotValueForType(fieldType, 1)
  }
  return fields
}

export function compatibleDataPillsForPort(
  graph: FlowGraph,
  nodeId: string,
  portId: string,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
): DataPill[] {
  const targetNode = graph.nodes[nodeId]
  if (!targetNode) return []
  const all = availableDataPills(graph, nodeId, values, catalog)
  const isTargetPort =
    (targetNode.kind === 'set' || targetNode.kind === 'append') &&
    portId === 'target'
  const expected = resolvePortExpectedType(
    targetNode,
    portId,
    graph,
    values,
    catalog,
  )
  const isActionNode = targetNode.kind === 'set' || targetNode.kind === 'append'
  const loopReadOnly = targetNode.parentLoopId
    ? isLoopReadOnly(graph, targetNode.parentLoopId)
    : false
  const objectSourcePort = isObjectTransformSourcePort(targetNode, portId)
  const orderedListSourcePort =
    portId === 'source' &&
    targetNode.kind === 'transform' &&
    (targetNode.config.kind === 'list_item' ||
      (targetNode.config.kind === 'column_aggregate' &&
        isPositionalAggregateOp(targetNode.config.op)))
  const mathAbsLeft =
    targetNode.kind === 'transform' &&
    targetNode.config.kind === 'math' &&
    targetNode.config.op === 'abs' &&
    portId === 'left'

  return all.filter((pill) => {
    if (isTargetPort) {
      if (pill.group === 'time' || pill.group === 'upstream') return false
      return (
        valueRefToRuleTarget(
          pill.ref,
          targetNode.kind as 'set' | 'append',
          values,
          {
            parentLoopId: targetNode.parentLoopId,
            loopReadOnly,
          },
        ) !== null
      )
    }
    if (targetNode.kind === 'trigger' && /^arg:\d+$/.test(portId)) {
      if (
        pill.group === 'time' ||
        pill.ref.kind === 'clock' ||
        pill.ref.kind === 'trigger_payload' ||
        pill.ref.kind === 'call_result' ||
        isTriggerSpecificRef(pill.ref) ||
        (pill.ref.kind === 'page_value' && Boolean(pill.ref.attrs.document))
      ) {
        return false
      }
      if (
        pill.ref.kind === 'transform_output' &&
        invalidTriggerInputReason(graph, pill.ref.nodeId) !== null
      ) {
        return false
      }
    }
    if (isActionNode && pill.group === 'time' && expected?.type !== 'time') {
      return false
    }
    if (
      pill.ref.kind === 'call_result' &&
      (targetNode.kind === 'condition' || targetNode.kind === 'logic_gate')
    ) {
      return false
    }

    if (objectSourcePort && !fitsObjectTransformSourceType(pill.type)) {
      return false
    }

    if (
      orderedListSourcePort &&
      pill.type.type === 'list' &&
      pill.type.unordered === true
    ) {
      return false
    }

    if (expected && expected.type !== 'any') {
      const fits =
        isTypeCompatible(pill.type, expected) ||
        (mathAbsLeft && pill.type.type === 'duration')
      if (!fits) return false
    }
    const isDynamicAddPort =
      portId === 'field:__add__' ||
      portId === 'input:__add__' ||
      portId === 'pass:__add__'
    if (pill.ref.kind === 'transform_output') {
      const fromPortId = pill.ref.column
        ? `col_out:${pill.ref.column}`
        : pill.ref.field
          ? `field_out:${pill.ref.field}`
          : 'out'
      const check = canConnectPorts(
        graph,
        pill.ref.nodeId,
        fromPortId,
        nodeId,
        portId,
        values,
        catalog,
      )
      return isDynamicAddPort ? check.ok && !check.noop : check.ok
    }
    if (pill.ref.kind === 'map_input' && pill.sourceNodeId) {
      const fromPortId = pill.ref.column
        ? `col_out:${pill.ref.column}`
        : pill.ref.field
          ? `field_out:${pill.ref.field}`
          : 'out'
      const check = canConnectPorts(
        graph,
        pill.sourceNodeId,
        fromPortId,
        nodeId,
        portId,
        values,
        catalog,
      )
      return isDynamicAddPort ? check.ok && !check.noop : check.ok
    }
    if (
      pill.ref.kind === 'call_result' &&
      !pill.ref.field &&
      pill.sourceNodeId
    ) {
      const check = canConnectPorts(
        graph,
        pill.sourceNodeId,
        'result',
        nodeId,
        portId,
        values,
        catalog,
      )
      return isDynamicAddPort ? check.ok && !check.noop : check.ok
    }

    return true
  })
}

export function valueCreateOptionsForPort(
  graph: FlowGraph,
  nodeId: string,
  portId: string,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
  opts?: { allowBlockDrop?: boolean },
): ValuePortCreateOption[] {
  const targetNode = graph.nodes[nodeId]
  if (!targetNode) return []
  const isTargetPort =
    (targetNode.kind === 'set' || targetNode.kind === 'append') &&
    portId === 'target'
  if (isTargetPort) return []

  const port = computeNodePorts(targetNode, graph, values, catalog).find(
    (p) => p.side === 'in' && p.id === portId && p.kind === 'data',
  )
  if (!port) return []

  const canAddValue = canAddNodeKind(graph, 'value_source', {
    parentLoopId: targetNode.parentLoopId,
    catalog,
  }).allowed
  if (!canAddValue) return []

  const expected = resolvePortExpectedType(
    targetNode,
    portId,
    graph,
    values,
    catalog,
  )
  const options: ValuePortCreateOption[] = []

  const pushCustomObjectOption = (id: string, detail: string) => {
    options.push({
      id,
      title: 'New object',
      detail,
      typeLabel: 'object',
      fullTypeLabel: 'object',
      valueTypeName: 'record',
      action: {
        kind: 'value',
        slotValue: {
          kind: 'record',
          fields: {},
        },
      },
      keywords: 'create new object record dict dictionary fields inline',
    })
  }

  if (isObjectTransformSourcePort(targetNode, portId)) {
    pushCustomObjectOption(
      'create:record:source',
      'Model an object with typed or wireable fields',
    )
    return options
  }

  const expectedShape = recordShapeOf(expected)

  if (!expected || expected.type === 'any') {
    options.push(
      {
        id: 'create:literal',
        title: 'New constant value',
        detail: 'Create an inline constant block and pick its type or value',
        typeLabel: 'string',
        fullTypeLabel: 'string',
        valueTypeName: 'string',
        action: {
          kind: 'value',
          slotValue: { kind: 'literal', valueType: 'string', value: '' },
        },
        keywords:
          'create new constant literal inline value string text int float number bool boolean date user',
      },
      {
        id: 'create:template',
        title: 'New string template',
        detail: 'Combine strings and #values inside an inline template block',
        typeLabel: 'string',
        fullTypeLabel: 'string',
        valueTypeName: 'string',
        action: {
          kind: 'value',
          slotValue: {
            kind: 'template',
            segments: [{ kind: 'text', text: '' }],
            inputs: [],
          },
        },
        keywords: 'create new string text template interpolate inline',
      },
      {
        id: 'create:record:generic',
        title: 'New object',
        detail: 'Model a custom object with typed or wireable fields',
        typeLabel: 'object',
        fullTypeLabel: 'object',
        valueTypeName: 'record',
        action: {
          kind: 'value',
          slotValue: {
            kind: 'record',
            fields: {},
          },
        },
        keywords: 'create new object record dict dictionary fields inline',
      },
    )
  } else if (expectedShape) {
    if (expected === COMMENT_APPEND_RECORD_TYPE) {
      options.push(
        {
          id: 'create:literal:comment',
          title: 'New comment text',
          detail: 'Post a plain-text top-level comment',
          typeLabel: 'string',
          fullTypeLabel: 'string',
          valueTypeName: 'string',
          action: {
            kind: 'value',
            slotValue: { kind: 'literal', valueType: 'string', value: '' },
          },
          keywords: 'create new comment text string literal message post',
        },
        {
          id: 'create:template:comment',
          title: 'New comment template',
          detail: 'Format a comment using strings and #values',
          typeLabel: 'string',
          fullTypeLabel: 'string',
          valueTypeName: 'string',
          action: {
            kind: 'value',
            slotValue: {
              kind: 'template',
              segments: [{ kind: 'text', text: '' }],
              inputs: [],
            },
          },
          keywords: 'create new comment string text template interpolate reply',
        },
      )
    } else if (expected === RECURRING_TASK_APPEND_RECORD_TYPE) {
      options.push(
        {
          id: 'create:literal:recurring_task',
          title: 'New task title',
          detail: 'Add a daily recurring task from a plain title',
          typeLabel: 'string',
          fullTypeLabel: 'string',
          valueTypeName: 'string',
          action: {
            kind: 'value',
            slotValue: { kind: 'literal', valueType: 'string', value: '' },
          },
          keywords: 'create new recurring task title string literal add',
        },
        {
          id: 'create:template:recurring_task',
          title: 'New task title template',
          detail: 'Format a new recurring task title using #values',
          typeLabel: 'string',
          fullTypeLabel: 'string',
          valueTypeName: 'string',
          action: {
            kind: 'value',
            slotValue: {
              kind: 'template',
              segments: [{ kind: 'text', text: '' }],
              inputs: [],
            },
          },
          keywords: 'create new recurring task title string template interpolate',
        },
      )
    } else if (expected === RECURRING_TASK_SCHEDULE_RECORD_TYPE) {
      options.push({
        id: 'create:literal:recurring_schedule',
        title: 'New cron expression',
        detail: 'Schedule using a 5-field cron expression (UTC)',
        typeLabel: 'string',
        fullTypeLabel: 'string',
        valueTypeName: 'string',
        action: {
          kind: 'value',
          slotValue: {
            kind: 'literal',
            valueType: 'string',
            value: '0 9 * * 1,4',
          },
        },
        keywords: 'create new recurring task schedule cron string',
      })
    }
    const keys = Object.keys(expectedShape.fields)
    const shapeLabel = compactTypeLabel(expected)
    const fieldsHint =
      keys.length > 0
        ? `{ ${keys.slice(0, 4).join(', ')}${keys.length > 4 ? ', …' : ''} }`
        : 'custom'
    options.push({
      id: 'create:record:expected',
      title: shapeLabel !== 'object' ? `New ${shapeLabel}` : 'New object',
      detail: `Create a ${fieldsHint} block with editable or wireable fields`,
      typeLabel: shapeLabel,
      fullTypeLabel: flowTypeLabel(expectedShape),
      valueTypeName: expected.type === 'coordinates' ? 'coordinates' : 'record',
      action: {
        kind: 'value',
        slotValue: {
          kind: 'record',
          fields: keys.length > 0 ? seedRecordFieldsForType(expectedShape) : {},
        },
        recordType: keys.length > 0 ? expectedShape : undefined,
      },
      keywords: `create new ${shapeLabel} object record shape inline ${keys.join(' ')}`,
    })
  } else if (expected.type === 'dict') {
    pushCustomObjectOption(
      'create:record:dict',
      'Model an object with custom typed fields for this dict',
    )
  } else if (expected.type === 'list') {
    const listCompact = compactTypeLabel(expected)
    const canComposeList =
      opts?.allowBlockDrop !== false &&
      !(
        targetNode.kind === 'transform' &&
        targetNode.config.kind === 'filter_rows'
      ) &&
      canAddNodeKind(graph, 'compose', {
        parentLoopId: targetNode.parentLoopId,
        catalog,
      }).allowed
    if (canComposeList) {
      options.push({
        id: 'create:list',
        title: 'New list',
        detail: 'Create a Compose List block and drop items into it',
        typeLabel: listCompact,
        fullTypeLabel: flowTypeLabel(expected),
        valueTypeName: 'list',
        action: {
          kind: 'drop',
          step: {
            id: 'drop:in:compose:list',
            kind: 'compose',
            objectTransformMode: 'list',
            connectPortId: 'out',
            group: 'Objects & Composition',
            category: 'transform',
            title: 'Compose List',
            description: 'Build a list from wired items.',
            disabledReason: null,
          },
        },
        keywords: `create new list compose array items inline ${listCompact}`,
      })
    }
    const canFilterList =
      opts?.allowBlockDrop !== false &&
      canAddNodeKind(graph, 'filter_list', {
        parentLoopId: targetNode.parentLoopId,
        catalog,
      }).allowed
    if (canFilterList) {
      options.push({
        id: 'create:filter_list',
        title: 'Filter List',
        detail: 'Keep or discard items in a list with a Filter List sub-canvas',
        typeLabel: listCompact,
        fullTypeLabel: flowTypeLabel(expected),
        valueTypeName: 'list',
        action: {
          kind: 'drop',
          step: {
            id: 'drop:in:filter_list',
            kind: 'filter_list',
            connectPortId: 'out',
            group: 'Lists & Tables',
            category: 'transform',
            title: 'Filter List',
            description: 'Keep or discard items in a list (list.filter).',
            disabledReason: null,
          },
        },
        keywords: `create new filter list keep discard array items ${listCompact}`,
      })
    }
    const canMapList =
      opts?.allowBlockDrop !== false &&
      canAddNodeKind(graph, 'map_list', {
        parentLoopId: targetNode.parentLoopId,
        catalog,
      }).allowed
    if (canMapList) {
      options.push({
        id: 'create:map_list',
        title: 'Map List',
        detail: 'Transform every item in a list with a Map List container',
        typeLabel: listCompact,
        fullTypeLabel: flowTypeLabel(expected),
        valueTypeName: 'list',
        action: {
          kind: 'drop',
          step: {
            id: 'drop:in:map_list',
            kind: 'map_list',
            connectPortId: 'out',
            group: 'Lists & Tables',
            category: 'transform',
            title: 'Map List',
            description: 'Transform every item in a list (list.map).',
            disabledReason: null,
          },
        },
        keywords: `create new map list transform array items ${listCompact}`,
      })
    }
    if (expected.item?.type === 'user') {
      options.push({
        id: 'create:literal:group',
        title: 'New group ([user])',
        detail: 'Reference a workspace group as a list of users',
        typeLabel: '[user]',
        fullTypeLabel: '[user]',
        valueTypeName: 'list',
        action: {
          kind: 'value',
          slotValue: { kind: 'literal', valueType: 'group', value: '' },
        },
        keywords:
          'create new group team role members users list constant literal inline',
      })
    }
    const itemLit = expected.item
      ? defaultLiteralSpecForType(expected.item)
      : null
    if (itemLit) {
      options.push({
        id: 'create:literal',
        title: `New ${itemLit.label} value`,
        detail: `Create a single ${itemLit.label} block (cast to a list)`,
        typeLabel: itemLit.label,
        fullTypeLabel: itemLit.label,
        valueTypeName: itemLit.typeName,
        action: {
          kind: 'value',
          slotValue: itemLit.slot,
        },
        keywords: `create new constant literal single inline value ${itemLit.aliases}`,
      })
    }
  } else {
    const lit = defaultLiteralSpecForType(expected)
    if (lit) {
      options.push({
        id: 'create:literal',
        title: `New ${lit.label} value`,
        detail: `Create an inline ${lit.label} block and edit its value`,
        typeLabel: lit.label,
        fullTypeLabel: lit.label,
        valueTypeName: lit.typeName,
        action: {
          kind: 'value',
          slotValue: lit.slot,
        },
        keywords: `create new constant literal inline value ${lit.aliases}`,
      })
      if (expected.type === 'string') {
        options.push({
          id: 'create:template',
          title: 'New string template',
          detail: 'Combine strings and #values inside an inline template block',
          typeLabel: 'string',
          fullTypeLabel: 'string',
          valueTypeName: 'string',
          action: {
            kind: 'value',
            slotValue: {
              kind: 'template',
              segments: [{ kind: 'text', text: '' }],
              inputs: [],
            },
          },
          keywords: 'create new string text template interpolate inline',
        })
      }
    }
  }

  if (targetNode.kind === 'set' && portId === 'value') {
    options.push({
      id: 'create:clear',
      title: 'Clear value ()',
      detail: 'Create a Clear block to empty this property or cell',
      typeLabel: 'null',
      fullTypeLabel: 'null',
      valueTypeName: 'nothing',
      action: {
        kind: 'value',
        slotValue: { kind: 'clear' },
      },
      keywords: 'clear empty null unset nothing inline',
    })
  }

  return options
}
