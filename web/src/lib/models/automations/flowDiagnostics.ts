import type { ExpressionValues } from './expressionValues'
import {
  type AutomationProblem,
  type ConditionExpr,
  type DslType,
  isValidRhaiBindingName,
  isValidRhaiIdentifier,
  MAX_CONDITION_EXPR_NODES,
  type PluginCatalog,
  scheduleProblem,
} from './automations'
import {
  canReachControlFlow,
  compareNodeIds,
  type CompiledFunctionNodeMap,
  type CompiledRuleNodeMap,
  type ConditionGroup,
  type ConditionRow,
  dateOpSpec,
  deserializeFlowGraph,
  EMPTY_FLOW_EDGES,
  edgeSourceValueRef,
  effectiveActionTarget,
  effectiveObjectSourceSlot,
  effectivePortSlot,
  effectiveReferenceWriteSlot,
  effectiveTransformSource,
  effectiveValueSourceSlot,
  fieldTypeOnListOrRecord,
  findLoopEndNode,
  findLoopStartNode,
  findMapInputNode,
  findMapInputNodes,
  findVariableByAttrs,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  type FlowProblem,
  flowTypeLabel,
  getFlowEdgeIndex,
  incomingBoolEdges,
  incomingDataEdge,
  incomingDataEdges,
  isCausalOperationNode,
  isControlFlowEdge,
  isDeviceSideTriggerEvent,
  isItemTarget,
  isLoopContainerNode,
  isLoopReadOnly,
  isPositionalAggregateOp,
  isReferenceWriteGate,
  isTriggerSpecificRef,
  isTypeCompatible,
  isXmlEmpty,
  logicGateInputIds,
  mapAncestorIds,
  mapListDefaultLabel,
  mathOpSpec,
  MAX_EVENTS,
  MAX_RULES,
  nodeHasUpstreamFlowRoot,
  operatorSpec,
  pluginDisplayName,
  referenceWriteActionKind,
  resolveBranchTriggerPayload,
  resolvePluginTriggerPayload,
  resolvePortExpectedType,
  resolvePortOutputType,
  resolveSlotValueType,
  resolveValueRefType,
  type RuleTarget,
  sameValueAttrs,
  type SlotValue,
  targetDisplayName,
  transformDefaultLabel,
  triggerScopeOf,
  upstreamTriggerIds,
  type ValueRef,
  valueRefLabel,
  valueRefToRuleTarget,
  valueSourceDisplayLabel,
} from './flowCatalog'
import type { RuleActionDraft, RulesDraft } from './rulesDraft'
import { compileFlowWithMap } from './flowCompile'
import {
  countExpandedConditionNodes,
  STRICT_FLOAT_RE,
  STRICT_INT_RE,
} from './flowCompileCodec'
import { computeNodePorts } from './flowLayout'
import {
  collectDirectConsumedRefs,
  invalidTriggerInputReason,
  upstreamTriggerSpecificRefs,
} from './flowGraphMutations'

const EMPTY_EXPR_VALUES: ExpressionValues = {
  variables: [],
  values: [],
  columns: [],
}

function isNonInterpolatableType(ty: DslType): boolean {
  return (
    ty.type === 'list' ||
    ty.type === 'dict' ||
    ty.type === 'record' ||
    ty.type === 'coordinates'
  )
}

function validateRefIdentifiers(
  ref: ValueRef,
  nodeId: string,
  part: FlowProblem['part'],
  out: FlowProblem[],
): void {
  const push = (message: string): void => {
    out.push(
      part === 'definition'
        ? { part, nodeId, live: true, incomplete: false, message }
        : { part, index: 0, nodeId, live: true, incomplete: false, message },
    )
  }
  if (ref.kind === 'call_result') {
    if (!isValidRhaiBindingName(ref.alias.trim())) {
      push(`Invalid result alias "${ref.alias}"`)
    }
    if (ref.field && !isValidRhaiIdentifier(ref.field.trim())) {
      push(`Invalid field name "${ref.field}"`)
    }
    return
  }
  if (ref.kind === 'page_value') {
    if (ref.path) {
      for (const seg of ref.path) {
        if (!isValidRhaiIdentifier(seg.trim())) {
          push(`Invalid path field "${seg}"`)
        }
      }
    }
    if (ref.field && !isValidRhaiIdentifier(ref.field.trim())) {
      push(`Invalid field name "${ref.field}"`)
    }
    return
  }
  if (
    (ref.kind === 'item_field' ||
      ref.kind === 'map_input' ||
      ref.kind === 'trigger_payload' ||
      ref.kind === 'transform_output') &&
    ref.field &&
    !isValidRhaiIdentifier(ref.field.trim())
  ) {
    push(`Invalid field name "${ref.field}"`)
  }
}

function literalSlotProblem(slot: SlotValue): string | null {
  if (slot.kind !== 'literal') return null
  if (slot.valueType === 'url') {
    const raw = String(slot.value).trim()
    if (raw !== '' && !isHttpUrl(raw)) {
      return 'URL value must start with http:// or https://'
    }
    return null
  }
  if (slot.valueType === 'integer') {
    if (typeof slot.value === 'number') {
      if (!Number.isFinite(slot.value) || !Number.isInteger(slot.value)) {
        return `Integer value "${slot.value}" must be a whole number`
      }
      if (!Number.isSafeInteger(slot.value)) {
        return `Integer value "${slot.value}" exceeds safe integer range`
      }
      return null
    }
    const raw = String(slot.value).trim()
    if (raw === '') return null
    if (!STRICT_INT_RE.test(raw)) {
      return `Integer value "${raw}" must be a whole number`
    }
    if (!Number.isSafeInteger(Number(raw))) {
      return `Integer value "${raw}" exceeds safe integer range`
    }
    return null
  }
  if (slot.valueType === 'float') {
    if (typeof slot.value === 'number') {
      if (!Number.isFinite(slot.value)) {
        return `Number value "${slot.value}" must be finite`
      }
      return null
    }
    const raw = String(slot.value).trim()
    if (raw === '') return null
    if (!STRICT_FLOAT_RE.test(raw) || !Number.isFinite(Number(raw))) {
      return `Number value "${raw}" is not a valid finite number`
    }
    return null
  }
  return null
}

function validateSlotIdentifiersAndTemplates(
  slot: SlotValue | undefined,
  graph: FlowGraph,
  nodeId: string,
  part: FlowProblem['part'],
  out: FlowProblem[],
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  checkTopLiteral = false,
): void {
  if (!slot) return
  const effectiveValues = values ?? EMPTY_EXPR_VALUES
  const push = (message: string, portId?: string): void => {
    out.push(
      part === 'definition'
        ? {
            part,
            nodeId,
            ...(portId ? { portId } : {}),
            live: true,
            incomplete: false,
            message,
          }
        : {
            part,
            index: 0,
            nodeId,
            ...(portId ? { portId } : {}),
            live: true,
            incomplete: false,
            message,
          },
    )
  }
  switch (slot.kind) {
    case 'literal':
      if (checkTopLiteral) {
        const err = literalSlotProblem(slot)
        if (err) push(err)
      }
      break
    case 'ref':
      validateRefIdentifiers(slot.ref, nodeId, part, out)
      break
    case 'template':
      for (const seg of slot.segments) {
        if (seg.kind === 'ref') {
          validateRefIdentifiers(seg.ref, nodeId, part, out)
          const ty = resolveValueRefType(
            seg.ref,
            graph,
            effectiveValues,
            catalog,
          )
          if (isNonInterpolatableType(ty)) {
            push(
              `Text template cannot interpolate ${flowTypeLabel(ty)} (only text, number, boolean, date, duration, or user)`,
            )
          }
        } else if (seg.kind === 'input') {
          const bound = slot.resolvedInputs?.[seg.inputId]
          if (bound) {
            validateSlotIdentifiersAndTemplates(
              bound,
              graph,
              nodeId,
              part,
              out,
              values,
              catalog,
            )
            const ty = resolveSlotValueType(
              bound,
              graph,
              effectiveValues,
              catalog,
            )
            if (isNonInterpolatableType(ty)) {
              push(
                `Text template cannot interpolate ${flowTypeLabel(ty)} (only text, number, boolean, date, duration, or user)`,
                `input:${seg.inputId}`,
              )
            }
          }
        }
      }
      break
    case 'record':
      for (const [k, v] of Object.entries(slot.fields)) {
        if (!isValidRhaiIdentifier(k)) {
          push(`Object value: "${k}" is not a valid field name`)
        }
        validateSlotIdentifiersAndTemplates(
          v,
          graph,
          nodeId,
          part,
          out,
          values,
          catalog,
          !incomingDataEdge(graph, nodeId, `field:${k}`),
        )
      }
      break
    case 'list':
      for (const item of slot.items) {
        validateSlotIdentifiersAndTemplates(
          item,
          graph,
          nodeId,
          part,
          out,
          values,
          catalog,
          true,
        )
      }
      break
    case 'conditional':
      for (const row of slot.condition.rows) {
        if (row.kind !== 'compare') continue
        validateSlotIdentifiersAndTemplates(
          row.left,
          graph,
          nodeId,
          part,
          out,
          values,
          catalog,
        )
        validateSlotIdentifiersAndTemplates(
          row.right,
          graph,
          nodeId,
          part,
          out,
          values,
          catalog,
        )
      }
      validateSlotIdentifiersAndTemplates(
        slot.whenTrue,
        graph,
        nodeId,
        part,
        out,
        values,
        catalog,
      )
      validateSlotIdentifiersAndTemplates(
        slot.whenFalse,
        graph,
        nodeId,
        part,
        out,
        values,
        catalog,
      )
      break
    default:
      break
  }
}

type IteratedRoot =
  | { kind: 'page_value'; attrs: Readonly<Record<string, string>>; label: string }
  | { kind: 'transform_output'; nodeId: string; label: string }

function resolveIteratedListRoot(
  slot: SlotValue,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: Set<string> = new Set(),
): IteratedRoot | null {
  if (slot.kind !== 'ref') return null
  const ref = slot.ref
  if (ref.kind === 'page_value') {
    return {
      kind: 'page_value',
      attrs: ref.attrs,
      label: valueRefLabel(ref, values),
    }
  }
  if (ref.kind === 'map_input') {
    const key = `mi:${ref.mapNodeId}:${ref.inputId}`
    if (visited.has(key)) return null
    visited.add(key)
    const passSlot = effectivePortSlot(
      graph,
      ref.mapNodeId,
      `pass:${ref.inputId}`,
      { kind: 'empty' },
    )
    return resolveIteratedListRoot(passSlot, graph, values, catalog, visited)
  }
  if (ref.kind === 'transform_output') {
    if (visited.has(ref.nodeId)) return null
    visited.add(ref.nodeId)
    const tx = graph.nodes[ref.nodeId]
    if (!tx) return null
    if (!tx.parentLoopId && nodeHasUpstreamFlowRoot(graph, tx.id)) {
      const label =
        tx.kind === 'transform'
          ? tx.label?.trim() ||
            transformDefaultLabel(tx, values, graph, undefined, catalog)
          : isLoopContainerNode(tx)
            ? tx.label?.trim() || mapListDefaultLabel(tx, values, graph)
            : tx.id
      return { kind: 'transform_output', nodeId: tx.id, label }
    }
    if (tx.kind === 'transform') {
      if (
        tx.config.kind === 'filter_rows' ||
        tx.config.kind === 'column_aggregate' ||
        tx.config.kind === 'list_item'
      ) {
        const src = effectiveTransformSource(graph, tx)
        return src
          ? resolveIteratedListRoot(
              { kind: 'ref', ref: src },
              graph,
              values,
              catalog,
              visited,
            )
          : null
      }
      if (
        tx.config.kind === 'object_transform' &&
        (tx.config.mode === 'extract' || tx.config.mode === 'merge')
      ) {
        return resolveIteratedListRoot(
          effectiveObjectSourceSlot(graph, tx),
          graph,
          values,
          catalog,
          visited,
        )
      }
    } else if (isLoopContainerNode(tx)) {
      return resolveIteratedListRoot(
        effectivePortSlot(graph, tx.id, 'list', tx.list),
        graph,
        values,
        catalog,
        visited,
      )
    }
  }
  return null
}

function refReadsIteratedRoot(
  ref: ValueRef,
  iterRoot: IteratedRoot,
  graph: FlowGraph,
  enclosingLoopId: string,
  visited: Set<string> = new Set(),
): boolean {
  if (ref.kind === 'page_value') {
    return (
      iterRoot.kind === 'page_value' &&
      sameValueAttrs(ref.attrs, iterRoot.attrs)
    )
  }
  if (ref.kind === 'map_input') {
    const key = `mi:${ref.mapNodeId}:${ref.inputId}`
    if (visited.has(key)) return false
    visited.add(key)
    const passSlot = effectivePortSlot(
      graph,
      ref.mapNodeId,
      `pass:${ref.inputId}`,
      { kind: 'empty' },
    )
    if (passSlot.kind === 'ref') {
      return refReadsIteratedRoot(
        passSlot.ref,
        iterRoot,
        graph,
        enclosingLoopId,
        visited,
      )
    }
    return false
  }
  if (ref.kind === 'transform_output') {
    if (
      iterRoot.kind === 'transform_output' &&
      ref.nodeId === iterRoot.nodeId
    ) {
      return true
    }
    if (visited.has(ref.nodeId)) return false
    visited.add(ref.nodeId)
    const tx = graph.nodes[ref.nodeId]
    if (!tx) return false
    if (mapAncestorIds(graph, tx.id).includes(enclosingLoopId)) {
      return false
    }
    if (!tx.parentLoopId && nodeHasUpstreamFlowRoot(graph, tx.id)) {
      return false
    }
    for (const sub of collectDirectConsumedRefs(graph, tx)) {
      if (
        refReadsIteratedRoot(sub, iterRoot, graph, enclosingLoopId, visited)
      ) {
        return true
      }
    }
  }
  return false
}

function isHttpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  return trimmed.startsWith('https://') || trimmed.startsWith('http://')
}

function isSlotComplete(
  slot: SlotValue,
  graph: FlowGraph,
  visited: Set<string> = new Set(),
): boolean {
  switch (slot.kind) {
    case 'empty':
      return false
    case 'clear':
      return true
    case 'literal':
      switch (slot.valueType) {
        case 'boolean':
        case 'string':
          return true
        case 'url':
          return isHttpUrl(String(slot.value))
        case 'integer':
        case 'float':
          return typeof slot.value === 'number'
            ? Number.isFinite(slot.value)
            : String(slot.value).trim() !== ''
        case 'date':
        case 'user':
        case 'group':
          return String(slot.value).trim() !== ''
      }
      return false
    case 'ref':
      if (slot.ref.kind === 'transform_output') {
        if (visited.has(slot.ref.nodeId)) return false
        return Boolean(graph.nodes[slot.ref.nodeId])
      }
      return true
    case 'template':
      return slot.segments.every((seg) => {
        if (seg.kind !== 'input') return true
        const bound = slot.resolvedInputs?.[seg.inputId]
        return Boolean(bound && isSlotComplete(bound, graph, visited))
      })
    case 'record': {
      const vals = Object.values(slot.fields)
      const nonEmpty = vals.filter((v) => v.kind !== 'empty')
      if (nonEmpty.length === 0) return false
      return nonEmpty.every((v) => isSlotComplete(v, graph, visited))
    }
    case 'list':
      return (
        slot.items.length > 0 &&
        slot.items.every((v) => isSlotComplete(v, graph, visited))
      )
    case 'expr':
      return !isXmlEmpty(slot.xml)
    case 'conditional':
      return (
        conditionGroupMessages(slot.condition, graph, 'Condition', visited)
          .length === 0 &&
        isSlotComplete(slot.whenTrue, graph, visited) &&
        isSlotComplete(slot.whenFalse, graph, visited)
      )
  }
}

function conditionRowMessages(
  row: ConditionRow,
  graph: FlowGraph,
  label: string,
  visited: Set<string> = new Set(),
  nodeId?: string,
): string[] {
  if (row.kind === 'expr') {
    return isXmlEmpty(row.xml) ? [`${label}: write an expression`] : []
  }
  const leftSlot = nodeId
    ? effectivePortSlot(graph, nodeId, 'left', row.left)
    : row.left
  const rightSlot = nodeId
    ? effectivePortSlot(graph, nodeId, 'right', row.right)
    : row.right
  const leftOk = isSlotComplete(leftSlot, graph, visited)
  if (row.operator === 'list_any' || row.operator === 'list_all') {
    const issues: string[] = []
    if (!leftOk) issues.push(`${label}: connect or pick a list value`)
    if (!row.itemPredicate || row.itemPredicate.rows.length === 0) {
      issues.push(`${label}: add an item condition`)
    } else {
      issues.push(
        ...conditionGroupMessages(
          row.itemPredicate,
          graph,
          `${label} item`,
          visited,
        ),
      )
    }
    return issues
  }
  const takesRight = operatorSpec(row.operator).takesRight
  const rightOk = !takesRight || isSlotComplete(rightSlot, graph, visited)
  if (!leftOk && !rightOk) {
    return [`${label}: connect an input value and a comparison value`]
  }
  if (!leftOk) return [`${label}: connect an input value`]
  if (!rightOk) return [`${label}: connect a comparison value`]
  return []
}

function conditionGroupMessages(
  group: ConditionGroup,
  graph: FlowGraph,
  prefix: string,
  visited: Set<string> = new Set(),
): string[] {
  if (group.rows.length === 0) {
    return [`${prefix}: add at least one condition row or remove this step`]
  }
  const issues: string[] = []
  for (let i = 0; i < group.rows.length; i += 1) {
    const row = group.rows[i]
    const label = `${prefix} ${i + 1}`
    issues.push(...conditionRowMessages(row, graph, label, visited))
  }
  return issues
}

function collectConditionalSlotProblems(
  slot: SlotValue,
  graph: FlowGraph,
  nodeId: string,
  out: FlowProblem[],
): void {
  if (slot.kind === 'list') {
    for (const item of slot.items) {
      collectConditionalSlotProblems(item, graph, nodeId, out)
    }
    return
  }
  if (slot.kind !== 'conditional') return
  const issues = conditionGroupMessages(
    slot.condition,
    graph,
    'If / Else condition',
  )
  if (
    issues.length > 0 ||
    !isSlotComplete(slot.whenTrue, graph) ||
    !isSlotComplete(slot.whenFalse, graph)
  ) {
    out.push({
      part: 'action',
      index: 0,
      nodeId,
      incomplete: true,
      message:
        issues[0] ??
        'If / Else value: complete the condition and both branches',
    })
  }
}

function cycleNodeIds(graph: FlowGraph): Set<string> {
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  const state = new Map<string, 0 | 1 | 2>()
  const inCycle = new Set<string>()
  const stack: string[] = []

  const dfs = (id: string): void => {
    state.set(id, 1)
    stack.push(id)
    const outgoing = edgeIndex.outByNode.get(id)
    if (outgoing) {
      for (const edge of outgoing) {
        const nxt = edge.toNodeId
        if (!graph.nodes[nxt]) continue
        const st = state.get(nxt) ?? 0
        if (st === 1) {
          const idx = stack.indexOf(nxt)
          for (let i = idx; i < stack.length; i += 1) {
            inCycle.add(stack[i])
          }
        } else if (st === 0) {
          dfs(nxt)
        }
      }
    }
    stack.pop()
    state.set(id, 2)
  }

  for (const id of Object.keys(graph.nodes)) {
    if ((state.get(id) ?? 0) === 0) dfs(id)
  }
  return inCycle
}

function activeNodeSet(
  graph: FlowGraph,
  ruleNodeMap: readonly CompiledRuleNodeMap[],
): Set<string> {
  const active = new Set<string>()
  const queue: string[] = []
  const enqueue = (id: string): void => {
    if (!active.has(id) && graph.nodes[id]) {
      active.add(id)
      queue.push(id)
    }
  }

  for (const entry of ruleNodeMap) {
    for (const tid of entry.triggerIds) enqueue(tid)
    for (const aid of entry.actionIds) {
      enqueue(aid)
    }
    for (const eid of entry.extraActiveIds ?? []) {
      enqueue(eid)
    }
  }
  for (const node of Object.values(graph.nodes)) {
    if (
      node.kind === 'value_source' &&
      !node.parentLoopId &&
      referenceWriteActionKind(graph, node) !== null
    ) {
      enqueue(node.id)
    }
  }
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    const node = graph.nodes[cur]
    if (!node) continue
    if (isLoopContainerNode(node)) {
      const s = findLoopStartNode(graph, node.id)
      const e = findLoopEndNode(graph, node.id)
      if (s) enqueue(s.id)
      if (e) enqueue(e.id)
      for (const mi of findMapInputNodes(graph, node.id)) {
        enqueue(mi.id)
      }
    }
    const incoming = edgeIndex.inByNode.get(cur)
    if (incoming) {
      for (const edge of incoming) {
        enqueue(edge.fromNodeId)
      }
    }
    for (const ref of collectDirectConsumedRefs(graph, node)) {
      if (ref.kind === 'transform_output') enqueue(ref.nodeId)
    }
  }

  return active
}

function targetCollisionKey(target: RuleTarget | null): string | null {
  if (!target || isItemTarget(target)) return null
  const entries = Object.entries(target)
    .filter(([k, v]) => k !== 'of' && v !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return entries.length > 0
    ? entries.map(([k, v]) => `${k}=${v}`).join('&')
    : null
}

function causalProducerLabel(
  node: FlowNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): string {
  if (node.kind === 'transform') {
    return (
      node.label?.trim() ||
      transformDefaultLabel(node, values, graph, undefined, catalog)
    )
  }
  if (isLoopContainerNode(node)) {
    return node.label?.trim() || mapListDefaultLabel(node, values, graph)
  }
  if (node.kind === 'call') {
    if (node.as.trim()) return node.as.trim()
    if (node.pluginInstallationId.trim() && node.functionName.trim()) {
      return `${pluginDisplayName(node.pluginInstallationId, catalog)}.${node.functionName}`
    }
    return 'Plugin Call'
  }
  if (node.kind === 'notify') {
    return 'Send Notification'
  }
  if (node.kind === 'value_source') {
    return valueSourceDisplayLabel(node, values, graph)
  }
  return node.id
}

function directUpstreamCausalProducers(
  graph: FlowGraph,
  consumerId: string,
  values?: ExpressionValues,
): Array<{ producer: FlowNode; nodeIds: string[]; edgeIds: string[] }> {
  const byProducer = new Map<
    string,
    { producer: FlowNode; nodeIds: Set<string>; edgeIds: Set<string> }
  >()
  const record = (
    producer: FlowNode,
    pathNodes: readonly string[],
    pathEdges: readonly string[],
  ): void => {
    let entry = byProducer.get(producer.id)
    if (!entry) {
      entry = {
        producer,
        nodeIds: new Set<string>([producer.id]),
        edgeIds: new Set<string>(),
      }
      byProducer.set(producer.id, entry)
    }
    for (const nid of pathNodes) entry.nodeIds.add(nid)
    for (const eid of pathEdges) entry.edgeIds.add(eid)
  }

  const walk = (
    curId: string,
    pathNodes: readonly string[],
    pathEdges: readonly string[],
    visited: ReadonlySet<string>,
  ): void => {
    const curNode = graph.nodes[curId]
    if (!curNode || curNode.parentLoopId) return

    const visitSource = (srcId: string, edgeId?: string): void => {
      if (visited.has(srcId) || srcId === consumerId) return
      const src = graph.nodes[srcId]
      if (!src || src.parentLoopId) return
      const nextEdges = edgeId ? [...pathEdges, edgeId] : pathEdges
      if (src.kind === 'value_source') {
        if (isReferenceWriteGate(graph, src, values)) {
          record(src, pathNodes, nextEdges)
          return
        }
        const nextVisited = new Set(visited)
        nextVisited.add(srcId)
        walk(srcId, [...pathNodes, srcId], nextEdges, nextVisited)
        return
      }
      if (isCausalOperationNode(src) || src.kind === 'call') {
        record(src, pathNodes, nextEdges)
      }
    }

    const incomingData =
      getFlowEdgeIndex(graph.edges).inDataByNode.get(curId) ?? EMPTY_FLOW_EDGES
    for (const edge of incomingData) {
      visitSource(edge.fromNodeId, edge.id)
    }
    for (const ref of collectDirectConsumedRefs(graph, curNode)) {
      if (ref.kind === 'transform_output') {
        visitSource(ref.nodeId)
      }
    }
  }

  walk(consumerId, [], [], new Set([consumerId]))
  return [...byProducer.values()]
    .sort((a, b) => compareNodeIds(a.producer.id, b.producer.id))
    .map((entry) => ({
      producer: entry.producer,
      nodeIds: [...entry.nodeIds],
      edgeIds: [...entry.edgeIds],
    }))
}

interface CachedGraphProblemsEntry {
  mode: FlowGraph['mode']
  nodes: FlowGraph['nodes']
  nodeCount: number
  edges: FlowGraph['edges']
  edgeCount: number
  values: ExpressionValues | undefined
  catalog: PluginCatalog | null | undefined
  explicitNow: number | undefined
  computedAt: number
  problems: readonly FlowProblem[]
  byNode: Map<string, FlowProblem[]> | null
}

const graphProblemsCache = new WeakMap<FlowGraph, CachedGraphProblemsEntry[]>()

function getCachedGraphProblemsEntry(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  explicitNow?: number,
): CachedGraphProblemsEntry {
  const nodeCount = Object.keys(graph.nodes).length
  const edgeCount = graph.edges.length
  const nowMs = Date.now()
  let entries = graphProblemsCache.get(graph)
  if (entries) {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]
      if (
        entry.mode === graph.mode &&
        entry.nodes === graph.nodes &&
        entry.nodeCount === nodeCount &&
        entry.edges === graph.edges &&
        entry.edgeCount === edgeCount &&
        entry.values === values &&
        entry.catalog === catalog &&
        entry.explicitNow === explicitNow &&
        (explicitNow !== undefined ||
          Math.floor(nowMs / 60_000) === Math.floor(entry.computedAt / 60_000))
      ) {
        return entry
      }
    }
  }
  const computed = computeGraphProblems(
    graph,
    values,
    catalog,
    explicitNow ?? nowMs,
  )
  const entry: CachedGraphProblemsEntry = {
    mode: graph.mode,
    nodes: graph.nodes,
    nodeCount,
    edges: graph.edges,
    edgeCount,
    values,
    catalog,
    explicitNow,
    computedAt: nowMs,
    problems: computed,
    byNode: null,
  }
  if (!entries) {
    entries = [entry]
    graphProblemsCache.set(graph, entries)
  } else {
    if (entries.length >= 4) entries.shift()
    entries.push(entry)
  }
  return entry
}

function getCachedGraphProblemsByNode(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): Map<string, FlowProblem[]> {
  const entry = getCachedGraphProblemsEntry(graph, values, catalog)
  if (!entry.byNode) {
    const map = new Map<string, FlowProblem[]>()
    for (const gp of entry.problems) {
      if (!gp.nodeId) continue
      const list = map.get(gp.nodeId)
      if (list) list.push(gp)
      else map.set(gp.nodeId, [gp])
    }
    entry.byNode = map
  }
  return entry.byNode
}

export function graphProblems(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  now?: number,
): FlowProblem[] {
  return [...getCachedGraphProblemsEntry(graph, values, catalog, now).problems]
}

function computeGraphProblems(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  now: number = Date.now(),
): FlowProblem[] {
  const problems: FlowProblem[] = []
  const { draft, ruleNodeMap, compileProblems } = compileFlowWithMap(
    graph,
    values,
    catalog,
  )
  problems.push(...compileProblems)
  for (const cid of cycleNodeIds(graph)) {
    problems.push({
      part: 'definition',
      nodeId: cid,
      live: true,
      incomplete: false,
      message: 'This connection creates a cycle',
    })
  }
  if (draft.rules.length > MAX_RULES) {
    problems.push({
      part: 'definition',
      live: true,
      incomplete: false,
      message: `An automation accepts at most ${MAX_RULES} rules`,
    })
  }

  const hasAnyConnectedAction = ruleNodeMap.some((r) => r.actionIds.length > 0)
  const active = activeNodeSet(graph, ruleNodeMap)

  if (!hasAnyConnectedAction) {
    const firstRoot = Object.values(graph.nodes)
      .filter((n) => n.kind === 'trigger' || n.kind === 'formula_source')
      .sort((a, b) => compareNodeIds(a.id, b.id))[0]
    problems.push({
      part: 'definition',
      rule: 0,
      nodeId: firstRoot?.id,
      incomplete: true,
      message:
        graph.mode === 'formula'
          ? 'Connect at least one Set Value action'
          : 'Connect a trigger to at least one action',
    })
  }
  type RuleWrite = {
    ruleIndex: number
    actionIndex: number
    nodeId: string
    kind: 'set' | 'append'
    key: string
    target: RuleTarget
    originFn?: string
  }
  const writesByRule: RuleWrite[][] = []

  ruleNodeMap.forEach((entry, ruleIndex) => {
    let totalEvents = 0
    let hasValueTrigger = false
    for (const tid of entry.triggerIds) {
      const tn = graph.nodes[tid]
      if (tn?.kind !== 'trigger') continue
      totalEvents += tn.events.length
      if (tn.events.some((e) => isDeviceSideTriggerEvent(e))) {
        hasValueTrigger = true
      }
      if (totalEvents > MAX_EVENTS) {
        problems.push({
          part: 'header',
          rule: ruleIndex,
          nodeId: tid,
          live: true,
          incomplete: false,
          message: `A branch accepts at most ${MAX_EVENTS} trigger events`,
        })
      }
    }

    const seenCallNodes = new Set<string>()
    const callSites =
      entry.callSites ??
      entry.actionIds.flatMap((aid, actIdx) => {
        const an = graph.nodes[aid]
        if (an?.kind === 'call') return [{ nodeId: an.id, actionIndex: actIdx }]
        return []
      })
    for (const site of callSites) {
      if (!hasValueTrigger || seenCallNodes.has(site.nodeId)) continue
      seenCallNodes.add(site.nodeId)
      problems.push({
        part: 'action',
        index: site.actionIndex,
        rule: ruleIndex,
        nodeId: site.nodeId,
        live: true,
        incomplete: false,
        message: 'Plugin calls can only run on scheduled triggers',
      })
    }

    const ruleWrites: RuleWrite[] = []
    const writeSites =
      entry.writeSites ??
      entry.actionIds.map((aid, actIdx) => ({
        nodeId: aid,
        actionIndex: actIdx,
      }))
    for (const site of writeSites) {
      const an = graph.nodes[site.nodeId]
      if (!an) continue
      let writeKind: 'set' | 'append' | null = null
      let target: RuleTarget | null = null
      if (an.kind === 'set' || an.kind === 'append') {
        writeKind = an.kind
        target = effectiveActionTarget(graph, an, values)
      } else if (
        an.kind === 'value_source' &&
        isReferenceWriteGate(graph, an, values)
      ) {
        writeKind = referenceWriteActionKind(graph, an) ?? an.writeOp ?? 'set'
        target = valueRefToRuleTarget(an.ref, writeKind, values)
      }
      if (!writeKind) continue
      const key = targetCollisionKey(target)
      if (key && target) {
        const originFn =
          'originFn' in site && typeof site.originFn === 'string'
            ? site.originFn
            : undefined
        ruleWrites.push({
          ruleIndex,
          actionIndex: site.actionIndex,
          nodeId: an.id,
          kind: writeKind,
          key,
          target,
          ...(originFn ? { originFn } : {}),
        })
      }
    }
    writesByRule.push(ruleWrites)
  })
  const flaggedCollisionNodes = new Set<string>()
  for (let later = 1; later < writesByRule.length; later += 1) {
    for (let earlier = 0; earlier < later; earlier += 1) {
      for (const w of writesByRule[later]) {
        if (flaggedCollisionNodes.has(w.nodeId)) continue
        const clashes = writesByRule[earlier].some(
          (other) =>
            !(w.originFn && w.originFn === other.originFn) &&
            (w.kind === 'set' || other.kind === 'set') &&
            w.key === other.key,
        )
        if (clashes) {
          flaggedCollisionNodes.add(w.nodeId)
          problems.push({
            part: 'action',
            index: w.actionIndex,
            rule: w.ruleIndex,
            nodeId: w.nodeId,
            live: true,
            incomplete: false,
            message: `Writes ${targetDisplayName(w.target, values)}, which another branch writes too`,
          })
        }
      }
    }
  }
  const sortedActive = [...active].sort(compareNodeIds)
  for (const id of sortedActive) {
    const node = graph.nodes[id]
    if (!node) continue

    if (
      node.kind === 'loop_start' ||
      node.kind === 'loop_end' ||
      node.kind === 'map_input'
    ) {
      continue
    }

    if (isLoopContainerNode(node)) {
      const label = node.kind === 'filter_list' ? 'Filter List' : 'Map List'
      const trimmedItem = node.itemName.trim()
      if (trimmedItem !== '' && !isValidRhaiBindingName(trimmedItem)) {
        problems.push({
          part: 'definition',
          nodeId: node.id,
          live: true,
          incomplete: false,
          message: `${label}: item name "${trimmedItem}" is not a valid identifier`,
        })
      }
      const listSlot = effectivePortSlot(graph, node.id, 'list', node.list)
      if (!isSlotComplete(listSlot, graph)) {
        problems.push({
          part: 'definition',
          nodeId: node.id,
          portId: 'list',
          incomplete: true,
          message: `${label}: connect or pick a list`,
        })
      } else {
        validateSlotIdentifiersAndTemplates(
          listSlot,
          graph,
          node.id,
          'definition',
          problems,
          values,
          catalog,
        )
        const iterRoot = resolveIteratedListRoot(listSlot, graph, values, catalog)
        if (iterRoot) {
          for (const candidate of Object.values(graph.nodes)) {
            if (!active.has(candidate.id)) continue
            if (!mapAncestorIds(graph, candidate.id).includes(node.id)) {
              continue
            }
            if (
              candidate.kind === 'loop_start' ||
              candidate.kind === 'map_input'
            ) {
              continue
            }
            const refs = collectDirectConsumedRefs(graph, candidate)
            if (
              refs.some((r) => refReadsIteratedRoot(r, iterRoot, graph, node.id))
            ) {
              problems.push({
                part: 'definition',
                nodeId: candidate.id,
                live: true,
                incomplete: false,
                message: `${label} cannot read ${iterRoot.label}, which it goes through`,
              })
            }
          }
        }
      }
      const endNode = findLoopEndNode(graph, node.id)
      if (node.kind === 'filter_list') {
        const keepWired = endNode
          ? graph.edges.some(
              (e) =>
                e.kind === 'bool' &&
                e.toNodeId === endNode.id &&
                e.toPortId === 'keep',
            )
          : false
        const discardWired = endNode
          ? graph.edges.some(
              (e) =>
                e.kind === 'bool' &&
                e.toNodeId === endNode.id &&
                e.toPortId === 'discard',
            )
          : false
        if (keepWired && discardWired) {
          problems.push({
            part: 'definition',
            nodeId: endNode?.id ?? node.id,
            portIds: ['keep', 'discard'],
            live: true,
            incomplete: false,
            message: 'Filter List: connect either Keep or Discard (not both)',
          })
        } else if (!keepWired && !discardWired) {
          problems.push({
            part: 'definition',
            nodeId: node.id,
            portIds: ['keep', 'discard'],
            incomplete: true,
            message: 'Filter List: connect a condition to Keep or Discard',
          })
        }
      } else {
        const resultSlot = endNode
          ? effectivePortSlot(graph, endNode.id, 'result', endNode.result)
          : ({ kind: 'empty' } as const)
        if (!isSlotComplete(resultSlot, graph)) {
          problems.push({
            part: 'definition',
            nodeId: node.id,
            portId: 'result',
            incomplete: true,
            message: 'Map List: connect a value or transform to Mapped item',
          })
        } else {
          validateSlotIdentifiersAndTemplates(
            resultSlot,
            graph,
            endNode?.id ?? node.id,
            'definition',
            problems,
            values,
            catalog,
          )
        }
      }
      const passInputs = node.passInputs ?? []
      const seenPassKeys = new Set<string>()
      for (const inp of passInputs) {
        const trimmed = inp.key.trim()
        if (!isValidRhaiBindingName(trimmed)) {
          problems.push({
            part: 'definition',
            nodeId: node.id,
            portId: `pass:${inp.id}`,
            live: true,
            incomplete: false,
            message: `${label}: pass-through input names must start with a letter or underscore`,
          })
        } else if (seenPassKeys.has(trimmed)) {
          problems.push({
            part: 'definition',
            nodeId: node.id,
            portId: `pass:${inp.id}`,
            live: true,
            incomplete: false,
            message: `${label}: duplicate pass-through input name "${trimmed}"`,
          })
        } else {
          seenPassKeys.add(trimmed)
        }
        if (!incomingDataEdge(graph, node.id, `pass:${inp.id}`)) {
          const inputNode = findMapInputNode(graph, node.id, inp.id)
          const usedInside = inputNode
            ? graph.edges.some((e) => e.fromNodeId === inputNode.id)
            : false
          if (usedInside) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: `pass:${inp.id}`,
              incomplete: true,
              message: `${label}: connect a value to "${trimmed || inp.id}" or remove it`,
            })
          }
        }
      }
    } else if (node.kind === 'trigger') {
      const ruleIdx = Math.max(
        0,
        ruleNodeMap.findIndex((r) => r.triggerIds.includes(node.id)),
      )
      if (graph.mode === 'rules' && node.events.length === 0) {
        problems.push({
          part: 'header',
          rule: ruleIdx,
          nodeId: node.id,
          incomplete: true,
          message: 'Pick a trigger event or schedule',
        })
      } else if (graph.mode === 'rules') {
        for (const ev of node.events) {
          if (ev.kind === 'schedule') {
            const schedErr = scheduleProblem(ev.schedule, now)
            if (schedErr) {
              problems.push({
                part: 'header',
                rule: ruleIdx,
                nodeId: node.id,
                live: true,
                incomplete: false,
                message: `Schedule: ${schedErr}`,
              })
            }
          } else if (ev.kind === 'value_change') {
            if (!isValidRhaiIdentifier(ev.event.trim())) {
              problems.push({
                part: 'header',
                rule: ruleIdx,
                nodeId: node.id,
                live: true,
                incomplete: false,
                message: `Trigger event "${ev.event}" is not a valid identifier`,
              })
            }
            if (ev.field && !isValidRhaiIdentifier(ev.field.trim())) {
              problems.push({
                part: 'header',
                rule: ruleIdx,
                nodeId: node.id,
                live: true,
                incomplete: false,
                message: `Trigger field "${ev.field}" is not a valid identifier`,
              })
            }
            if (ev.keys) {
              for (const k of ev.keys) {
                if (!isValidRhaiIdentifier(k.trim())) {
                  problems.push({
                    part: 'header',
                    rule: ruleIdx,
                    nodeId: node.id,
                    live: true,
                    incomplete: false,
                    message: `Trigger key "${k}" is not a valid identifier`,
                  })
                }
              }
            }
          } else if (ev.kind === 'plugin_trigger') {
            if (!ev.pluginInstallationId.trim() || !ev.triggerName.trim()) {
              problems.push({
                part: 'header',
                rule: ruleIdx,
                nodeId: node.id,
                incomplete: true,
                message: 'Pick a plugin trigger',
              })
            } else if (!isValidRhaiIdentifier(ev.triggerName.trim())) {
              problems.push({
                part: 'header',
                rule: ruleIdx,
                nodeId: node.id,
                live: true,
                incomplete: false,
                message: `Plugin trigger name "${ev.triggerName.trim()}" is not a valid identifier`,
              })
            } else if (
              catalog &&
              !catalog.plugins.some(
                (p) => p.id === ev.pluginInstallationId.trim(),
              )
            ) {
              problems.push({
                part: 'header',
                rule: ruleIdx,
                nodeId: node.id,
                live: true,
                incomplete: false,
                message: 'This plugin is not installed or is turned off',
              })
            } else if (node.events.length === 1) {
              const info = resolvePluginTriggerPayload(node, catalog)
              const pluginLabel = pluginDisplayName(
                ev.pluginInstallationId,
                catalog,
              )
              const params = info?.trigger.params ?? []
              for (let i = 0; i < params.length; i += 1) {
                const param = params[i]
                const portId = `arg:${i}`
                const wiredEdges = incomingDataEdges(graph, node.id, portId)
                if (wiredEdges.length > 0) {
                  for (const wiredEdge of wiredEdges) {
                    const badReason = invalidTriggerInputReason(
                      graph,
                      wiredEdge.fromNodeId,
                    )
                    if (badReason) {
                      problems.push({
                        part: 'header',
                        rule: ruleIdx,
                        nodeId: node.id,
                        portId,
                        live: true,
                        incomplete: false,
                        message: badReason,
                      })
                      continue
                    }
                    const srcNode = graph.nodes[wiredEdge.fromNodeId]
                    if (srcNode && values) {
                      const srcType = resolvePortOutputType(
                        srcNode,
                        wiredEdge.fromPortId,
                        graph,
                        values,
                        catalog,
                      )
                      if (srcType && !isTypeCompatible(srcType, param.type)) {
                        problems.push({
                          part: 'header',
                          rule: ruleIdx,
                          nodeId: node.id,
                          portId,
                          live: true,
                          incomplete: false,
                          message: `Type mismatch: ${param.name} expects ${flowTypeLabel(param.type)}, got ${flowTypeLabel(srcType)}`,
                        })
                      }
                    }
                  }
                } else {
                  const slot = ev.args?.[i] ?? { kind: 'empty' as const }
                  if (
                    slot.kind === 'literal' &&
                    slot.valueType === 'url' &&
                    String(slot.value).trim() !== '' &&
                    !isHttpUrl(String(slot.value))
                  ) {
                    problems.push({
                      part: 'header',
                      rule: ruleIdx,
                      nodeId: node.id,
                      portId,
                      live: true,
                      incomplete: false,
                      message: `${pluginLabel}.${ev.triggerName}: "${param.name}" must start with http:// or https://`,
                    })
                  } else if (!isSlotComplete(slot, graph)) {
                    problems.push({
                      part: 'header',
                      rule: ruleIdx,
                      nodeId: node.id,
                      portId,
                      incomplete: true,
                      message: `${pluginLabel}.${ev.triggerName}: connect "${param.name}"`,
                    })
                  }
                }
              }
            }
          }
        }
      }
      continue
    }

    if (node.kind === 'value_source' && !node.value) {
      validateRefIdentifiers(node.ref, node.id, 'definition', problems)
      if (isReferenceWriteGate(graph, node, values)) {
        const writeKind = referenceWriteActionKind(graph, node)
        if (
          valueRefToRuleTarget(node.ref, writeKind ?? 'set', values) === null
        ) {
          problems.push({
            part: 'action',
            index: 0,
            nodeId: node.id,
            incomplete: true,
            message: 'Pick a page value to write',
          })
        } else if (graph.mode === 'formula' && writeKind === 'append') {
          problems.push({
            part: 'action',
            index: 0,
            nodeId: node.id,
            live: true,
            incomplete: false,
            message: 'Formulas can only set values, not add items to lists',
          })
        } else {
          const val = effectiveReferenceWriteSlot(graph, node)
          if (val.kind === 'empty') {
            problems.push({
              part: 'action',
              index: 0,
              nodeId: node.id,
              portId: writeKind === 'append' ? 'append' : 'set',
              incomplete: true,
              message: `Connect a value to Set ${valueSourceDisplayLabel(node, values, graph)}`,
            })
          } else {
            collectConditionalSlotProblems(val, graph, node.id, problems)
            validateSlotIdentifiersAndTemplates(
              val,
              graph,
              node.id,
              'action',
              problems,
              values,
              catalog,
            )
          }
        }
      }
    }

    if (node.kind === 'value_source' && node.value) {
      if (node.value.kind === 'template') {
        const inputs = node.value.inputs ?? []
        const seenKeys = new Set<string>()
        for (const inp of inputs) {
          const trimmed = inp.key.trim()
          if (!isValidRhaiIdentifier(trimmed)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: `input:${inp.id}`,
              live: true,
              incomplete: false,
              message:
                'Text template: input names must start with a letter or underscore',
            })
          } else if (seenKeys.has(trimmed)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: `input:${inp.id}`,
              live: true,
              incomplete: false,
              message: `Text template: duplicate input name "#${trimmed}"`,
            })
          } else {
            seenKeys.add(trimmed)
          }
        }
        const effectiveValues = values ?? EMPTY_EXPR_VALUES
        const flaggedInputs = new Set<string>()
        for (const seg of node.value.segments) {
          if (seg.kind === 'ref') {
            validateRefIdentifiers(seg.ref, node.id, 'definition', problems)
            const refType = resolveValueRefType(
              seg.ref,
              graph,
              effectiveValues,
              catalog,
            )
            if (isNonInterpolatableType(refType)) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                live: true,
                incomplete: false,
                message: `Text template cannot interpolate ${flowTypeLabel(refType)} (only text, number, boolean, date, duration, or user)`,
              })
            }
            continue
          }
          if (seg.kind !== 'input' || flaggedInputs.has(seg.inputId)) continue
          const inp = inputs.find((i) => i.id === seg.inputId)
          const wiredEdge = incomingDataEdge(
            graph,
            node.id,
            `input:${seg.inputId}`,
          )
          if (!inp || !wiredEdge) {
            flaggedInputs.add(seg.inputId)
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: `input:${seg.inputId}`,
              incomplete: true,
              message: `Text template: connect a value to "#${inp?.key.trim() || seg.inputId}" or remove it`,
            })
          } else {
            const boundSlot = effectivePortSlot(
              graph,
              node.id,
              `input:${seg.inputId}`,
              node.value.resolvedInputs?.[seg.inputId],
            )
            const boundType = resolveSlotValueType(
              boundSlot,
              graph,
              effectiveValues,
              catalog,
            )
            if (isNonInterpolatableType(boundType)) {
              flaggedInputs.add(seg.inputId)
              problems.push({
                part: 'definition',
                nodeId: node.id,
                portId: `input:${seg.inputId}`,
                live: true,
                incomplete: false,
                message: `Text template cannot interpolate ${flowTypeLabel(boundType)} (only text, number, boolean, date, duration, or user)`,
              })
            }
          }
        }
        continue
      }
      const effSlot = effectiveValueSourceSlot(graph, node)
      validateSlotIdentifiersAndTemplates(
        effSlot,
        graph,
        node.id,
        'definition',
        problems,
        values,
        catalog,
      )
      const literalErr = literalSlotProblem(effSlot)
      if (literalErr) {
        problems.push({
          part: 'definition',
          nodeId: node.id,
          live: true,
          incomplete: false,
          message: literalErr,
        })
      } else if (!isSlotComplete(effSlot, graph)) {
        problems.push({
          part: 'definition',
          nodeId: node.id,
          incomplete: true,
          message:
            effSlot.kind === 'record'
              ? 'Object value: fill or connect at least one field'
              : effSlot.kind === 'literal' && effSlot.valueType === 'url'
                ? 'Enter a URL (http:// or https://)'
                : 'Enter a value',
        })
      }
      continue
    }

    if (node.kind === 'condition') {
      const missingPorts: string[] = []
      if (node.row.kind === 'compare') {
        const leftSlot = effectivePortSlot(
          graph,
          node.id,
          'left',
          node.row.left,
        )
        if (!isSlotComplete(leftSlot, graph)) missingPorts.push('left')
        else {
          validateSlotIdentifiersAndTemplates(
            leftSlot,
            graph,
            node.id,
            'condition',
            problems,
            values,
            catalog,
          )
        }
        if (operatorSpec(node.row.operator).takesRight) {
          const rightSlot = effectivePortSlot(
            graph,
            node.id,
            'right',
            node.row.right,
          )
          if (!isSlotComplete(rightSlot, graph)) missingPorts.push('right')
          else {
            validateSlotIdentifiersAndTemplates(
              rightSlot,
              graph,
              node.id,
              'condition',
              problems,
              values,
              catalog,
            )
          }
        }
        if (
          node.row.operator === 'list_any' ||
          node.row.operator === 'list_all'
        ) {
          const itemTrimmed = (node.row.itemName ?? '').trim()
          if (itemTrimmed !== '' && !isValidRhaiBindingName(itemTrimmed)) {
            problems.push({
              part: 'condition',
              index: 0,
              nodeId: node.id,
              live: true,
              incomplete: false,
              message: `Condition: item name "${itemTrimmed}" is not a valid identifier`,
            })
          }
        }
      }
      for (const message of conditionRowMessages(
        node.row,
        graph,
        'Condition',
        new Set(),
        node.id,
      )) {
        problems.push({
          part: 'condition',
          index: 0,
          nodeId: node.id,
          ...(missingPorts.length === 1
            ? { portId: missingPorts[0] }
            : missingPorts.length > 1
              ? { portIds: missingPorts }
              : {}),
          incomplete: true,
          message,
        })
      }
    } else if (node.kind === 'logic_gate') {
      if (
        countExpandedConditionNodes(graph, node.id) > MAX_CONDITION_EXPR_NODES
      ) {
        problems.push({
          part: 'condition',
          index: 0,
          nodeId: node.id,
          live: true,
          incomplete: false,
          message: `Condition logic exceeds maximum complexity of ${MAX_CONDITION_EXPR_NODES} expanded checks`,
        })
      }
      const allBoolInputs = incomingBoolEdges(graph, node.id).filter((e) =>
        /^in:\d+$/.test(e.toPortId),
      )
      const conditionInputs = logicGateInputIds(graph, node.id)
      if (node.op === 'not') {
        if (conditionInputs.length !== 1 || allBoolInputs.length !== 1) {
          problems.push({
            part: 'condition',
            index: 0,
            nodeId: node.id,
            portId: 'in:0',
            incomplete: allBoolInputs.length === 0,
            live:
              allBoolInputs.length > 1 ||
              conditionInputs.length !== allBoolInputs.length,
            message: 'NOT gate requires exactly 1 connected condition input',
          })
        }
      } else if (allBoolInputs.length === 0) {
        const label = node.op === 'and' ? 'Match All (AND)' : 'Match Any (OR)'
        problems.push({
          part: 'condition',
          index: 0,
          nodeId: node.id,
          portIds: ['in:0', 'in:1'],
          incomplete: true,
          message: `${label} gate: connect at least one trigger or condition, or remove this gate`,
        })
      }
    } else if (node.kind === 'transform') {
      const cfg = node.config
      switch (cfg.kind) {
        case 'filter_rows': {
          const itemTrimmed = cfg.itemName.trim()
          if (itemTrimmed !== '' && !isValidRhaiBindingName(itemTrimmed)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              live: true,
              incomplete: false,
              message: `Filter Rows: item name "${itemTrimmed}" is not a valid identifier`,
            })
          }
          const src = effectiveTransformSource(graph, node)
          if (!src) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'source',
              incomplete: true,
              message:
                'Filter Rows: connect or pick a table, checklist, or list',
            })
          } else {
            validateRefIdentifiers(src, node.id, 'definition', problems)
          }
          for (const message of conditionGroupMessages(
            cfg.predicate,
            graph,
            'Filter Rows condition',
          )) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              incomplete: true,
              message,
            })
          }
          break
        }
        case 'column_aggregate': {
          const src = effectiveTransformSource(graph, node)
          if (cfg.field !== undefined && cfg.field !== '') {
            if (!isValidRhaiIdentifier(cfg.field.trim())) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                live: true,
                incomplete: false,
                message: `Aggregate: field name "${cfg.field}" is not a valid identifier`,
              })
            }
          }
          if (cfg.op === 'percentile' && cfg.param !== undefined) {
            const parsed =
              typeof cfg.param === 'number'
                ? cfg.param
                : String(cfg.param).trim() === ''
                  ? Number.NaN
                  : Number(String(cfg.param).trim())
            if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                live: true,
                incomplete: false,
                message:
                  'Aggregate: percentile must be a number between 0 and 100',
              })
            }
          }
          if (cfg.op === 'take' && cfg.param !== undefined) {
            const parsed =
              typeof cfg.param === 'number'
                ? cfg.param
                : String(cfg.param).trim() === ''
                  ? Number.NaN
                  : Number(String(cfg.param).trim())
            if (!Number.isSafeInteger(parsed) || parsed < 0) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                live: true,
                incomplete: false,
                message:
                  'Aggregate: take count must be a non-negative whole number',
              })
            }
          }
          if (!src) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'source',
              incomplete: true,
              message: 'Aggregate: connect or pick a table, checklist, or list',
            })
          } else {
            validateRefIdentifiers(src, node.id, 'definition', problems)
            if (values) {
              const srcType = resolveValueRefType(src, graph, values, catalog)
              if (
                isPositionalAggregateOp(cfg.op) &&
                srcType.type === 'list' &&
                srcType.unordered === true
              ) {
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  portId: 'source',
                  live: true,
                  incomplete: false,
                  message:
                    'Table rows have no fixed order: sort before using positional operations',
                })
              }
              const elementType =
                cfg.column || cfg.field
                  ? fieldTypeOnListOrRecord(
                      srcType,
                      values,
                      cfg.column,
                      cfg.field,
                    )
                  : srcType.type === 'list' && srcType.item
                    ? srcType.item
                    : ({ type: 'any' } as DslType)
              if (elementType.type !== 'any') {
                const isAmount =
                  elementType.type === 'integer' ||
                  elementType.type === 'float' ||
                  elementType.type === 'duration'
                const isOrdered = isAmount || elementType.type === 'time'
                const isText =
                  elementType.type === 'string' ||
                  elementType.type === 'url' ||
                  elementType.type === 'color'
                if (
                  (cfg.op === 'sum' ||
                    cfg.op === 'avg' ||
                    cfg.op === 'median' ||
                    cfg.op === 'percentile') &&
                  !isAmount
                ) {
                  problems.push({
                    part: 'definition',
                    nodeId: node.id,
                    portId: 'source',
                    live: true,
                    incomplete: false,
                    message: `Aggregate: "${cfg.op}" requires numbers or durations, got ${flowTypeLabel(elementType)}`,
                  })
                } else if ((cfg.op === 'min' || cfg.op === 'max') && !isOrdered) {
                  problems.push({
                    part: 'definition',
                    nodeId: node.id,
                    portId: 'source',
                    live: true,
                    incomplete: false,
                    message: `Aggregate: "${cfg.op}" requires numbers, dates, or durations, got ${flowTypeLabel(elementType)}`,
                  })
                } else if (cfg.op === 'join' && !isText) {
                  problems.push({
                    part: 'definition',
                    nodeId: node.id,
                    portId: 'source',
                    live: true,
                    incomplete: false,
                    message: `Aggregate: "join" requires text items, got ${flowTypeLabel(elementType)}`,
                  })
                }
              }
            }
          }
          break
        }
        case 'list_item': {
          const src = effectiveTransformSource(graph, node)
          if (!src) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'source',
              incomplete: true,
              message: 'Get List Item: connect a list or checklist',
            })
          } else {
            validateRefIdentifiers(src, node.id, 'definition', problems)
            if (values) {
              const srcType = resolveValueRefType(src, graph, values, catalog)
              if (srcType.type === 'list' && srcType.unordered === true) {
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  portId: 'source',
                  live: true,
                  incomplete: false,
                  message:
                    'Table rows have no fixed order: sort before picking an item by position',
                })
              }
            }
          }
          if (cfg.mode === 'index') {
            const idxSlot = effectivePortSlot(
              graph,
              node.id,
              'index',
              cfg.index,
            )
            if (!isSlotComplete(idxSlot, graph)) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                portId: 'index',
                incomplete: true,
                message: 'Get List Item: connect a 0-based index',
              })
            } else {
              validateSlotIdentifiersAndTemplates(
                idxSlot,
                graph,
                node.id,
                'definition',
                problems,
                values,
                catalog,
              )
            }
          }
          break
        }
        case 'object_transform': {
          const itemTrimmed = cfg.itemName.trim()
          if (itemTrimmed !== '' && !isValidRhaiBindingName(itemTrimmed)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              live: true,
              incomplete: false,
              message: `Object transform: item name "${itemTrimmed}" is not a valid identifier`,
            })
          }
          const srcSlot = effectiveObjectSourceSlot(graph, node)
          const hasSource = srcSlot.kind !== 'empty'
          if (hasSource) {
            validateSlotIdentifiersAndTemplates(
              srcSlot,
              graph,
              node.id,
              'definition',
              problems,
              values,
              catalog,
            )
          }
          if ((cfg.mode === 'merge' || cfg.mode === 'extract') && !hasSource) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'source',
              incomplete: true,
              message:
                cfg.mode === 'extract'
                  ? 'Unpack Fields: connect an input object or list'
                  : 'Update Object: connect a base object or list',
            })
          }
          if (cfg.mode === 'extract') {
            if (!cfg.extractColumn && cfg.extractField !== undefined) {
              const trimmedField = cfg.extractField.trim()
              if (trimmedField === '') {
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  live: true,
                  incomplete: false,
                  message: 'Unpack Fields: field name cannot be empty',
                })
              } else if (!isValidRhaiIdentifier(trimmedField)) {
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  live: true,
                  incomplete: false,
                  message: `Unpack Fields: "${trimmedField}" is not a valid field name`,
                })
              }
            } else if (!cfg.extractColumn) {
              const outDataEdges = graph.edges.filter(
                (e) => e.kind === 'data' && e.fromNodeId === node.id,
              )
              let hasPerFieldOut = false
              for (const oe of outDataEdges) {
                if (oe.fromPortId.startsWith('field_out:')) {
                  hasPerFieldOut = true
                  const fld = oe.fromPortId.slice('field_out:'.length)
                  if (!isValidRhaiIdentifier(fld)) {
                    problems.push({
                      part: 'definition',
                      nodeId: node.id,
                      live: true,
                      incomplete: false,
                      message: `Unpack Fields: "${fld}" is not a valid field name`,
                    })
                  }
                } else if (oe.fromPortId.startsWith('col_out:')) {
                  hasPerFieldOut = true
                }
              }
              if (!hasPerFieldOut) {
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  incomplete: true,
                  message:
                    'Unpack Fields: pick a field to extract or connect a field output',
                })
              }
            }
          } else if (cfg.mode === 'list') {
            if (cfg.fields.length === 0) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                portId: 'field:__add__',
                incomplete: true,
                message: 'Compose List: drop or add at least one item',
              })
            } else {
              cfg.fields.forEach((row, idx) => {
                if (
                  row.fromField &&
                  row.fromField !== '$self' &&
                  !isValidRhaiIdentifier(row.fromField.trim())
                ) {
                  problems.push({
                    part: 'definition',
                    nodeId: node.id,
                    portId: `field:${row.id}`,
                    live: true,
                    incomplete: false,
                    message: `Compose List: "${row.fromField}" is not a valid field name`,
                  })
                }
                const wired = incomingDataEdge(
                  graph,
                  node.id,
                  `field:${row.id}`,
                )
                const fromSrc = Boolean(
                  hasSource && (row.fromField || row.fromColumn),
                )
                if (!wired && !fromSrc) {
                  if (row.value.kind !== 'empty') {
                    validateSlotIdentifiersAndTemplates(
                      row.value,
                      graph,
                      node.id,
                      'definition',
                      problems,
                      values,
                      catalog,
                    )
                  }
                  problems.push({
                    part: 'definition',
                    nodeId: node.id,
                    portId: `field:${row.id}`,
                    incomplete: true,
                    message: `Compose List: connect a value block for Item ${idx + 1}`,
                  })
                }
              })
            }
          } else {
            const title =
              cfg.mode === 'merge' ? 'Update Object' : 'Compose Object'
            if (cfg.fields.length === 0) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                portId: 'field:__add__',
                incomplete: true,
                message: 'Compose Object: drop or add at least one named field',
              })
            } else {
              const seenKeys = new Set<string>()
              let validRowCount = 0
              for (const row of cfg.fields) {
                let rowKeyValid = false
                if (row.keyColumn) {
                  const colKey = `col:${row.keyColumn}`
                  if (seenKeys.has(colKey)) {
                    problems.push({
                      part: 'definition',
                      nodeId: node.id,
                      portId: `field:${row.id}`,
                      live: true,
                      incomplete: false,
                      message: `${title}: duplicate field column`,
                    })
                  } else {
                    seenKeys.add(colKey)
                    rowKeyValid = true
                  }
                } else {
                  const trimmedKey = row.key.trim()
                  if (trimmedKey === '') {
                    problems.push({
                      part: 'definition',
                      nodeId: node.id,
                      portId: `field:${row.id}`,
                      live: true,
                      incomplete: false,
                      message: `${title}: field name cannot be empty`,
                    })
                  } else if (!isValidRhaiIdentifier(trimmedKey)) {
                    problems.push({
                      part: 'definition',
                      nodeId: node.id,
                      portId: `field:${row.id}`,
                      live: true,
                      incomplete: false,
                      message: `${title}: "${trimmedKey}" is not a valid field name`,
                    })
                  } else if (seenKeys.has(trimmedKey)) {
                    problems.push({
                      part: 'definition',
                      nodeId: node.id,
                      portId: `field:${row.id}`,
                      live: true,
                      incomplete: false,
                      message: `${title}: duplicate field name "${trimmedKey}"`,
                    })
                  } else {
                    seenKeys.add(trimmedKey)
                    rowKeyValid = true
                  }
                }
                if (
                  row.fromField &&
                  row.fromField !== '$self' &&
                  !isValidRhaiIdentifier(row.fromField.trim())
                ) {
                  problems.push({
                    part: 'definition',
                    nodeId: node.id,
                    portId: `field:${row.id}`,
                    live: true,
                    incomplete: false,
                    message: `${title}: "${row.fromField}" is not a valid source field name`,
                  })
                }
                const wired = incomingDataEdge(
                  graph,
                  node.id,
                  `field:${row.id}`,
                )
                const fromSrc = Boolean(
                  hasSource && (row.fromField || row.fromColumn),
                )
                if (!wired && !fromSrc && row.value.kind !== 'empty') {
                  validateSlotIdentifiersAndTemplates(
                    row.value,
                    graph,
                    node.id,
                    'definition',
                    problems,
                    values,
                    catalog,
                  )
                }
                if (rowKeyValid) {
                  validRowCount += 1
                  if (!wired && !fromSrc) {
                    problems.push({
                      part: 'definition',
                      nodeId: node.id,
                      portId: `field:${row.id}`,
                      incomplete: true,
                      message: `${title}: connect a value block for "${row.key.trim()}"`,
                    })
                  }
                }
              }
              if (validRowCount === 0) {
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  portId: 'field:__add__',
                  incomplete: true,
                  message:
                    'Compose Object: drop or add at least one named field',
                })
              }
            }
          }
          break
        }
        case 'math': {
          const effectiveValues = values ?? EMPTY_EXPR_VALUES
          const left = effectivePortSlot(graph, node.id, 'left', cfg.left)
          if (!isSlotComplete(left, graph)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'left',
              incomplete: true,
              message: 'Math: connect the left value',
            })
          } else {
            validateSlotIdentifiersAndTemplates(
              left,
              graph,
              node.id,
              'definition',
              problems,
              values,
              catalog,
            )
            const leftType = resolveSlotValueType(
              left,
              graph,
              effectiveValues,
              catalog,
            )
            if (leftType.type === 'duration' && cfg.op !== 'abs') {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                portId: 'left',
                live: true,
                incomplete: false,
                message: `Math: "${mathOpSpec(cfg.op).shortLabel}" does not support duration values`,
              })
            }
          }
          const arity = mathOpSpec(cfg.op).arity
          if (arity === 'binary') {
            const right = effectivePortSlot(graph, node.id, 'right', cfg.right)
            if (!isSlotComplete(right, graph)) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                portId: 'right',
                incomplete: true,
                message: 'Math: connect the right value',
              })
            } else {
              validateSlotIdentifiersAndTemplates(
                right,
                graph,
                node.id,
                'definition',
                problems,
                values,
                catalog,
              )
              const rightType = resolveSlotValueType(
                right,
                graph,
                effectiveValues,
                catalog,
              )
              if (rightType.type === 'duration') {
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  portId: 'right',
                  live: true,
                  incomplete: false,
                  message: `Math: "${mathOpSpec(cfg.op).shortLabel}" does not support duration values`,
                })
              }
            }
          }
          if (arity === 'ternary') {
            const min = effectivePortSlot(graph, node.id, 'min', cfg.min)
            const max = effectivePortSlot(graph, node.id, 'max', cfg.max)
            const missingBounds: string[] = []
            if (!isSlotComplete(min, graph)) missingBounds.push('min')
            else {
              validateSlotIdentifiersAndTemplates(
                min,
                graph,
                node.id,
                'definition',
                problems,
                values,
                catalog,
              )
              if (
                resolveSlotValueType(min, graph, effectiveValues, catalog)
                  .type === 'duration'
              ) {
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  portId: 'min',
                  live: true,
                  incomplete: false,
                  message: 'Clamp: does not support duration values',
                })
              }
            }
            if (!isSlotComplete(max, graph)) missingBounds.push('max')
            else {
              validateSlotIdentifiersAndTemplates(
                max,
                graph,
                node.id,
                'definition',
                problems,
                values,
                catalog,
              )
              if (
                resolveSlotValueType(max, graph, effectiveValues, catalog)
                  .type === 'duration'
              ) {
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  portId: 'max',
                  live: true,
                  incomplete: false,
                  message: 'Clamp: does not support duration values',
                })
              }
            }
            if (missingBounds.length > 0) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                ...(missingBounds.length === 1
                  ? { portId: missingBounds[0] }
                  : { portIds: missingBounds }),
                incomplete: true,
                message: 'Clamp: connect both minimum and maximum bounds',
              })
            }
          }
          break
        }
        case 'date_calc': {
          const base = effectivePortSlot(graph, node.id, 'base', cfg.base)
          if (!isSlotComplete(base, graph)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'base',
              incomplete: true,
              message: 'Date calculation: connect a date value',
            })
          } else {
            validateSlotIdentifiersAndTemplates(
              base,
              graph,
              node.id,
              'definition',
              problems,
              values,
              catalog,
            )
          }
          if (
            cfg.op === 'format' &&
            cfg.format !== undefined &&
            cfg.format.trim() === ''
          ) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              live: true,
              incomplete: false,
              message: 'Date format: enter a date layout (e.g. 2006-01-02)',
            })
          }
          if (dateOpSpec(cfg.op).takesAmount) {
            const amt = effectivePortSlot(graph, node.id, 'amount', cfg.amount)
            if (!isSlotComplete(amt, graph)) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                portId: 'amount',
                incomplete: true,
                message: 'Date calculation: connect an amount',
              })
            } else {
              validateSlotIdentifiersAndTemplates(
                amt,
                graph,
                node.id,
                'definition',
                problems,
                values,
                catalog,
              )
            }
          }
          break
        }
        case 'string_op': {
          const inp = effectivePortSlot(graph, node.id, 'input', cfg.input)
          if (!isSlotComplete(inp, graph)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'input',
              incomplete: true,
              message: 'Text transform: connect a text value',
            })
          } else {
            validateSlotIdentifiersAndTemplates(
              inp,
              graph,
              node.id,
              'definition',
              problems,
              values,
              catalog,
            )
          }
          break
        }
        case 'conditional': {
          const hasWhenWire = incomingBoolEdges(graph, node.id).some(
            (e) => e.toPortId === 'when',
          )
          if (!hasWhenWire) {
            if (!cfg.condition || cfg.condition.rows.length === 0) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                portId: 'when',
                incomplete: true,
                message: node.parentLoopId
                  ? 'If / Else: connect a Condition to When'
                  : 'If / Else: connect a Condition block to Condition',
              })
            } else {
              for (const message of conditionGroupMessages(
                cfg.condition,
                graph,
                'If / Else condition',
              )) {
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  portId: 'when',
                  incomplete: true,
                  message,
                })
              }
            }
          }
          const thenSlot = effectivePortSlot(
            graph,
            node.id,
            'then',
            cfg.whenTrue,
          )
          const elseSlot = effectivePortSlot(
            graph,
            node.id,
            'else',
            cfg.whenFalse,
          )
          if (!isSlotComplete(thenSlot, graph)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'then',
              incomplete: true,
              message: 'If / Else: connect the Then value',
            })
          }
          if (!isSlotComplete(elseSlot, graph)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'else',
              incomplete: true,
              message: 'If / Else: connect the Else value',
            })
          }
          if (
            values &&
            isSlotComplete(thenSlot, graph) &&
            isSlotComplete(elseSlot, graph)
          ) {
            const thenType = resolveSlotValueType(
              thenSlot,
              graph,
              values,
              catalog,
            )
            const elseType = resolveSlotValueType(
              elseSlot,
              graph,
              values,
              catalog,
            )
            if (
              thenType.type !== 'any' &&
              elseType.type !== 'any' &&
              !isTypeCompatible(thenType, elseType) &&
              !isTypeCompatible(elseType, thenType)
            ) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                portIds: ['then', 'else'],
                live: true,
                incomplete: false,
                message: `If / Else: Then (${flowTypeLabel(thenType)}) and Else (${flowTypeLabel(elseType)}) must produce compatible types`,
              })
            }
          }
          break
        }
        case 'plugin_query': {
          if (cfg.field !== undefined && cfg.field !== '') {
            if (!isValidRhaiIdentifier(cfg.field.trim())) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                live: true,
                incomplete: false,
                message: `Plugin query: field name "${cfg.field}" is not a valid identifier`,
              })
            }
          }
          if (!cfg.pluginInstallationId.trim() || !cfg.functionName.trim()) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              incomplete: true,
              message: 'Pick a plugin query',
            })
          } else {
            if (!isValidRhaiIdentifier(cfg.functionName.trim())) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                live: true,
                incomplete: false,
                message: `Plugin query: function name "${cfg.functionName}" is not a valid identifier`,
              })
            }
            const plugin = catalog?.plugins.find(
              (p) => p.id === cfg.pluginInstallationId,
            )
            if (catalog && !plugin) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                live: true,
                incomplete: false,
                message: 'This plugin is not installed or is turned off',
              })
            }
            const fn = plugin?.functions.find(
              (f) => f.name === cfg.functionName && f.kind === 'query',
            )
            let maxWiredArg = -1
            for (const e of graph.edges) {
              if (e.kind !== 'data' || e.toNodeId !== node.id) continue
              const m = /^arg:(\d+)$/.exec(e.toPortId)
              if (m) {
                maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
              }
            }
            const argCount = fn
              ? fn.params.length
              : Math.max(cfg.args.length, maxWiredArg + 1)
            for (let i = 0; i < argCount; i += 1) {
              const argSlot = effectivePortSlot(
                graph,
                node.id,
                `arg:${i}`,
                cfg.args[i],
              )
              if (!isSlotComplete(argSlot, graph)) {
                const paramName = fn?.params[i]?.name ?? `argument ${i + 1}`
                problems.push({
                  part: 'definition',
                  nodeId: node.id,
                  portId: `arg:${i}`,
                  incomplete: true,
                  message: `Plugin query: connect ${paramName}`,
                })
              } else {
                validateSlotIdentifiersAndTemplates(
                  argSlot,
                  graph,
                  node.id,
                  'definition',
                  problems,
                  values,
                  catalog,
                )
              }
            }
          }
          const hasValueTrigger = upstreamTriggerIds(graph, node.id).some(
            (tid) => {
              const tn = graph.nodes[tid]
              return (
                tn?.kind === 'trigger' &&
                tn.events.some((e) => isDeviceSideTriggerEvent(e))
              )
            },
          )
          if (hasValueTrigger) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'gate',
              live: true,
              incomplete: false,
              message: 'Plugin queries require a scheduled trigger',
            })
          }
          break
        }
        case 'expr': {
          if (isXmlEmpty(cfg.xml)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              incomplete: true,
              message: 'Transform: write an expression',
            })
          }
          break
        }
      }
    } else if (node.kind === 'set' || node.kind === 'append') {
      const target = effectiveActionTarget(graph, node, values)
      if (!target) {
        problems.push({
          part: 'action',
          index: 0,
          nodeId: node.id,
          portId: 'target',
          live: true,
          incomplete: false,
          message:
            node.kind === 'append'
              ? 'Connect a list or checklist to List'
              : 'Connect a writable target to Target',
        })
      }
      const val = effectivePortSlot(graph, node.id, 'value', node.value)
      if (val.kind === 'empty') {
        problems.push({
          part: 'action',
          index: 0,
          nodeId: node.id,
          portId: 'value',
          incomplete: true,
          message:
            node.kind === 'append'
              ? 'Connect an item value to Item'
              : 'Connect a value to write',
        })
      } else {
        collectConditionalSlotProblems(val, graph, node.id, problems)
        validateSlotIdentifiersAndTemplates(
          val,
          graph,
          node.id,
          'action',
          problems,
          values,
          catalog,
        )
      }
    } else if (node.kind === 'notify') {
      const titleSlot = effectivePortSlot(graph, node.id, 'title', node.title)
      if (
        titleSlot.kind === 'empty' ||
        (titleSlot.kind === 'literal' &&
          titleSlot.valueType === 'string' &&
          typeof titleSlot.value === 'string' &&
          titleSlot.value.trim() === '')
      ) {
        problems.push({
          part: 'action',
          index: 0,
          nodeId: node.id,
          portId: 'title',
          incomplete: true,
          message: 'Enter or connect a notification title',
        })
      } else {
        collectConditionalSlotProblems(titleSlot, graph, node.id, problems)
        validateSlotIdentifiersAndTemplates(
          titleSlot,
          graph,
          node.id,
          'action',
          problems,
          values,
          catalog,
        )
      }
      const bodySlot = effectivePortSlot(graph, node.id, 'body', node.body)
      if (bodySlot.kind !== 'empty') {
        collectConditionalSlotProblems(bodySlot, graph, node.id, problems)
        validateSlotIdentifiersAndTemplates(
          bodySlot,
          graph,
          node.id,
          'action',
          problems,
          values,
          catalog,
        )
      }
      const recipientSlot = effectivePortSlot(
        graph,
        node.id,
        'recipient',
        node.recipient,
      )
      if (recipientSlot.kind !== 'empty') {
        collectConditionalSlotProblems(recipientSlot, graph, node.id, problems)
        validateSlotIdentifiersAndTemplates(
          recipientSlot,
          graph,
          node.id,
          'action',
          problems,
          values,
          catalog,
        )
      }
      const actionLabelSlot = effectivePortSlot(
        graph,
        node.id,
        'action_label',
        node.actionLabel,
      )
      if (actionLabelSlot.kind !== 'empty') {
        collectConditionalSlotProblems(actionLabelSlot, graph, node.id, problems)
        validateSlotIdentifiersAndTemplates(
          actionLabelSlot,
          graph,
          node.id,
          'action',
          problems,
          values,
          catalog,
        )
      }
      const linkSlot = effectivePortSlot(graph, node.id, 'link', node.link)
      if (linkSlot.kind !== 'empty') {
        collectConditionalSlotProblems(linkSlot, graph, node.id, problems)
        validateSlotIdentifiersAndTemplates(
          linkSlot,
          graph,
          node.id,
          'action',
          problems,
          values,
          catalog,
        )
      }
    } else if (node.kind === 'call') {
      if (node.as.trim() !== '' && !isValidRhaiBindingName(node.as.trim())) {
        problems.push({
          part: 'action',
          index: 0,
          nodeId: node.id,
          live: true,
          incomplete: false,
          message: `Plugin command: result alias "${node.as}" is not a valid identifier`,
        })
      }
      if (
        node.rawXml === undefined &&
        (!node.pluginInstallationId.trim() || !node.functionName.trim())
      ) {
        problems.push({
          part: 'action',
          index: 0,
          nodeId: node.id,
          incomplete: true,
          message: 'Pick a plugin command',
        })
      } else if (node.rawXml === undefined) {
        if (!isValidRhaiIdentifier(node.functionName.trim())) {
          problems.push({
            part: 'action',
            index: 0,
            nodeId: node.id,
            live: true,
            incomplete: false,
            message: `Plugin command: function name "${node.functionName}" is not a valid identifier`,
          })
        }
        const plugin = catalog?.plugins.find(
          (p) => p.id === node.pluginInstallationId,
        )
        if (catalog && !plugin) {
          problems.push({
            part: 'action',
            index: 0,
            nodeId: node.id,
            live: true,
            incomplete: false,
            message: 'This plugin is not installed or is turned off',
          })
        }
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
        for (let idx = 0; idx < argCount; idx += 1) {
          const eff = effectivePortSlot(
            graph,
            node.id,
            `arg:${idx}`,
            node.args[idx],
          )
          if (!isSlotComplete(eff, graph)) {
            const paramName = fn?.params[idx]?.name ?? `argument ${idx + 1}`
            problems.push({
              part: 'action',
              index: 0,
              nodeId: node.id,
              portId: `arg:${idx}`,
              incomplete: true,
              message: `Plugin command: connect ${paramName}`,
            })
          } else {
            collectConditionalSlotProblems(eff, graph, node.id, problems)
            validateSlotIdentifiersAndTemplates(
              eff,
              graph,
              node.id,
              'action',
              problems,
              values,
              catalog,
            )
          }
        }
      }
    }
    const isRefWrite = isReferenceWriteGate(graph, node, values)
    if (
      !node.parentLoopId &&
      node.kind !== 'formula_source' &&
      (node.kind !== 'value_source' || isRefWrite)
    ) {
      const pushCausalityProblem = (message: string): void => {
        const gatePort = node.kind === 'logic_gate' ? 'in:0' : 'gate'
        if (node.kind === 'condition' || node.kind === 'logic_gate') {
          problems.push({
            part: 'condition',
            index: 0,
            nodeId: node.id,
            portId: gatePort,
            live: true,
            incomplete: false,
            message,
          })
        } else if (node.kind === 'transform' || isLoopContainerNode(node)) {
          problems.push({
            part: 'definition',
            nodeId: node.id,
            portId: gatePort,
            live: true,
            incomplete: false,
            message,
          })
        } else {
          problems.push({
            part: 'action',
            index: 0,
            nodeId: node.id,
            portId: gatePort,
            live: true,
            incomplete: false,
            message,
          })
        }
      }
      const hasFlowRoot = nodeHasUpstreamFlowRoot(graph, node.id)
      const isEmptyLogicGate =
        node.kind === 'logic_gate' &&
        incomingBoolEdges(graph, node.id).filter((e) =>
          /^in:\d+$/.test(e.toPortId),
        ).length === 0
      if (!hasFlowRoot && !isEmptyLogicGate) {
        pushCausalityProblem(
          node.kind === 'logic_gate'
            ? 'Connect a trigger or upstream step to this gate'
            : graph.mode === 'formula'
              ? 'Connect When from Formula Inputs or an earlier step'
              : 'Connect When from a trigger or earlier step',
        )
      } else if (hasFlowRoot && node.kind !== 'logic_gate') {
        for (const { producer } of directUpstreamCausalProducers(
          graph,
          node.id,
          values,
        )) {
          if (
            nodeHasUpstreamFlowRoot(graph, producer.id) &&
            !canReachControlFlow(graph, producer.id, node.id)
          ) {
            pushCausalityProblem(
              `Connect When after ${causalProducerLabel(producer, graph, values, catalog)} before using its output`,
            )
          }
        }
      }
    }
    if (
      graph.mode === 'rules' &&
      (node.kind !== 'value_source' || isRefWrite) &&
      node.kind !== 'formula_source' &&
      node.kind !== 'logic_gate'
    ) {
      const directRefs = collectDirectConsumedRefs(graph, node).filter(
        isTriggerSpecificRef,
      )
      if (directRefs.length > 0) {
        const triggers = upstreamTriggerIds(graph, node.id)
        const scope = triggerScopeOf(graph, node.id, values)
        if (triggers.length > 0 && !scope) {
          problems.push({
            part:
              node.kind === 'condition'
                ? 'condition'
                : node.kind === 'transform' || isLoopContainerNode(node)
                  ? 'definition'
                  : 'action',
            index: 0,
            nodeId: node.id,
            live: true,
            incomplete: false,
            message:
              'Trigger-specific outputs (old/added/removed/edited) can only be used on a branch with a single trigger',
          })
        } else if (scope) {
          const wrongValue = directRefs.some(
            (ref) =>
              ref.kind === 'page_value' &&
              ref.of !== undefined &&
              !sameValueAttrs(ref.attrs, scope.attrs),
          )
          if (wrongValue) {
            problems.push({
              part:
                node.kind === 'condition'
                  ? 'condition'
                  : node.kind === 'transform' || isLoopContainerNode(node)
                    ? 'definition'
                    : 'action',
              index: 0,
              nodeId: node.id,
              live: true,
              incomplete: false,
              message:
                'Trigger-specific outputs can only read the watched trigger value',
            })
          }
        }
      }
      const payloadRefs = collectDirectConsumedRefs(graph, node).filter(
        (ref): ref is Extract<ValueRef, { kind: 'trigger_payload' }> =>
          ref.kind === 'trigger_payload',
      )
      if (payloadRefs.length > 0) {
        const triggers = upstreamTriggerIds(graph, node.id)
        const sharedPayload =
          triggers.length > 1
            ? resolveBranchTriggerPayload(graph, node.id, catalog)
            : null
        const invalidPayload = payloadRefs.some(
          (ref) =>
            !ref.nodeId ||
            triggers.length === 0 ||
            !triggers.includes(ref.nodeId) ||
            (triggers.some((tid) => tid !== ref.nodeId) && !sharedPayload),
        )
        if (invalidPayload) {
          problems.push({
            part:
              node.kind === 'condition'
                ? 'condition'
                : node.kind === 'transform' || isLoopContainerNode(node)
                  ? 'definition'
                  : 'action',
            index: 0,
            nodeId: node.id,
            live: true,
            incomplete: false,
            message:
              'Trigger payload can only be read downstream of its trigger (or compatible triggers)',
          })
        }
      }
    }
  }
  for (const node of Object.values(graph.nodes)) {
    if (
      active.has(node.id) ||
      node.kind !== 'transform' ||
      node.config.kind !== 'plugin_query'
    ) {
      continue
    }
    const hasValueTrigger = upstreamTriggerIds(graph, node.id).some((tid) => {
      const tn = graph.nodes[tid]
      return (
        tn?.kind === 'trigger' &&
        tn.events.some((e) => isDeviceSideTriggerEvent(e))
      )
    })
    if (hasValueTrigger) {
      problems.push({
        part: 'definition',
        nodeId: node.id,
        portId: 'gate',
        live: true,
        incomplete: false,
        message: 'Plugin queries require a scheduled trigger',
      })
    }
  }
  for (const node of Object.values(graph.nodes)) {
    if (
      active.has(node.id) ||
      (node.kind !== 'set' && node.kind !== 'append')
    ) {
      continue
    }
    const target = effectiveActionTarget(graph, node, values)
    const hasValue =
      Boolean(incomingDataEdge(graph, node.id, 'value')) ||
      node.value.kind !== 'empty'
    if (!target && hasValue) {
      problems.push({
        part: 'action',
        index: 0,
        nodeId: node.id,
        portId: 'target',
        live: true,
        incomplete: false,
        message:
          node.kind === 'append'
            ? 'Connect a list or checklist to List'
            : 'Connect a writable target to Target',
      })
    }
  }
  for (const node of Object.values(graph.nodes)) {
    if (node.kind !== 'filter_list' || active.has(node.id)) continue
    const endNode = findLoopEndNode(graph, node.id)
    if (!endNode) continue
    const keepWired = graph.edges.some(
      (e) =>
        e.kind === 'bool' && e.toNodeId === endNode.id && e.toPortId === 'keep',
    )
    const discardWired = graph.edges.some(
      (e) =>
        e.kind === 'bool' &&
        e.toNodeId === endNode.id &&
        e.toPortId === 'discard',
    )
    if (keepWired && discardWired) {
      problems.push({
        part: 'definition',
        nodeId: endNode.id,
        portIds: ['keep', 'discard'],
        live: true,
        incomplete: false,
        message: 'Filter List: connect either Keep or Discard (not both)',
      })
    }
  }
  if (values) {
    for (const edge of graph.edges) {
      if (edge.kind !== 'data' || !active.has(edge.toNodeId)) continue
      const fromNode = graph.nodes[edge.fromNodeId]
      const toNode = graph.nodes[edge.toNodeId]
      if (!fromNode || !toNode) continue
      const fromType = resolvePortOutputType(
        fromNode,
        edge.fromPortId,
        graph,
        values,
        catalog,
      )
      const toExpected = resolvePortExpectedType(
        toNode,
        edge.toPortId,
        graph,
        values,
        catalog,
      )
      if (!fromType || !toExpected) continue
      const clearSetAllowed =
        ((toNode.kind === 'set' && edge.toPortId === 'value') ||
          (toNode.kind === 'value_source' && edge.toPortId === 'set')) &&
        fromNode.kind === 'value_source' &&
        fromNode.value?.kind === 'clear'
      const durationAbsAllowed =
        toNode.kind === 'transform' &&
        toNode.config.kind === 'math' &&
        toNode.config.op === 'abs' &&
        edge.toPortId === 'left' &&
        fromType.type === 'duration'
      if (
        !clearSetAllowed &&
        !durationAbsAllowed &&
        !isTypeCompatible(fromType, toExpected)
      ) {
        const port = computeNodePorts(toNode, graph, values, catalog).find(
          (p) => p.side === 'in' && p.id === edge.toPortId,
        )
        const portLabel = port?.label ?? edge.toPortId
        problems.push({
          part:
            toNode.kind === 'condition'
              ? 'condition'
              : toNode.kind === 'transform' ||
                  isLoopContainerNode(toNode) ||
                  toNode.kind === 'value_source'
                ? 'definition'
                : 'action',
          index: 0,
          nodeId: toNode.id,
          portId: edge.toPortId,
          live: true,
          incomplete: false,
          message: `Type mismatch: ${portLabel} expects ${flowTypeLabel(toExpected)}, got ${flowTypeLabel(fromType)}`,
        })
      }
    }
  }
  const reportedNodeLiterals = new Set<string>()
  const nodeLiteralRe = /^(?:Integer value|Number value) "([^"]*)" /
  for (const p of problems) {
    if (p.nodeId === undefined) continue
    const m = nodeLiteralRe.exec(p.message)
    if (m) reportedNodeLiterals.add(m[1].trim())
  }
  const globalLiteralRe = /^Invalid (?:integer|number) literal "([^"]*)"$/
  const deduped: FlowProblem[] = []
  const seenProblemKey = new Set<string>()
  for (const problem of problems) {
    if (problem.nodeId === undefined) {
      const m = globalLiteralRe.exec(problem.message)
      if (m && reportedNodeLiterals.has(m[1].trim())) {
        continue
      }
    }
    const key = `${problem.nodeId ?? ''}::${problem.message}`
    if (seenProblemKey.has(key)) continue
    seenProblemKey.add(key)
    deduped.push(problem)
  }

  return deduped
}

const ONBOARDING_INCOMPLETE_RE =
  /^(needs a name|needs an action|needs a trigger|needs a value|needs a list|needs an event|pick a |pick what |write an? |connect |enter )/i
const MISSING_TRIGGER_ARG_RE =
  /^The trigger [‘'"].+[’'"] expects (\d+) argument\(s\) .+, got (\d+)$/i

export function isIncompleteProblem(problem: FlowProblem): boolean {
  if (problem.incomplete === true) return true
  if (problem.incomplete === false || problem.live === true) return false
  const trimmed = problem.message.trim()
  const missingTriggerArg = MISSING_TRIGGER_ARG_RE.exec(trimmed)
  if (
    missingTriggerArg &&
    Number(missingTriggerArg[2]) < Number(missingTriggerArg[1])
  ) {
    return true
  }
  if (problem.positions !== undefined) return false
  return ONBOARDING_INCOMPLETE_RE.test(trimmed)
}

export function visibleFlowProblems(
  problems: readonly FlowProblem[],
  options: {
    isNew: boolean
    saveAttempted: boolean
    draftNodeIds?: ReadonlySet<string>
    resolveNodeId?: (problem: FlowProblem) => string
  },
): FlowProblem[] {
  if (options.saveAttempted) return [...problems]
  if (options.isNew) return problems.filter((p) => !isIncompleteProblem(p))
  if (options.draftNodeIds && options.draftNodeIds.size > 0) {
    return problems.filter((p) => {
      if (!isIncompleteProblem(p)) return true
      const resolvedId = p.nodeId ?? options.resolveNodeId?.(p)
      return !(resolvedId && options.draftNodeIds?.has(resolvedId))
    })
  }
  return [...problems]
}

const NEEDS_ACTION_RE = /^needs an action$/i
const WRITE_VALUE_EMPTY_RE = /^Connect a value to write$/i
const WRITE_OR_EXPR_EMPTY_RE = /^(?:Connect a value to write|Write an expression)$/i
const NOTIFY_TITLE_EMPTY_RE = /^Enter or connect a notification title$/i
const NOTIFY_PROBLEM_RE = /notification|notify|recipient/i
const WRITE_ACTION_PROBLEM_RE = /recurring task|adding a task|is read-only/i

function firstFlowRootNodeId(graph: FlowGraph): string | undefined {
  const roots = Object.values(graph.nodes)
    .filter((n) => !n.parentLoopId && (n.kind === 'trigger' || n.kind === 'formula_source'))
    .sort((a, b) => compareNodeIds(a.id, b.id))
  return roots[0]?.id
}

function findBrokenUpstreamValueTarget(
  graph: FlowGraph,
  nodeId: string,
  portIds: readonly string[],
  graphProbsByNode?: ReadonlyMap<string, FlowProblem[]>,
): { nodeId: string; message?: string } | null {
  const direct = graph.edges.filter(
    (e) =>
      e.kind === 'data' &&
      e.toNodeId === nodeId &&
      portIds.includes(e.toPortId),
  )
  if (direct.length === 0) return null
  const seen = new Set<string>([nodeId])
  const queue: string[] = []
  const upstream: string[] = []
  for (const edge of direct) {
    if (!seen.has(edge.fromNodeId) && graph.nodes[edge.fromNodeId]) {
      seen.add(edge.fromNodeId)
      queue.push(edge.fromNodeId)
      upstream.push(edge.fromNodeId)
    }
  }
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    const incomingData = edgeIndex.inDataByNode.get(cur)
    if (!incomingData) continue
    for (const edge of incomingData) {
      if (!seen.has(edge.fromNodeId) && graph.nodes[edge.fromNodeId]) {
        seen.add(edge.fromNodeId)
        queue.push(edge.fromNodeId)
        upstream.push(edge.fromNodeId)
      }
    }
  }
  if (upstream.length === 0) return null
  if (graphProbsByNode) {
    for (let i = upstream.length - 1; i >= 0; i -= 1) {
      const uid = upstream[i]
      const probs = graphProbsByNode.get(uid)
      if (probs && probs.length > 0) {
        return { nodeId: uid, message: probs[0].message }
      }
    }
  }
  for (let i = upstream.length - 1; i >= 0; i -= 1) {
    const uid = upstream[i]
    const n = graph.nodes[uid]
    if (n?.kind === 'transform' && n.config.kind === 'conditional') {
      return { nodeId: uid }
    }
  }
  for (const uid of upstream) {
    const n = graph.nodes[uid]
    if (
      n?.kind === 'transform' ||
      n?.kind === 'map_list' ||
      n?.kind === 'filter_list' ||
      (n?.kind === 'value_source' && n.value?.kind === 'template')
    ) {
      return { nodeId: uid }
    }
  }
  if (graphProbsByNode) return null
  return { nodeId: upstream[0] }
}

function isEmptyXmlExprString(raw: string): boolean {
  const t = raw.trim()
  return (
    t === '' ||
    /^<expression(?:\s+[^>]*)?\/>$/.test(t) ||
    /^<expression(?:\s+[^>]*)?>\s*<\/expression>$/.test(t)
  )
}

function isEmptyConditionExprValue(cond: ConditionExpr): boolean {
  if (typeof cond === 'string') return isEmptyXmlExprString(cond)
  if (cond.op === 'leaf') return isEmptyXmlExprString(cond.expr)
  if (cond.op === 'not') return isEmptyConditionExprValue(cond.item)
  return cond.items.length === 0 || cond.items.every(isEmptyConditionExprValue)
}

function collectNestedLeafActions(
  action: RuleActionDraft,
  out: RuleActionDraft[] = [],
): RuleActionDraft[] {
  if (action.kind === 'if') {
    for (const child of action.actions) collectNestedLeafActions(child, out)
    for (const child of action.elseActions ?? []) {
      collectNestedLeafActions(child, out)
    }
    return out
  }
  if (action.kind === 'for_each') {
    for (const child of action.actions) collectNestedLeafActions(child, out)
    return out
  }
  out.push(action)
  return out
}

function resolveNestedIfActionNodeId(
  graph: FlowGraph,
  action: Extract<RuleActionDraft, { kind: 'if' }>,
  message: string,
  graphProbsByNode?: ReadonlyMap<string, FlowProblem[]>,
): string | undefined {
  const leaves = collectNestedLeafActions(action).filter(
    (a) => a.trace?.node_id && graph.nodes[a.trace.node_id],
  )
  if (leaves.length === 0) return undefined
  const trimmed = message.trim()
  const lower = trimmed.toLowerCase()
  const outerId = action.trace?.node_id
  const outerHasExactProb = Boolean(
    outerId &&
      graphProbsByNode
        ?.get(outerId)
        ?.some((p) => p.message.trim().toLowerCase() === lower),
  )
  if (graphProbsByNode && !outerHasExactProb) {
    const exactLeaf = leaves.find((a) =>
      graphProbsByNode
        .get(a.trace?.node_id ?? '')
        ?.some((p) => p.message.trim().toLowerCase() === lower),
    )
    if (exactLeaf?.trace?.node_id) return exactLeaf.trace.node_id
  }
  if (NOTIFY_PROBLEM_RE.test(trimmed)) {
    const notifies = leaves.filter(
      (a): a is Extract<RuleActionDraft, { kind: 'notify' }> =>
        a.kind === 'notify',
    )
    if (notifies.length > 0) {
      if (graphProbsByNode) {
        const probNotify = notifies.find(
          (a) =>
            (graphProbsByNode.get(a.trace?.node_id ?? '')?.length ?? 0) > 0,
        )
        if (probNotify?.trace?.node_id) return probNotify.trace.node_id
      }
      if (/title/i.test(trimmed)) {
        const blank = notifies.find((a) => isEmptyXmlExprString(a.title))
        if (blank?.trace?.node_id) return blank.trace.node_id
      }
      if (/recipient/i.test(trimmed)) {
        const wantsMissing =
          /missing|required|connect|needs|empty|at least one/i.test(trimmed)
        const matched = wantsMissing
          ? notifies.find((a) => isEmptyXmlExprString(a.recipient ?? ''))
          : notifies.find((a) => !isEmptyXmlExprString(a.recipient ?? ''))
        if (matched?.trace?.node_id) return matched.trace.node_id
      }
      return notifies[0].trace?.node_id
    }
  }
  if (WRITE_VALUE_EMPTY_RE.test(trimmed)) {
    const writes = leaves.filter(
      (a): a is Extract<RuleActionDraft, { kind: 'set' | 'append' }> =>
        a.kind === 'set' || a.kind === 'append',
    )
    if (graphProbsByNode) {
      const probWrite = writes.find((a) => {
        const nid = a.trace?.node_id
        if (!nid) return false
        return (
          (graphProbsByNode.get(nid)?.length ?? 0) > 0 ||
          findBrokenUpstreamValueTarget(
            graph,
            nid,
            ['value', 'set', 'append'],
            graphProbsByNode,
          ) !== null
        )
      })
      if (probWrite?.trace?.node_id) return probWrite.trace.node_id
    }
    const emptyWrite =
      writes.find((a) => isEmptyXmlExprString(a.value)) ?? writes[0]
    if (emptyWrite?.trace?.node_id) return emptyWrite.trace.node_id
  }
  if (/^Write an expression$/i.test(trimmed)) {
    const condEmpty = isEmptyConditionExprValue(action.condition)
    if (!condEmpty) {
      if (graphProbsByNode) {
        const probLeaf = leaves.find((a) => {
          const nid = a.trace?.node_id
          if (!nid) return false
          return (
            (graphProbsByNode.get(nid)?.length ?? 0) > 0 ||
            findBrokenUpstreamValueTarget(
              graph,
              nid,
              ['value', 'set', 'append', 'title'],
              graphProbsByNode,
            ) !== null
          )
        })
        if (probLeaf?.trace?.node_id) return probLeaf.trace.node_id
      }
      const emptyLeaf = leaves.find(
        (a) =>
          ((a.kind === 'set' ||
            a.kind === 'append' ||
            a.kind === 'call' ||
            a.kind === 'let') &&
            isEmptyXmlExprString(a.value)) ||
          (a.kind === 'notify' && isEmptyXmlExprString(a.title)),
      )
      if (emptyLeaf?.trace?.node_id) return emptyLeaf.trace.node_id
    }
  }
  if (WRITE_ACTION_PROBLEM_RE.test(trimmed)) {
    const writes = leaves.filter(
      (a): a is Extract<RuleActionDraft, { kind: 'set' | 'append' }> =>
        a.kind === 'set' || a.kind === 'append',
    )
    if (graphProbsByNode) {
      const probWrite = writes.find(
        (a) =>
          (graphProbsByNode.get(a.trace?.node_id ?? '')?.length ?? 0) > 0,
      )
      if (probWrite?.trace?.node_id) return probWrite.trace.node_id
    }
    const writeLeaf = writes[0]
    if (writeLeaf?.trace?.node_id) return writeLeaf.trace.node_id
  }
  return undefined
}

function resolveDownstreamActionFromGate(
  graph: FlowGraph,
  gateNodeId: string,
  message: string,
  graphProbsByNode?: ReadonlyMap<string, FlowProblem[]>,
): string | undefined {
  const seen = new Set<string>([gateNodeId])
  const queue: string[] = [gateNodeId]
  const reachableNodes: FlowNode[] = []
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    const outgoingBool = edgeIndex.outBoolByNode.get(cur)
    if (!outgoingBool) continue
    for (const edge of outgoingBool) {
      if (!isControlFlowEdge(graph, edge)) continue
      if (seen.has(edge.toNodeId)) continue
      const target = graph.nodes[edge.toNodeId]
      if (!target || target.parentLoopId) continue
      seen.add(edge.toNodeId)
      queue.push(edge.toNodeId)
      reachableNodes.push(target)
    }
  }
  const trimmed = message.trim()
  const lower = trimmed.toLowerCase()
  if (graphProbsByNode) {
    const exactMatch = reachableNodes.find((n) =>
      graphProbsByNode
        .get(n.id)
        ?.some((p) => p.message.trim().toLowerCase() === lower),
    )
    if (exactMatch) return exactMatch.id
  }
  if (NOTIFY_PROBLEM_RE.test(trimmed)) {
    const notifies = reachableNodes.filter((n) => n.kind === 'notify')
    if (notifies.length > 0) {
      if (graphProbsByNode) {
        const probNotify = notifies.find(
          (n) => (graphProbsByNode.get(n.id)?.length ?? 0) > 0,
        )
        if (probNotify) return probNotify.id
      }
      if (/title/i.test(trimmed)) {
        const blank = notifies.find(
          (n) =>
            n.kind === 'notify' &&
            effectivePortSlot(graph, n.id, 'title', n.title).kind === 'empty',
        )
        if (blank) return blank.id
      }
      if (/recipient/i.test(trimmed)) {
        const wantsMissing =
          /missing|required|connect|needs|empty|at least one/i.test(trimmed)
        const matched = notifies.find((n) => {
          if (n.kind !== 'notify') return false
          const isEmpty =
            effectivePortSlot(graph, n.id, 'recipient', n.recipient).kind ===
            'empty'
          return wantsMissing ? isEmpty : !isEmpty
        })
        if (matched) return matched.id
      }
      return notifies[0].id
    }
  }
  if (WRITE_VALUE_EMPTY_RE.test(trimmed)) {
    const writers = reachableNodes.filter(
      (n) =>
        n.kind === 'set' ||
        n.kind === 'append' ||
        (n.kind === 'value_source' &&
          graph.edges.some(
            (e) =>
              e.kind === 'data' &&
              e.toNodeId === n.id &&
              (e.toPortId === 'set' || e.toPortId === 'append'),
          )),
    )
    if (graphProbsByNode) {
      const probWriter = writers.find(
        (n) =>
          (graphProbsByNode.get(n.id)?.length ?? 0) > 0 ||
          findBrokenUpstreamValueTarget(
            graph,
            n.id,
            ['value', 'set', 'append'],
            graphProbsByNode,
          ) !== null,
      )
      if (probWriter) return probWriter.id
    }
    const emptyWriter = writers.find((n) => {
      if (n.kind === 'set' || n.kind === 'append') {
        return effectivePortSlot(graph, n.id, 'value', n.value).kind === 'empty'
      }
      return false
    })
    if (emptyWriter) return emptyWriter.id
    const brokenUpstreamWriter = writers.find(
      (n) =>
        findBrokenUpstreamValueTarget(
          graph,
          n.id,
          ['value', 'set', 'append'],
          graphProbsByNode,
        ) !== null,
    )
    return brokenUpstreamWriter?.id ?? writers[0]?.id
  }
  return undefined
}

function refineProblemTargetNodeId(
  graph: FlowGraph,
  targetId: string,
  problem: FlowProblem,
  graphProbsByNode?: ReadonlyMap<string, FlowProblem[]>,
): string {
  const node = graph.nodes[targetId]
  if (!node) return targetId
  let resolvedId = targetId
  if (
    problem.part === 'action' &&
    !problem.nodeId &&
    (node.kind === 'condition' || node.kind === 'logic_gate')
  ) {
    const downstream = resolveDownstreamActionFromGate(
      graph,
      targetId,
      problem.message,
      graphProbsByNode,
    )
    if (downstream) resolvedId = downstream
  }
  const resolvedNode = graph.nodes[resolvedId]
  if (!resolvedNode) return resolvedId
  const trimmed = problem.message.trim()
  if (
    WRITE_VALUE_EMPTY_RE.test(trimmed) &&
    (resolvedNode.kind === 'set' ||
      resolvedNode.kind === 'append' ||
      resolvedNode.kind === 'value_source')
  ) {
    const upstream = findBrokenUpstreamValueTarget(
      graph,
      resolvedId,
      ['value', 'set', 'append'],
      graphProbsByNode,
    )
    if (upstream) return upstream.nodeId
  }
  if (NOTIFY_TITLE_EMPTY_RE.test(trimmed) && resolvedNode.kind === 'notify') {
    const upstream = findBrokenUpstreamValueTarget(
      graph,
      resolvedId,
      ['title'],
      graphProbsByNode,
    )
    if (upstream) return upstream.nodeId
  }
  return resolvedId
}

export function normalizeFlowRuleProblems(
  draft: RulesDraft,
  problems: readonly AutomationProblem[],
  catalog?: PluginCatalog | null,
): AutomationProblem[] {
  if (!draft.flow || problems.length === 0) return [...problems]
  const needsWork = problems.some(
    (p) =>
      p.part === 'action' ||
      (p.part === 'definition' && NEEDS_ACTION_RE.test(p.message.trim())),
  )
  if (!needsWork) return [...problems]
  const graph = deserializeFlowGraph(
    draft.flow,
    draft.id,
    draft.name,
    draft.enabled,
  )
  if (!graph) return [...problems]
  const fallbackRootId = firstFlowRootNodeId(graph)
  const getGraphProbsByNode = (): Map<string, FlowProblem[]> =>
    getCachedGraphProblemsByNode(graph, undefined, catalog)

  return problems.map((problem) => {
    const trimmed = problem.message.trim()
    if (problem.part === 'definition' && NEEDS_ACTION_RE.test(trimmed)) {
      const ruleRoot =
        problem.rule !== undefined
          ? draft.rules[problem.rule]?.triggerNodes?.[0]?.node_id
          : undefined
      const rootId =
        (ruleRoot && graph.nodes[ruleRoot] ? ruleRoot : undefined) ??
        fallbackRootId
      return {
        ...problem,
        ...(rootId ? { nodeId: rootId } : {}),
        incomplete: true,
        message:
          graph.mode === 'formula'
            ? 'Connect at least one Set Value action'
            : 'Connect a trigger to at least one action',
      }
    }
    if (problem.part !== 'action') return problem
    const action = problem.function
      ? draft.functions?.find((f) => f.name === problem.function)?.actions?.[
          problem.index
        ]
      : problem.rule !== undefined
        ? draft.rules[problem.rule]?.actions?.[problem.index]
        : undefined
    let targetId = problem.nodeId ?? action?.trace?.node_id
    if (action?.kind === 'if') {
      const nestedId = resolveNestedIfActionNodeId(
        graph,
        action,
        problem.message,
        getGraphProbsByNode(),
      )
      if (nestedId) targetId = nestedId
    }
    if (targetId && graph.nodes[targetId]) {
      const targetNode = graph.nodes[targetId]
      if (
        WRITE_OR_EXPR_EMPTY_RE.test(trimmed) &&
        (targetNode.kind === 'set' ||
          targetNode.kind === 'append' ||
          targetNode.kind === 'value_source')
      ) {
        const upstream = findBrokenUpstreamValueTarget(
          graph,
          targetId,
          ['value', 'set', 'append'],
          getGraphProbsByNode(),
        )
        if (upstream) {
          return {
            ...problem,
            nodeId: upstream.nodeId,
            ...(upstream.message ? { message: upstream.message } : {}),
          }
        }
      }
      if (NOTIFY_TITLE_EMPTY_RE.test(trimmed) && targetNode.kind === 'notify') {
        const upstream = findBrokenUpstreamValueTarget(
          graph,
          targetId,
          ['title'],
          getGraphProbsByNode(),
        )
        if (upstream) {
          return {
            ...problem,
            nodeId: upstream.nodeId,
            ...(upstream.message ? { message: upstream.message } : {}),
          }
        }
      }
      if (targetId !== problem.nodeId) {
        return { ...problem, nodeId: targetId }
      }
    }
    return problem
  })
}

export function mapProblemsToNodes(
  graph: FlowGraph,
  problems: readonly FlowProblem[],
  ruleMap?: readonly CompiledRuleNodeMap[],
  functionMap?: Readonly<Record<string, CompiledFunctionNodeMap>>,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): {
  byNode: Record<string, FlowProblem[]>
  global: FlowProblem[]
} {
  const byNode: Record<string, FlowProblem[]> = {}
  const global: FlowProblem[] = []
  const push = (id: string, problem: FlowProblem): void => {
    const list = byNode[id]
    if (list) list.push(problem)
    else byNode[id] = [problem]
  }

  let resolvedRuleMap = ruleMap
  let resolvedFnMap = functionMap
  if (!resolvedRuleMap || !resolvedFnMap) {
    const compiled = compileFlowWithMap(graph, values, catalog)
    resolvedRuleMap = resolvedRuleMap ?? compiled.ruleNodeMap
    resolvedFnMap = resolvedFnMap ?? compiled.functionNodeMap
  }
  const graphRoot = firstFlowRootNodeId(graph)
  const getGraphProbsByNode = (): Map<string, FlowProblem[]> =>
    getCachedGraphProblemsByNode(graph, values, catalog)

  for (const problem of problems) {
    if (problem.nodeId && graph.nodes[problem.nodeId]) {
      push(
        refineProblemTargetNodeId(
          graph,
          problem.nodeId,
          problem,
          getGraphProbsByNode(),
        ),
        problem,
      )
      continue
    }
    if (problem.function) {
      const fnEntry = resolvedFnMap[problem.function]
      if (fnEntry) {
        const targetId =
          problem.part === 'action'
            ? (fnEntry.actionIds[problem.index] ?? fnEntry.entryNodeId)
            : fnEntry.entryNodeId
        if (targetId && graph.nodes[targetId]) {
          push(
            refineProblemTargetNodeId(
              graph,
              targetId,
              problem,
              getGraphProbsByNode(),
            ),
            problem,
          )
          continue
        }
      }
    }
    const entry =
      problem.rule !== undefined ? resolvedRuleMap[problem.rule] : undefined
    if (!entry) {
      if (
        problem.part === 'definition' &&
        graphRoot &&
        (NEEDS_ACTION_RE.test(problem.message.trim()) ||
          /connect a trigger|connect at least one set value/i.test(
            problem.message,
          ))
      ) {
        push(graphRoot, problem)
      } else {
        global.push(problem)
      }
      continue
    }
    const fallbackRoot = entry.triggerIds[0] ?? graphRoot
    if (problem.part === 'header' || problem.part === 'definition') {
      if (fallbackRoot) push(fallbackRoot, problem)
      else global.push(problem)
      continue
    }
    if (problem.part === 'condition') {
      const targetId =
        entry.conditionIds[problem.index] ??
        entry.conditionIds[0] ??
        fallbackRoot
      if (targetId) push(targetId, problem)
      else global.push(problem)
      continue
    }
    if (problem.part === 'action') {
      const targetId = entry.actionIds[problem.index] ?? fallbackRoot
      if (targetId) {
        push(
          refineProblemTargetNodeId(
            graph,
            targetId,
            problem,
            getGraphProbsByNode(),
          ),
          problem,
        )
      } else {
        global.push(problem)
      }
      continue
    }
    global.push(problem)
  }
  return { byNode, global }
}

export interface ErrorScope {
  nodeIds: ReadonlySet<string>
  edgeIds: ReadonlySet<string>
}

function traceBoolPathsBetween(
  graph: FlowGraph,
  startIds: ReadonlySet<string>,
  endId: string,
): { nodeIds: Set<string>; edgeIds: Set<string> } {
  const nodeIds = new Set<string>()
  const edgeIds = new Set<string>()
  if (startIds.size === 0 || !graph.nodes[endId]) return { nodeIds, edgeIds }
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  const canReachEnd = new Set<string>([endId])
  const revQueue: string[] = [endId]
  for (let head = 0; head < revQueue.length; head += 1) {
    const cur = revQueue[head]
    const incomingBool = edgeIndex.inBoolByNode.get(cur)
    if (!incomingBool) continue
    for (const e of incomingBool) {
      if (!isControlFlowEdge(graph, e)) continue
      if (!canReachEnd.has(e.fromNodeId)) {
        canReachEnd.add(e.fromNodeId)
        revQueue.push(e.fromNodeId)
      }
    }
  }

  const fwdQueue: string[] = []
  for (const s of startIds) {
    if (canReachEnd.has(s)) {
      nodeIds.add(s)
      fwdQueue.push(s)
    }
  }
  for (let head = 0; head < fwdQueue.length; head += 1) {
    const cur = fwdQueue[head]
    const outgoingBool = edgeIndex.outBoolByNode.get(cur)
    if (!outgoingBool) continue
    for (const e of outgoingBool) {
      if (!isControlFlowEdge(graph, e)) continue
      if (!canReachEnd.has(e.toNodeId)) continue
      edgeIds.add(e.id)
      if (!nodeIds.has(e.toNodeId)) {
        nodeIds.add(e.toNodeId)
        fwdQueue.push(e.toNodeId)
      }
    }
  }
  return { nodeIds, edgeIds }
}

function isCrossPageValueRef(
  ref: ValueRef | null,
  values: ExpressionValues,
): boolean {
  if (ref?.kind !== 'page_value') return false
  const ownDoc = values.values.find(
    (v) => v.node === 'value' && typeof v.attrs.doc === 'string',
  )?.attrs.doc
  if (ref.attrs.doc && ownDoc && ref.attrs.doc !== ownDoc) {
    return true
  }
  const hit = findVariableByAttrs(ref.attrs, values)
  const handle = hit?.variable?.handle
  if (!handle) return false
  if (handle.kind === 'property' && handle.document) return true
  if (handle.kind === 'list' && !handle.in_page) return true
  return false
}

function isDataEdgeInvalid(
  graph: FlowGraph,
  edge: FlowEdge,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
): boolean {
  if (edge.kind !== 'data') return false
  const toNode = graph.nodes[edge.toNodeId]
  const fromNode = graph.nodes[edge.fromNodeId]
  if (!toNode || !fromNode) return false

  const fromRef = edgeSourceValueRef(graph, edge)
  const fromType = resolvePortOutputType(
    fromNode,
    edge.fromPortId,
    graph,
    values,
    catalog,
  )

  if (
    (toNode.kind === 'set' || toNode.kind === 'append') &&
    edge.toPortId === 'target'
  ) {
    if (!fromRef) return true
    const resolvedTarget = valueRefToRuleTarget(fromRef, toNode.kind, values, {
      parentLoopId: toNode.parentLoopId,
      loopReadOnly: toNode.parentLoopId
        ? isLoopReadOnly(graph, toNode.parentLoopId)
        : false,
    })
    return resolvedTarget === null
  }

  if (
    toNode.kind === 'value_source' &&
    toNode.value?.kind === 'template' &&
    edge.toPortId.startsWith('input:') &&
    fromType &&
    isNonInterpolatableType(fromType)
  ) {
    return true
  }

  const toExpected = resolvePortExpectedType(
    toNode,
    edge.toPortId,
    graph,
    values,
    catalog,
  )
  if (fromType && toExpected) {
    const clearSetAllowed =
      ((toNode.kind === 'set' && edge.toPortId === 'value') ||
        (toNode.kind === 'value_source' && edge.toPortId === 'set')) &&
      fromNode.kind === 'value_source' &&
      fromNode.value?.kind === 'clear'
    const durationAbsAllowed =
      toNode.kind === 'transform' &&
      toNode.config.kind === 'math' &&
      toNode.config.op === 'abs' &&
      edge.toPortId === 'left' &&
      fromType.type === 'duration'
    if (
      !clearSetAllowed &&
      !durationAbsAllowed &&
      !isTypeCompatible(fromType, toExpected)
    ) {
      return true
    }
  }

  const triggerSpecRefs = upstreamTriggerSpecificRefs(graph, edge.fromNodeId)
  if (triggerSpecRefs.length > 0) {
    const targetTriggers = upstreamTriggerIds(graph, edge.toNodeId)
    if (targetTriggers.length > 0) {
      const scope = triggerScopeOf(graph, edge.toNodeId, values)
      if (!scope) return true
      for (const sr of triggerSpecRefs) {
        if (
          sr.kind === 'page_value' &&
          sr.of !== undefined &&
          !sameValueAttrs(sr.attrs, scope.attrs)
        ) {
          return true
        }
      }
    }
  }

  return false
}

export function errorScopeForProblem(
  graph: FlowGraph,
  problem: AutomationProblem,
  ruleMap: readonly CompiledRuleNodeMap[],
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
  functionMap?: Readonly<Record<string, CompiledFunctionNodeMap>>,
): ErrorScope {
  const nodeIds = new Set<string>()
  const edgeIds = new Set<string>()

  const entry = problem.rule !== undefined ? ruleMap[problem.rule] : undefined
  const graphRoot = firstFlowRootNodeId(graph)
  const getGraphProbsByNode = (): Map<string, FlowProblem[]> =>
    getCachedGraphProblemsByNode(graph, values, catalog)
  let primaryId: string | undefined
  if (problem.nodeId && graph.nodes[problem.nodeId]) {
    primaryId = refineProblemTargetNodeId(
      graph,
      problem.nodeId,
      problem,
      getGraphProbsByNode(),
    )
  } else if (problem.function && functionMap?.[problem.function]) {
    const fnEntry = functionMap[problem.function]
    const rawId =
      problem.part === 'action'
        ? (fnEntry.actionIds[problem.index] ?? fnEntry.entryNodeId)
        : fnEntry.entryNodeId
    primaryId = rawId
      ? refineProblemTargetNodeId(graph, rawId, problem, getGraphProbsByNode())
      : undefined
  } else if (entry) {
    const fallbackRoot = entry.triggerIds[0] ?? graphRoot
    if (problem.part === 'header' || problem.part === 'definition') {
      primaryId = fallbackRoot
    } else if (problem.part === 'condition') {
      primaryId =
        entry.conditionIds[problem.index] ??
        entry.conditionIds[0] ??
        fallbackRoot
    } else if (problem.part === 'action') {
      const rawId = entry.actionIds[problem.index] ?? fallbackRoot
      primaryId = rawId
        ? refineProblemTargetNodeId(
            graph,
            rawId,
            problem,
            getGraphProbsByNode(),
          )
        : undefined
    }
  } else if (
    problem.part === 'definition' &&
    graphRoot &&
    (NEEDS_ACTION_RE.test(problem.message.trim()) ||
      /connect a trigger|connect at least one set value/i.test(problem.message))
  ) {
    primaryId = graphRoot
  }

  if (primaryId && graph.nodes[primaryId]) {
    nodeIds.add(primaryId)
  }

  const msg = problem.message
  const primaryNode = primaryId ? graph.nodes[primaryId] : undefined

  const addDataEdgeAndSource = (e: FlowEdge | undefined): void => {
    if (!e) return
    edgeIds.add(e.id)
    if (graph.nodes[e.fromNodeId]) nodeIds.add(e.fromNodeId)
  }
  if (
    /old\(|added\(|removed\(|edited\(|single trigger|shared trigger|same value|watched trigger/i.test(
      msg,
    )
  ) {
    const candidates = primaryId
      ? [primaryId]
      : [...(entry?.conditionIds ?? []), ...(entry?.actionIds ?? [])]
    for (const cid of candidates) {
      nodeIds.add(cid)
      for (const e of getFlowEdgeIndex(graph.edges).inDataByNode.get(cid) ??
        EMPTY_FLOW_EDGES) {
        if (upstreamTriggerSpecificRefs(graph, e.fromNodeId).length > 0) {
          addDataEdgeAndSource(e)
        }
      }
      const trigs = new Set(upstreamTriggerIds(graph, cid))
      const traced = traceBoolPathsBetween(graph, trigs, cid)
      for (const id of traced.nodeIds) nodeIds.add(id)
      for (const id of traced.edgeIds) edgeIds.add(id)
    }
  }
  if (/schedule.*only|another page|cross-page/i.test(msg)) {
    const trigIds = new Set<string>(
      entry?.triggerIds ??
        (primaryId ? upstreamTriggerIds(graph, primaryId) : []),
    )
    for (const tid of trigIds) nodeIds.add(tid)
    const ruleNodes = new Set<string>([
      ...(entry?.conditionIds ?? []),
      ...(entry?.actionIds ?? []),
      ...(primaryId ? [primaryId] : []),
    ])
    for (const nid of ruleNodes) {
      for (const e of getFlowEdgeIndex(graph.edges).inDataByNode.get(nid) ??
        EMPTY_FLOW_EDGES) {
        if (isCrossPageValueRef(edgeSourceValueRef(graph, e), values)) {
          nodeIds.add(nid)
          addDataEdgeAndSource(e)
          const traced = traceBoolPathsBetween(graph, trigIds, nid)
          for (const id of traced.nodeIds) nodeIds.add(id)
          for (const id of traced.edgeIds) edgeIds.add(id)
        }
      }
    }
  }
  if (
    /same (value|target)|two rules|already written|more than one rule|writes to the same/i.test(
      msg,
    )
  ) {
    const collidingSets = new Set<string>()
    const targetKeys = new Set<string>()
    const checkSet = (nid: string) => {
      const n = graph.nodes[nid]
      if (!n) return
      let t: RuleTarget | null = null
      if (n.kind === 'set') {
        t = effectiveActionTarget(graph, n, values)
      } else if (
        n.kind === 'value_source' &&
        isReferenceWriteGate(graph, n, values) &&
        (referenceWriteActionKind(graph, n) ?? n.writeOp ?? 'set') === 'set'
      ) {
        t = valueRefToRuleTarget(n.ref, 'set', values)
      }
      if (!t || 'item' in t) return
      const key = JSON.stringify(t)
      targetKeys.add(key)
      collidingSets.add(nid)
    }
    if (primaryId) checkSet(primaryId)
    for (const aid of entry?.actionIds ?? []) checkSet(aid)
    if (targetKeys.size > 0) {
      for (const n of Object.values(graph.nodes)) {
        let t: RuleTarget | null = null
        if (n.kind === 'set') {
          t = effectiveActionTarget(graph, n, values)
        } else if (
          n.kind === 'value_source' &&
          isReferenceWriteGate(graph, n, values) &&
          (referenceWriteActionKind(graph, n) ?? n.writeOp ?? 'set') === 'set'
        ) {
          t = valueRefToRuleTarget(n.ref, 'set', values)
        }
        if (!t || 'item' in t) continue
        if (targetKeys.has(JSON.stringify(t))) {
          collidingSets.add(n.id)
        }
      }
    }
    for (const sid of collidingSets) {
      nodeIds.add(sid)
      addDataEdgeAndSource(incomingDataEdge(graph, sid, 'target'))
      for (const e of getFlowEdgeIndex(graph.edges).inBoolByNode.get(sid) ??
        EMPTY_FLOW_EDGES) {
        if (isControlFlowEdge(graph, e)) {
          edgeIds.add(e.id)
          nodeIds.add(e.fromNodeId)
        }
      }
    }
  }
  if (
    /cycle|watches.*writes|writes.*watched|trigger.*itself|self-loop|infinite/i.test(
      msg,
    )
  ) {
    const trigIds = new Set<string>(
      entry?.triggerIds ??
        (primaryNode?.kind === 'trigger'
          ? [primaryNode.id]
          : primaryId
            ? upstreamTriggerIds(graph, primaryId)
            : []),
    )
    for (const tid of trigIds) nodeIds.add(tid)
    const writers = (entry?.actionIds ?? []).filter((aid) => {
      const n = graph.nodes[aid]
      return (
        n?.kind === 'set' ||
        n?.kind === 'append' ||
        isReferenceWriteGate(graph, n, values)
      )
    })
    for (const wid of writers) {
      nodeIds.add(wid)
      addDataEdgeAndSource(incomingDataEdge(graph, wid, 'target'))
      const traced = traceBoolPathsBetween(graph, trigIds, wid)
      for (const id of traced.nodeIds) nodeIds.add(id)
      for (const id of traced.edgeIds) edgeIds.add(id)
    }
  }
  if (
    /plugin.*schedule|only.*schedule|command.*schedule|scheduled rule|scheduled trigger/i.test(
      msg,
    )
  ) {
    const callIds = new Set<string>()
    if (
      primaryNode?.kind === 'call' ||
      (primaryNode?.kind === 'transform' &&
        primaryNode.config.kind === 'plugin_query')
    ) {
      callIds.add(primaryNode.id)
    }
    for (const aid of entry?.actionIds ?? []) {
      if (graph.nodes[aid]?.kind === 'call') callIds.add(aid)
    }
    for (const cid of callIds) {
      nodeIds.add(cid)
      const valTrigs = new Set(
        upstreamTriggerIds(graph, cid).filter((tid) => {
          const t = graph.nodes[tid]
          return (
            t?.kind === 'trigger' &&
            t.events.some((ev) => isDeviceSideTriggerEvent(ev))
          )
        }),
      )
      const traced = traceBoolPathsBetween(graph, valTrigs, cid)
      for (const id of traced.nodeIds) nodeIds.add(id)
      for (const id of traced.edgeIds) edgeIds.add(id)
    }
  }
  if (/read-only|removed\(/i.test(msg)) {
    const loopId = isLoopContainerNode(primaryNode)
      ? primaryNode.id
      : primaryNode?.parentLoopId
    if (loopId && graph.nodes[loopId]) {
      nodeIds.add(loopId)
      addDataEdgeAndSource(incomingDataEdge(graph, loopId, 'list'))
    }
  }
  if (/Connect When after /i.test(msg) && primaryId) {
    for (const {
      producer,
      nodeIds: pNodes,
      edgeIds: pEdges,
    } of directUpstreamCausalProducers(graph, primaryId, values)) {
      if (
        nodeHasUpstreamFlowRoot(graph, producer.id) &&
        !canReachControlFlow(graph, producer.id, primaryId)
      ) {
        for (const nid of pNodes) nodeIds.add(nid)
        for (const eid of pEdges) edgeIds.add(eid)
      }
    }
  }
  if (primaryId && primaryNode) {
    for (const e of getFlowEdgeIndex(graph.edges).inDataByNode.get(primaryId) ??
      EMPTY_FLOW_EDGES) {
      if (isDataEdgeInvalid(graph, e, values, catalog)) {
        addDataEdgeAndSource(e)
      }
    }
    if (edgeIds.size === 0) {
      if (primaryNode.kind === 'set' || primaryNode.kind === 'append') {
        if (/target|list|checklist|writable|read-only/i.test(msg)) {
          addDataEdgeAndSource(incomingDataEdge(graph, primaryId, 'target'))
        } else if (
          /value|item|type|expected|mismatch|boolean|integer|float|string|record|checked|label|entry|cannot|assign|append/i.test(
            msg,
          )
        ) {
          for (const e of incomingDataEdges(graph, primaryId, 'value')) {
            addDataEdgeAndSource(e)
          }
        }
      } else if (primaryNode.kind === 'notify') {
        if (/recipient|user|list|type|expected|mismatch/i.test(msg)) {
          for (const e of incomingDataEdges(graph, primaryId, 'recipient')) {
            addDataEdgeAndSource(e)
          }
        }
        if (/link|page|reference|type|expected|mismatch/i.test(msg)) {
          for (const e of incomingDataEdges(graph, primaryId, 'link')) {
            addDataEdgeAndSource(e)
          }
        }
      } else if (isReferenceWriteGate(graph, primaryNode, values)) {
        if (
          /value|item|type|expected|mismatch|boolean|integer|float|string|record|checked|label|entry|cannot|assign|append/i.test(
            msg,
          )
        ) {
          const writeEdges = [
            ...incomingDataEdges(graph, primaryId, 'set'),
            ...incomingDataEdges(graph, primaryId, 'append'),
          ]
          for (const e of writeEdges) addDataEdgeAndSource(e)
        }
      } else if (primaryNode.kind === 'condition') {
        if (
          /type|expected|mismatch|operator|compare|list|record|boolean|number|string/i.test(
            msg,
          )
        ) {
          addDataEdgeAndSource(incomingDataEdge(graph, primaryId, 'left'))
          for (const e of incomingDataEdges(graph, primaryId, 'right')) {
            addDataEdgeAndSource(e)
          }
        }
      } else if (primaryNode.kind === 'transform') {
        if (
          /type|expected|mismatch|list|record|field|number|string|date|time|index/i.test(
            msg,
          )
        ) {
          addDataEdgeAndSource(incomingDataEdge(graph, primaryId, 'source'))
        }
      } else if (isLoopContainerNode(primaryNode)) {
        if (/list|type|expected|mismatch/i.test(msg)) {
          addDataEdgeAndSource(incomingDataEdge(graph, primaryId, 'list'))
        }
        if (
          primaryNode.kind === 'map_list' &&
          /map end|output|result|type|expected|mismatch/i.test(msg)
        ) {
          const endNode = findLoopEndNode(graph, primaryId)
          if (endNode) {
            addDataEdgeAndSource(incomingDataEdge(graph, endNode.id, 'result'))
          }
        }
      }
    }
  }
  for (const e of graph.edges) {
    if (nodeIds.has(e.fromNodeId) && nodeIds.has(e.toNodeId)) {
      edgeIds.add(e.id)
    }
  }

  return { nodeIds, edgeIds }
}

export function errorHighlightsForGraph(
  graph: FlowGraph,
  problems: readonly AutomationProblem[],
  ruleMap: readonly CompiledRuleNodeMap[],
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
  functionMap?: Readonly<Record<string, CompiledFunctionNodeMap>>,
): {
  nodeIds: ReadonlySet<string>
  edgeIds: ReadonlySet<string>
  byProblem: readonly ErrorScope[]
} {
  const nodeIds = new Set<string>()
  const edgeIds = new Set<string>()
  const byProblem: ErrorScope[] = []

  for (const problem of problems) {
    const scope = errorScopeForProblem(
      graph,
      problem,
      ruleMap,
      values,
      catalog,
      functionMap,
    )
    byProblem.push(scope)
    for (const id of scope.nodeIds) nodeIds.add(id)
    for (const id of scope.edgeIds) edgeIds.add(id)
  }

  return { nodeIds, edgeIds, byProblem }
}

export function aggregatedProblemsForScope(
  graph: FlowGraph,
  mapNodeId: string,
  byNode: Readonly<Record<string, readonly FlowProblem[]>>,
): FlowProblem[] {
  const out: FlowProblem[] = []
  const own = byNode[mapNodeId]
  if (own) out.push(...own)
  for (const [nid, list] of Object.entries(byNode)) {
    if (nid === mapNodeId || list.length === 0) continue
    if (mapAncestorIds(graph, nid).includes(mapNodeId)) {
      out.push(...list)
    }
  }
  return out
}
