/**
 * Bidirectional type-constrained wire splicing and bridge condition insertion
 * (`FR-AUTO-236`, `DR-0077`).
 */

import type { ExpressionValues } from './expressionValues'
import type { DslType, PluginCatalog } from './automations'
import {
  aggregateOpsForType,
  aggregateOpSpec,
  compactTypeLabel,
  type ConditionOperator,
  type ConditionRow,
  createEmptyConditionGroup,
  dateOpsForType,
  edgeSourceValueRef,
  exprValueDisplayName,
  fieldTypeOnListOrRecord,
  type FlowGraph,
  type FlowNode,
  type FlowNodeCategory,
  hasActiveCausalityOut,
  hasThenPort,
  hasWhenGatePort,
  type InsertableStep,
  isConditionBearingBoolNode,
  isControlFlowEdge,
  isDeviceSideTriggerEvent,
  isLoopContainerNode,
  isReferenceWriteGate,
  isServerSideTriggerEvent,
  isTypeCompatible,
  listBlockFromRef,
  type LogicGateOp,
  MAX_FLOW_NESTING_DEPTH,
  MAX_UI_COORD,
  MIN_UI_COORD,
  makeEdgeId,
  mapNestingDepth,
  mathOpsForType,
  mathOpSpec,
  nodeHasUpstreamFlowRoot,
  type NodePosition,
  operatorsForType,
  operatorSpec,
  resolvePortExpectedType,
  resolvePortOutputType,
  resolveValueRefType,
  type SlotValue,
  stringOpsForType,
  type TransformConfig,
  type TriggerNode,
  triggerScopeOf,
  upstreamTriggerIds,
  type ValueRef,
  valueRefToRuleTarget,
} from './flowCatalog'
import {
  computeNodePorts,
  FLOW_GRID_SIZE,
  GATE_NODE_WIDTH,
  LOOP_ANCHOR_WIDTH,
  NODE_WIDTH,
  snapToFlowGrid,
  VALUE_NODE_WIDTH,
} from './flowLayout'
import {
  addNode,
  canAddNodeKind,
  canConnectPorts,
  canReachNode,
  connectPorts,
  refreshTransformTypes,
  upstreamTriggerSpecificRefs,
} from './flowGraphMutations'

// ---------------------------------------------------------------------------
// Bidirectional Type-Constrained Insertion (`FR-AUTO-236`)
// ---------------------------------------------------------------------------

/**
 * Pure catalog-backed bidirectional filter: returns ONLY functions, operators,
 * transforms, or gates whose input accepts `sourceType` (per `catalog.rs`) AND
 * whose resulting output satisfies `isTypeCompatible(outputType, targetExpected)`.
 */
export function insertableStepsForTypes(
  sourceType: DslType,
  targetExpected: DslType | null,
  options?: {
    laneIsFormula?: boolean
    inMapList?: boolean
    /** 1-based depth of the enclosing `map_list` (0 when on root canvas). */
    enclosingMapDepth?: number
    targetPortKind?: 'data' | 'bool'
    sourcePortKind?: 'data' | 'bool'
    values?: ExpressionValues
    sourceRef?: ValueRef | null
    graph?: FlowGraph
    targetNode?: FlowNode
    targetPortId?: string
    catalog?: PluginCatalog | null
    isScheduled?: boolean
  },
): InsertableStep[] {
  const steps: InsertableStep[] = []
  const targetPortKind =
    options?.targetPortKind ??
    (targetExpected?.type === 'boolean' ? 'bool' : 'data')

  const fitsRight = (outType: DslType): boolean => {
    if (!isTypeCompatible(outType, targetExpected)) return false
    if (
      options?.targetNode?.kind === 'condition' &&
      options.targetPortId === 'left' &&
      options.targetNode.row.kind === 'compare'
    ) {
      const op = options.targetNode.row.operator
      if (!operatorsForType(outType).some((spec) => spec.id === op)) {
        return false
      }
    }
    return true
  }

  // 1. Boolean -> Boolean: Logic Gates (AND / OR / NOT) ONLY
  if (options?.sourcePortKind === 'bool' && targetPortKind === 'bool') {
    if (options.laneIsFormula && !options.inMapList) return []
    const gateDefs: Array<{ op: LogicGateOp; label: string; detail: string }> =
      [
        {
          op: 'and',
          label: 'Match All (AND)',
          detail: 'Pass only when all connected conditions match',
        },
        {
          op: 'or',
          label: 'Match Any (OR)',
          detail: 'Pass when at least one connected condition matches',
        },
        {
          op: 'not',
          label: 'NOT (Invert)',
          detail: 'Invert the boolean condition result',
        },
      ]
    for (const def of gateDefs) {
      steps.push({
        id: `gate:${def.op}`,
        category: 'logic_gate',
        kind: 'logic_gate',
        label: def.label,
        detail: def.detail,
        inputType: { type: 'boolean' },
        outputType: { type: 'boolean' },
        preset: { gateOp: def.op },
      })
    }
    return steps
  }

  // 2. Data -> Boolean (`bool` port): atomic Condition operators valid for `sourceType`
  if (
    targetPortKind === 'bool' &&
    (!options?.laneIsFormula || options?.inMapList) &&
    fitsRight({ type: 'boolean' })
  ) {
    for (const opSpec of operatorsForType(sourceType)) {
      steps.push({
        id: `cond:${opSpec.id}`,
        category: 'condition',
        kind: 'condition',
        label: `Condition: ${opSpec.label}`,
        detail: `Compare ${compactTypeLabel(sourceType)} (${opSpec.symbol}) → bool`,
        inputType: sourceType,
        outputType: { type: 'boolean' },
        preset: { operator: opSpec.id },
      })
    }
    return steps
  }

  // 3. Data -> Data transforms (allowed both on root canvas and inside Map List)

  // 3-0. Pure `If / Else` conditional value selector (`FR-AUTO-263`)
  if (fitsRight(sourceType)) {
    steps.push({
      id: 'tx:conditional',
      category: 'transform',
      kind: 'conditional',
      label: 'If / Else',
      detail: 'Pick between Then and Else values based on a condition',
      inputType: sourceType,
      outputType: sourceType,
    })
  }

  // 3a. String operations (`trim`, `lower`, `upper`, `length`)
  if (
    sourceType.type === 'string' ||
    sourceType.type === 'url' ||
    sourceType.type === 'color'
  ) {
    for (const spec of stringOpsForType(sourceType)) {
      if (fitsRight(spec.resultType)) {
        steps.push({
          id: `str:${spec.id}`,
          category: 'transform',
          kind: 'string_op',
          label: spec.label,
          detail: spec.about,
          inputType: sourceType,
          outputType: spec.resultType,
          preset: { stringOp: spec.id },
        })
      }
    }
  }

  // 3b. Math operations (`add`, `sub`, `mul`, `div`, `round`, `floor`, `ceil`, `abs`, `clamp`)
  if (
    sourceType.type === 'integer' ||
    sourceType.type === 'float' ||
    sourceType.type === 'duration'
  ) {
    for (const spec of mathOpsForType(sourceType)) {
      const outType = spec.resultType(sourceType)
      if (fitsRight(outType)) {
        steps.push({
          id: `math:${spec.id}`,
          category: 'transform',
          kind: 'math',
          label: `Math: ${spec.label}`,
          detail: spec.about,
          inputType: sourceType,
          outputType: outType,
          preset: { mathOp: spec.id },
        })
      }
    }
  }

  // 3c. Date operations (`add_days`, `sub_days`, `add_hours`, `since_now`, `format`)
  if (sourceType.type === 'time') {
    for (const spec of dateOpsForType(sourceType)) {
      if (fitsRight(spec.resultType)) {
        steps.push({
          id: `date:${spec.id}`,
          category: 'transform',
          kind: 'date_calc',
          label: `Date: ${spec.label}`,
          detail: spec.about,
          inputType: sourceType,
          outputType: spec.resultType,
          preset: { dateOp: spec.id },
        })
      }
    }
  }

  // 3d. List / Table / Checklist operations (`filter_list`, `map_list`, `list_item`, `object_transform`, `column_aggregate`)
  if (sourceType.type === 'list') {
    const itemType = sourceType.item ?? ({ type: 'any' } as DslType)
    const canNestMap =
      (options?.enclosingMapDepth ?? 0) < MAX_FLOW_NESTING_DEPTH
    if (canNestMap && fitsRight(sourceType)) {
      steps.push({
        id: 'tx:filter_list',
        category: 'transform',
        kind: 'filter_list',
        label: 'Filter List',
        detail:
          'Keep or discard items in the list inside a filter sub-canvas (list.filter)',
        inputType: sourceType,
        outputType: sourceType,
      })
    }
    if (canNestMap && fitsRight({ type: 'list', item: { type: 'any' } })) {
      steps.push({
        id: 'tx:map_list',
        category: 'transform',
        kind: 'map_list',
        label: 'Map List',
        detail: 'Transform every item in the list into a new value (list.map)',
        inputType: sourceType,
        outputType: { type: 'list', item: itemType },
      })
    }
    if (fitsRight(itemType)) {
      steps.push(
        {
          id: 'list_item:first',
          category: 'transform',
          kind: 'list_item',
          label: 'Get First Item',
          detail: 'Read the first item or object in the list (.first())',
          inputType: sourceType,
          outputType: itemType,
          preset: { listItemMode: 'first' },
        },
        {
          id: 'list_item:last',
          category: 'transform',
          kind: 'list_item',
          label: 'Get Last Item',
          detail: 'Read the last item or object in the list (.last())',
          inputType: sourceType,
          outputType: itemType,
          preset: { listItemMode: 'last' },
        },
        {
          id: 'list_item:index',
          category: 'transform',
          kind: 'list_item',
          label: 'Get Item at Index',
          detail: 'Read item at 0-based index (.nth(index))',
          inputType: sourceType,
          outputType: itemType,
          preset: { listItemMode: 'index' },
        },
      )
    }
    const targetAcceptsObjectList =
      !targetExpected ||
      targetExpected.type === 'any' ||
      (targetExpected.type === 'list' &&
        (!targetExpected.item ||
          targetExpected.item.type === 'any' ||
          targetExpected.item.type === 'record' ||
          targetExpected.item.type === 'dict' ||
          targetExpected.item.type === 'coordinates'))
    if (targetAcceptsObjectList) {
      steps.push({
        id: 'tx:object_transform:map',
        category: 'transform',
        kind: 'object_transform',
        label: 'Object Transform (list.map)',
        detail: 'Transform every item in the list into a new or updated object',
        inputType: sourceType,
        outputType: { type: 'list', item: { type: 'record', fields: {} } },
        preset: { objectTransformMode: 'object' },
      })
    }
    if (itemType.type === 'record') {
      for (const opSpec of aggregateOpsForType(itemType)) {
        const outType = opSpec.resultType(itemType)
        if (fitsRight(outType)) {
          steps.push({
            id: `agg:${opSpec.id}`,
            category: 'transform',
            kind: 'column_aggregate',
            label: `${opSpec.label} (rows)`,
            detail: opSpec.about,
            inputType: sourceType,
            outputType: outType,
            preset: { aggregateOp: opSpec.id },
          })
        }
      }
      const listBlock =
        options?.sourceRef && options.graph
          ? listBlockFromRef(options.sourceRef, options.graph)
          : options?.sourceRef?.kind === 'page_value'
            ? (options.sourceRef.attrs.block ?? null)
            : null
      const listVar =
        listBlock && options?.values
          ? options.values.variables.find(
              (v) => v.handle.kind === 'list' && v.handle.block === listBlock,
            )
          : undefined
      if (listVar?.handle.kind === 'list' && options?.values) {
        const { fields, source } = listVar.handle
        for (const fieldKey of Object.keys(fields)) {
          const colId = source?.columns?.[fieldKey]
          const fieldName = source?.fields?.[fieldKey] ?? fieldKey
          const colType = fieldTypeOnListOrRecord(
            sourceType,
            options.values,
            colId,
            colId ? undefined : fieldKey,
          )
          for (const opSpec of aggregateOpsForType(colType)) {
            if (opSpec.id === 'count') continue
            const outType = opSpec.resultType(colType)
            if (fitsRight(outType)) {
              const displayField = colId ? `#${fieldName}` : fieldName
              steps.push({
                id: `agg:${opSpec.id}:${colId ?? fieldKey}`,
                category: 'transform',
                kind: 'column_aggregate',
                label: `${opSpec.label} of ${displayField}`,
                detail: `${opSpec.about} (${displayField})`,
                inputType: sourceType,
                outputType: outType,
                preset: {
                  aggregateOp: opSpec.id,
                  ...(colId ? { column: colId } : { field: fieldKey }),
                },
              })
            }
          }
        }
      }
    } else {
      for (const opSpec of aggregateOpsForType(itemType)) {
        const outType = opSpec.resultType(itemType)
        if (fitsRight(outType)) {
          steps.push({
            id: `agg:${opSpec.id}`,
            category: 'transform',
            kind: 'column_aggregate',
            label: opSpec.label,
            detail: opSpec.about,
            inputType: sourceType,
            outputType: outType,
            preset: { aggregateOp: opSpec.id },
          })
        }
      }
    }
  }

  // 3d-ii. Record / Object operations (`object_transform`, and `compose` inside Map List for primitive -> object mapping)
  if (sourceType.type === 'record' || sourceType.type === 'dict') {
    if (
      !targetExpected ||
      targetExpected.type === 'any' ||
      targetExpected.type === 'record' ||
      targetExpected.type === 'dict'
    ) {
      steps.push({
        id: 'tx:object_transform:obj',
        category: 'transform',
        kind: 'object_transform',
        label: 'Object Transform',
        detail: 'Build, update, or extract a field from this object',
        inputType: sourceType,
        outputType: { type: 'record', fields: {} },
        preset: { objectTransformMode: 'merge' },
      })
    }
  } else if (options?.inMapList && fitsRight({ type: 'record', fields: {} })) {
    steps.push({
      id: 'tx:compose:object',
      category: 'transform',
      kind: 'compose',
      label: 'Compose Object',
      detail: 'Wrap each item into a named object field',
      inputType: sourceType,
      outputType: { type: 'record', fields: {} },
      preset: { objectTransformMode: 'object' },
    })
  }

  // 3e. Compatible 1-parameter Plugin Queries on scheduled branches (`FR-AUTO-130`–`133`, `FR-AUTO-236`)
  if (options?.isScheduled && options.catalog && !options.laneIsFormula) {
    for (const plugin of options.catalog.plugins) {
      for (const fn of plugin.functions) {
        if (fn.kind !== 'query' || fn.params.length !== 1) continue
        if (!isTypeCompatible(sourceType, fn.params[0].type)) continue
        if (fitsRight(fn.returns)) {
          steps.push({
            id: `plugin_query:${plugin.id}.${fn.name}`,
            category: 'plugin',
            kind: 'plugin_query',
            label: `${plugin.name}: ${fn.name}`,
            detail: fn.about ?? `${plugin.name}.${fn.name}`,
            inputType: fn.params[0].type,
            outputType: fn.returns,
            preset: { pluginInstallationId: plugin.id, functionName: fn.name },
          })
        }
        if (fn.returns.type === 'record') {
          for (const [fieldName, fieldType] of Object.entries(
            fn.returns.fields,
          )) {
            if (fitsRight(fieldType)) {
              steps.push({
                id: `plugin_query:${plugin.id}.${fn.name}.${fieldName}`,
                category: 'plugin',
                kind: 'plugin_query',
                label: `${plugin.name}: ${fn.name}.${fieldName}`,
                detail:
                  fn.fields?.[fieldName] ??
                  fn.about ??
                  `${plugin.name}.${fn.name}.${fieldName}`,
                inputType: fn.params[0].type,
                outputType: fieldType,
                preset: {
                  pluginInstallationId: plugin.id,
                  functionName: fn.name,
                  field: fieldName,
                },
              })
            }
          }
        }
      }
    }
  }

  return steps
}

/**
 * Returns every valid step that can be spliced onto `edgeId` (respecting left
 * output type, right expected type, loop scope, formula mode, and `catalog.rs`;
 * `FR-AUTO-236`).
 */
export function insertableStepsBetween(
  graph: FlowGraph,
  edgeId: string,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
): InsertableStep[] {
  const edge = graph.edges.find((e) => e.id === edgeId)
  if (!edge) return []
  const fromNode = graph.nodes[edge.fromNodeId]
  const toNode = graph.nodes[edge.toNodeId]
  if (!fromNode || !toNode) return []

  if (edge.kind === 'bool') {
    const parentLoopId =
      fromNode.parentLoopId && fromNode.parentLoopId === toNode.parentLoopId
        ? fromNode.parentLoopId
        : undefined
    const isPredicateWire =
      (toNode.kind === 'transform' &&
        toNode.config.kind === 'conditional' &&
        edge.toPortId === 'when') ||
      (toNode.kind === 'loop_end' &&
        (edge.toPortId === 'keep' || edge.toPortId === 'discard'))
    const fromCarriesFlow =
      fromNode.kind === 'trigger' ||
      fromNode.kind === 'formula_source' ||
      hasThenPort(fromNode, values, graph.mode) ||
      nodeHasUpstreamFlowRoot(graph, fromNode.id)

    const steps: InsertableStep[] = []

    const isFilterIdentityWire =
      fromNode.kind === 'loop_start' &&
      edge.fromPortId === 'always' &&
      toNode.kind === 'loop_end' &&
      (edge.toPortId === 'keep' || edge.toPortId === 'discard')

    if (isFilterIdentityWire) {
      if (canAddNodeKind(graph, 'condition', { parentLoopId, catalog }).allowed) {
        steps.push({
          id: 'bool:filter_condition',
          category: 'condition',
          kind: 'condition',
          label: 'Condition',
          detail: 'Filter items using a comparison condition',
          inputType: { type: 'boolean' },
          outputType: { type: 'boolean' },
        })
      }
      return steps
    }

    if (graph.mode === 'rules' || parentLoopId) {
      if (
        graph.mode === 'rules' &&
        !parentLoopId &&
        !isPredicateWire &&
        fromCarriesFlow &&
        toNode.kind !== 'logic_gate'
      ) {
        if (canAddNodeKind(graph, 'condition', { catalog }).allowed) {
          steps.push({
            id: 'bool:condition',
            category: 'condition',
            kind: 'condition',
            label: 'Condition',
            detail: 'Check a value comparison on this branch',
            inputType: { type: 'boolean' },
            outputType: { type: 'boolean' },
          })
        }
      }
      const gateSteps = insertableStepsForTypes(
        { type: 'boolean' },
        { type: 'boolean' },
        {
          laneIsFormula: graph.mode === 'formula',
          inMapList: Boolean(parentLoopId),
          sourcePortKind: 'bool',
          targetPortKind: 'bool',
        },
      )
      const allowedNotSource = isConditionBearingBoolNode(graph, fromNode.id)
      for (const gs of gateSteps) {
        if (gs.preset?.gateOp === 'not' && !allowedNotSource) continue
        steps.push(gs)
      }
    }

    if (!parentLoopId && !isPredicateWire && fromCarriesFlow) {
      const candidates: Array<{
        id?: string
        kind:
          | 'call'
          | 'plugin_query'
          | 'map_list'
          | 'filter_list'
          | 'conditional'
          | 'math'
          | 'date_calc'
          | 'string_op'
          | 'column_aggregate'
          | 'list_item'
          | 'object_transform'
          | 'compose'
        category: FlowNodeCategory
        label: string
        detail: string
        preset?: InsertableStep['preset']
      }> = [
        {
          id: 'bool:column_aggregate',
          kind: 'column_aggregate',
          category: 'transform',
          label: 'Column Aggregate',
          detail: 'Aggregate a list or column on this causal branch',
        },
        {
          id: 'bool:filter_list',
          kind: 'filter_list',
          category: 'transform',
          label: 'Filter List',
          detail: 'Keep or discard items in a list on this causal branch',
        },
        {
          id: 'bool:list_item',
          kind: 'list_item',
          category: 'transform',
          label: 'Get List Item',
          detail: 'Read an item from a list on this causal branch',
        },
        {
          id: 'bool:map_list',
          kind: 'map_list',
          category: 'transform',
          label: 'Map List',
          detail: 'Transform every item in a list on this causal branch',
        },
        {
          id: 'bool:compose',
          kind: 'compose',
          category: 'transform',
          label: 'Compose Object',
          detail: 'Build an object from wired fields on this causal branch',
          preset: { objectTransformMode: 'object' },
        },
        {
          id: 'bool:object_transform',
          kind: 'object_transform',
          category: 'transform',
          label: 'Unpack Fields',
          detail: 'Unpack fields from an object or list on this causal branch',
          preset: { objectTransformMode: 'extract' },
        },
        {
          id: 'bool:conditional',
          kind: 'conditional',
          category: 'transform',
          label: 'If / Else',
          detail: 'Pick between Then and Else values on this causal branch',
        },
        {
          id: 'bool:math',
          kind: 'math',
          category: 'transform',
          label: 'Math',
          detail: 'Compute a numeric operation on this causal branch',
        },
        {
          id: 'bool:date_calc',
          kind: 'date_calc',
          category: 'transform',
          label: 'Date / Time',
          detail: 'Offset or format a date on this causal branch',
        },
        {
          id: 'bool:string_op',
          kind: 'string_op',
          category: 'transform',
          label: 'Text Transform',
          detail: 'Transform text on this causal branch',
        },
      ]
      for (const c of candidates) {
        if (
          canAddNodeKind(graph, c.kind, {
            afterNodeId: fromNode.id,
            catalog,
          }).allowed
        ) {
          steps.push({
            id: c.id ?? `action:${c.kind}`,
            category: c.category,
            kind: c.kind,
            label: c.label,
            detail: c.detail,
            inputType: null,
            outputType: null,
            ...(c.preset ? { preset: c.preset } : {}),
          })
        }
      }

      // FR-AUTO-268: writable page reference blocks splice directly as Set / Add item gates.
      if (canAddNodeKind(graph, 'value_source', { catalog }).allowed) {
        const seenRef = new Set<string>()
        const refSteps: InsertableStep[] = []
        for (const ev of values.values) {
          if (
            ev.attrs.document ||
            ev.attrs.row ||
            ev.attrs.column ||
            (ev.attrs.field && ev.attrs.field !== 'closed')
          ) {
            continue
          }
          const ref = { kind: 'page_value' as const, attrs: { ...ev.attrs } }
          const canSet = valueRefToRuleTarget(ref, 'set', values) !== null
          const canAppend =
            graph.mode === 'rules' &&
            valueRefToRuleTarget(ref, 'append', values) !== null
          if (!canSet && !canAppend) continue
          const key = Object.entries(ev.attrs)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => `${k}=${v}`)
            .join('&')
          if (!key || seenRef.has(key)) continue
          seenRef.add(key)
          const rawName = exprValueDisplayName(ev)
          const label = rawName.startsWith('#') ? rawName : `#${rawName}`
          refSteps.push({
            id: `bool:ref:${key}`,
            category: 'action',
            kind: 'value_source',
            label: !canSet
              ? `Add to ${label}`
              : canAppend
                ? `Set / Add to ${label}`
                : `Set ${label}`,
            detail: !canSet
              ? `Splice ${label} append gate on this branch`
              : canAppend
                ? `Splice ${label} write or append gate on this branch`
                : `Splice ${label} write gate on this branch`,
            inputType: null,
            outputType: null,
            preset: { ref },
          })
        }
        refSteps.sort((a, b) => a.label.localeCompare(b.label))
        steps.push(...refSteps)
      }

      // FR-AUTO-271: installed plugin queries & commands appear directly in splice menus.
      if (graph.mode === 'rules') {
        if (
          canAddNodeKind(graph, 'plugin_query', {
            afterNodeId: fromNode.id,
            catalog,
          }).allowed
        ) {
          const queries = (catalog?.plugins ?? [])
            .flatMap((plugin) =>
              plugin.functions
                .filter((fn) => fn.kind === 'query')
                .map((fn) => ({ plugin, fn })),
            )
            .sort((a, b) =>
              `${a.plugin.name}.${a.fn.name}`.localeCompare(
                `${b.plugin.name}.${b.fn.name}`,
              ) || a.plugin.id.localeCompare(b.plugin.id),
            )
          for (const { plugin, fn } of queries) {
            steps.push({
              id: `bool:pq:${plugin.id}.${fn.name}`,
              category: 'plugin',
              kind: 'plugin_query',
              label: `${plugin.name}.${fn.name}`,
              detail: fn.about || `Fetch data from ${plugin.name} query`,
              inputType: null,
              outputType: null,
              preset: { pluginInstallationId: plugin.id, functionName: fn.name },
            })
          }
        }
        if (
          canAddNodeKind(graph, 'call', {
            afterNodeId: fromNode.id,
            catalog,
          }).allowed
        ) {
          const commands = (catalog?.plugins ?? [])
            .flatMap((plugin) =>
              plugin.functions
                .filter((fn) => fn.kind === 'command')
                .map((fn) => ({ plugin, fn })),
            )
            .sort((a, b) =>
              `${a.plugin.name}.${a.fn.name}`.localeCompare(
                `${b.plugin.name}.${b.fn.name}`,
              ) || a.plugin.id.localeCompare(b.plugin.id),
            )
          if (commands.length > 0) {
            for (const { plugin, fn } of commands) {
              steps.push({
                id: `bool:call:${plugin.id}.${fn.name}`,
                category: 'plugin',
                kind: 'call',
                label: `${plugin.name}.${fn.name}`,
                detail: fn.about || `Run ${plugin.name} command`,
                inputType: null,
                outputType: null,
                preset: { pluginInstallationId: plugin.id, functionName: fn.name },
              })
            }
          } else {
            steps.push({
              id: 'action:call',
              category: 'plugin',
              kind: 'call',
              label: 'Plugin Call',
              detail: 'Run a scheduled plugin command',
              inputType: null,
              outputType: null,
            })
          }
        }
      }
    }

    return steps
  }

  // Writable target / list l-value wires carry an assignable location reference
  // and cannot have value transforms spliced onto them.
  if (
    (toNode.kind === 'set' || toNode.kind === 'append') &&
    edge.toPortId === 'target'
  ) {
    return []
  }

  // Data edge: bidirectional type-constrained Transform catalog
  const sourceRef = edgeSourceValueRef(graph, edge)
  const sourceType = sourceRef
    ? resolveValueRefType(sourceRef, graph, values, catalog)
    : resolvePortOutputType(fromNode, edge.fromPortId, graph, values, catalog)
  if (!sourceType) return []
  const targetExpected = resolvePortExpectedType(
    toNode,
    edge.toPortId,
    graph,
    values,
    catalog,
  )
  const toTriggers = upstreamTriggerIds(graph, toNode.id)
    .map((tid) => graph.nodes[tid])
    .filter((n): n is TriggerNode => n?.kind === 'trigger')
  const isScheduled =
    toTriggers.length > 0 &&
    toTriggers.some((t) =>
      t.events.some((e) => isServerSideTriggerEvent(e)),
    ) &&
    !toTriggers.some((t) => t.events.some((e) => isDeviceSideTriggerEvent(e)))
  const parentContainer = toNode.parentLoopId
    ? graph.nodes[toNode.parentLoopId]
    : undefined
  const enclosingMapDepth = isLoopContainerNode(parentContainer)
    ? mapNestingDepth(graph, parentContainer.id)
    : 0

  return insertableStepsForTypes(sourceType, targetExpected, {
    laneIsFormula: graph.mode === 'formula',
    inMapList: isLoopContainerNode(parentContainer),
    enclosingMapDepth,
    sourcePortKind: 'data',
    targetPortKind: 'data',
    values,
    sourceRef,
    graph,
    targetNode: toNode,
    targetPortId: edge.toPortId,
    catalog,
    isScheduled,
  })
}

function buildSplicedTransformConfig(
  step: InsertableStep,
): { config: TransformConfig; primaryInPortId: string } | null {
  switch (step.kind) {
    case 'filter_rows':
      return {
        primaryInPortId: 'source',
        config: {
          kind: 'filter_rows',
          source: null,
          itemName: 'row',
          predicate: createEmptyConditionGroup(),
        },
      }
    case 'column_aggregate': {
      const op = step.preset?.aggregateOp ?? 'count'
      const spec = aggregateOpSpec(op)
      return {
        primaryInPortId: 'source',
        config: {
          kind: 'column_aggregate',
          source: null,
          ...(step.preset?.column ? { column: step.preset.column } : {}),
          ...(step.preset?.field ? { field: step.preset.field } : {}),
          op,
          ...(spec.param ? { param: spec.param.defaultValue } : {}),
        },
      }
    }
    case 'list_item':
      return {
        primaryInPortId: 'source',
        config: {
          kind: 'list_item',
          source: null,
          mode: step.preset?.listItemMode ?? 'first',
          index: { kind: 'literal', valueType: 'integer', value: 0 },
        },
      }
    case 'object_transform':
      return {
        primaryInPortId: 'source',
        config: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: step.preset?.objectTransformMode ?? 'object',
          fields: [],
        },
      }
    case 'math': {
      const op = step.preset?.mathOp ?? 'add'
      const spec = mathOpSpec(op)
      if (spec.arity === 'unary') {
        return {
          primaryInPortId: 'left',
          config: { kind: 'math', op, left: { kind: 'empty' } },
        }
      }
      if (spec.arity === 'ternary') {
        return {
          primaryInPortId: 'left',
          config: {
            kind: 'math',
            op: 'clamp',
            left: { kind: 'empty' },
            min: { kind: 'literal', valueType: 'integer', value: 0 },
            max: { kind: 'literal', valueType: 'integer', value: 100 },
          },
        }
      }
      return {
        primaryInPortId: 'left',
        config: {
          kind: 'math',
          op,
          left: { kind: 'empty' },
          right: { kind: 'literal', valueType: 'integer', value: 1 },
        },
      }
    }
    case 'date_calc': {
      const op = step.preset?.dateOp ?? 'add_days'
      if (op === 'since_now') {
        return {
          primaryInPortId: 'base',
          config: { kind: 'date_calc', op, base: { kind: 'empty' } },
        }
      }
      if (op === 'format') {
        return {
          primaryInPortId: 'base',
          config: {
            kind: 'date_calc',
            op,
            base: { kind: 'empty' },
            format: '2006-01-02',
          },
        }
      }
      return {
        primaryInPortId: 'base',
        config: {
          kind: 'date_calc',
          op,
          base: { kind: 'empty' },
          amount: { kind: 'literal', valueType: 'integer', value: 1 },
        },
      }
    }
    case 'string_op':
      return {
        primaryInPortId: 'input',
        config: {
          kind: 'string_op',
          op: step.preset?.stringOp ?? 'trim',
          input: { kind: 'empty' },
        },
      }
    case 'conditional':
      return {
        primaryInPortId: 'then',
        config: {
          kind: 'conditional',
          whenTrue: { kind: 'empty' },
          whenFalse: { kind: 'empty' },
        },
      }
    case 'plugin_query':
      return {
        primaryInPortId: 'arg:0',
        config: {
          kind: 'plugin_query',
          pluginInstallationId: step.preset?.pluginInstallationId ?? '',
          functionName: step.preset?.functionName ?? '',
          args: [{ kind: 'empty' }],
          ...(step.preset?.field ? { field: step.preset.field } : {}),
        },
      }
    default:
      return null
  }
}

const INNER_SPLICE_GAP = 80

function cardWidthForNode(node: FlowNode): number {
  if (node.kind === 'loop_start' || node.kind === 'loop_end') {
    return LOOP_ANCHOR_WIDTH
  }
  if (node.kind === 'value_source' || node.kind === 'map_input') {
    return VALUE_NODE_WIDTH
  }
  if (node.kind === 'logic_gate') {
    return GATE_NODE_WIDTH
  }
  return NODE_WIDTH
}

/**
 * Inside an expanded `Map List` inner canvas (`FR-AUTO-262`), grows neighboring
 * left and right nodes symmetrically outward along X when splicing a new block
 * via `+` on a wire so `Each item`, inner transforms, and `Mapped item` make
 * clean non-overlapping space around the newly inserted card.
 */
function expandInnerMapSpaceForSplice(
  graph: FlowGraph,
  parentLoopId: string,
  fromNode: FlowNode,
  toNode: FlowNode,
  newWidth: number,
): { graph: FlowGraph; pos: NodePosition } {
  const fromWidth = cardWidthForNode(fromNode)
  const midY = snapToFlowGrid({
    x: 0,
    y: Math.round((fromNode.pos.y + toNode.pos.y) / 2),
  }).y

  const fromRight = fromNode.pos.x + fromWidth
  const toLeft = toNode.pos.x
  const currentGap = toLeft - fromRight
  const requiredGap = INNER_SPLICE_GAP + newWidth + INNER_SPLICE_GAP
  const deficit = Math.max(0, requiredGap - currentGap)

  if (deficit === 0) {
    const centeredX = snapToFlowGrid({
      x: Math.round((fromRight + toLeft - newWidth) / 2),
      y: midY,
    }).x
    return { graph, pos: { x: centeredX, y: midY } }
  }

  let shiftLeft = 0
  let shiftRight = 0
  if (toNode.pos.x > fromNode.pos.x) {
    shiftLeft = Math.floor(deficit / 2 / FLOW_GRID_SIZE) * FLOW_GRID_SIZE
    shiftRight =
      Math.ceil((deficit - shiftLeft) / FLOW_GRID_SIZE) * FLOW_GRID_SIZE
  } else {
    shiftRight =
      Math.ceil((fromRight + requiredGap - toLeft) / FLOW_GRID_SIZE) *
      FLOW_GRID_SIZE
  }

  const nextNodes: Record<string, FlowNode> = { ...graph.nodes }
  for (const [id, n] of Object.entries(graph.nodes)) {
    if (n.parentLoopId !== parentLoopId) continue
    if (shiftLeft > 0 && n.pos.x <= fromNode.pos.x) {
      const nextX = Math.max(MIN_UI_COORD, n.pos.x - shiftLeft)
      nextNodes[id] = { ...n, pos: { ...n.pos, x: nextX } }
    } else if (shiftRight > 0 && n.pos.x >= toNode.pos.x) {
      const nextX = Math.min(MAX_UI_COORD, n.pos.x + shiftRight)
      nextNodes[id] = { ...n, pos: { ...n.pos, x: nextX } }
    }
  }

  const updatedFrom = nextNodes[fromNode.id] ?? fromNode
  const updatedTo = nextNodes[toNode.id] ?? toNode
  const newX = snapToFlowGrid({
    x: Math.round(
      (updatedFrom.pos.x + fromWidth + updatedTo.pos.x - newWidth) / 2,
    ),
    y: midY,
  }).x

  return {
    graph: { ...graph, nodes: nextNodes },
    pos: { x: newX, y: midY },
  }
}

function midpointBetween(a: FlowNode, b: FlowNode): NodePosition {
  return snapToFlowGrid({
    x: (a.pos.x + b.pos.x) / 2,
    y: (a.pos.y + b.pos.y) / 2,
  })
}

/**
 * Strictly localized wire splice (`DR-0077`, `FR-AUTO-236`, `FR-AUTO-237`):
 * replaces ONLY `edgeId` (`A.p1 -> B.p2`) with `A.p1 -> New.<in>` and
 * `New.<out> -> B.p2`, placing `New` at a non-overlapping 20px-grid spot near
 * the wire midpoint. ZERO existing nodes move and ZERO unrelated edges change!
 */
export function insertStepOnEdge(
  graph: FlowGraph,
  edgeId: string,
  step: InsertableStep,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): { graph: FlowGraph; nodeId: string } | null {
  const edge = graph.edges.find((e) => e.id === edgeId)
  if (!edge) return null
  const fromNode = graph.nodes[edge.fromNodeId]
  const toNode = graph.nodes[edge.toNodeId]
  if (!fromNode || !toNode) return null

  const mid = midpointBetween(fromNode, toNode)

  // 1. Unified `bool` (`When`) edge splice: Condition, LogicGate, root-canvas Operation/Transform, or Action between `from` and `to`
  if (edge.kind === 'bool') {
    const spliceBoolParentLoopId =
      fromNode.parentLoopId && fromNode.parentLoopId === toNode.parentLoopId
        ? fromNode.parentLoopId
        : undefined
    if (
      step.kind === 'value_source' ||
      step.kind === 'set' ||
      step.kind === 'append' ||
      step.kind === 'call' ||
      step.kind === 'plugin_query' ||
      step.kind === 'map_list' ||
      step.kind === 'filter_list' ||
      step.kind === 'compose' ||
      step.kind === 'filter_rows' ||
      step.kind === 'column_aggregate' ||
      step.kind === 'list_item' ||
      step.kind === 'object_transform' ||
      step.kind === 'conditional' ||
      step.kind === 'math' ||
      step.kind === 'date_calc' ||
      step.kind === 'string_op'
    ) {
      if (spliceBoolParentLoopId) return null
      const actGuard = canAddNodeKind(graph, step.kind, {
        afterNodeId: fromNode.id,
        catalog,
      })
      if (!actGuard.allowed) return null
      const transformConfig =
        step.kind === 'compose'
          ? ({
              kind: 'object_transform',
              source: null,
              itemName: 'entry',
              mode: step.preset?.objectTransformMode ?? 'object',
              fields: [],
            } as TransformConfig)
          : step.kind === 'object_transform' && step.preset?.objectTransformMode
            ? ({
                kind: 'object_transform',
                source: null,
                itemName: 'entry',
                mode: step.preset.objectTransformMode,
                fields: [],
              } as TransformConfig)
            : step.kind !== 'value_source' &&
                step.kind !== 'set' &&
                step.kind !== 'append' &&
                step.kind !== 'call' &&
                step.kind !== 'map_list' &&
                step.kind !== 'filter_list' &&
                step.kind !== 'plugin_query'
              ? buildSplicedTransformConfig(step)?.config
              : undefined
      const added = addNode(graph, step.kind, {
        pos: mid,
        afterNodeId: undefined,
        ...(step.preset?.ref ? { ref: step.preset.ref } : {}),
        ...(step.preset?.pluginInstallationId
          ? { pluginInstallationId: step.preset.pluginInstallationId }
          : {}),
        ...(step.preset?.functionName
          ? { functionName: step.preset.functionName }
          : {}),
        ...(transformConfig ? { transformConfig } : {}),
        values,
        catalog,
      })
      if (!added) return null
      const nextEdges = added.graph.edges.filter((e) => e.id !== edgeId)
      nextEdges.push({
        id: makeEdgeId(
          'bool',
          edge.fromNodeId,
          edge.fromPortId,
          added.nodeId,
          'gate',
          nextEdges,
        ),
        kind: 'bool',
        fromNodeId: edge.fromNodeId,
        fromPortId: edge.fromPortId,
        toNodeId: added.nodeId,
        toPortId: 'gate',
      })
      nextEdges.push({
        id: makeEdgeId(
          'bool',
          added.nodeId,
          'then',
          edge.toNodeId,
          edge.toPortId,
          nextEdges,
        ),
        kind: 'bool',
        fromNodeId: added.nodeId,
        fromPortId: 'then',
        toNodeId: edge.toNodeId,
        toPortId: edge.toPortId,
      })
      return {
        graph: { ...added.graph, edges: nextEdges },
        nodeId: added.nodeId,
      }
    }

    if (step.kind === 'condition') {
      const isFilterIdentityWire =
        fromNode.kind === 'loop_start' &&
        edge.fromPortId === 'always' &&
        toNode.kind === 'loop_end' &&
        (edge.toPortId === 'keep' || edge.toPortId === 'discard') &&
        Boolean(spliceBoolParentLoopId)
      if (isFilterIdentityWire && spliceBoolParentLoopId) {
        const condSpace = expandInnerMapSpaceForSplice(
          graph,
          spliceBoolParentLoopId,
          fromNode,
          toNode,
          NODE_WIDTH,
        )
        const added = addNode(condSpace.graph, 'condition', {
          pos: condSpace.pos,
          parentLoopId: spliceBoolParentLoopId,
          values,
          catalog,
        })
        if (!added) return null
        const withoutIdentity: FlowGraph = {
          ...added.graph,
          edges: added.graph.edges.filter((e) => e.id !== edgeId),
        }
        let nextGraph = connectPorts(
          withoutIdentity,
          fromNode.id,
          'item',
          added.nodeId,
          'left',
          values,
          catalog,
        )
        nextGraph = connectPorts(
          nextGraph,
          added.nodeId,
          'out',
          edge.toNodeId,
          edge.toPortId,
          values,
          catalog,
        )
        return {
          graph: nextGraph,
          nodeId: added.nodeId,
        }
      }
      const added = addNode(graph, 'condition', {
        pos: mid,
        values,
        catalog,
      })
      if (!added) return null
      const nextEdges = added.graph.edges.filter((e) => e.id !== edgeId)
      nextEdges.push({
        id: makeEdgeId(
          'bool',
          edge.fromNodeId,
          edge.fromPortId,
          added.nodeId,
          'gate',
          nextEdges,
        ),
        kind: 'bool',
        fromNodeId: edge.fromNodeId,
        fromPortId: edge.fromPortId,
        toNodeId: added.nodeId,
        toPortId: 'gate',
      })
      nextEdges.push({
        id: makeEdgeId(
          'bool',
          added.nodeId,
          'out',
          edge.toNodeId,
          edge.toPortId,
          nextEdges,
        ),
        kind: 'bool',
        fromNodeId: added.nodeId,
        fromPortId: 'out',
        toNodeId: edge.toNodeId,
        toPortId: edge.toPortId,
      })
      return {
        graph: { ...added.graph, edges: nextEdges },
        nodeId: added.nodeId,
      }
    }

    if (step.kind !== 'logic_gate') return null
    const gateOp = step.preset?.gateOp ?? 'and'
    const gateSpace = spliceBoolParentLoopId
      ? expandInnerMapSpaceForSplice(
          graph,
          spliceBoolParentLoopId,
          fromNode,
          toNode,
          GATE_NODE_WIDTH,
        )
      : { graph, pos: mid }
    const added = addNode(gateSpace.graph, 'logic_gate', {
      pos: gateSpace.pos,
      parentLoopId: spliceBoolParentLoopId,
      gateOp,
      values,
      catalog,
    })
    if (!added) return null
    const nextEdges = added.graph.edges.filter((e) => e.id !== edgeId)
    nextEdges.push({
      id: makeEdgeId(
        'bool',
        edge.fromNodeId,
        edge.fromPortId,
        added.nodeId,
        'in:0',
        nextEdges,
      ),
      kind: 'bool',
      fromNodeId: edge.fromNodeId,
      fromPortId: edge.fromPortId,
      toNodeId: added.nodeId,
      toPortId: 'in:0',
    })
    nextEdges.push({
      id: makeEdgeId(
        'bool',
        added.nodeId,
        'out',
        edge.toNodeId,
        edge.toPortId,
        nextEdges,
      ),
      kind: 'bool',
      fromNodeId: added.nodeId,
      fromPortId: 'out',
      toNodeId: edge.toNodeId,
      toPortId: edge.toPortId,
    })
    return {
      graph: { ...added.graph, edges: nextEdges },
      nodeId: added.nodeId,
    }
  }

  // 3. Data edge splice: insert Map List, Filter List, Compose Object, or Transform between `from` and `to`
  const spliceParentLoopId =
    toNode.parentLoopId && isLoopContainerNode(graph.nodes[toNode.parentLoopId])
      ? toNode.parentLoopId
      : undefined
  const dataSpace = spliceParentLoopId
    ? expandInnerMapSpaceForSplice(
        graph,
        spliceParentLoopId,
        fromNode,
        toNode,
        NODE_WIDTH,
      )
    : { graph, pos: mid }

  // Helper that preserves/splices root-canvas `When -> Then` causality when a
  // causal transform or Map List is spliced onto a root-canvas `data` wire (`FR-AUTO-267`).
  const spliceRootCausalityOnData = (
    targetGraph: FlowGraph,
    newNodeId: string,
  ): FlowGraph => {
    if (spliceParentLoopId) return targetGraph
    const newNode = targetGraph.nodes[newNodeId]
    if (
      !hasWhenGatePort(newNode, targetGraph.mode, values) ||
      !hasThenPort(newNode, values, targetGraph.mode)
    ) {
      return targetGraph
    }
    const directBool = targetGraph.edges.find(
      (e) =>
        isControlFlowEdge(targetGraph, e) &&
        e.fromNodeId === edge.fromNodeId &&
        e.fromPortId === 'then' &&
        e.toNodeId === edge.toNodeId &&
        e.toPortId === 'gate',
    )
    if (directBool) {
      const nextEdges = targetGraph.edges.filter((e) => e.id !== directBool.id)
      nextEdges.push({
        id: makeEdgeId(
          'bool',
          edge.fromNodeId,
          'then',
          newNodeId,
          'gate',
          nextEdges,
        ),
        kind: 'bool',
        fromNodeId: edge.fromNodeId,
        fromPortId: 'then',
        toNodeId: newNodeId,
        toPortId: 'gate',
      })
      nextEdges.push({
        id: makeEdgeId(
          'bool',
          newNodeId,
          'then',
          edge.toNodeId,
          'gate',
          nextEdges,
        ),
        kind: 'bool',
        fromNodeId: newNodeId,
        fromPortId: 'then',
        toNodeId: edge.toNodeId,
        toPortId: 'gate',
      })
      return { ...targetGraph, edges: nextEdges }
    }
    const fromHasCausality = hasActiveCausalityOut(
      targetGraph,
      fromNode,
      values,
    )
    const toHasCausality =
      hasWhenGatePort(toNode, targetGraph.mode, values) &&
      (toNode.kind !== 'value_source' ||
        edge.toPortId === 'set' ||
        edge.toPortId === 'append' ||
        isReferenceWriteGate(targetGraph, toNode, values))
    if (fromHasCausality && toHasCausality) {
      let next = connectPorts(
        targetGraph,
        edge.fromNodeId,
        'then',
        newNodeId,
        'gate',
        values,
        catalog,
      )
      next = connectPorts(
        next,
        newNodeId,
        'then',
        edge.toNodeId,
        'gate',
        values,
        catalog,
      )
      return next
    }
    if (
      fromNode.kind === 'value_source' &&
      !fromHasCausality &&
      toHasCausality
    ) {
      const toGates = targetGraph.edges.filter(
        (e) =>
          isControlFlowEdge(targetGraph, e) &&
          e.toNodeId === edge.toNodeId &&
          e.toPortId === 'gate',
      )
      if (toGates.length > 0) {
        const removeIds = new Set(toGates.map((e) => e.id))
        const nextEdges = targetGraph.edges.filter((e) => !removeIds.has(e.id))
        for (const ge of toGates) {
          nextEdges.push({
            id: makeEdgeId(
              'bool',
              ge.fromNodeId,
              ge.fromPortId,
              newNodeId,
              'gate',
              nextEdges,
            ),
            kind: 'bool',
            fromNodeId: ge.fromNodeId,
            fromPortId: ge.fromPortId,
            toNodeId: newNodeId,
            toPortId: 'gate',
          })
        }
        nextEdges.push({
          id: makeEdgeId(
            'bool',
            newNodeId,
            'then',
            edge.toNodeId,
            'gate',
            nextEdges,
          ),
          kind: 'bool',
          fromNodeId: newNodeId,
          fromPortId: 'then',
          toNodeId: edge.toNodeId,
          toPortId: 'gate',
        })
        return { ...targetGraph, edges: nextEdges }
      }
    }
    return targetGraph
  }

  if (step.kind === 'map_list' || step.kind === 'filter_list') {
    const added = addNode(dataSpace.graph, step.kind, {
      pos: dataSpace.pos,
      parentLoopId: spliceParentLoopId,
      values,
      catalog,
    })
    if (!added) return null
    const nextEdges = added.graph.edges.filter((e) => e.id !== edgeId)
    nextEdges.push({
      id: makeEdgeId(
        'data',
        edge.fromNodeId,
        edge.fromPortId,
        added.nodeId,
        'list',
        nextEdges,
      ),
      kind: 'data',
      fromNodeId: edge.fromNodeId,
      fromPortId: edge.fromPortId,
      toNodeId: added.nodeId,
      toPortId: 'list',
    })
    nextEdges.push({
      id: makeEdgeId(
        'data',
        added.nodeId,
        'out',
        edge.toNodeId,
        edge.toPortId,
        nextEdges,
      ),
      kind: 'data',
      fromNodeId: added.nodeId,
      fromPortId: 'out',
      toNodeId: edge.toNodeId,
      toPortId: edge.toPortId,
    })
    const wired = refreshTransformTypes(
      spliceRootCausalityOnData(
        { ...added.graph, edges: nextEdges },
        added.nodeId,
      ),
      values,
      catalog,
    )
    return { graph: wired, nodeId: added.nodeId }
  }

  if (step.kind === 'compose') {
    const added = addNode(dataSpace.graph, 'compose', {
      pos: dataSpace.pos,
      parentLoopId: spliceParentLoopId,
      transformConfig: {
        kind: 'object_transform',
        source: null,
        itemName: 'entry',
        mode: step.preset?.objectTransformMode ?? 'object',
        fields: [],
      },
      values,
      catalog,
    })
    if (!added) return null
    const withoutOld: FlowGraph = {
      ...added.graph,
      edges: added.graph.edges.filter((e) => e.id !== edgeId),
    }
    const wiredIn = connectPorts(
      withoutOld,
      edge.fromNodeId,
      edge.fromPortId,
      added.nodeId,
      'field:__add__',
      values,
      catalog,
    )
    const wiredBoth = connectPorts(
      wiredIn,
      added.nodeId,
      'out',
      edge.toNodeId,
      edge.toPortId,
      values,
      catalog,
    )
    return {
      graph: spliceRootCausalityOnData(wiredBoth, added.nodeId),
      nodeId: added.nodeId,
    }
  }

  const built = buildSplicedTransformConfig(step)
  if (!built) return null
  const added = addNode(
    dataSpace.graph,
    step.kind as
      | 'filter_rows'
      | 'column_aggregate'
      | 'list_item'
      | 'object_transform'
      | 'conditional'
      | 'math'
      | 'date_calc'
      | 'string_op'
      | 'plugin_query',
    {
      pos: dataSpace.pos,
      parentLoopId: spliceParentLoopId,
      transformConfig: built.config,
      values,
      catalog,
    },
  )
  if (!added) return null

  const nextEdges = added.graph.edges.filter((e) => e.id !== edgeId)
  nextEdges.push({
    id: makeEdgeId(
      'data',
      edge.fromNodeId,
      edge.fromPortId,
      added.nodeId,
      built.primaryInPortId,
      nextEdges,
    ),
    kind: 'data',
    fromNodeId: edge.fromNodeId,
    fromPortId: edge.fromPortId,
    toNodeId: added.nodeId,
    toPortId: built.primaryInPortId,
  })
  nextEdges.push({
    id: makeEdgeId(
      'data',
      added.nodeId,
      'out',
      edge.toNodeId,
      edge.toPortId,
      nextEdges,
    ),
    kind: 'data',
    fromNodeId: added.nodeId,
    fromPortId: 'out',
    toNodeId: edge.toNodeId,
    toPortId: edge.toPortId,
  })

  const wired = refreshTransformTypes(
    spliceRootCausalityOnData(
      { ...added.graph, edges: nextEdges },
      added.nodeId,
    ),
    values,
    catalog,
  )
  return { graph: wired, nodeId: added.nodeId }
}

/**
 * Splices 1 atomic `ConditionNode` between a `data` output port and a `bool`
 * input port (`LogicGate.in:*` or `Action.gate`), validating operator type
 * safety and shared-trigger scope without touching any other node or edge!
 */
export function insertBridgeConditionBetween(
  graph: FlowGraph,
  fromNodeId: string,
  fromPortId: string,
  toNodeId: string,
  toPortId: string,
  operator: ConditionOperator,
  opts?: {
    right?: SlotValue
    values?: ExpressionValues
    catalog?: PluginCatalog | null
  },
): { graph: FlowGraph; nodeId: string } | null {
  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode) return null
  if (graph.mode === 'formula' && !fromNode.parentLoopId) return null
  if ((fromNode.parentLoopId ?? '') !== (toNode.parentLoopId ?? '')) return null
  if (canReachNode(graph.edges, toNodeId, fromNodeId)) return null

  const fromPort = computeNodePorts(
    fromNode,
    graph,
    opts?.values,
    opts?.catalog,
  ).find((p) => p.side === 'out' && p.id === fromPortId && p.kind === 'data')
  if (!fromPort) return null

  // Validate operator against source type when schema is known
  const srcType = opts?.values
    ? resolvePortOutputType(
        fromNode,
        fromPortId,
        graph,
        opts.values,
        opts.catalog,
      )
    : null
  if (
    srcType &&
    srcType.type !== 'any' &&
    !operatorsForType(srcType).some((spec) => spec.id === operator)
  ) {
    return null
  }

  // FR-AUTO-236: refuse bridging trigger-specific data onto a branch without a single watched value scope
  const triggerSpecRefs = upstreamTriggerSpecificRefs(graph, fromNodeId)
  if (
    triggerSpecRefs.length > 0 &&
    upstreamTriggerIds(graph, toNodeId).length > 0 &&
    !triggerScopeOf(graph, toNodeId, opts?.values)
  ) {
    return null
  }

  const spec = operatorSpec(operator, srcType ?? { type: 'any' })
  const row: ConditionRow = {
    kind: 'compare',
    id: 'row-0',
    left: { kind: 'empty' },
    operator,
    right: spec.takesRight
      ? (opts?.right ?? { kind: 'empty' })
      : { kind: 'empty' },
  }

  const added = addNode(graph, 'condition', {
    pos: midpointBetween(fromNode, toNode),
    parentLoopId: fromNode.parentLoopId,
    row,
    values: opts?.values,
    catalog: opts?.catalog,
  })
  if (!added) return null

  const wiredData = connectPorts(
    added.graph,
    fromNodeId,
    fromPortId,
    added.nodeId,
    'left',
    opts?.values,
    opts?.catalog,
  )
  const boolCheck = canConnectPorts(
    wiredData,
    added.nodeId,
    'out',
    toNodeId,
    toPortId,
    opts?.values,
    opts?.catalog,
  )
  if (!boolCheck.ok) return null

  let wiredBoth = connectPorts(
    wiredData,
    added.nodeId,
    'out',
    toNodeId,
    toPortId,
    opts?.values,
    opts?.catalog,
  )

  // FR-AUTO-267: preserve strict root-canvas `When` causality on the bridged Condition.
  if (!fromNode.parentLoopId) {
    if (
      hasActiveCausalityOut(wiredBoth, fromNode, opts?.values) &&
      canConnectPorts(
        wiredBoth,
        fromNodeId,
        'then',
        added.nodeId,
        'gate',
        opts?.values,
        opts?.catalog,
      ).ok
    ) {
      wiredBoth = connectPorts(
        wiredBoth,
        fromNodeId,
        'then',
        added.nodeId,
        'gate',
        opts?.values,
        opts?.catalog,
      )
    } else if (toPortId === 'gate') {
      const existingGates = graph.edges.filter(
        (e) =>
          isControlFlowEdge(graph, e) &&
          e.toNodeId === toNodeId &&
          e.toPortId === 'gate' &&
          nodeHasUpstreamFlowRoot(graph, e.fromNodeId),
      )
      if (existingGates.length > 0) {
        let next = wiredBoth
        const replacedIds = new Set<string>()
        for (const ge of existingGates) {
          if (
            canConnectPorts(
              next,
              ge.fromNodeId,
              ge.fromPortId,
              added.nodeId,
              'gate',
              opts?.values,
              opts?.catalog,
            ).ok
          ) {
            next = connectPorts(
              next,
              ge.fromNodeId,
              ge.fromPortId,
              added.nodeId,
              'gate',
              opts?.values,
              opts?.catalog,
            )
            replacedIds.add(ge.id)
          }
        }
        if (replacedIds.size > 0) {
          wiredBoth = {
            ...next,
            edges: next.edges.filter((e) => !replacedIds.has(e.id)),
          }
        }
      }
    } else if (toPortId === 'when') {
      const existingGates = graph.edges.filter(
        (e) =>
          isControlFlowEdge(graph, e) &&
          e.toNodeId === toNodeId &&
          e.toPortId === 'gate' &&
          nodeHasUpstreamFlowRoot(graph, e.fromNodeId),
      )
      for (const ge of existingGates) {
        if (
          canConnectPorts(
            wiredBoth,
            ge.fromNodeId,
            ge.fromPortId,
            added.nodeId,
            'gate',
            opts?.values,
            opts?.catalog,
          ).ok
        ) {
          wiredBoth = connectPorts(
            wiredBoth,
            ge.fromNodeId,
            ge.fromPortId,
            added.nodeId,
            'gate',
            opts?.values,
            opts?.catalog,
          )
        }
      }
    } else if (toNode.kind === 'logic_gate') {
      const siblingCondIds = graph.edges
        .filter((e) => isControlFlowEdge(graph, e) && e.toNodeId === toNodeId)
        .map((e) => e.fromNodeId)
        .filter((id) => graph.nodes[id]?.kind === 'condition')
      const seenPreds = new Set<string>()
      for (const sibId of siblingCondIds) {
        for (const ge of graph.edges) {
          if (
            !isControlFlowEdge(graph, ge) ||
            ge.toNodeId !== sibId ||
            ge.toPortId !== 'gate'
          ) {
            continue
          }
          const key = `${ge.fromNodeId}:${ge.fromPortId}`
          if (seenPreds.has(key)) continue
          seenPreds.add(key)
          if (
            canConnectPorts(
              wiredBoth,
              ge.fromNodeId,
              ge.fromPortId,
              added.nodeId,
              'gate',
              opts?.values,
              opts?.catalog,
            ).ok
          ) {
            wiredBoth = connectPorts(
              wiredBoth,
              ge.fromNodeId,
              ge.fromPortId,
              added.nodeId,
              'gate',
              opts?.values,
              opts?.catalog,
            )
          }
        }
      }
    }
  }

  return { graph: wiredBoth, nodeId: added.nodeId }
}
