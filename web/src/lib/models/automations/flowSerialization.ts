/**
 * Lossless `StoredFlowGraph` serialization and deserialization (`DR-0077`,
 * `FR-AUTO-237`).
 */

import {
  type ConcurrencyPolicy,
  type DslType,
  normalizeConcurrencyPolicy,
  type PluginCatalog,
} from './automations'
import type { ExpressionValues } from './expressionValues'
import {
  canReachControlFlow,
  findLoopEndNode,
  findLoopStartNode,
  findMapInputNode,
  hasWhenGatePort,
  isConditionBearingBoolNode,
  isControlFlowEdge,
  isItemTarget,
  isReferenceWriteGate,
  nodeHasUpstreamFlowRoot,
  resolveMapListOutputType,
  resolveTransformOutputType,
} from './flowTypeResolver'
import {
  type ConditionNode,
  type ConditionRow,
  compareNodeIds,
  createEmptyConditionRow,
  type FilterListNode,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  isCausalOperationNode,
  isLoopContainerNode,
  type LogicGateNode,
  type LogicGateOp,
  MAX_FLOW_NESTING_DEPTH,
  type MapPassInput,
  makeEdgeId,
  mapAncestorIds,
  mapNestingDepth,
  nodeNumericId,
  type SlotValue,
  type TransformConfig,
  type TriggerEvent,
  type ValueRef,
} from './flowTypes'
import {
  FLOW_SCHEMA_VERSION,
  MAX_FLOW_NODES,
  MAX_UI_COORD,
  MIN_UI_COORD,
  type NodePosition,
  type RuleTarget,
  type StoredFlowEdge,
  type StoredFlowGraph,
  type StoredFlowNode,
  sanitizeFlowGraph,
} from './rulesDraft'

// ---------------------------------------------------------------------------
// Lossless `StoredFlowGraph` Serialization & Deserialization (DR-0077)
// ---------------------------------------------------------------------------

function normalizePos(pos: NodePosition): NodePosition {
  const clamp = (n: number): number => {
    if (!Number.isFinite(n)) return 0
    const clamped = Math.max(MIN_UI_COORD, Math.min(MAX_UI_COORD, n))
    const rounded = Math.round(clamped * 10) / 10
    return Object.is(rounded, -0) ? 0 : rounded
  }
  return { x: clamp(pos.x), y: clamp(pos.y) }
}

function serializeNodeData(node: FlowNode): Record<string, unknown> {
  switch (node.kind) {
    case 'trigger':
      return { events: node.events }
    case 'formula_source':
      return { watches: node.watches }
    case 'value_source': {
      let cleanValue = node.value
      if (cleanValue?.kind === 'template' && 'resolvedInputs' in cleanValue) {
        const { resolvedInputs: _drop, ...rest } = cleanValue
        cleanValue = rest
      }
      return {
        ref: node.ref,
        ...(cleanValue !== undefined ? { value: cleanValue } : {}),
        ...(node.recordType !== undefined
          ? { recordType: node.recordType }
          : {}),
        ...(node.writeOp !== undefined ? { writeOp: node.writeOp } : {}),
        ...(node.writeValue !== undefined && node.writeValue.kind !== 'empty'
          ? { writeValue: node.writeValue }
          : {}),
      }
    }
    case 'condition':
      return { row: node.row }
    case 'logic_gate':
      return { op: node.op, inputCount: node.inputCount }
    case 'transform':
      return {
        config: node.config,
        ...(node.label ? { label: node.label } : {}),
        ...(node.outputType ? { outputType: node.outputType } : {}),
      }
    case 'map_list':
    case 'filter_list':
      return {
        list: node.list,
        itemName: node.itemName,
        bodyNodeIds: node.bodyNodeIds,
        ...(node.passInputs && node.passInputs.length > 0
          ? { passInputs: node.passInputs }
          : {}),
        ...(node.label ? { label: node.label } : {}),
        ...(node.outputType ? { outputType: node.outputType } : {}),
      }
    case 'loop_start':
      return {}
    case 'map_input':
      return { inputId: node.inputId }
    case 'loop_end':
      return {
        ...(node.result !== undefined ? { result: node.result } : {}),
      }
    case 'set':
    case 'append':
      return {
        target: node.target,
        value: node.value,
      }
    case 'call':
      return {
        pluginInstallationId: node.pluginInstallationId,
        functionName: node.functionName,
        args: node.args,
        as: node.as,
        ...(node.rawXml !== undefined ? { rawXml: node.rawXml } : {}),
      }
  }
}

/**
 * Serializes a `FlowGraph` into the bounded `StoredFlowGraph` persistence
 * contract (`DR-0077`, `FR-AUTO-237`), preserving exact node IDs, positions,
 * payloads, and explicit port-to-port edges.
 */
export function serializeFlowGraph(
  graph: FlowGraph,
): StoredFlowGraph | undefined {
  const sortedNodes = Object.values(graph.nodes).sort((a, b) =>
    compareNodeIds(a.id, b.id),
  )
  const nodes: StoredFlowNode[] = sortedNodes.map((node) => ({
    id: node.id,
    kind: node.kind,
    pos: normalizePos(node.pos),
    ...(node.parentLoopId ? { parentLoopId: node.parentLoopId } : {}),
    data: serializeNodeData(node),
  }))
  const edges: StoredFlowEdge[] = graph.edges.map((e) => ({
    id: e.id,
    kind: e.kind,
    fromNodeId: e.fromNodeId,
    fromPortId: e.fromPortId,
    toNodeId: e.toNodeId,
    toPortId: e.toPortId,
  }))
  return sanitizeFlowGraph({
    v: FLOW_SCHEMA_VERSION,
    mode: graph.mode,
    nodes,
    edges,
  })
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return !!val && typeof val === 'object' && !Array.isArray(val)
}

function deserializeNode(entry: StoredFlowNode): FlowNode | null {
  const d = isPlainRecord(entry.data) ? entry.data : {}
  const base = {
    id: entry.id,
    pos: normalizePos(entry.pos),
    ...(entry.parentLoopId ? { parentLoopId: entry.parentLoopId } : {}),
  }
  switch (entry.kind) {
    case 'trigger':
      return {
        ...base,
        category: 'trigger',
        kind: 'trigger',
        events: Array.isArray(d.events) ? (d.events as TriggerEvent[]) : [],
      }
    case 'formula_source':
      return {
        ...base,
        category: 'formula',
        kind: 'formula_source',
        watches: Array.isArray(d.watches)
          ? d.watches.filter((w): w is string => typeof w === 'string')
          : [],
      }
    case 'value_source':
      return {
        ...base,
        category: 'value_source',
        kind: 'value_source',
        ref: isPlainRecord(d.ref)
          ? (d.ref as ValueRef)
          : { kind: 'clock', which: 'today' },
        ...(isPlainRecord(d.value) ? { value: d.value as SlotValue } : {}),
        ...(isPlainRecord(d.recordType)
          ? { recordType: d.recordType as DslType }
          : {}),
        ...(d.writeOp === 'set' || d.writeOp === 'append'
          ? { writeOp: d.writeOp }
          : {}),
        ...(isPlainRecord(d.writeValue)
          ? { writeValue: d.writeValue as SlotValue }
          : {}),
      }
    case 'condition':
      return {
        ...base,
        category: 'condition',
        kind: 'condition',
        row: isPlainRecord(d.row)
          ? (d.row as ConditionRow)
          : createEmptyConditionRow(0),
      }
    case 'logic_gate': {
      const op: LogicGateOp = d.op === 'or' || d.op === 'not' ? d.op : 'and'
      const rawCount =
        typeof d.inputCount === 'number' && Number.isFinite(d.inputCount)
          ? Math.round(d.inputCount)
          : op === 'not'
            ? 1
            : 2
      return {
        ...base,
        category: 'logic_gate',
        kind: 'logic_gate',
        op,
        inputCount: op === 'not' ? 1 : Math.max(2, rawCount),
      }
    }
    case 'transform': {
      const config = isPlainRecord(d.config)
        ? (d.config as TransformConfig)
        : ({ kind: 'expr', xml: '' } as TransformConfig)
      return {
        ...base,
        category: config.kind === 'plugin_query' ? 'plugin' : 'transform',
        kind: 'transform',
        ...(typeof d.label === 'string' && d.label.trim() !== ''
          ? { label: d.label }
          : {}),
        config,
        ...(isPlainRecord(d.outputType)
          ? { outputType: d.outputType as DslType }
          : {}),
      }
    }
    case 'map_list':
    case 'filter_list': {
      const passInputs: MapPassInput[] = Array.isArray(d.passInputs)
        ? d.passInputs
            .filter(
              (item): item is { id: string; key: string } =>
                isPlainRecord(item) &&
                typeof item.id === 'string' &&
                item.id.trim() !== '' &&
                typeof item.key === 'string',
            )
            .map((item) => ({ id: item.id, key: item.key }))
        : []
      return {
        ...base,
        category: 'transform',
        kind: entry.kind,
        ...(typeof d.label === 'string' && d.label.trim() !== ''
          ? { label: d.label }
          : {}),
        list: isPlainRecord(d.list) ? (d.list as SlotValue) : { kind: 'empty' },
        itemName:
          typeof d.itemName === 'string' && d.itemName.trim() !== ''
            ? d.itemName
            : 'item',
        bodyNodeIds: Array.isArray(d.bodyNodeIds)
          ? d.bodyNodeIds.filter((b): b is string => typeof b === 'string')
          : [],
        ...(passInputs.length > 0 ? { passInputs } : {}),
        ...(isPlainRecord(d.outputType)
          ? { outputType: d.outputType as DslType }
          : {}),
      }
    }
    case 'loop_start':
      if (!entry.parentLoopId) return null
      return {
        ...base,
        parentLoopId: entry.parentLoopId,
        category: 'trigger',
        kind: 'loop_start',
      }
    case 'map_input':
      if (!entry.parentLoopId || typeof d.inputId !== 'string' || !d.inputId) {
        return null
      }
      return {
        ...base,
        parentLoopId: entry.parentLoopId,
        category: 'value_source',
        kind: 'map_input',
        inputId: d.inputId,
      }
    case 'loop_end':
      if (!entry.parentLoopId) return null
      return {
        ...base,
        parentLoopId: entry.parentLoopId,
        category: 'transform',
        kind: 'loop_end',
        ...(isPlainRecord(d.result) ? { result: d.result as SlotValue } : {}),
      }
    case 'set':
    case 'append':
      return {
        ...base,
        category: 'action',
        kind: entry.kind,
        target: isPlainRecord(d.target) ? (d.target as RuleTarget) : null,
        value: isPlainRecord(d.value)
          ? (d.value as SlotValue)
          : { kind: 'empty' },
      }
    case 'call':
      return {
        ...base,
        category: 'plugin',
        kind: 'call',
        pluginInstallationId:
          typeof d.pluginInstallationId === 'string'
            ? d.pluginInstallationId
            : '',
        functionName: typeof d.functionName === 'string' ? d.functionName : '',
        args: Array.isArray(d.args) ? (d.args as SlotValue[]) : [],
        as: typeof d.as === 'string' ? d.as : '',
        ...(typeof d.rawXml === 'string' ? { rawXml: d.rawXml } : {}),
      }
    default:
      return null
  }
}

/**
 * Deserializes a persisted `StoredFlowGraph` directly into an interactive
 * `FlowGraph` with ZERO code-to-graph reconstruction (`DR-0077`, `FR-AUTO-237`).
 */
export function deserializeFlowGraph(
  stored: StoredFlowGraph,
  id: string,
  name: string,
  enabled: boolean,
  watches: readonly string[] = [],
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  concurrency?: ConcurrencyPolicy,
): FlowGraph {
  const nodes: Record<string, FlowNode> = {}
  let maxId = 0

  for (const entry of stored.nodes) {
    const parsed = deserializeNode(entry)
    if (!parsed) continue
    if (parsed.kind === 'formula_source' && watches.length > 0) {
      parsed.watches = [...watches]
    }
    nodes[parsed.id] = parsed
    const num = nodeNumericId(parsed.id)
    if (Number.isFinite(num) && num > maxId) maxId = num
  }

  // Validate recursive `map_list` / `filter_list` parent chains (depth <= MAX_FLOW_NESTING_DEPTH,
  // acyclic, and every parentLoopId names a `map_list` or `filter_list` node; `FR-AUTO-261`, `FR-AUTO-273`).
  const isValidParentChain = (node: FlowNode): boolean => {
    if (!node.parentLoopId) return true
    const seen = new Set<string>([node.id])
    let cur: string | undefined = node.parentLoopId
    let ancestors = 0
    while (cur) {
      if (seen.has(cur)) return false
      seen.add(cur)
      const parent: FlowNode | undefined = nodes[cur]
      if (!isLoopContainerNode(parent)) return false
      ancestors += 1
      if (isLoopContainerNode(node) && ancestors >= MAX_FLOW_NESTING_DEPTH) {
        return false
      }
      cur = parent.parentLoopId
    }
    return true
  }
  for (const node of Object.values(nodes)) {
    if (!isValidParentChain(node)) {
      if (
        node.kind === 'loop_start' ||
        node.kind === 'loop_end' ||
        node.kind === 'map_input'
      ) {
        delete nodes[node.id]
      } else {
        delete node.parentLoopId
      }
    }
  }
  // Remove any `map_input` whose `inputId` no longer exists on its parent container
  for (const node of Object.values(nodes)) {
    if (node.kind === 'map_input') {
      const parent = nodes[node.parentLoopId]
      const exists =
        isLoopContainerNode(parent) &&
        (parent.passInputs ?? []).some((p) => p.id === node.inputId)
      if (!exists) delete nodes[node.id]
    }
  }
  for (const node of Object.values(nodes)) {
    if (isLoopContainerNode(node)) {
      const seen = new Set<string>()
      node.bodyNodeIds = node.bodyNodeIds.filter((bid) => {
        if (bid === node.id || seen.has(bid)) return false
        const child = nodes[bid]
        if (
          !child ||
          child.kind === 'loop_start' ||
          child.kind === 'loop_end' ||
          child.kind === 'map_input' ||
          child.parentLoopId !== node.id
        ) {
          return false
        }
        seen.add(bid)
        return true
      })
      const extraChildren = Object.values(nodes)
        .filter(
          (child) =>
            child.parentLoopId === node.id &&
            child.kind !== 'loop_start' &&
            child.kind !== 'loop_end' &&
            child.kind !== 'map_input' &&
            !seen.has(child.id),
        )
        .sort((a, b) => compareNodeIds(a.id, b.id))
      for (const child of extraChildren) {
        seen.add(child.id)
        node.bodyNodeIds.push(child.id)
      }
    }
  }

  // Guarantee at least one root trigger/formula node if the stored graph was empty
  const hasRoot = Object.values(nodes).some(
    (n) => n.kind === 'trigger' || n.kind === 'formula_source',
  )
  if (!hasRoot) {
    const rootId = `n${maxId + 1}`
    maxId += 1
    nodes[rootId] =
      stored.mode === 'formula'
        ? {
            id: rootId,
            category: 'formula',
            kind: 'formula_source',
            pos: { x: 40, y: 40 },
            watches: [...watches],
          }
        : {
            id: rootId,
            category: 'trigger',
            kind: 'trigger',
            pos: { x: 40, y: 40 },
            events: [],
          }
  }

  const seenEdgeKey = new Set<string>()
  const edges: FlowEdge[] = []
  for (const e of stored.edges) {
    const fromN = nodes[e.fromNodeId]
    const toN = nodes[e.toNodeId]
    if (!fromN || !toN) continue
    // Migrate legacy persisted `'exec'` wires seamlessly to unified `'bool'` (`When`) wires.
    let kind: 'bool' | 'data'
    let fromPortId = e.fromPortId
    let toPortId = e.toPortId
    if (e.kind === 'exec') {
      kind = 'bool'
      fromPortId =
        fromN.kind === 'trigger' || fromN.kind === 'formula_source'
          ? 'out'
          : 'then'
      toPortId = 'gate'
    } else {
      kind = e.kind
    }
    const key = `${kind}:${e.fromNodeId}:${fromPortId}->${e.toNodeId}:${toPortId}`
    if (seenEdgeKey.has(key)) continue
    seenEdgeKey.add(key)
    edges.push({
      id: e.id,
      kind,
      fromNodeId: e.fromNodeId,
      fromPortId,
      toNodeId: e.toNodeId,
      toPortId,
    })
  }

  // Enforce 1 trigger event per Trigger block: if an older persisted `flow` stored >1
  // event on one Trigger node, split extra events into sibling Trigger blocks wired identically.
  for (const node of Object.values(nodes)) {
    if (node.kind !== 'trigger' || node.events.length <= 1) continue
    const extraEvents = node.events.slice(1)
    node.events = [node.events[0]]
    const outgoingWhen = edges.filter(
      (e) => e.kind === 'bool' && e.fromNodeId === node.id,
    )
    extraEvents.forEach((ev, idx) => {
      maxId += 1
      const siblingId = `n${maxId}`
      nodes[siblingId] = {
        id: siblingId,
        category: 'trigger',
        kind: 'trigger',
        pos: { x: node.pos.x, y: node.pos.y + 140 * (idx + 1) },
        events: [ev],
      }
      for (const oe of outgoingWhen) {
        edges.push({
          id: makeEdgeId(
            'bool',
            siblingId,
            oe.fromPortId,
            oe.toNodeId,
            oe.toPortId,
            edges,
          ),
          kind: 'bool',
          fromNodeId: siblingId,
          fromPortId: oe.fromPortId,
          toNodeId: oe.toNodeId,
          toPortId: oe.toPortId,
        })
      }
    })
  }

  // Ensure every `for_each` and `map_list` container has anchored `loop_start` and
  // `loop_end` child nodes; synthesize them for legacy stored flows (`FR-AUTO-253`,
  // `FR-AUTO-254`) and wire the default inner chain when synthesized.
  const pushSynthEdge = (
    kind: 'bool' | 'data',
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ): void => {
    const key = `${kind}:${fromNodeId}:${fromPortId}->${toNodeId}:${toPortId}`
    if (seenEdgeKey.has(key)) return
    seenEdgeKey.add(key)
    edges.push({
      id: makeEdgeId(kind, fromNodeId, fromPortId, toNodeId, toPortId, edges),
      kind,
      fromNodeId,
      fromPortId,
      toNodeId,
      toPortId,
    })
  }

  const loopContainers = Object.values(nodes)
    .filter(isLoopContainerNode)
    .sort((a, b) => compareNodeIds(a.id, b.id))

  for (const container of loopContainers) {
    let startNode = findLoopStartNode({ nodes }, container.id)
    let endNode = findLoopEndNode({ nodes }, container.id)
    const missingStart = !startNode
    const missingEnd = !endNode

    if (!startNode) {
      maxId += 1
      const startId = `n${maxId}`
      startNode = {
        id: startId,
        category: 'trigger',
        kind: 'loop_start',
        pos: { x: 40, y: 80 },
        parentLoopId: container.id,
      }
      nodes[startId] = startNode
    }
    if (!endNode) {
      maxId += 1
      const endId = `n${maxId}`
      endNode = {
        id: endId,
        category: 'transform',
        kind: 'loop_end',
        pos: { x: 560, y: 80 },
        parentLoopId: container.id,
        ...(container.kind === 'map_list' ? { result: { kind: 'empty' } } : {}),
      }
      nodes[endId] = endNode
    }

    // Ensure each attached pass-through input has a separate `map_input` block (`FR-AUTO-262`).
    ;(container.passInputs ?? []).forEach((inp, idx) => {
      if (!findMapInputNode({ nodes }, container.id, inp.id)) {
        maxId += 1
        const inputNodeId = `n${maxId}`
        nodes[inputNodeId] = {
          id: inputNodeId,
          category: 'value_source',
          kind: 'map_input',
          pos: { x: 40, y: 240 + idx * 120 },
          parentLoopId: container.id,
          inputId: inp.id,
        }
      }
    })

    if (
      container.kind === 'map_list' &&
      missingStart &&
      missingEnd &&
      container.bodyNodeIds.length === 0
    ) {
      pushSynthEdge('data', startNode.id, 'item', endNode.id, 'result')
    } else if (
      container.kind === 'filter_list' &&
      missingStart &&
      missingEnd &&
      container.bodyNodeIds.length === 0
    ) {
      pushSynthEdge('bool', startNode.id, 'always', endNode.id, 'keep')
    }
  }

  // FR-AUTO-268 (DR-0090): migrate legacy standalone root-canvas `set` and
  // `append` action cards onto writable page reference `ValueSourceNode` write
  // gates, merging dedicated target-only reference cards cleanly while keeping
  // shared-read reference cards untouched.
  const actionNodes = Object.values(nodes)
    .filter((n) => !n.parentLoopId && (n.kind === 'set' || n.kind === 'append'))
    .sort((a, b) => compareNodeIds(a.id, b.id))
  for (const action of actionNodes) {
    if (action.kind !== 'set' && action.kind !== 'append') continue
    const targetEdge = edges.find(
      (e) =>
        e.kind === 'data' &&
        e.toNodeId === action.id &&
        e.toPortId === 'target',
    )
    const wiredTargetNode = targetEdge
      ? nodes[targetEdge.fromNodeId]
      : undefined
    let targetRef: ValueRef | null = null
    if (
      wiredTargetNode?.kind === 'value_source' &&
      !wiredTargetNode.parentLoopId &&
      wiredTargetNode.value === undefined &&
      wiredTargetNode.ref.kind === 'page_value' &&
      wiredTargetNode.ref.of === undefined &&
      !wiredTargetNode.ref.path?.length &&
      !wiredTargetNode.ref.column &&
      !wiredTargetNode.ref.field &&
      Object.keys(wiredTargetNode.ref.attrs).length > 0
    ) {
      targetRef = wiredTargetNode.ref
    } else if (
      action.target &&
      !isItemTarget(action.target) &&
      Object.keys(action.target).length > 0
    ) {
      targetRef = { kind: 'page_value', attrs: { ...action.target } }
    }
    if (!targetRef) continue

    const targetPort = action.kind
    const hasValueWire = edges.some(
      (e) =>
        e.kind === 'data' &&
        e.toNodeId === action.id &&
        e.toPortId === 'value',
    )
    nodes[action.id] = {
      id: action.id,
      category: 'value_source',
      kind: 'value_source',
      pos: action.pos,
      ref: targetRef,
      writeOp: targetPort,
      ...(!hasValueWire && action.value.kind !== 'empty'
        ? { writeValue: action.value }
        : {}),
    }

    for (let i = edges.length - 1; i >= 0; i -= 1) {
      const e = edges[i]
      if (targetEdge && e.id === targetEdge.id) {
        edges.splice(i, 1)
        continue
      }
      if (e.kind === 'data' && e.toNodeId === action.id && e.toPortId === 'value') {
        edges[i] = { ...e, toPortId: targetPort }
      }
    }

    if (wiredTargetNode) {
      const stillReferenced = edges.some(
        (e) =>
          e.fromNodeId === wiredTargetNode.id ||
          e.toNodeId === wiredTargetNode.id,
      )
      if (!stillReferenced) {
        delete nodes[wiredTargetNode.id]
      }
    }
  }

  // FR-AUTO-266: upgrade any legacy inline `object_transform` field value
  // (`mode !== 'extract'`, `!row.fromField && !row.fromColumn`) into a visible
  // wired canvas block plugged into `field:<id>` so no field port hides a value.
  const objectTransforms = Object.values(nodes)
    .filter(
      (n) =>
        n.kind === 'transform' &&
        n.config.kind === 'object_transform' &&
        n.config.mode !== 'extract',
    )
    .sort((a, b) => compareNodeIds(a.id, b.id))
  for (const txNode of objectTransforms) {
    if (txNode.kind !== 'transform' || txNode.config.kind !== 'object_transform')
      continue
    const scopeKey = txNode.parentLoopId ?? ''
    const parentMap = txNode.parentLoopId
      ? nodes[txNode.parentLoopId]
      : undefined
    const placeFreeSourcePos = (rowIdx: number): NodePosition => {
      const prefX = Math.round((txNode.pos.x - 300) / 20) * 20
      let prefY = Math.round((txNode.pos.y + rowIdx * 100) / 20) * 20
      const scopePeers = Object.values(nodes).filter(
        (peer) => (peer.parentLoopId ?? '') === scopeKey,
      )
      for (let attempt = 0; attempt < 16; attempt += 1) {
        const collides = scopePeers.some(
          (peer) =>
            Math.abs(peer.pos.x - prefX) < 240 &&
            Math.abs(peer.pos.y - prefY) < 90,
        )
        if (!collides) break
        prefY += 100
      }
      return normalizePos({ x: prefX, y: prefY })
    }
    txNode.config.fields = txNode.config.fields.map((row, rowIdx) => {
      const portId = `field:${row.id}`
      const hasFieldWire = edges.some(
        (e) =>
          e.kind === 'data' && e.toNodeId === txNode.id && e.toPortId === portId,
      )
      if (hasFieldWire) {
        return row.value.kind === 'empty'
          ? row
          : { ...row, value: { kind: 'empty' as const } }
      }
      if (row.fromField || row.fromColumn || row.value.kind === 'empty') {
        return row
      }
      const val = row.value
      if (val.kind === 'ref') {
        if (val.ref.kind === 'transform_output') {
          const srcNode = nodes[val.ref.nodeId]
          if (srcNode && (srcNode.parentLoopId ?? '') === scopeKey) {
            const fromPort = val.ref.column
              ? `col_out:${val.ref.column}`
              : val.ref.field
                ? `field:${val.ref.field}`
                : 'out'
            pushSynthEdge('data', srcNode.id, fromPort, txNode.id, portId)
            return { ...row, value: { kind: 'empty' as const } }
          }
        } else if (val.ref.kind === 'item_field' && txNode.parentLoopId) {
          const startNode = findLoopStartNode({ nodes }, txNode.parentLoopId)
          if (startNode) {
            const fromPort = val.ref.column
              ? `col_out:${val.ref.column}`
              : val.ref.field
                ? `field:${val.ref.field}`
                : 'item'
            pushSynthEdge('data', startNode.id, fromPort, txNode.id, portId)
            return { ...row, value: { kind: 'empty' as const } }
          }
        } else {
          maxId += 1
          const sourceId = `n${maxId}`
          nodes[sourceId] = {
            id: sourceId,
            category: 'value_source',
            kind: 'value_source',
            pos: placeFreeSourcePos(rowIdx),
            ...(txNode.parentLoopId ? { parentLoopId: txNode.parentLoopId } : {}),
            ref: val.ref,
          }
          if (isLoopContainerNode(parentMap)) {
            parentMap.bodyNodeIds.push(sourceId)
          }
          pushSynthEdge('data', sourceId, 'out', txNode.id, portId)
          return { ...row, value: { kind: 'empty' as const } }
        }
      }
      // Literal, template, record, clear, or fallback ref -> visible constant ValueSourceNode
      maxId += 1
      const sourceId = `n${maxId}`
      nodes[sourceId] = {
        id: sourceId,
        category: 'value_source',
        kind: 'value_source',
        pos: placeFreeSourcePos(rowIdx),
        ...(txNode.parentLoopId ? { parentLoopId: txNode.parentLoopId } : {}),
        ref: { kind: 'clock', which: 'today' },
        value: val,
      }
      if (isLoopContainerNode(parentMap)) {
        parentMap.bodyNodeIds.push(sourceId)
      }
      pushSynthEdge('data', sourceId, 'out', txNode.id, portId)
      return { ...row, value: { kind: 'empty' as const } }
    })
  }

  const normalizedConcurrency = normalizeConcurrencyPolicy(concurrency)
  const graph: FlowGraph = {
    id,
    name,
    enabled,
    ...(normalizedConcurrency !== 'single'
      ? { concurrency: normalizedConcurrency }
      : {}),
    mode: stored.mode,
    nextId: Math.max(2, maxId + 1),
    nodes,
    edges,
  }

  // FR-AUTO-273 (DR-0091): idempotently migrate legacy `filter_rows` transforms
  // into first-class `Filter List` sub-canvas blocks.
  migrateLegacyFilterRows(graph)

  // FR-AUTO-267 (DR-0089): idempotently migrate pre-DR-0089 non-causal flows
  // into explicit root-canvas `When` -> `Then` chains without touching
  // already-causal graphs or unconnected draft blocks.
  migrateLegacyCausality(graph)

  // Refresh derived `outputType` on Transform, MapList, and FilterList nodes when live schema or catalog is available
  if (values || catalog) {
    for (const node of Object.values(graph.nodes)) {
      if (node.kind === 'transform') {
        node.outputType = resolveTransformOutputType(
          node,
          graph,
          values,
          catalog,
        )
      } else if (isLoopContainerNode(node)) {
        node.outputType = resolveMapListOutputType(node, graph, values, catalog)
      }
    }
  }

  return graph
}

function rewriteLegacyFilterItemLoopId(
  slot: SlotValue,
  itemName: string,
  loopId: string,
): SlotValue {
  if (slot.kind === 'ref' && slot.ref.kind === 'item_field') {
    if (!slot.ref.loopId && (slot.ref.item || 'item') === itemName) {
      return { kind: 'ref', ref: { ...slot.ref, loopId } }
    }
    return slot
  }
  if (slot.kind === 'template') {
    return {
      ...slot,
      segments: slot.segments.map((seg) =>
        seg.kind === 'ref' &&
        seg.ref.kind === 'item_field' &&
        !seg.ref.loopId &&
        (seg.ref.item || 'item') === itemName
          ? { kind: 'ref', ref: { ...seg.ref, loopId } }
          : seg,
      ),
    }
  }
  if (slot.kind === 'record') {
    const nextFields: Record<string, SlotValue> = {}
    for (const [k, v] of Object.entries(slot.fields)) {
      nextFields[k] = rewriteLegacyFilterItemLoopId(v, itemName, loopId)
    }
    return { kind: 'record', fields: nextFields }
  }
  return slot
}

/**
 * Losslessly upgrades legacy `filter_rows` `TransformNode`s (from persisted
 * pre-DR-0091 `StoredFlowGraph`s or decoded `.filter(|item| ...)` Rhai rules)
 * in-place into first-class `FilterListNode` sub-canvas blocks (`FR-AUTO-273`,
 * `DR-0091`).
 */
export function migrateLegacyFilterRows(graph: FlowGraph): void {
  const candidates = Object.values(graph.nodes)
    .filter((n) => n.kind === 'transform' && n.config.kind === 'filter_rows')
    .sort((a, b) => compareNodeIds(a.id, b.id))

  for (const tx of candidates) {
    if (tx.kind !== 'transform' || tx.config.kind !== 'filter_rows') continue
    if (
      tx.parentLoopId &&
      mapNestingDepth(graph, tx.parentLoopId) >= MAX_FLOW_NESTING_DEPTH
    ) {
      continue
    }
    const cfg = tx.config
    const rows = Array.isArray(cfg.predicate?.rows) ? cfg.predicate.rows : []
    const needed = 2 + rows.length + (rows.length > 1 ? 1 : 0)
    if (Object.keys(graph.nodes).length + needed > MAX_FLOW_NODES) {
      continue
    }

    const alloc = (): string => {
      const id = `n${graph.nextId}`
      graph.nextId += 1
      return id
    }

    const itemName =
      (typeof cfg.itemName === 'string' ? cfg.itemName.trim() : '') || 'item'
    const startId = alloc()
    const endId = alloc()

    const wiredSourceEdge = graph.edges.find(
      (e) => e.kind === 'data' && e.toNodeId === tx.id && e.toPortId === 'source',
    )
    if (wiredSourceEdge) {
      wiredSourceEdge.toPortId = 'list'
    }
    graph.edges = graph.edges.filter(
      (e) =>
        !(
          e.kind === 'data' &&
          e.toNodeId === tx.id &&
          e.toPortId === 'predicate'
        ),
    )

    const filterNode: FilterListNode = {
      id: tx.id,
      category: 'transform',
      kind: 'filter_list',
      pos: tx.pos,
      ...(tx.parentLoopId ? { parentLoopId: tx.parentLoopId } : {}),
      ...(tx.label ? { label: tx.label } : {}),
      list:
        !wiredSourceEdge && cfg.source
          ? { kind: 'ref', ref: cfg.source }
          : { kind: 'empty' },
      itemName,
      bodyNodeIds: [],
      ...(tx.outputType ? { outputType: tx.outputType } : {}),
    }
    graph.nodes[tx.id] = filterNode

    graph.nodes[startId] = {
      id: startId,
      category: 'trigger',
      kind: 'loop_start',
      pos: { x: 40, y: 120 },
      parentLoopId: tx.id,
    }
    graph.nodes[endId] = {
      id: endId,
      category: 'transform',
      kind: 'loop_end',
      pos: { x: rows.length > 1 ? 820 : 560, y: 120 },
      parentLoopId: tx.id,
    }

    const pushEdge = (
      kind: 'bool' | 'data',
      fromNodeId: string,
      fromPortId: string,
      toNodeId: string,
      toPortId: string,
    ): void => {
      graph.edges.push({
        id: makeEdgeId(kind, fromNodeId, fromPortId, toNodeId, toPortId, graph.edges),
        kind,
        fromNodeId,
        fromPortId,
        toNodeId,
        toPortId,
      })
    }

    const condIds: string[] = []
    rows.forEach((rawRow, idx) => {
      const condId = alloc()
      let nextRow: ConditionRow = rawRow
      let wireFromStartPort: string | null = null
      if (rawRow.kind === 'compare') {
        const leftRewritten = rewriteLegacyFilterItemLoopId(
          rawRow.left,
          itemName,
          tx.id,
        )
        const rightRewritten = rewriteLegacyFilterItemLoopId(
          rawRow.right,
          itemName,
          tx.id,
        )
        if (
          leftRewritten.kind === 'ref' &&
          leftRewritten.ref.kind === 'item_field' &&
          !leftRewritten.ref.old &&
          leftRewritten.ref.loopId === tx.id
        ) {
          wireFromStartPort = leftRewritten.ref.column
            ? `col_out:${leftRewritten.ref.column}`
            : leftRewritten.ref.field
              ? `field_out:${leftRewritten.ref.field}`
              : 'item'
          nextRow = {
            ...rawRow,
            left: { kind: 'empty' },
            right: rightRewritten,
          }
        } else {
          nextRow = {
            ...rawRow,
            left: leftRewritten,
            right: rightRewritten,
          }
        }
      }
      const condNode: ConditionNode = {
        id: condId,
        category: 'condition',
        kind: 'condition',
        pos: { x: 300, y: 120 + idx * 160 },
        parentLoopId: tx.id,
        row: nextRow,
      }
      graph.nodes[condId] = condNode
      condIds.push(condId)
      filterNode.bodyNodeIds.push(condId)
      if (wireFromStartPort) {
        pushEdge('data', startId, wireFromStartPort, condId, 'left')
      }
    })

    const targetEndPort = cfg.negated ? 'discard' : 'keep'
    if (condIds.length === 0) {
      pushEdge('bool', startId, 'always', endId, targetEndPort)
    } else if (condIds.length === 1) {
      pushEdge('bool', condIds[0], 'out', endId, targetEndPort)
    } else if (condIds.length > 1) {
      const gateId = alloc()
      const gateNode: LogicGateNode = {
        id: gateId,
        category: 'logic_gate',
        kind: 'logic_gate',
        pos: { x: 600, y: 120 },
        parentLoopId: tx.id,
        op: cfg.predicate.combinator === 'or' ? 'or' : 'and',
        inputCount: condIds.length,
      }
      graph.nodes[gateId] = gateNode
      filterNode.bodyNodeIds.push(gateId)
      condIds.forEach((cid, idx) => {
        pushEdge('bool', cid, 'out', gateId, `in:${idx}`)
      })
      pushEdge('bool', gateId, 'out', endId, targetEndPort)
    }
  }
}

function collectSlotTransformRefIds(
  slot: SlotValue | undefined,
  out: Set<string>,
): void {
  if (!slot) return
  if (slot.kind === 'ref') {
    if (slot.ref.kind === 'transform_output') out.add(slot.ref.nodeId)
  } else if (slot.kind === 'template') {
    for (const seg of slot.segments) {
      if (seg.kind === 'ref' && seg.ref.kind === 'transform_output') {
        out.add(seg.ref.nodeId)
      }
    }
  } else if (slot.kind === 'record') {
    for (const val of Object.values(slot.fields)) {
      collectSlotTransformRefIds(val, out)
    }
  } else if (slot.kind === 'conditional') {
    for (const row of slot.condition.rows) {
      if (row.kind === 'compare') {
        collectSlotTransformRefIds(row.left, out)
        collectSlotTransformRefIds(row.right, out)
      }
    }
    collectSlotTransformRefIds(slot.whenTrue, out)
    collectSlotTransformRefIds(slot.whenFalse, out)
  }
}

function directDataInputsOfNode(graph: FlowGraph, nodeId: string): string[] {
  const out = new Set<string>()
  for (const edge of graph.edges) {
    if (edge.kind === 'data' && edge.toNodeId === nodeId) {
      out.add(edge.fromNodeId)
    }
  }
  const node = graph.nodes[nodeId]
  if (!node) return [...out]
  const addRef = (ref: ValueRef | null | undefined) => {
    if (ref?.kind === 'transform_output') out.add(ref.nodeId)
  }
  switch (node.kind) {
    case 'value_source':
      if (node.value) collectSlotTransformRefIds(node.value, out)
      else addRef(node.ref)
      if (node.writeValue) collectSlotTransformRefIds(node.writeValue, out)
      break
    case 'condition':
      if (node.row.kind === 'compare') {
        collectSlotTransformRefIds(node.row.left, out)
        collectSlotTransformRefIds(node.row.right, out)
      }
      break
    case 'transform': {
      const cfg = node.config
      if (cfg.kind === 'filter_rows') {
        addRef(cfg.source)
        for (const row of cfg.predicate.rows) {
          if (row.kind === 'compare') {
            collectSlotTransformRefIds(row.left, out)
            collectSlotTransformRefIds(row.right, out)
          }
        }
      } else if (cfg.kind === 'column_aggregate') {
        addRef(cfg.source)
      } else if (cfg.kind === 'list_item') {
        addRef(cfg.source)
        collectSlotTransformRefIds(cfg.index, out)
      } else if (cfg.kind === 'object_transform') {
        addRef(cfg.source)
        for (const f of cfg.fields) collectSlotTransformRefIds(f.value, out)
      } else if (cfg.kind === 'math') {
        collectSlotTransformRefIds(cfg.left, out)
        collectSlotTransformRefIds(cfg.right, out)
        collectSlotTransformRefIds(cfg.min, out)
        collectSlotTransformRefIds(cfg.max, out)
      } else if (cfg.kind === 'date_calc') {
        collectSlotTransformRefIds(cfg.base, out)
        collectSlotTransformRefIds(cfg.amount, out)
      } else if (cfg.kind === 'string_op') {
        collectSlotTransformRefIds(cfg.input, out)
      } else if (cfg.kind === 'conditional') {
        if (cfg.condition) {
          for (const row of cfg.condition.rows) {
            if (row.kind === 'compare') {
              collectSlotTransformRefIds(row.left, out)
              collectSlotTransformRefIds(row.right, out)
            }
          }
        }
        collectSlotTransformRefIds(cfg.whenTrue, out)
        collectSlotTransformRefIds(cfg.whenFalse, out)
      } else if (cfg.kind === 'plugin_query') {
        for (const arg of cfg.args) collectSlotTransformRefIds(arg, out)
      }
      break
    }
    case 'map_list':
    case 'filter_list':
      collectSlotTransformRefIds(node.list, out)
      break
    case 'set':
    case 'append':
      collectSlotTransformRefIds(node.value, out)
      break
    case 'call':
      for (const arg of node.args) collectSlotTransformRefIds(arg, out)
      break
    default:
      break
  }
  return [...out]
}

/**
 * Idempotently upgrades pre-`DR-0089` persisted or hydrated `FlowGraph`s to
 * strict root-canvas `When` → `Then` causality (`FR-AUTO-267`):
 * 1. Connects `When`-wired legacy `Plugin Query` blocks lacking a `Then` wire
 *    to downstream root-canvas targets lacking a flow root.
 * 2. Wires upstream flow predecessors into floating pure `Condition` /
 *    `Logic Gate` guards (and `If / Else` predicate conditions) instead of
 *    bypassing them directly into consumers.
 * 3. Splices floating root-canvas `Transform` / `Map List` blocks (with zero
 *    control-flow wires) into the `When` → `Then` chain ahead of the causally
 *    active consumer(s) reading their output.
 *
 * Already-causal graphs and unconnected draft blocks are left completely
 * untouched.
 */
export function migrateLegacyCausality(graph: FlowGraph): void {
  const pushBoolEdge = (
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ): boolean => {
    if (fromNodeId === toNodeId) return false
    if (canReachControlFlow(graph, toNodeId, fromNodeId)) return false
    const exists = graph.edges.some(
      (e) =>
        e.kind === 'bool' &&
        e.fromNodeId === fromNodeId &&
        e.fromPortId === fromPortId &&
        e.toNodeId === toNodeId &&
        e.toPortId === toPortId,
    )
    if (exists) return false
    graph.edges.push({
      id: makeEdgeId(
        'bool',
        fromNodeId,
        fromPortId,
        toNodeId,
        toPortId,
        graph.edges,
      ),
      kind: 'bool',
      fromNodeId,
      fromPortId,
      toNodeId,
      toPortId,
    })
    return true
  }

  const removeEdges = (idsToRemove: ReadonlySet<string>): void => {
    if (idsToRemove.size === 0) return
    graph.edges = graph.edges.filter((e) => !idsToRemove.has(e.id))
  }

  const hasAnyCtrlEdge = (nodeId: string): boolean =>
    graph.edges.some(
      (e) =>
        isControlFlowEdge(graph, e) &&
        (e.fromNodeId === nodeId || e.toNodeId === nodeId),
    )

  const untriggeredLeafConditions = (rootId: string): string[] => {
    const leaves = new Set<string>()
    const visited = new Set<string>()
    const queue = [rootId]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined || visited.has(cur)) continue
      visited.add(cur)
      const n = graph.nodes[cur]
      if (!n || n.parentLoopId) continue
      if (n.kind === 'condition') {
        if (!nodeHasUpstreamFlowRoot(graph, n.id)) leaves.add(n.id)
        continue
      }
      if (n.kind === 'logic_gate') {
        for (const e of graph.edges) {
          if (isControlFlowEdge(graph, e) && e.toNodeId === n.id) {
            queue.push(e.fromNodeId)
          }
        }
      }
    }
    return [...leaves].sort(compareNodeIds)
  }

  // Phase 1: Legacy FR-AUTO-257 `Plugin Query` with `When` wired and 0 outgoing `Then` wires
  const rootPluginQueries = Object.values(graph.nodes)
    .filter(
      (n) =>
        !n.parentLoopId &&
        n.kind === 'transform' &&
        n.config.kind === 'plugin_query',
    )
    .sort((a, b) => compareNodeIds(a.id, b.id))

  for (const pq of rootPluginQueries) {
    if (!nodeHasUpstreamFlowRoot(graph, pq.id)) continue
    const hasOutCtrl = graph.edges.some(
      (e) => isControlFlowEdge(graph, e) && e.fromNodeId === pq.id,
    )
    if (hasOutCtrl) continue
    const targets = new Set<string>()
    const visited = new Set<string>([pq.id])
    const queue = [pq.id]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const edge of graph.edges) {
        if (edge.kind !== 'data' || edge.fromNodeId !== cur) continue
        const toNode = graph.nodes[edge.toNodeId]
        if (!toNode) continue
        const topId = toNode.parentLoopId
          ? (mapAncestorIds(graph, toNode.id)[0] ?? toNode.parentLoopId)
          : toNode.id
        const topNode = graph.nodes[topId]
        if (!topNode || topNode.parentLoopId) continue
        if (
          topNode.kind === 'condition' ||
          topNode.kind === 'logic_gate' ||
          topNode.kind === 'set' ||
          topNode.kind === 'append' ||
          topNode.kind === 'call' ||
          isReferenceWriteGate(graph, topNode)
        ) {
          if (!nodeHasUpstreamFlowRoot(graph, topNode.id)) {
            targets.add(topNode.id)
          }
          continue
        }
        const nextId = isLoopContainerNode(topNode) ? topNode.id : toNode.id
        if (!visited.has(nextId)) {
          visited.add(nextId)
          queue.push(nextId)
        }
      }
    }
    for (const tid of [...targets].sort(compareNodeIds)) {
      const tNode = graph.nodes[tid]
      if (!tNode) continue
      pushBoolEdge(
        pq.id,
        'then',
        tid,
        tNode.kind === 'logic_gate' ? 'in:0' : 'gate',
      )
    }
  }

  const maxPasses = Object.keys(graph.nodes).length + 6
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let changed = false

    // Phase 2a: Legacy floating pure `Condition` / `LogicGate` guards entering a
    // flow-rooted consumer alongside a direct bypass flow edge.
    const rootNodes = Object.values(graph.nodes)
      .filter((n) => !n.parentLoopId)
      .sort((a, b) => compareNodeIds(a.id, b.id))

    for (const consumer of rootNodes) {
      if (
        consumer.kind === 'trigger' ||
        consumer.kind === 'formula_source' ||
        (consumer.kind === 'value_source' &&
          !isReferenceWriteGate(graph, consumer)) ||
        consumer.kind === 'logic_gate'
      ) {
        continue
      }
      if (!nodeHasUpstreamFlowRoot(graph, consumer.id)) continue
      const inCtrl = graph.edges.filter(
        (e) => isControlFlowEdge(graph, e) && e.toNodeId === consumer.id,
      )
      const flowIn = inCtrl.filter((e) =>
        nodeHasUpstreamFlowRoot(graph, e.fromNodeId),
      )
      const pureGuardIn = inCtrl.filter(
        (e) =>
          !nodeHasUpstreamFlowRoot(graph, e.fromNodeId) &&
          isConditionBearingBoolNode(graph, e.fromNodeId),
      )
      if (flowIn.length === 0 || pureGuardIn.length === 0) continue
      const leaves = new Set<string>()
      for (const ge of pureGuardIn) {
        for (const lid of untriggeredLeafConditions(ge.fromNodeId)) {
          leaves.add(lid)
        }
      }
      if (leaves.size === 0) continue
      let addedAny = false
      for (const leaf of [...leaves].sort(compareNodeIds)) {
        for (const fe of flowIn) {
          if (pushBoolEdge(fe.fromNodeId, fe.fromPortId, leaf, 'gate')) {
            addedAny = true
          }
        }
      }
      if (addedAny) {
        removeEdges(new Set(flowIn.map((e) => e.id)))
        changed = true
      }
    }

    // Phase 2b: Legacy mixed `AND` logic gate (`Trigger -> AND.in:0`, floating `Cond -> AND.in:1`)
    for (const gate of rootNodes) {
      if (gate.kind !== 'logic_gate' || gate.op !== 'and') continue
      if (!nodeHasUpstreamFlowRoot(graph, gate.id)) continue
      const inCtrl = graph.edges.filter(
        (e) => isControlFlowEdge(graph, e) && e.toNodeId === gate.id,
      )
      const pureIn = inCtrl.filter(
        (e) =>
          !nodeHasUpstreamFlowRoot(graph, e.fromNodeId) &&
          isConditionBearingBoolNode(graph, e.fromNodeId),
      )
      const nonCondFlowIn = inCtrl.filter(
        (e) =>
          nodeHasUpstreamFlowRoot(graph, e.fromNodeId) &&
          !isConditionBearingBoolNode(graph, e.fromNodeId),
      )
      if (pureIn.length === 0 || nonCondFlowIn.length === 0) continue
      const leaves = new Set<string>()
      for (const ge of pureIn) {
        for (const lid of untriggeredLeafConditions(ge.fromNodeId)) {
          leaves.add(lid)
        }
      }
      if (leaves.size === 0) continue
      let addedAny = false
      for (const leaf of [...leaves].sort(compareNodeIds)) {
        for (const fe of nonCondFlowIn) {
          if (pushBoolEdge(fe.fromNodeId, fe.fromPortId, leaf, 'gate')) {
            addedAny = true
          }
        }
      }
      if (addedAny) {
        removeEdges(new Set(nonCondFlowIn.map((e) => e.id)))
        // Compact remaining `in:N` ports sequentially
        const remaining = graph.edges
          .filter(
            (e) =>
              e.kind === 'bool' &&
              e.toNodeId === gate.id &&
              /^in:\d+$/.test(e.toPortId),
          )
          .sort(
            (a, b) =>
              Number.parseInt(a.toPortId.slice(3), 10) -
              Number.parseInt(b.toPortId.slice(3), 10),
          )
        remaining.forEach((edge, idx) => {
          edge.toPortId = `in:${idx}`
        })
        changed = true
      }
    }

    // Phase 2c: Root-canvas `If / Else` (`conditional`) whose `Condition` (`when`)
    // predicate comes from an untriggered `Condition` / `LogicGate` tree.
    for (const node of rootNodes) {
      if (
        node.kind !== 'transform' ||
        node.config.kind !== 'conditional' ||
        !nodeHasUpstreamFlowRoot(graph, node.id)
      ) {
        continue
      }
      const whenEdge = graph.edges.find(
        (e) =>
          e.kind === 'bool' && e.toNodeId === node.id && e.toPortId === 'when',
      )
      if (!whenEdge || nodeHasUpstreamFlowRoot(graph, whenEdge.fromNodeId)) {
        continue
      }
      const leaves = untriggeredLeafConditions(whenEdge.fromNodeId)
      const gateIn = graph.edges.filter(
        (e) =>
          isControlFlowEdge(graph, e) &&
          e.toNodeId === node.id &&
          nodeHasUpstreamFlowRoot(graph, e.fromNodeId),
      )
      if (leaves.length === 0 || gateIn.length === 0) continue
      for (const leaf of leaves) {
        for (const fe of gateIn) {
          if (pushBoolEdge(fe.fromNodeId, fe.fromPortId, leaf, 'gate')) {
            changed = true
          }
        }
      }
    }

    // Phase 3: Legacy floating root-canvas `transform` / `map_list` blocks
    // (0 incoming & 0 outgoing control-flow edges) feeding causally wired consumers.
    const wiredConsumers = rootNodes.filter(
      (n) =>
        (n.kind === 'condition' ||
          isCausalOperationNode(n) ||
          n.kind === 'set' ||
          n.kind === 'append' ||
          n.kind === 'call' ||
          isReferenceWriteGate(graph, n)) &&
        nodeHasUpstreamFlowRoot(graph, n.id),
    )

    // Order consumers causally earliest-first so a shared transform splices
    // before the earliest consumer on a chain.
    const orderedConsumers = [...wiredConsumers].sort((a, b) => {
      if (canReachControlFlow(graph, a.id, b.id)) return -1
      if (canReachControlFlow(graph, b.id, a.id)) return 1
      return compareNodeIds(a.id, b.id)
    })

    const floatingUpstreamOf = (consumerId: string): Set<string> => {
      const floating = new Set<string>()
      const visited = new Set<string>([consumerId])
      const queue = [consumerId]
      while (queue.length > 0) {
        const cur = queue.shift()
        if (cur === undefined) break
        for (const srcId of directDataInputsOfNode(graph, cur)) {
          if (visited.has(srcId)) continue
          visited.add(srcId)
          const src = graph.nodes[srcId]
          if (!src || src.parentLoopId) continue
          if (src.kind === 'value_source' && !isReferenceWriteGate(graph, src)) {
            queue.push(src.id)
          } else if (isCausalOperationNode(src) && !hasAnyCtrlEdge(src.id)) {
            floating.add(src.id)
            queue.push(src.id)
          }
        }
      }
      return floating
    }

    const topoSortFloating = (ids: ReadonlySet<string>): string[] => {
      const list = [...ids].sort(compareNodeIds)
      const inDeg = new Map<string, number>()
      const nextOf = new Map<string, string[]>()
      for (const id of list) {
        inDeg.set(id, 0)
        nextOf.set(id, [])
      }
      // Edge `u -> v` inside `ids` whenever `v` reads data from `u` (possibly via `value_source`)
      for (const v of list) {
        const seen = new Set<string>([v])
        const q = [v]
        while (q.length > 0) {
          const cur = q.shift()
          if (cur === undefined) break
          for (const srcId of directDataInputsOfNode(graph, cur)) {
            if (seen.has(srcId)) continue
            seen.add(srcId)
            const src = graph.nodes[srcId]
            if (!src || src.parentLoopId) continue
            if (src.kind === 'value_source' && !isReferenceWriteGate(graph, src)) {
              q.push(srcId)
            } else if (ids.has(srcId)) {
              const adj = nextOf.get(srcId)
              if (adj && !adj.includes(v)) {
                adj.push(v)
                inDeg.set(v, (inDeg.get(v) ?? 0) + 1)
              }
            }
          }
        }
      }
      const ready = list.filter((id) => (inDeg.get(id) ?? 0) === 0)
      const sorted: string[] = []
      const emitted = new Set<string>()
      while (ready.length > 0) {
        ready.sort(compareNodeIds)
        const cur = ready.shift()
        if (cur === undefined || emitted.has(cur)) continue
        emitted.add(cur)
        sorted.push(cur)
        for (const nxt of nextOf.get(cur) ?? []) {
          const deg = (inDeg.get(nxt) ?? 0) - 1
          inDeg.set(nxt, deg)
          if (deg === 0) ready.push(nxt)
        }
      }
      for (const id of list) {
        if (!emitted.has(id)) sorted.push(id)
      }
      return sorted
    }

    const ctrlPredSignature = (nodeId: string): string =>
      graph.edges
        .filter(
          (e) =>
            isControlFlowEdge(graph, e) &&
            e.toNodeId === nodeId &&
            nodeHasUpstreamFlowRoot(graph, e.fromNodeId),
        )
        .map((e) => `${e.fromNodeId}:${e.fromPortId}`)
        .sort()
        .join('|')

    const findCommonGateAncestor = (
      targetIds: readonly string[],
    ): string | null => {
      if (targetIds.length < 2) return null
      const ancestorSets = targetIds.map((tid) => {
        const dist = new Map<string, number>()
        const queue: Array<{ id: string; d: number }> = [{ id: tid, d: 0 }]
        while (queue.length > 0) {
          const cur = queue.shift()
          if (!cur) break
          for (const e of graph.edges) {
            if (!isControlFlowEdge(graph, e) || e.toNodeId !== cur.id) continue
            if (!dist.has(e.fromNodeId)) {
              dist.set(e.fromNodeId, cur.d + 1)
              queue.push({ id: e.fromNodeId, d: cur.d + 1 })
            }
          }
        }
        return dist
      })
      let bestId: string | null = null
      let bestScore = Number.POSITIVE_INFINITY
      for (const [candId, d0] of ancestorSets[0].entries()) {
        const cand = graph.nodes[candId]
        if (!cand || cand.parentLoopId || !hasWhenGatePort(cand, graph.mode)) {
          continue
        }
        if (!nodeHasUpstreamFlowRoot(graph, candId)) continue
        let total = d0
        let inAll = true
        for (let i = 1; i < ancestorSets.length; i += 1) {
          const di = ancestorSets[i].get(candId)
          if (di === undefined) {
            inAll = false
            break
          }
          total += di
        }
        if (
          inAll &&
          (total < bestScore ||
            (total === bestScore &&
              bestId !== null &&
              compareNodeIds(candId, bestId) < 0))
        ) {
          bestScore = total
          bestId = candId
        }
      }
      return bestId
    }

    for (const consumer of orderedConsumers) {
      const floatingSet = floatingUpstreamOf(consumer.id)
      if (floatingSet.size === 0) continue

      // Check whether other unordered consumers also read from `floatingSet`
      const parallelPeers = orderedConsumers
        .filter((other) => {
          if (other.id === consumer.id) return false
          if (canReachControlFlow(graph, consumer.id, other.id)) return false
          const otherFloat = floatingUpstreamOf(other.id)
          for (const fid of floatingSet) {
            if (otherFloat.has(fid)) return true
          }
          return false
        })
        .map((n) => n.id)

      const allTargetIds = [consumer.id, ...parallelPeers]
      let spliceTargetIds = [consumer.id]
      if (allTargetIds.length > 1) {
        const sig0 = ctrlPredSignature(allTargetIds[0])
        if (
          sig0 !== '' &&
          allTargetIds.every((tid) => ctrlPredSignature(tid) === sig0)
        ) {
          spliceTargetIds = allTargetIds
        } else {
          const lca = findCommonGateAncestor(allTargetIds)
          if (lca) {
            spliceTargetIds = [lca]
          }
        }
      }

      const spliceSet = new Set(spliceTargetIds)
      const incoming = graph.edges.filter(
        (e) =>
          isControlFlowEdge(graph, e) &&
          spliceSet.has(e.toNodeId) &&
          nodeHasUpstreamFlowRoot(graph, e.fromNodeId),
      )
      if (incoming.length === 0) continue

      const chain = topoSortFloating(floatingSet)
      if (chain.length === 0) continue
      const firstId = chain[0]
      const lastId = chain[chain.length - 1]

      const uniquePreds = new Map<
        string,
        { fromNodeId: string; fromPortId: string }
      >()
      for (const e of incoming) {
        uniquePreds.set(`${e.fromNodeId}:${e.fromPortId}`, {
          fromNodeId: e.fromNodeId,
          fromPortId: e.fromPortId,
        })
      }
      for (const pred of uniquePreds.values()) {
        pushBoolEdge(pred.fromNodeId, pred.fromPortId, firstId, 'gate')
      }
      for (let i = 0; i < chain.length - 1; i += 1) {
        pushBoolEdge(chain[i], 'then', chain[i + 1], 'gate')
      }
      for (const tid of spliceTargetIds) {
        pushBoolEdge(lastId, 'then', tid, 'gate')
      }
      removeEdges(new Set(incoming.map((e) => e.id)))
      changed = true
      break
    }

    if (!changed) break
  }
}
