/**
 * Lossless `StoredFlowGraph` serialization and deserialization (`DR-0077`,
 * `FR-AUTO-237`).
 */

import type { DslType, PluginCatalog } from './automations'
import type { ExpressionValues } from './expressionValues'
import {
  findLoopEndNode,
  findLoopStartNode,
  findMapInputNode,
  isItemTarget,
  resolveMapListOutputType,
  resolveTransformOutputType,
  sameValueAttrs,
} from './flowTypeResolver'
import {
  type ConditionRow,
  compareNodeIds,
  createEmptyConditionRow,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  isLoopContainerNode,
  type LogicGateOp,
  MAX_FLOW_NESTING_DEPTH,
  type MapPassInput,
  makeEdgeId,
  nodeNumericId,
  type SlotValue,
  type TransformConfig,
  type TriggerEvent,
  type ValueRef,
} from './flowTypes'
import {
  FLOW_SCHEMA_VERSION,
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
        pluginAlias: node.pluginAlias,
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
    case 'map_list': {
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
        kind: 'map_list',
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
        pluginAlias: typeof d.pluginAlias === 'string' ? d.pluginAlias : '',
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

  // Validate recursive `map_list` parent chains (depth <= MAX_FLOW_NESTING_DEPTH,
  // acyclic, and every parentLoopId names a `map_list` node; `FR-AUTO-261`).
  const isValidParentChain = (node: FlowNode): boolean => {
    if (!node.parentLoopId) return true
    const seen = new Set<string>([node.id])
    let cur: string | undefined = node.parentLoopId
    let ancestors = 0
    while (cur) {
      if (seen.has(cur)) return false
      seen.add(cur)
      const parent: FlowNode | undefined = nodes[cur]
      if (parent?.kind !== 'map_list') return false
      ancestors += 1
      if (node.kind === 'map_list' && ancestors >= MAX_FLOW_NESTING_DEPTH) {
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
  // Remove any `map_input` whose `inputId` no longer exists on its parent `map_list`
  for (const node of Object.values(nodes)) {
    if (node.kind === 'map_input') {
      const parent = nodes[node.parentLoopId]
      const exists =
        parent?.kind === 'map_list' &&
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
        result: { kind: 'empty' },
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

    if (missingStart && missingEnd && container.bodyNodeIds.length === 0) {
      pushSynthEdge('data', startNode.id, 'item', endNode.id, 'result')
    }
  }

  // Upgrade any legacy inline `SetNode.target` / `AppendNode.target` into a visible
  // wired `ValueSourceNode -> target` block so no card on the canvas can hold a
  // hidden target that isn't visibly plugged into its Target port.
  const actionNodes = Object.values(nodes)
    .filter((n) => n.kind === 'set' || n.kind === 'append')
    .sort((a, b) => compareNodeIds(a.id, b.id))
  for (const action of actionNodes) {
    if (!action.target || isItemTarget(action.target)) continue
    const hasTargetWire = edges.some(
      (e) =>
        e.kind === 'data' &&
        e.toNodeId === action.id &&
        e.toPortId === 'target',
    )
    if (hasTargetWire) {
      action.target = null
      continue
    }
    const targetAttrs = action.target
    const scopeKey = action.parentLoopId ?? ''
    const existingSource = Object.values(nodes).find(
      (candidate) =>
        candidate.kind === 'value_source' &&
        (candidate.parentLoopId ?? '') === scopeKey &&
        candidate.value === undefined &&
        candidate.ref.kind === 'page_value' &&
        candidate.ref.of === undefined &&
        sameValueAttrs(candidate.ref.attrs, targetAttrs),
    )
    let sourceId: string
    if (existingSource) {
      sourceId = existingSource.id
    } else {
      maxId += 1
      sourceId = `n${maxId}`
      const prefX = Math.round((action.pos.x - 300) / 20) * 20
      let prefY = Math.round(action.pos.y / 20) * 20
      const scopePeers = Object.values(nodes).filter(
        (peer) => (peer.parentLoopId ?? '') === scopeKey,
      )
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const collides = scopePeers.some(
          (peer) =>
            Math.abs(peer.pos.x - prefX) < 240 &&
            Math.abs(peer.pos.y - prefY) < 90,
        )
        if (!collides) break
        prefY += 100
      }
      nodes[sourceId] = {
        id: sourceId,
        category: 'value_source',
        kind: 'value_source',
        pos: normalizePos({ x: prefX, y: prefY }),
        ...(action.parentLoopId ? { parentLoopId: action.parentLoopId } : {}),
        ref: { kind: 'page_value', attrs: { ...targetAttrs } },
      }
    }
    pushSynthEdge('data', sourceId, 'out', action.id, 'target')
    action.target = null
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
          if (parentMap?.kind === 'map_list') {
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
      if (parentMap?.kind === 'map_list') {
        parentMap.bodyNodeIds.push(sourceId)
      }
      pushSynthEdge('data', sourceId, 'out', txNode.id, portId)
      return { ...row, value: { kind: 'empty' as const } }
    })
  }

  const graph: FlowGraph = {
    id,
    name,
    enabled,
    mode: stored.mode,
    nextId: Math.max(2, maxId + 1),
    nodes,
    edges,
  }

  // Refresh derived `outputType` on Transform and MapList nodes when live schema or catalog is available
  if (values || catalog) {
    for (const node of Object.values(graph.nodes)) {
      if (node.kind === 'transform') {
        node.outputType = resolveTransformOutputType(
          node,
          graph,
          values,
          catalog,
        )
      } else if (node.kind === 'map_list') {
        node.outputType = resolveMapListOutputType(node, graph, values, catalog)
      }
    }
  }

  return graph
}
