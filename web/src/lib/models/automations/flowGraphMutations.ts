/**
 * Graph-First Visual Automation Flow construction, construction guards, and
 * strictly localized mutations (add/remove/connect/disconnect/move/tidy)
 * (`DR-0077`, `FR-AUTO-229`–`FR-AUTO-237`).
 *
 * Non-negotiable Graph-First invariants:
 * - Zero `lanes[]`, zero `laneIndex`, zero `orderIndex`, zero `reindexGraph()`,
 *   zero `finalizeGraph()` synthesizing edges.
 * - Every mutation is strictly localized: adding/wiring/disconnecting/splicing
 *   NEVER moves existing cards, NEVER changes node IDs, and NEVER alters
 *   unrelated edges.
 */

import type { ExpressionValues } from './expressionValues'
import type { DslType, PluginCatalog } from './automations'
import {
  type AddableNodeKind,
  type ConditionGroup,
  type ConditionRow,
  createEmptyConditionGroup,
  createEmptyConditionRow,
  edgeSourceValueRef,
  effectiveObjectSourceSlot,
  findLoopEndNode,
  findLoopStartNode,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  flowTypeLabel,
  type ForEachNode,
  incomingDataEdge,
  isLoopContainerNode,
  isLoopReadOnly,
  isTriggerSpecificRef,
  isTypeCompatible,
  type LogicGateOp,
  loopContainerItemName,
  makeEdgeId,
  MAX_EVENTS,
  MAX_FLOW_NODES,
  MAX_UI_COORD,
  MIN_UI_COORD,
  nodeHasUpstreamTrigger,
  type NodePosition,
  operatorsForType,
  type PortConnectionCheck,
  precedingCallNodes,
  resolveMapListOutputType,
  resolvePortExpectedType,
  resolvePortOutputType,
  resolveSlotValueType,
  resolveTransformOutputType,
  sameValueAttrs,
  type SlotValue,
  type TemplateInput,
  type TransformConfig,
  transformDefaultLabel,
  type TransformNode,
  type TriggerEvent,
  type TriggerNode,
  triggerScopeOf,
  upstreamTriggerIds,
  type ValueRef,
  valueRefToRuleTarget,
  valueSourceDisplayLabel,
} from './flowCatalog'
import {
  computeNodePorts,
  computeTidyPositions,
  findFreeNodePosition,
  GATE_NODE_WIDTH,
  NODE_HEIGHT,
  NODE_WIDTH,
  snapToFlowGrid,
  VALUE_NODE_HEIGHT,
  VALUE_NODE_WIDTH,
} from './flowLayout'

// ---------------------------------------------------------------------------
// Graph construction
// ---------------------------------------------------------------------------

/** Creates a brand-new empty Graph-First `FlowGraph` with `n1` at `{ x: 40, y: 40 }`. */
export function createEmptyFlowGraph(
  id: string,
  mode: 'rules' | 'formula' = 'rules',
): FlowGraph {
  const root: FlowNode =
    mode === 'formula'
      ? {
          id: 'n1',
          category: 'formula',
          kind: 'formula_source',
          pos: { x: 40, y: 40 },
          watches: [],
        }
      : {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 40, y: 40 },
          events: [],
        }
  return {
    id,
    name: '',
    enabled: true,
    mode,
    nextId: 2,
    nodes: { n1: root },
    edges: [],
  }
}

// ---------------------------------------------------------------------------
// Construction guards
// ---------------------------------------------------------------------------

interface CanAddNodeOptions {
  parentLoopId?: string
  afterNodeId?: string
  catalog?: PluginCatalog | null
}

/** Checks whether adding `kind` obeys every core rule by construction. */
export function canAddNodeKind(
  graph: FlowGraph,
  kind: AddableNodeKind,
  opts?: CanAddNodeOptions,
): { allowed: true } | { allowed: false; reason: string } {
  const neededNodes = kind === 'for_each' || kind === 'map_list' ? 3 : 1
  if (Object.keys(graph.nodes).length + neededNodes > MAX_FLOW_NODES) {
    return {
      allowed: false,
      reason: `A flow accepts at most ${MAX_FLOW_NODES} blocks`,
    }
  }

  if (graph.mode === 'formula') {
    if (
      kind === 'trigger' ||
      kind === 'condition' ||
      kind === 'logic_gate' ||
      kind === 'for_each' ||
      kind === 'append' ||
      kind === 'call' ||
      kind === 'plugin_query'
    ) {
      return {
        allowed: false,
        reason:
          'Formulas hold value assignments and transforms only; convert to a triggered flow for triggers, conditions, logic gates, loops, or plugin calls',
      }
    }
  }

  if (opts?.parentLoopId) {
    const loop = graph.nodes[opts.parentLoopId]
    if (!isLoopContainerNode(loop)) {
      return { allowed: false, reason: 'Enclosing loop container not found' }
    }
    if (loop.kind === 'for_each') {
      if (kind === 'trigger') {
        return {
          allowed: false,
          reason: 'Triggers cannot live inside a For-Each loop',
        }
      }
      if (kind === 'for_each') {
        return {
          allowed: false,
          reason:
            'A For-Each loop cannot be nested inside another For-Each loop',
        }
      }
      if (kind === 'map_list') {
        return {
          allowed: false,
          reason: 'A Map List cannot be nested inside a For-Each loop',
        }
      }
      if (kind === 'call') {
        return {
          allowed: false,
          reason: 'Plugin calls cannot run inside a For-Each loop yet',
        }
      }
      if (
        kind === 'condition' ||
        kind === 'logic_gate' ||
        kind === 'filter_rows' ||
        kind === 'column_aggregate' ||
        kind === 'list_item' ||
        kind === 'object_transform' ||
        kind === 'compose' ||
        kind === 'math' ||
        kind === 'date_calc' ||
        kind === 'string_op' ||
        kind === 'plugin_query'
      ) {
        return {
          allowed: false,
          reason:
            'Add conditions, gates, and transforms on the flow before the loop',
        }
      }
    } else {
      // Inside `map_list`: allow pure values, transforms, conditions, and scheduled plugin queries;
      // forbid actions, loops, triggers, and logic gates (`FR-AUTO-254`).
      if (kind === 'trigger') {
        return {
          allowed: false,
          reason: 'Triggers cannot live inside a Map List',
        }
      }
      if (kind === 'for_each' || kind === 'map_list') {
        return {
          allowed: false,
          reason: 'Loops and Map List containers cannot be nested',
        }
      }
      if (kind === 'set' || kind === 'append' || kind === 'call') {
        return {
          allowed: false,
          reason:
            'Actions cannot run inside a Map List; use pure values and transforms',
        }
      }
      if (kind === 'logic_gate') {
        return {
          allowed: false,
          reason: 'Logic gates cannot live inside a Map List',
        }
      }
    }
  }

  if (kind === 'call' || kind === 'plugin_query') {
    const isQuery = kind === 'plugin_query'
    const scheduleReason = isQuery
      ? 'Plugin queries require a scheduled trigger'
      : 'Plugin calls can only run on scheduled triggers'
    if (opts?.afterNodeId) {
      const reaching = upstreamTriggerIds(graph, opts.afterNodeId)
      const hasValueTrigger = reaching.some((tid) => {
        const tn = graph.nodes[tid]
        return (
          tn?.kind === 'trigger' &&
          tn.events.some((e) => e.kind === 'value_change')
        )
      })
      if (hasValueTrigger) {
        return { allowed: false, reason: scheduleReason }
      }
    } else {
      const triggers = Object.values(graph.nodes).filter(
        (n): n is TriggerNode => n.kind === 'trigger' && !n.parentLoopId,
      )
      if (
        triggers.length > 0 &&
        triggers.every((t) => t.events.some((e) => e.kind === 'value_change'))
      ) {
        return { allowed: false, reason: scheduleReason }
      }
    }
    const targetFnKind = isQuery ? 'query' : 'command'
    const hasMatching = (opts?.catalog?.plugins ?? []).some((p) =>
      p.functions.some((f) => f.kind === targetFnKind),
    )
    if (opts?.catalog && !hasMatching) {
      return {
        allowed: false,
        reason: isQuery
          ? 'No installed plugins offer queries'
          : 'No installed plugins offer commands',
      }
    }
  }

  return { allowed: true }
}

// ---------------------------------------------------------------------------
// Internal helpers for localized mutations & graph checks
// ---------------------------------------------------------------------------

function clampAndNormalizePos(pos: NodePosition): NodePosition {
  const clamp = (n: number): number => {
    const clamped = Math.max(MIN_UI_COORD, Math.min(MAX_UI_COORD, n))
    const rounded = Math.round(clamped * 10) / 10
    return Object.is(rounded, -0) ? 0 : rounded
  }
  return { x: clamp(pos.x), y: clamp(pos.y) }
}

function defaultValueRef(values?: ExpressionValues): ValueRef {
  const first = values?.values.find((entry) => entry.node === 'value')
  if (first) return { kind: 'page_value', attrs: first.attrs }
  return { kind: 'clock', which: 'today' }
}

function estimatedSizeForKind(
  kind: AddableNodeKind,
  gateOp: LogicGateOp = 'and',
  slotValue?: SlotValue,
): { width: number; height: number } {
  if (
    kind === 'value_source' &&
    slotValue?.kind !== 'record' &&
    slotValue?.kind !== 'template'
  ) {
    return { width: VALUE_NODE_WIDTH, height: VALUE_NODE_HEIGHT }
  }
  if (kind === 'logic_gate') {
    return {
      width: GATE_NODE_WIDTH,
      height: gateOp === 'not' ? 76 : 132,
    }
  }
  if (kind === 'for_each' || kind === 'map_list') {
    return { width: 480, height: 200 }
  }
  return { width: NODE_WIDTH, height: NODE_HEIGHT + 28 }
}

function defaultPreferredPosForKind(
  kind: AddableNodeKind,
  graph: FlowGraph,
  afterNodeId?: string,
): NodePosition {
  if (afterNodeId) {
    const after = graph.nodes[afterNodeId]
    if (after && !after.parentLoopId) {
      const afterW =
        after.kind === 'value_source' &&
        after.value?.kind !== 'record' &&
        after.value?.kind !== 'template'
          ? VALUE_NODE_WIDTH
          : after.kind === 'logic_gate'
            ? GATE_NODE_WIDTH
            : NODE_WIDTH
      return snapToFlowGrid({ x: after.pos.x + afterW + 80, y: after.pos.y })
    }
  }
  switch (kind) {
    case 'trigger':
      return { x: 40, y: 180 }
    case 'value_source':
      return { x: 40, y: 200 }
    case 'condition':
      return { x: 340, y: 200 }
    case 'logic_gate':
      return { x: 680, y: 200 }
    case 'filter_rows':
    case 'column_aggregate':
    case 'list_item':
    case 'object_transform':
    case 'compose':
    case 'map_list':
    case 'math':
    case 'date_calc':
    case 'string_op':
    case 'plugin_query':
      return { x: 340, y: 340 }
    case 'set':
    case 'append':
    case 'for_each':
    case 'call':
      return { x: 400, y: 40 }
  }
}

/** True when `startId` can reach `targetId` following directed edges in `edges`. */

export function canReachNode(
  edges: readonly FlowEdge[],
  startId: string,
  targetId: string,
): boolean {
  if (startId === targetId) return true
  const visited = new Set<string>([startId])
  const queue = [startId]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
    for (const edge of edges) {
      if (edge.fromNodeId !== cur) continue
      if (edge.toNodeId === targetId) return true
      if (!visited.has(edge.toNodeId)) {
        visited.add(edge.toNodeId)
        queue.push(edge.toNodeId)
      }
    }
  }
  return false
}

/** Collects all inline `ValueRef`s stored inside a `SlotValue` (including `template`, `record`, & `conditional`). */
function collectInlineSlotRefs(
  slot: SlotValue | undefined,
  out: ValueRef[],
): void {
  if (!slot) return
  if (slot.kind === 'ref') {
    out.push(slot.ref)
  } else if (slot.kind === 'template') {
    for (const seg of slot.segments) {
      if (seg.kind === 'ref') out.push(seg.ref)
    }
  } else if (slot.kind === 'record') {
    for (const val of Object.values(slot.fields)) {
      collectInlineSlotRefs(val, out)
    }
  } else if (slot.kind === 'conditional') {
    collectInlineGroupRefs(slot.condition, out)
    collectInlineSlotRefs(slot.whenTrue, out)
    collectInlineSlotRefs(slot.whenFalse, out)
  }
}

function collectInlineGroupRefs(group: ConditionGroup, out: ValueRef[]): void {
  for (const row of group.rows) {
    if (row.kind === 'compare') {
      collectInlineSlotRefs(row.left, out)
      collectInlineSlotRefs(row.right, out)
    }
  }
}

/** Collects every `ValueRef` directly consumed by `node` (both wired `data` edges and inline slots/predicates). */

export function collectDirectConsumedRefs(
  graph: FlowGraph,
  node: FlowNode,
): ValueRef[] {
  const out: ValueRef[] = []
  for (const edge of graph.edges) {
    if (edge.kind !== 'data' || edge.toNodeId !== node.id) continue
    const ref = edgeSourceValueRef(graph, edge)
    if (ref) out.push(ref)
  }
  switch (node.kind) {
    case 'value_source':
      if (node.value) {
        if (node.value.kind === 'record') {
          for (const [k, v] of Object.entries(node.value.fields)) {
            if (!incomingDataEdge(graph, node.id, `field:${k}`)) {
              collectInlineSlotRefs(v, out)
            }
          }
        } else {
          collectInlineSlotRefs(node.value, out)
        }
      }
      break
    case 'condition':
      if (node.row.kind === 'compare') {
        if (!incomingDataEdge(graph, node.id, 'left')) {
          collectInlineSlotRefs(node.row.left, out)
        }
        if (!incomingDataEdge(graph, node.id, 'right')) {
          collectInlineSlotRefs(node.row.right, out)
        }
        if (node.row.itemPredicate) {
          collectInlineGroupRefs(node.row.itemPredicate, out)
        }
      }
      break
    case 'transform': {
      const cfg = node.config
      if (cfg.kind === 'filter_rows') {
        if (!incomingDataEdge(graph, node.id, 'source') && cfg.source) {
          out.push(cfg.source)
        }
        collectInlineGroupRefs(cfg.predicate, out)
      } else if (cfg.kind === 'column_aggregate') {
        if (!incomingDataEdge(graph, node.id, 'source') && cfg.source) {
          out.push(cfg.source)
        }
      } else if (cfg.kind === 'list_item') {
        if (!incomingDataEdge(graph, node.id, 'source') && cfg.source) {
          out.push(cfg.source)
        }
        if (!incomingDataEdge(graph, node.id, 'index')) {
          collectInlineSlotRefs(cfg.index, out)
        }
      } else if (cfg.kind === 'object_transform') {
        if (!incomingDataEdge(graph, node.id, 'source') && cfg.source) {
          out.push(cfg.source)
        }
        for (const row of cfg.fields) {
          if (
            !row.fromField &&
            !row.fromColumn &&
            !incomingDataEdge(graph, node.id, `field:${row.id}`)
          ) {
            collectInlineSlotRefs(row.value, out)
          }
        }
      } else if (cfg.kind === 'math') {
        if (!incomingDataEdge(graph, node.id, 'left')) {
          collectInlineSlotRefs(cfg.left, out)
        }
        if (!incomingDataEdge(graph, node.id, 'right')) {
          collectInlineSlotRefs(cfg.right, out)
        }
        if (!incomingDataEdge(graph, node.id, 'min')) {
          collectInlineSlotRefs(cfg.min, out)
        }
        if (!incomingDataEdge(graph, node.id, 'max')) {
          collectInlineSlotRefs(cfg.max, out)
        }
      } else if (cfg.kind === 'date_calc') {
        if (!incomingDataEdge(graph, node.id, 'base')) {
          collectInlineSlotRefs(cfg.base, out)
        }
        if (!incomingDataEdge(graph, node.id, 'amount')) {
          collectInlineSlotRefs(cfg.amount, out)
        }
      } else if (cfg.kind === 'string_op') {
        if (!incomingDataEdge(graph, node.id, 'input')) {
          collectInlineSlotRefs(cfg.input, out)
        }
      } else if (cfg.kind === 'plugin_query') {
        cfg.args.forEach((arg, idx) => {
          if (!incomingDataEdge(graph, node.id, `arg:${idx}`)) {
            collectInlineSlotRefs(arg, out)
          }
        })
      }
      break
    }
    case 'for_each':
    case 'map_list':
      if (!incomingDataEdge(graph, node.id, 'list')) {
        collectInlineSlotRefs(node.list, out)
      }
      break
    case 'loop_end':
      if (node.result && !incomingDataEdge(graph, node.id, 'result')) {
        collectInlineSlotRefs(node.result, out)
      }
      break
    case 'set':
    case 'append':
      if (!incomingDataEdge(graph, node.id, 'value')) {
        collectInlineSlotRefs(node.value, out)
      }
      break
    case 'call':
      node.args.forEach((arg, idx) => {
        if (!incomingDataEdge(graph, node.id, `arg:${idx}`)) {
          collectInlineSlotRefs(arg, out)
        }
      })
      break
    default:
      break
  }
  return out
}

/** Collects all trigger-specific `ValueRef`s produced or transitively depended on by `nodeId`. */

export function upstreamTriggerSpecificRefs(
  graph: FlowGraph,
  nodeId: string,
  visited: Set<string> = new Set(),
): ValueRef[] {
  if (visited.has(nodeId)) return []
  visited.add(nodeId)
  const node = graph.nodes[nodeId]
  if (!node) return []
  if (node.kind === 'value_source' && !node.value) {
    return isTriggerSpecificRef(node.ref) ? [node.ref] : []
  }
  const found: ValueRef[] = []
  for (const ref of collectDirectConsumedRefs(graph, node)) {
    if (isTriggerSpecificRef(ref)) found.push(ref)
    if (ref.kind === 'transform_output') {
      found.push(...upstreamTriggerSpecificRefs(graph, ref.nodeId, visited))
    }
  }
  if (node.kind === 'map_list') {
    const endNode = findLoopEndNode(graph, node.id)
    if (endNode) {
      found.push(...upstreamTriggerSpecificRefs(graph, endNode.id, visited))
    }
  }
  if (node.kind === 'loop_start') {
    found.push(
      ...upstreamTriggerSpecificRefs(graph, node.parentLoopId, visited),
    )
  }
  for (const edge of graph.edges) {
    if (edge.toNodeId !== nodeId) continue
    if (edge.kind === 'bool') {
      const src = graph.nodes[edge.fromNodeId]
      if (src?.kind !== 'condition' && src?.kind !== 'logic_gate') continue
    }
    found.push(...upstreamTriggerSpecificRefs(graph, edge.fromNodeId, visited))
  }
  return found
}

/** Refreshes derived `outputType` (and `object_transform.sourceIsList`) on all `TransformNode`s and `MapListNode`s without touching positions or edges. */

export function refreshTransformTypes(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  if (!values && !catalog) return graph
  let current = graph
  let anyChanged = false
  for (let pass = 0; pass < 3; pass += 1) {
    let passChanged = false
    const nextNodes: Record<string, FlowNode> = { ...current.nodes }
    for (const node of Object.values(current.nodes)) {
      if (node.kind === 'transform') {
        const nextType = resolveTransformOutputType(
          node,
          current,
          values,
          catalog,
        )
        let nextNode: TransformNode = node
        if (node.config.kind === 'object_transform' && values) {
          const srcSlot = effectiveObjectSourceSlot(current, node)
          const isList =
            srcSlot.kind !== 'empty' &&
            resolveSlotValueType(srcSlot, current, values, catalog).type ===
              'list'
          if (node.config.sourceIsList !== isList) {
            nextNode = {
              ...nextNode,
              config: { ...node.config, sourceIsList: isList },
            }
            passChanged = true
          }
        }
        if (JSON.stringify(nextNode.outputType) !== JSON.stringify(nextType)) {
          nextNode = { ...nextNode, outputType: nextType }
          passChanged = true
        }
        if (nextNode !== node) {
          nextNodes[node.id] = nextNode
        }
      } else if (node.kind === 'map_list') {
        const nextType = resolveMapListOutputType(
          node,
          current,
          values,
          catalog,
        )
        if (JSON.stringify(node.outputType) !== JSON.stringify(nextType)) {
          nextNodes[node.id] = { ...node, outputType: nextType }
          passChanged = true
        }
      }
    }
    if (!passChanged) break
    anyChanged = true
    current = { ...current, nodes: nextNodes }
  }
  return anyChanged ? current : graph
}

/**
 * Syncs ONLY the inner `bool` execution chain of one `ForEachNode` (`FR-AUTO-253`):
 * `loop_start:run -> action_1:gate -> ... -> action_k:then -> loop_end:done`
 * (or `loop_start:run -> loop_end:done` when empty).
 */
function syncForEachBodyExecEdges(
  edges: readonly FlowEdge[],
  loopId: string,
  bodyNodeIds: readonly string[],
  nodes: Readonly<Record<string, FlowNode>>,
): FlowEdge[] {
  // Remove only existing inner chain edges where both ends belong to `loopId`
  const kept = edges.filter((e) => {
    if (e.kind !== 'bool') return true
    const fromN = nodes[e.fromNodeId]
    const toN = nodes[e.toNodeId]
    return !(fromN?.parentLoopId === loopId && toN?.parentLoopId === loopId)
  })
  const startNode = findLoopStartNode({ nodes }, loopId)
  const endNode = findLoopEndNode({ nodes }, loopId)
  const actions = bodyNodeIds.filter((bid) => {
    const bn = nodes[bid]
    return (
      bn &&
      bn.parentLoopId === loopId &&
      bn.kind !== 'loop_start' &&
      bn.kind !== 'loop_end'
    )
  })
  const pushChain = (
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ): void => {
    kept.push({
      id: makeEdgeId('bool', fromNodeId, fromPortId, toNodeId, toPortId, kept),
      kind: 'bool',
      fromNodeId,
      fromPortId,
      toNodeId,
      toPortId,
    })
  }
  if (actions.length === 0) {
    if (startNode && endNode) {
      pushChain(startNode.id, 'run', endNode.id, 'done')
    }
    return kept
  }
  if (startNode) {
    pushChain(startNode.id, 'run', actions[0], 'gate')
  }
  for (let i = 0; i < actions.length - 1; i += 1) {
    pushChain(actions[i], 'then', actions[i + 1], 'gate')
  }
  if (endNode) {
    pushChain(actions[actions.length - 1], 'then', endNode.id, 'done')
  }
  return kept
}

function scrubDeletedNodeFromSlot(
  slot: SlotValue,
  deletedIds: ReadonlySet<string>,
): SlotValue {
  if (
    slot.kind === 'ref' &&
    slot.ref.kind === 'transform_output' &&
    deletedIds.has(slot.ref.nodeId)
  ) {
    return { kind: 'empty' }
  }
  if (slot.kind === 'template') {
    return {
      kind: 'template',
      segments: slot.segments.filter(
        (seg) =>
          !(
            seg.kind === 'ref' &&
            seg.ref.kind === 'transform_output' &&
            deletedIds.has(seg.ref.nodeId)
          ),
      ),
      ...(slot.inputs ? { inputs: slot.inputs } : {}),
    }
  }
  if (slot.kind === 'record') {
    const nextFields: Record<string, SlotValue> = {}
    for (const [k, v] of Object.entries(slot.fields)) {
      nextFields[k] = scrubDeletedNodeFromSlot(v, deletedIds)
    }
    return { kind: 'record', fields: nextFields }
  }
  if (slot.kind === 'conditional') {
    return {
      ...slot,
      condition: scrubDeletedNodeFromGroup(slot.condition, deletedIds),
      whenTrue: scrubDeletedNodeFromSlot(slot.whenTrue, deletedIds),
      whenFalse: scrubDeletedNodeFromSlot(slot.whenFalse, deletedIds),
    }
  }
  return slot
}

function scrubDeletedNodeFromGroup(
  group: ConditionGroup,
  deletedIds: ReadonlySet<string>,
): ConditionGroup {
  return {
    ...group,
    rows: group.rows.map((row) =>
      row.kind === 'compare'
        ? {
            ...row,
            left: scrubDeletedNodeFromSlot(row.left, deletedIds),
            right: scrubDeletedNodeFromSlot(row.right, deletedIds),
          }
        : row,
    ),
  }
}

// ---------------------------------------------------------------------------
// Strictly Localized Mutations (`DR-0077`, `FR-AUTO-237`)
// ---------------------------------------------------------------------------

interface AddNodeOptions {
  pos?: NodePosition
  afterNodeId?: string
  parentLoopId?: string
  /** Optional item variable name for `for_each` or `map_list` containers. */
  itemName?: string
  ref?: ValueRef
  /** Initial structured constant/template/record/clear value for a `value_source` block. */
  value?: SlotValue
  /** Optional expected record schema (e.g. checklist entry) for a record-mode `value_source` block. */
  recordType?: DslType
  gateOp?: LogicGateOp
  row?: ConditionRow
  transformConfig?: TransformConfig
  events?: TriggerEvent[]
  values?: ExpressionValues
  catalog?: PluginCatalog | null
}

/**
 * Adds a single new block to `graph` with an immutable ID (`n${nextId}`) at a
 * non-overlapping 20px-grid position.
 *
 * - NEVER moves existing cards.
 * - NEVER alters unrelated edges.
 * - Adds 0 edges unless `afterNodeId` is explicitly supplied (or inserts into
 *   `ForEach.bodyNodeIds` + inner `exec` chain when `parentLoopId` is set).
 */
export function addNode(
  graph: FlowGraph,
  kind: AddableNodeKind,
  opts?: AddNodeOptions,
): { graph: FlowGraph; nodeId: string } | null {
  const guard = canAddNodeKind(graph, kind, {
    parentLoopId: opts?.parentLoopId,
    afterNodeId: opts?.afterNodeId,
    catalog: opts?.catalog,
  })
  if (!guard.allowed) return null

  const nodeId = `n${graph.nextId}`
  const gateOp = opts?.gateOp ?? 'and'
  const parentLoopId = opts?.parentLoopId
  const preferred =
    opts?.pos ?? defaultPreferredPosForKind(kind, graph, opts?.afterNodeId)
  const pos = parentLoopId
    ? { x: 0, y: 0 }
    : findFreeNodePosition(
        graph,
        preferred,
        estimatedSizeForKind(kind, gateOp, opts?.value),
        opts?.values,
        opts?.catalog,
      )

  let created: FlowNode
  switch (kind) {
    case 'trigger':
      created = {
        id: nodeId,
        category: 'trigger',
        kind: 'trigger',
        pos,
        events: opts?.events ? opts.events.slice(0, 1) : [],
      }
      break
    case 'value_source':
      created = {
        id: nodeId,
        category: 'value_source',
        kind: 'value_source',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        ref: opts?.ref ?? defaultValueRef(opts?.values),
        ...(opts?.value !== undefined ? { value: opts.value } : {}),
        ...(opts?.recordType !== undefined
          ? { recordType: opts.recordType }
          : {}),
      }
      break
    case 'condition':
      created = {
        id: nodeId,
        category: 'condition',
        kind: 'condition',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        row: opts?.row ?? createEmptyConditionRow(0),
      }
      break
    case 'logic_gate':
      created = {
        id: nodeId,
        category: 'logic_gate',
        kind: 'logic_gate',
        pos,
        op: gateOp,
        inputCount: gateOp === 'not' ? 1 : 2,
      }
      break
    case 'filter_rows':
      created = {
        id: nodeId,
        category: 'transform',
        kind: 'transform',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        config: opts?.transformConfig ?? {
          kind: 'filter_rows',
          source: null,
          itemName: 'row',
          predicate: createEmptyConditionGroup(),
        },
        outputType: { type: 'list', item: { type: 'record', fields: {} } },
      }
      break
    case 'column_aggregate':
      created = {
        id: nodeId,
        category: 'transform',
        kind: 'transform',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        config: opts?.transformConfig ?? {
          kind: 'column_aggregate',
          source: null,
          op: 'sum',
        },
        outputType: { type: 'float' },
      }
      break
    case 'list_item':
      created = {
        id: nodeId,
        category: 'transform',
        kind: 'transform',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        config: opts?.transformConfig ?? {
          kind: 'list_item',
          source: null,
          mode: 'first',
          index: { kind: 'literal', valueType: 'integer', value: 0 },
        },
        outputType: { type: 'any' },
      }
      break
    case 'object_transform':
      created = {
        id: nodeId,
        category: 'transform',
        kind: 'transform',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        config: opts?.transformConfig ?? {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'extract',
          fields: [],
        },
        outputType: { type: 'any' },
      }
      break
    case 'compose':
      created = {
        id: nodeId,
        category: 'transform',
        kind: 'transform',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        config: opts?.transformConfig ?? {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'object',
          fields: [],
        },
        outputType: { type: 'record', fields: {} },
      }
      break
    case 'math':
      created = {
        id: nodeId,
        category: 'transform',
        kind: 'transform',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        config: opts?.transformConfig ?? {
          kind: 'math',
          op: 'add',
          left: { kind: 'empty' },
          right: { kind: 'literal', valueType: 'integer', value: 1 },
        },
        outputType: { type: 'float' },
      }
      break
    case 'date_calc':
      created = {
        id: nodeId,
        category: 'transform',
        kind: 'transform',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        config: opts?.transformConfig ?? {
          kind: 'date_calc',
          op: 'add_days',
          base: { kind: 'empty' },
          amount: { kind: 'literal', valueType: 'integer', value: 7 },
        },
        outputType: { type: 'time' },
      }
      break
    case 'string_op':
      created = {
        id: nodeId,
        category: 'transform',
        kind: 'transform',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        config: opts?.transformConfig ?? {
          kind: 'string_op',
          op: 'trim',
          input: { kind: 'empty' },
        },
        outputType: { type: 'string' },
      }
      break
    case 'plugin_query': {
      const firstPlugin = opts?.catalog?.plugins.find((p) =>
        p.functions.some((f) => f.kind === 'query'),
      )
      const firstQuery = firstPlugin?.functions.find((f) => f.kind === 'query')
      const config: TransformConfig = opts?.transformConfig ?? {
        kind: 'plugin_query',
        pluginAlias: firstPlugin?.alias ?? '',
        functionName: firstQuery?.name ?? '',
        args: (firstQuery?.params ?? []).map(() => ({
          kind: 'empty' as const,
        })),
      }
      created = {
        id: nodeId,
        category: 'plugin',
        kind: 'transform',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        config,
        outputType: firstQuery?.returns ?? { type: 'any' },
      }
      break
    }
    case 'map_list':
      created = {
        id: nodeId,
        category: 'transform',
        kind: 'map_list',
        pos,
        list: { kind: 'empty' },
        itemName: opts?.itemName?.trim() || 'item',
        bodyNodeIds: [],
        outputType: { type: 'list', item: { type: 'any' } },
      }
      break
    case 'for_each':
      created = {
        id: nodeId,
        category: 'for_each',
        kind: 'for_each',
        pos,
        list: { kind: 'empty' },
        item: opts?.itemName?.trim() || 'item',
        bodyNodeIds: [],
      }
      break
    case 'set':
    case 'append':
      created = {
        id: nodeId,
        category: 'action',
        kind,
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        target: null,
        value: { kind: 'empty' },
      }
      break
    case 'call': {
      const firstPlugin = opts?.catalog?.plugins.find((p) =>
        p.functions.some((f) => f.kind === 'command'),
      )
      const firstCmd = firstPlugin?.functions.find((f) => f.kind === 'command')
      created = {
        id: nodeId,
        category: 'plugin',
        kind: 'call',
        pos,
        ...(parentLoopId ? { parentLoopId } : {}),
        pluginAlias: firstPlugin?.alias ?? '',
        functionName: firstCmd?.name ?? '',
        args: (firstCmd?.params ?? []).map(() => ({ kind: 'empty' as const })),
        as: '',
      }
      break
    }
  }

  const nextNodes: Record<string, FlowNode> = {
    ...graph.nodes,
    [nodeId]: created,
  }
  let nextEdges: FlowEdge[] = [...graph.edges]
  let nextId = graph.nextId + 1

  // FR-AUTO-253 & FR-AUTO-254: For Each and Map List containers always spawn
  // anchored, non-deletable `loop_start` and `loop_end` child nodes.
  if (created.kind === 'for_each' || created.kind === 'map_list') {
    const startId = `n${nextId}`
    const endId = `n${nextId + 1}`
    nextId += 2
    nextNodes[startId] = {
      id: startId,
      category: 'for_each',
      kind: 'loop_start',
      pos: { x: 0, y: 0 },
      parentLoopId: nodeId,
    }
    nextNodes[endId] = {
      id: endId,
      category: 'for_each',
      kind: 'loop_end',
      pos: { x: 0, y: 0 },
      parentLoopId: nodeId,
      ...(created.kind === 'map_list' ? { result: { kind: 'empty' } } : {}),
    }
    if (created.kind === 'for_each') {
      nextEdges.push({
        id: makeEdgeId('bool', startId, 'run', endId, 'done', nextEdges),
        kind: 'bool',
        fromNodeId: startId,
        fromPortId: 'run',
        toNodeId: endId,
        toPortId: 'done',
      })
    } else {
      // Instant identity map + 1-click `+` splice wire (`FR-AUTO-254`)
      nextEdges.push({
        id: makeEdgeId('data', startId, 'item', endId, 'result', nextEdges),
        kind: 'data',
        fromNodeId: startId,
        fromPortId: 'item',
        toNodeId: endId,
        toPortId: 'result',
      })
    }
  }

  const isAction =
    created.kind === 'set' ||
    created.kind === 'append' ||
    created.kind === 'for_each' ||
    created.kind === 'call'

  if (parentLoopId) {
    const loop = nextNodes[parentLoopId]
    if (loop?.kind === 'for_each' && isAction) {
      const nextBody = [...loop.bodyNodeIds]
      const afterNode = opts?.afterNodeId
        ? nextNodes[opts.afterNodeId]
        : undefined
      if (afterNode?.kind === 'loop_start') {
        nextBody.unshift(nodeId)
      } else {
        const afterIdx = opts?.afterNodeId
          ? nextBody.indexOf(opts.afterNodeId)
          : -1
        if (afterIdx >= 0) nextBody.splice(afterIdx + 1, 0, nodeId)
        else nextBody.push(nodeId)
      }
      nextNodes[parentLoopId] = { ...loop, bodyNodeIds: nextBody }
      nextEdges = syncForEachBodyExecEdges(
        nextEdges,
        parentLoopId,
        nextBody,
        nextNodes,
      )
    } else if (loop?.kind === 'map_list') {
      const nextBody = [...loop.bodyNodeIds]
      const afterIdx = opts?.afterNodeId
        ? nextBody.indexOf(opts.afterNodeId)
        : -1
      if (afterIdx >= 0) nextBody.splice(afterIdx + 1, 0, nodeId)
      else nextBody.push(nodeId)
      nextNodes[parentLoopId] = { ...loop, bodyNodeIds: nextBody }
    }
  } else if (
    !parentLoopId &&
    (isAction ||
      (created.kind === 'transform' &&
        created.config.kind === 'plugin_query')) &&
    opts?.afterNodeId
  ) {
    const afterNode = nextNodes[opts.afterNodeId]
    if (
      afterNode &&
      !afterNode.parentLoopId &&
      (afterNode.kind === 'trigger' ||
        afterNode.kind === 'formula_source' ||
        afterNode.kind === 'condition' ||
        afterNode.kind === 'logic_gate' ||
        afterNode.kind === 'set' ||
        afterNode.kind === 'append' ||
        afterNode.kind === 'for_each' ||
        afterNode.kind === 'call')
    ) {
      const fromPortId =
        afterNode.kind === 'trigger' ||
        afterNode.kind === 'formula_source' ||
        afterNode.kind === 'condition' ||
        afterNode.kind === 'logic_gate'
          ? 'out'
          : 'then'
      nextEdges.push({
        id: makeEdgeId(
          'bool',
          afterNode.id,
          fromPortId,
          nodeId,
          'gate',
          nextEdges,
        ),
        kind: 'bool',
        fromNodeId: afterNode.id,
        fromPortId,
        toNodeId: nodeId,
        toPortId: 'gate',
      })
    }
  }

  const nextGraph = refreshTransformTypes(
    {
      ...graph,
      nextId,
      nodes: nextNodes,
      edges: nextEdges,
    },
    opts?.values,
    opts?.catalog,
  )
  return { graph: nextGraph, nodeId }
}

/**
 * Spawns a grid-snapped `ValueSourceNode` for `ref` near `dropPos` (never
 * overlapping or moving any existing card) and wires 1 explicit `data` edge
 * into `(targetNodeId, targetPortId)` (`DR-0077`).
 */
export function spawnValueForPort(
  graph: FlowGraph,
  targetNodeId: string,
  targetPortId: string,
  ref: ValueRef,
  dropPos?: NodePosition,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): { graph: FlowGraph; nodeId: string; edgeId: string } | null {
  const target = graph.nodes[targetNodeId]
  if (!target) return null
  const targetPorts = computeNodePorts(target, graph, values, catalog)
  const port = targetPorts.find(
    (p) => p.side === 'in' && p.id === targetPortId && p.kind === 'data',
  )
  if (!port) return null

  const parentLoopId =
    (ref.kind === 'item_field' || target.kind === 'loop_end') &&
    target.parentLoopId
      ? target.parentLoopId
      : undefined
  const preferred = dropPos
    ? snapToFlowGrid(clampAndNormalizePos(dropPos))
    : snapToFlowGrid({
        x: target.pos.x - VALUE_NODE_WIDTH - 80,
        y: target.pos.y,
      })

  const added = addNode(graph, 'value_source', {
    pos: preferred,
    parentLoopId,
    ref,
    values,
    catalog,
  })
  if (!added) return null

  const check = canConnectPorts(
    added.graph,
    added.nodeId,
    'out',
    targetNodeId,
    targetPortId,
    values,
    catalog,
  )
  if (!check.ok) return null

  const connected = connectPorts(
    added.graph,
    added.nodeId,
    'out',
    targetNodeId,
    targetPortId,
    values,
    catalog,
  )
  const edge = connected.edges.find(
    (e) =>
      e.kind === 'data' &&
      e.fromNodeId === added.nodeId &&
      e.fromPortId === 'out' &&
      e.toNodeId === targetNodeId &&
      (targetPortId === 'field:__add__'
        ? e.toPortId.startsWith('field:') && e.toPortId !== 'field:__add__'
        : targetPortId === 'input:__add__'
          ? e.toPortId.startsWith('input:') && e.toPortId !== 'input:__add__'
          : e.toPortId === targetPortId),
  )
  if (!edge) return null
  return { graph: connected, nodeId: added.nodeId, edgeId: edge.id }
}

/**
 * Spawns a grid-snapped constant / template / record / Clear `ValueSourceNode`
 * near `dropPos` and wires 1 explicit `data` edge into `(targetNodeId, targetPortId)`.
 * Allows creating inline value blocks for comparisons, assignments, transforms,
 * and plugin calls without moving any existing cards.
 */
export function spawnConstantForPort(
  graph: FlowGraph,
  targetNodeId: string,
  targetPortId: string,
  slotValue: SlotValue,
  opts?: {
    dropPos?: NodePosition
    recordType?: DslType
    values?: ExpressionValues
    catalog?: PluginCatalog | null
  },
): { graph: FlowGraph; nodeId: string; edgeId: string } | null {
  const target = graph.nodes[targetNodeId]
  if (!target) return null
  if (
    (target.kind === 'set' || target.kind === 'append') &&
    targetPortId === 'target'
  ) {
    return null
  }
  const targetPorts = computeNodePorts(
    target,
    graph,
    opts?.values,
    opts?.catalog,
  )
  const port = targetPorts.find(
    (p) => p.side === 'in' && p.id === targetPortId && p.kind === 'data',
  )
  if (!port) return null

  const preferred = opts?.dropPos
    ? snapToFlowGrid(clampAndNormalizePos(opts.dropPos))
    : snapToFlowGrid({
        x:
          target.pos.x -
          (slotValue.kind === 'record' || slotValue.kind === 'template'
            ? NODE_WIDTH
            : VALUE_NODE_WIDTH) -
          80,
        y: target.pos.y,
      })

  const added = addNode(graph, 'value_source', {
    pos: preferred,
    parentLoopId: target.parentLoopId,
    ref: defaultValueRef(opts?.values),
    value: slotValue,
    recordType: opts?.recordType,
    values: opts?.values,
    catalog: opts?.catalog,
  })
  if (!added) return null

  const check = canConnectPorts(
    added.graph,
    added.nodeId,
    'out',
    targetNodeId,
    targetPortId,
    opts?.values,
    opts?.catalog,
  )
  if (!check.ok) return null

  const connected = connectPorts(
    added.graph,
    added.nodeId,
    'out',
    targetNodeId,
    targetPortId,
    opts?.values,
    opts?.catalog,
  )
  const edge = connected.edges.find(
    (e) =>
      e.kind === 'data' &&
      e.fromNodeId === added.nodeId &&
      e.fromPortId === 'out' &&
      e.toNodeId === targetNodeId &&
      (targetPortId === 'field:__add__'
        ? e.toPortId.startsWith('field:') && e.toPortId !== 'field:__add__'
        : targetPortId === 'input:__add__'
          ? e.toPortId.startsWith('input:') && e.toPortId !== 'input:__add__'
          : e.toPortId === targetPortId),
  )
  if (!edge) return null
  return { graph: connected, nodeId: added.nodeId, edgeId: edge.id }
}

/**
 * FR-AUTO-260: returns `true` when wiring `(fromNodeId, fromPortId)` onto
 * `(toNodeId, toPortId)` is a redundant duplicate connection that should be a
 * silent no-op (no duplicate arrow, no new dynamic port, no error banner, no
 * undo history entry):
 * - exact duplicate `(fromNodeId, fromPortId) -> (toNodeId, toPortId)` (also
 *   covers multi-arity `gate` / `When`),
 * - Compose (`object_transform`) `field:__add__` when `(fromNodeId, fromPortId)`
 *   already feeds any `field:<id>` on `toNodeId`,
 * - Text template (`value_source` template) `input:__add__` when
 *   `(fromNodeId, fromPortId)` already feeds any `input:<id>` on `toNodeId`,
 * - Logic Gate `in:add` or `in:\d+` when `(fromNodeId, fromPortId)` already
 *   feeds any `in:\d+` on `toNodeId`.
 *
 * Explicit wiring of the same source to a distinct already-existing named port
 * (e.g. `Math.left` + `Math.right`, or `Compose.field:f2`) is NOT deduplicated.
 */
function isDuplicateWireNoOp(
  graph: FlowGraph,
  fromNodeId: string,
  fromPortId: string,
  toNodeId: string,
  toPortId: string,
  edgeKind: FlowEdge['kind'],
): boolean {
  if (
    graph.edges.some(
      (e) =>
        e.kind === edgeKind &&
        e.fromNodeId === fromNodeId &&
        e.fromPortId === fromPortId &&
        e.toNodeId === toNodeId &&
        e.toPortId === toPortId,
    )
  ) {
    return true
  }
  const toNode = graph.nodes[toNodeId]
  if (!toNode) return false
  if (
    edgeKind === 'data' &&
    toNode.kind === 'transform' &&
    toNode.config.kind === 'object_transform' &&
    toPortId === 'field:__add__'
  ) {
    return graph.edges.some(
      (e) =>
        e.kind === 'data' &&
        e.fromNodeId === fromNodeId &&
        e.fromPortId === fromPortId &&
        e.toNodeId === toNodeId &&
        e.toPortId.startsWith('field:') &&
        e.toPortId !== 'field:__add__',
    )
  }
  if (
    edgeKind === 'data' &&
    toNode.kind === 'value_source' &&
    toNode.value?.kind === 'template' &&
    toPortId === 'input:__add__'
  ) {
    return graph.edges.some(
      (e) =>
        e.kind === 'data' &&
        e.fromNodeId === fromNodeId &&
        e.fromPortId === fromPortId &&
        e.toNodeId === toNodeId &&
        e.toPortId.startsWith('input:') &&
        e.toPortId !== 'input:__add__',
    )
  }
  if (
    edgeKind === 'bool' &&
    toNode.kind === 'logic_gate' &&
    (toPortId === 'in:add' || /^in:\d+$/.test(toPortId))
  ) {
    return graph.edges.some(
      (e) =>
        e.kind === 'bool' &&
        e.fromNodeId === fromNodeId &&
        e.fromPortId === fromPortId &&
        e.toNodeId === toNodeId &&
        /^in:\d+$/.test(e.toPortId),
    )
  }
  return false
}

/** Seeds a clean unique identifier key for a dynamically spawned Compose field or Text template input port. */
function seedDynamicPortKey(
  graph: FlowGraph,
  fromNode: FlowNode,
  fromPortId: string,
  takenKeys: ReadonlySet<string>,
  fallbackPrefix: string,
  fallbackIndex: number,
  values?: ExpressionValues,
): string {
  const sanitizeKey = (raw: string): string => {
    const cleaned = raw
      .trim()
      .replace(/^#/, '')
      .replace(/[^A-Za-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase()
    if (!cleaned) return ''
    return /^[A-Za-z_]/.test(cleaned) ? cleaned : `${fallbackPrefix}_${cleaned}`
  }

  let rawSeed = ''
  if (fromPortId.startsWith('field_out:')) {
    rawSeed = fromPortId.slice('field_out:'.length)
  } else if (fromPortId.startsWith('col_out:')) {
    const colId = fromPortId.slice('col_out:'.length)
    rawSeed =
      values?.columns.find((c) => c.attrs.id === colId)?.name ?? 'column'
  } else if (fromNode.kind === 'loop_start') {
    const parent = graph.nodes[fromNode.parentLoopId]
    rawSeed = isLoopContainerNode(parent)
      ? loopContainerItemName(parent)
      : 'item'
  } else if (fromNode.kind === 'map_list') {
    rawSeed = fromNode.label?.trim() || 'mapped'
  } else if (fromNode.kind === 'value_source') {
    rawSeed = valueSourceDisplayLabel(fromNode, values, graph)
  } else if (fromNode.kind === 'transform') {
    rawSeed =
      fromNode.label?.trim() || transformDefaultLabel(fromNode, values, graph)
  } else if (fromNode.kind === 'call') {
    rawSeed = fromNode.as.trim() || fromNode.functionName
  }

  const baseKey = sanitizeKey(rawSeed) || `${fallbackPrefix}_${fallbackIndex}`
  let uniqueKey = baseKey
  let suffix = 2
  while (takenKeys.has(uniqueKey)) {
    uniqueKey = `${baseKey}_${suffix}`
    suffix += 1
  }
  return uniqueKey
}

/**
 * Validates whether an explicit wire can connect `(fromNodeId, fromPortId)` to
 * `(toNodeId, toPortId)` under every Graph-First & core invariant (`FR-AUTO-236`,
 * `FR-AUTO-133`, `MAX_EVENTS`, loop scoping, cycle freedom, type safety).
 */
export function canConnectPorts(
  graph: FlowGraph,
  fromNodeId: string,
  fromPortId: string,
  toNodeId: string,
  toPortId: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): PortConnectionCheck {
  if (fromNodeId === toNodeId) {
    return { ok: false, reason: 'Cannot connect a block to itself' }
  }
  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode) {
    return { ok: false, reason: 'Source or target block not found' }
  }

  const fromPorts = computeNodePorts(fromNode, graph, values, catalog)
  const toPorts = computeNodePorts(toNode, graph, values, catalog)

  const fromPort = fromPorts.find(
    (p) => p.side === 'out' && p.id === fromPortId,
  )
  if (!fromPort) {
    return { ok: false, reason: `Unknown output port "${fromPortId}"` }
  }

  let toPort = toPorts.find((p) => p.side === 'in' && p.id === toPortId)
  if (
    !toPort &&
    toNode.kind === 'logic_gate' &&
    toNode.op !== 'not' &&
    /^in:\d+$/.test(toPortId)
  ) {
    toPort = {
      id: toPortId,
      side: 'in',
      kind: 'bool',
      label: 'In',
      valueType: { type: 'boolean' },
      offsetY: 0,
    }
  }
  if (!toPort) {
    if (toNode.kind === 'logic_gate' && toNode.op === 'not') {
      return { ok: false, reason: 'NOT gate accepts only 1 condition input' }
    }
    return { ok: false, reason: `Unknown input port "${toPortId}"` }
  }

  if (fromPort.kind !== toPort.kind) {
    return {
      ok: false,
      reason: `Cannot wire ${fromPort.kind} output to ${toPort.kind} input`,
    }
  }

  if (
    isDuplicateWireNoOp(
      graph,
      fromNodeId,
      fromPortId,
      toNodeId,
      toPortId,
      fromPort.kind,
    )
  ) {
    return { ok: true, noop: true }
  }

  // Cycle prevention across all directed edges
  if (canReachNode(graph.edges, toNodeId, fromNodeId)) {
    return { ok: false, reason: 'Connection would create a cycle' }
  }

  // Container-level cycle prevention across loop/map boundaries (e.g. `map_list:out -> innerNode(map_list)`
  // or `map_list:out -> outerTx -> innerNode(map_list)`).
  if ((fromNode.parentLoopId ?? '') !== (toNode.parentLoopId ?? '')) {
    const lift = (id: string): string => graph.nodes[id]?.parentLoopId ?? id
    const liftedFrom = lift(fromNodeId)
    const liftedTo = lift(toNodeId)
    if (liftedFrom === liftedTo) {
      return { ok: false, reason: 'Connection would create a cycle' }
    }
    const liftedEdges: FlowEdge[] = []
    for (const e of graph.edges) {
      const lu = lift(e.fromNodeId)
      const lv = lift(e.toNodeId)
      if (lu !== lv) {
        liftedEdges.push({ ...e, fromNodeId: lu, toNodeId: lv })
      }
    }
    if (canReachNode(liftedEdges, liftedTo, liftedFrom)) {
      return { ok: false, reason: 'Connection would create a cycle' }
    }
  }

  // Unified `bool` (`When`) wire checks (Triggers, Conditions, Logic Gates, and Action chains)
  if (fromPort.kind === 'bool') {
    const isActionNode = (n: FlowNode): boolean =>
      n.kind === 'set' ||
      n.kind === 'append' ||
      n.kind === 'for_each' ||
      n.kind === 'call'

    if ((fromNode.parentLoopId ?? '') !== (toNode.parentLoopId ?? '')) {
      return {
        ok: false,
        reason: 'Cannot wire across a For-Each loop boundary',
      }
    }
    if (fromNode.parentLoopId || toNode.parentLoopId) {
      const parent = fromNode.parentLoopId
        ? graph.nodes[fromNode.parentLoopId]
        : undefined
      if (parent?.kind !== 'for_each') {
        return {
          ok: false,
          reason: 'Control-flow wires cannot live inside a Map List',
        }
      }
      const validFrom = isActionNode(fromNode) || fromNode.kind === 'loop_start'
      const validTo = isActionNode(toNode) || toNode.kind === 'loop_end'
      if (!validFrom || !validTo) {
        return {
          ok: false,
          reason:
            'Conditions and logic gates cannot live inside a For-Each loop',
        }
      }
      return { ok: true }
    }
    if (graph.mode === 'formula') {
      const validFormulaWire =
        (fromNode.kind === 'formula_source' || fromNode.kind === 'set') &&
        toNode.kind === 'set' &&
        toPortId === 'gate'
      if (!validFormulaWire) {
        return {
          ok: false,
          reason:
            toNode.kind === 'condition' ||
            toNode.kind === 'logic_gate' ||
            fromNode.kind === 'condition' ||
            fromNode.kind === 'logic_gate'
              ? 'Formulas cannot use conditions or logic gates'
              : 'Formulas only run Set Value actions',
        }
      }
      return { ok: true }
    }
    const fromCarriesFlow =
      fromNode.kind === 'trigger' ||
      isActionNode(fromNode) ||
      nodeHasUpstreamTrigger(graph, fromNodeId)
    if (toNode.kind === 'logic_gate' && toNode.op === 'not') {
      if (toPortId !== 'in:0') {
        return { ok: false, reason: 'NOT gate accepts only 1 condition input' }
      }
      const allowedNotSource =
        fromNode.kind === 'condition' ||
        (fromNode.kind === 'logic_gate' &&
          !nodeHasUpstreamTrigger(graph, fromNodeId))
      if (!allowedNotSource) {
        return {
          ok: false,
          reason: 'NOT gate negates conditions, not triggers or actions',
        }
      }
    }
    if (toNode.kind === 'logic_gate' && toNode.op === 'or') {
      const existingInputs = graph.edges.filter(
        (e) => e.kind === 'bool' && e.toNodeId === toNodeId,
      )
      for (const existing of existingInputs) {
        const other = graph.nodes[existing.fromNodeId]
        if (!other) continue
        const otherCarriesFlow =
          other.kind === 'trigger' ||
          isActionNode(other) ||
          nodeHasUpstreamTrigger(graph, other.id)
        if (otherCarriesFlow !== fromCarriesFlow) {
          return {
            ok: false,
            reason:
              'Use AND to combine a Trigger with a Condition, or OR to combine multiple Triggers',
          }
        }
      }
    }

    // Simulate adding edge to check MAX_EVENTS & FR-AUTO-133 across reachable downstream actions
    const simulated: FlowGraph = {
      ...graph,
      edges: [
        ...graph.edges,
        {
          id: '__sim',
          kind: 'bool',
          fromNodeId,
          fromPortId,
          toNodeId,
          toPortId,
        },
      ],
    }
    const downstream = new Set<string>([toNodeId])
    const queue = [toNodeId]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const e of simulated.edges) {
        if (
          e.kind === 'bool' &&
          e.fromNodeId === cur &&
          !downstream.has(e.toNodeId)
        ) {
          downstream.add(e.toNodeId)
          queue.push(e.toNodeId)
        }
      }
    }
    for (const aid of downstream) {
      const an = simulated.nodes[aid]
      if (!an) continue
      const trigIds = upstreamTriggerIds(simulated, aid)
      let totalEvents = 0
      let hasValueTrigger = false
      for (const tid of trigIds) {
        const tn = simulated.nodes[tid]
        if (tn?.kind !== 'trigger') continue
        totalEvents += tn.events.length
        if (tn.events.some((e) => e.kind === 'value_change')) {
          hasValueTrigger = true
        }
      }
      if (totalEvents > MAX_EVENTS) {
        return {
          ok: false,
          reason: `A branch accepts at most ${MAX_EVENTS} trigger events`,
        }
      }
      const hasCall =
        an.kind === 'call' ||
        (an.kind === 'for_each' &&
          an.bodyNodeIds.some((bid) => simulated.nodes[bid]?.kind === 'call'))
      if (hasCall && hasValueTrigger) {
        return {
          ok: false,
          reason: 'Plugin calls can only run on scheduled triggers',
        }
      }
      // FR-AUTO-133 & FR-AUTO-257: Plugin queries wired to a When trigger also require scheduled triggers
      if (
        an.kind === 'transform' &&
        an.config.kind === 'plugin_query' &&
        hasValueTrigger
      ) {
        return {
          ok: false,
          reason: 'Plugin queries require a scheduled trigger',
        }
      }
    }

    // FR-AUTO-236: refuse wiring a trigger-specific boolean tree onto a branch without a single watched value scope
    const specRefs = upstreamTriggerSpecificRefs(graph, fromNodeId)
    if (
      specRefs.length > 0 &&
      upstreamTriggerIds(graph, toNodeId).length > 0 &&
      !triggerScopeOf(graph, toNodeId, values)
    ) {
      return {
        ok: false,
        reason:
          'Trigger-specific outputs (old/added/removed/edited) require a single trigger (or triggers watching the same value)',
      }
    }
    return { ok: true }
  }

  // Data wire checks
  // Scope rules (`FR-AUTO-253`, `FR-AUTO-254`):
  // - `loop_start` outputs and inner container nodes connect only within the same `parentLoopId`
  //   (inner `map_list` nodes must exit via `loop_end:result -> map_list:out`).
  // - `loop_end` inputs accept only from the same `parentLoopId`.
  // - Outer values and transforms CAN wire into inner non-anchor nodes.
  if (fromNode.parentLoopId && toNode.parentLoopId !== fromNode.parentLoopId) {
    const parent = graph.nodes[fromNode.parentLoopId]
    return {
      ok: false,
      reason:
        parent?.kind === 'map_list'
          ? 'Values inside Map List can only connect inside that Map List (wire to Map End to output)'
          : 'Loop item values can only connect inside their For-Each loop',
    }
  }
  if (
    toNode.kind === 'loop_end' &&
    fromNode.parentLoopId !== toNode.parentLoopId
  ) {
    const parent = graph.nodes[toNode.parentLoopId]
    return {
      ok: false,
      reason:
        parent?.kind === 'map_list'
          ? 'Map End only accepts connections from inside its Map List'
          : 'Loop End only accepts connections from inside its For-Each loop',
    }
  }
  if (
    fromNode.kind === 'value_source' &&
    !fromNode.value &&
    fromNode.ref.kind === 'item_field' &&
    !toNode.parentLoopId &&
    !(toNode.kind === 'transform' && toNode.config.kind === 'filter_rows')
  ) {
    return {
      ok: false,
      reason: 'Loop item fields can only be used inside their For-Each loop',
    }
  }

  // Strictly wired Target / List ports on `Set Value` and `Add to List` (`FR-AUTO-238`, `FR-AUTO-253`)
  if (
    (toNode.kind === 'set' || toNode.kind === 'append') &&
    toPortId === 'target'
  ) {
    const isTargetSource =
      (fromNode.kind === 'value_source' && fromNode.value === undefined) ||
      fromNode.kind === 'loop_start'
    const srcRef = isTargetSource
      ? edgeSourceValueRef(graph, { fromNodeId, fromPortId })
      : null
    if (!srcRef) {
      return {
        ok: false,
        reason:
          toNode.kind === 'append'
            ? 'List must be a page list property, list cell, or checklist'
            : 'Target must be a writable page value or loop item field',
      }
    }
    const loopReadOnly = toNode.parentLoopId
      ? isLoopReadOnly(graph, toNode.parentLoopId)
      : false
    const resolvedTarget = valueRefToRuleTarget(srcRef, toNode.kind, values, {
      parentLoopId: toNode.parentLoopId,
      loopReadOnly,
    })
    if (!resolvedTarget) {
      return {
        ok: false,
        reason:
          toNode.kind === 'append'
            ? 'Add to List accepts a list property, list cell, or own-page checklist'
            : 'Cannot write to this value (pick a page property, own-page checklist, table cell, or writable loop field)',
      }
    }
    return { ok: true }
  }

  // Clear (`()`) value blocks only connect to `Set Value.value`
  if (fromNode.kind === 'value_source' && fromNode.value?.kind === 'clear') {
    if (!(toNode.kind === 'set' && toPortId === 'value')) {
      return {
        ok: false,
        reason: 'Clear () can only connect to Set Value',
      }
    }
  }

  // Object Transform `merge` / `extract` modes expect an object or list of objects on `source`
  if (
    toNode.kind === 'transform' &&
    toNode.config.kind === 'object_transform' &&
    toPortId === 'source' &&
    (toNode.config.mode === 'merge' || toNode.config.mode === 'extract') &&
    values
  ) {
    const fromType = resolvePortOutputType(
      fromNode,
      fromPortId,
      graph,
      values,
      catalog,
    )
    if (fromType && fromType.type !== 'any') {
      const okObj =
        fromType.type === 'record' ||
        fromType.type === 'dict' ||
        fromType.type === 'coordinates' ||
        (fromType.type === 'list' &&
          (!fromType.item ||
            fromType.item.type === 'any' ||
            fromType.item.type === 'record' ||
            fromType.item.type === 'dict' ||
            fromType.item.type === 'coordinates'))
      if (!okObj) {
        return {
          ok: false,
          reason: `Cannot connect ${flowTypeLabel(fromType)} to Object Transform (${toNode.config.mode} expects an object or list of objects)`,
        }
      }
    }
  }

  // Plugin Call result must strictly precede execution of the consumer
  if (fromNode.kind === 'call' && fromPortId === 'result') {
    if (fromNode.as.trim() === '') {
      return {
        ok: false,
        reason:
          'Name this Plugin Call result (Save result as) before wiring it',
      }
    }
    if (toNode.kind === 'condition' || toNode.kind === 'logic_gate') {
      return {
        ok: false,
        reason:
          'Plugin Call results cannot feed conditions before the Call runs',
      }
    }
    if (
      toNode.kind === 'set' ||
      toNode.kind === 'append' ||
      toNode.kind === 'for_each' ||
      toNode.kind === 'call'
    ) {
      const preceding = precedingCallNodes(graph, toNodeId)
      if (!preceding.some((c) => c.id === fromNodeId)) {
        return {
          ok: false,
          reason:
            'Plugin Call result can only connect to steps that run after the Call',
        }
      }
    }
  }

  // Type compatibility check
  if (values) {
    const fromType = resolvePortOutputType(
      fromNode,
      fromPortId,
      graph,
      values,
      catalog,
    )
    const toExpected = resolvePortExpectedType(
      toNode,
      toPortId,
      graph,
      values,
      catalog,
    )
    if (fromType && toExpected) {
      const clearSetAllowed =
        fromType.type === 'nothing' &&
        toNode.kind === 'set' &&
        toPortId === 'value'
      const durationAbsAllowed =
        toNode.kind === 'transform' &&
        toNode.config.kind === 'math' &&
        toNode.config.op === 'abs' &&
        toPortId === 'left' &&
        fromType.type === 'duration'
      if (
        !clearSetAllowed &&
        !durationAbsAllowed &&
        !isTypeCompatible(fromType, toExpected)
      ) {
        return {
          ok: false,
          reason: `Cannot connect ${flowTypeLabel(fromType)} to ${toPort.label} (expects ${flowTypeLabel(toExpected)})`,
        }
      }
    }
  }

  // FR-AUTO-236 trigger-scope gating for trigger-specific outputs
  const triggerSpecRefs = upstreamTriggerSpecificRefs(graph, fromNodeId)
  if (triggerSpecRefs.length > 0) {
    const targetTriggers = upstreamTriggerIds(graph, toNodeId)
    if (targetTriggers.length > 0) {
      const scope = triggerScopeOf(graph, toNodeId, values)
      if (!scope) {
        return {
          ok: false,
          reason:
            targetTriggers.length > 1
              ? 'Trigger-specific outputs (old/added/removed/edited) require a single trigger (or triggers watching the same value)'
              : 'Trigger-specific outputs require a single trigger watching a value',
        }
      }
      for (const sr of triggerSpecRefs) {
        if (
          sr.kind === 'page_value' &&
          sr.of !== undefined &&
          !sameValueAttrs(sr.attrs, scope.attrs)
        ) {
          return {
            ok: false,
            reason:
              'Trigger-specific outputs can only read the watched trigger value',
          }
        }
      }
    }
  }

  return { ok: true }
}

/**
 * Adds ONLY the 1 explicit port-to-port edge (replacing any prior wire on a
 * single-arity target input port, incrementing `LogicGate.inputCount` when
 * targeting `in:add`, and reconciling `Condition.operator` when wiring `left`).
 *
 * ZERO existing nodes move, ZERO IDs change, ZERO unrelated edges change!
 */
export function connectPorts(
  graph: FlowGraph,
  fromNodeId: string,
  fromPortId: string,
  toNodeId: string,
  toPortId: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const check = canConnectPorts(
    graph,
    fromNodeId,
    fromPortId,
    toNodeId,
    toPortId,
    values,
    catalog,
  )
  if (!check.ok || check.noop) return graph

  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode) return graph

  const fromPort = computeNodePorts(fromNode, graph, values, catalog).find(
    (p) => p.side === 'out' && p.id === fromPortId,
  )
  if (!fromPort) return graph

  let actualToPortId = toPortId
  const nextNodes: Record<string, FlowNode> = { ...graph.nodes }

  if (toNode.kind === 'logic_gate') {
    if (toPortId === 'in:add') {
      const nextSlot = Math.max(2, toNode.inputCount)
      actualToPortId = `in:${nextSlot}`
      nextNodes[toNodeId] = { ...toNode, inputCount: nextSlot + 1 }
    } else {
      const m = /^in:(\d+)$/.exec(toPortId)
      if (m) {
        const idx = Number.parseInt(m[1], 10)
        if (idx >= toNode.inputCount && toNode.op !== 'not') {
          nextNodes[toNodeId] = { ...toNode, inputCount: idx + 1 }
        }
      }
    }
  }

  // FR-AUTO-246: dropping any wire onto Compose's persistent topmost `field:__add__`
  // port creates a newly linked field/item port below while leaving `field:__add__` unchanged.
  if (
    toNode.kind === 'transform' &&
    toNode.config.kind === 'object_transform' &&
    toPortId === 'field:__add__'
  ) {
    const cfg = toNode.config
    const takenIds = new Set(cfg.fields.map((f) => f.id))
    let idIdx = cfg.fields.length + 1
    while (takenIds.has(`f${idIdx}`)) idIdx += 1
    const newRowId = `f${idIdx}`

    const uniqueKey = seedDynamicPortKey(
      graph,
      fromNode,
      fromPortId,
      new Set(cfg.fields.map((f) => f.key.trim())),
      'f',
      cfg.fields.length + 1,
      values,
    )

    actualToPortId = `field:${newRowId}`
    nextNodes[toNodeId] = {
      ...toNode,
      config: {
        ...cfg,
        fields: [
          ...cfg.fields,
          { id: newRowId, key: uniqueKey, value: { kind: 'empty' } },
        ],
      },
    }
  }

  // FR-AUTO-258: dropping any wire onto a Text template's persistent topmost
  // `input:__add__` port spawns a newly linked, inline-nameable input port below
  // while leaving `input:__add__` unchanged.
  if (
    toNode.kind === 'value_source' &&
    toNode.value?.kind === 'template' &&
    toPortId === 'input:__add__'
  ) {
    const existingInputs = toNode.value.inputs ?? []
    const takenIds = new Set(existingInputs.map((inp) => inp.id))
    let idIdx = existingInputs.length + 1
    while (takenIds.has(`i${idIdx}`)) idIdx += 1
    const newInputId = `i${idIdx}`

    const uniqueKey = seedDynamicPortKey(
      graph,
      fromNode,
      fromPortId,
      new Set(existingInputs.map((inp) => inp.key.trim())),
      'v',
      existingInputs.length + 1,
      values,
    )

    const nextInputs: TemplateInput[] = [
      ...existingInputs,
      { id: newInputId, key: uniqueKey },
    ]
    actualToPortId = `input:${newInputId}`
    nextNodes[toNodeId] = {
      ...toNode,
      value: {
        ...toNode.value,
        inputs: nextInputs,
      },
    }
  }

  // Single-arity target ports replace ONLY a prior wire on that exact target port.
  // Multi-arity target port (`gate` / `When`) appends without replacing!
  const isMultiArityTarget = actualToPortId === 'gate'
  const nextEdges = isMultiArityTarget
    ? [...graph.edges]
    : graph.edges.filter(
        (e) => !(e.toNodeId === toNodeId && e.toPortId === actualToPortId),
      )

  nextEdges.push({
    id: makeEdgeId(
      fromPort.kind,
      fromNodeId,
      fromPortId,
      toNodeId,
      actualToPortId,
      nextEdges,
    ),
    kind: fromPort.kind,
    fromNodeId,
    fromPortId,
    toNodeId,
    toPortId: actualToPortId,
  })

  // When wiring `Set Value`, `Add to List`, `Map List`, or `Loop End`, clear inline fallbacks
  // so the explicit wire is the single source of truth.
  if (toNode.kind === 'set' || toNode.kind === 'append') {
    if (actualToPortId === 'target' && toNode.target !== null) {
      nextNodes[toNodeId] = { ...toNode, target: null }
    } else if (actualToPortId === 'value' && toNode.value.kind !== 'empty') {
      nextNodes[toNodeId] = { ...toNode, value: { kind: 'empty' } }
    }
  } else if (
    toNode.kind === 'map_list' &&
    actualToPortId === 'list' &&
    toNode.list.kind !== 'empty'
  ) {
    nextNodes[toNodeId] = { ...toNode, list: { kind: 'empty' } }
  } else if (
    toNode.kind === 'loop_end' &&
    actualToPortId === 'result' &&
    toNode.result &&
    toNode.result.kind !== 'empty'
  ) {
    nextNodes[toNodeId] = { ...toNode, result: { kind: 'empty' } }
  }

  // Reconcile Condition operator when wiring `Condition.left` with a known type
  if (
    toNode.kind === 'condition' &&
    actualToPortId === 'left' &&
    toNode.row.kind === 'compare' &&
    values
  ) {
    const srcType = resolvePortOutputType(
      fromNode,
      fromPortId,
      graph,
      values,
      catalog,
    )
    if (srcType && srcType.type !== 'any') {
      const condRow = toNode.row
      const allowedOps = operatorsForType(srcType)
      if (
        allowedOps.length > 0 &&
        !allowedOps.some((spec) => spec.id === condRow.operator)
      ) {
        const fallbackOp = allowedOps[0]
        nextNodes[toNodeId] = {
          ...toNode,
          row: {
            ...condRow,
            operator: fallbackOp.id,
            right: fallbackOp.takesRight ? condRow.right : { kind: 'empty' },
          },
        }
        if (!fallbackOp.takesRight) {
          for (let i = nextEdges.length - 1; i >= 0; i -= 1) {
            const e = nextEdges[i]
            if (
              e.kind === 'data' &&
              e.toNodeId === toNodeId &&
              e.toPortId === 'right'
            ) {
              nextEdges.splice(i, 1)
            }
          }
        }
      }
    }
  }

  return refreshTransformTypes(
    { ...graph, nodes: nextNodes, edges: nextEdges },
    values,
    catalog,
  )
}

/** Convenience helper wiring `fromNodeId -> toNodeId` choosing the natural port pair. */
export function connectNodes(
  graph: FlowGraph,
  fromNodeId: string,
  toNodeId: string,
  toPortId?: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode) return graph

  const fromPorts = computeNodePorts(fromNode, graph, values, catalog).filter(
    (p) => p.side === 'out',
  )
  const toPorts = computeNodePorts(toNode, graph, values, catalog).filter(
    (p) => p.side === 'in',
  )

  if (toPortId) {
    const targetPort =
      toPorts.find((p) => p.id === toPortId) ??
      (toNode.kind === 'logic_gate' && /^in:\d+$/.test(toPortId)
        ? { id: toPortId, kind: 'bool' as const }
        : undefined)
    if (!targetPort) return graph
    const matchFrom = fromPorts.find((p) => p.kind === targetPort.kind)
    if (!matchFrom) return graph
    return connectPorts(
      graph,
      fromNodeId,
      matchFrom.id,
      toNodeId,
      toPortId,
      values,
      catalog,
    )
  }

  for (const fp of fromPorts) {
    if (fp.kind === 'bool' && toNode.kind === 'logic_gate') {
      if (toNode.op === 'not') {
        return connectPorts(
          graph,
          fromNodeId,
          fp.id,
          toNodeId,
          'in:0',
          values,
          catalog,
        )
      }
      if (
        isDuplicateWireNoOp(graph, fromNodeId, fp.id, toNodeId, 'in:add', 'bool')
      ) {
        return graph
      }
      // Pick first unoccupied `in:k` before expanding via `in:add`
      const occupied = new Set(
        graph.edges
          .filter((e) => e.kind === 'bool' && e.toNodeId === toNodeId)
          .map((e) => e.toPortId),
      )
      for (let i = 0; i < Math.max(2, toNode.inputCount); i += 1) {
        if (!occupied.has(`in:${i}`)) {
          return connectPorts(
            graph,
            fromNodeId,
            fp.id,
            toNodeId,
            `in:${i}`,
            values,
            catalog,
          )
        }
      }
      return connectPorts(
        graph,
        fromNodeId,
        fp.id,
        toNodeId,
        'in:add',
        values,
        catalog,
      )
    }
    const candidateTarget =
      toPorts.find((tp) => {
        if (tp.kind !== fp.kind) return false
        const c = canConnectPorts(
          graph,
          fromNodeId,
          fp.id,
          toNodeId,
          tp.id,
          values,
          catalog,
        )
        return c.ok && !c.noop
      }) ??
      toPorts.find(
        (tp) =>
          tp.kind === fp.kind &&
          canConnectPorts(
            graph,
            fromNodeId,
            fp.id,
            toNodeId,
            tp.id,
            values,
            catalog,
          ).ok,
      )
    if (candidateTarget) {
      return connectPorts(
        graph,
        fromNodeId,
        fp.id,
        toNodeId,
        candidateTarget.id,
        values,
        catalog,
      )
    }
  }
  return graph
}

/**
 * FR-AUTO-246 & FR-AUTO-258: when a wire is unplugged from (or its upstream
 * node is deleted for) a Compose block's `field:<id>` input port or a Text
 * template's `input:<id>` port, prune that row if it has no remaining wire and
 * no inline value / template reference.
 */
function pruneUnwiredEmptyComposeFields(
  nodes: Record<string, FlowNode>,
  removedEdges: readonly FlowEdge[],
  remainingEdges: readonly FlowEdge[],
): Record<string, FlowNode> {
  const composeCandidates = new Map<string, Set<string>>()
  const templateCandidates = new Map<string, Set<string>>()
  for (const edge of removedEdges) {
    if (edge.kind !== 'data') continue
    if (
      edge.toPortId.startsWith('field:') &&
      edge.toPortId !== 'field:__add__'
    ) {
      const fieldId = edge.toPortId.slice('field:'.length)
      let set = composeCandidates.get(edge.toNodeId)
      if (!set) {
        set = new Set<string>()
        composeCandidates.set(edge.toNodeId, set)
      }
      set.add(fieldId)
    } else if (
      edge.toPortId.startsWith('input:') &&
      edge.toPortId !== 'input:__add__'
    ) {
      const inputId = edge.toPortId.slice('input:'.length)
      let set = templateCandidates.get(edge.toNodeId)
      if (!set) {
        set = new Set<string>()
        templateCandidates.set(edge.toNodeId, set)
      }
      set.add(inputId)
    }
  }
  if (composeCandidates.size === 0 && templateCandidates.size === 0) {
    return nodes
  }

  let nextNodes = nodes
  for (const [nodeId, fieldIds] of composeCandidates) {
    const node = nextNodes[nodeId]
    if (
      node?.kind !== 'transform' ||
      node.config.kind !== 'object_transform' ||
      node.config.mode === 'extract'
    ) {
      continue
    }
    const filtered = node.config.fields.filter((row) => {
      if (!fieldIds.has(row.id)) return true
      const stillWired = remainingEdges.some(
        (e) =>
          e.kind === 'data' &&
          e.toNodeId === nodeId &&
          e.toPortId === `field:${row.id}`,
      )
      if (stillWired) return true
      const hasInline =
        Boolean(row.fromField) ||
        Boolean(row.fromColumn) ||
        row.value.kind !== 'empty'
      return hasInline
    })
    if (filtered.length !== node.config.fields.length) {
      if (nextNodes === nodes) nextNodes = { ...nodes }
      nextNodes[nodeId] = {
        ...node,
        config: {
          ...node.config,
          fields: filtered,
        },
      }
    }
  }

  for (const [nodeId, inputIds] of templateCandidates) {
    const node = nextNodes[nodeId]
    if (node?.kind !== 'value_source' || node.value?.kind !== 'template') {
      continue
    }
    const existingInputs = node.value.inputs ?? []
    if (existingInputs.length === 0) continue
    const referencedInputIds = new Set<string>()
    for (const seg of node.value.segments) {
      if (seg.kind === 'input') referencedInputIds.add(seg.inputId)
    }
    const filtered = existingInputs.filter((inp) => {
      if (!inputIds.has(inp.id)) return true
      const stillWired = remainingEdges.some(
        (e) =>
          e.kind === 'data' &&
          e.toNodeId === nodeId &&
          e.toPortId === `input:${inp.id}`,
      )
      if (stillWired) return true
      // Keep referenced unwired inputs so user gets an actionable diagnostic or can rewire them (`FR-AUTO-258`)
      return referencedInputIds.has(inp.id)
    })
    if (filtered.length !== existingInputs.length) {
      if (nextNodes === nodes) nextNodes = { ...nodes }
      nextNodes[nodeId] = {
        ...node,
        value: {
          ...node.value,
          inputs: filtered,
        },
      }
    }
  }
  return nextNodes
}

/** Removes ONLY `edgeId` from `graph.edges` (and prunes any empty Compose field port it freed). Zero cards move, zero nodes deleted, zero unrelated edges touched. */
export function disconnectEdge(
  graph: FlowGraph,
  edgeId: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const removed = graph.edges.find((e) => e.id === edgeId)
  if (!removed) return graph
  const nextEdges = graph.edges.filter((e) => e.id !== edgeId)
  const nextNodes = pruneUnwiredEmptyComposeFields(
    graph.nodes,
    [removed],
    nextEdges,
  )
  return refreshTransformTypes(
    { ...graph, nodes: nextNodes, edges: nextEdges },
    values,
    catalog,
  )
}

/** Updates one node's payload in-place without moving cards or synthesizing edges. */
export function updateNode(
  graph: FlowGraph,
  nodeId: string,
  updater: (node: FlowNode) => FlowNode,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const existing = graph.nodes[nodeId]
  if (!existing) return graph
  const rawUpdated = updater(existing)
  if (rawUpdated === existing) return graph
  // Enforce strictly one trigger event per Trigger block
  const updated: FlowNode =
    rawUpdated.kind === 'trigger' && rawUpdated.events.length > 1
      ? { ...rawUpdated, events: rawUpdated.events.slice(0, 1) }
      : rawUpdated

  const nextNodes: Record<string, FlowNode> = {
    ...graph.nodes,
    [nodeId]: updated,
  }
  const draftGraph: FlowGraph = { ...graph, nodes: nextNodes }

  // Prune any edge anchored to a port on `nodeId` that ceased to exist after the update
  const livePorts = computeNodePorts(updated, draftGraph, values, catalog)
  const validOut = new Set(
    livePorts.filter((p) => p.side === 'out').map((p) => p.id),
  )
  const validIn = new Set(
    livePorts.filter((p) => p.side === 'in').map((p) => p.id),
  )
  const nextEdges = graph.edges.filter((e) => {
    if (e.fromNodeId === nodeId && !validOut.has(e.fromPortId)) return false
    if (e.toNodeId === nodeId && !validIn.has(e.toPortId)) return false
    return true
  })

  return refreshTransformTypes(
    { ...draftGraph, edges: nextEdges },
    values,
    catalog,
  )
}

/** Switches a `LogicGateNode` between `AND`, `OR`, and `NOT` cleanly. */
export function setLogicGateOp(
  graph: FlowGraph,
  gateId: string,
  op: LogicGateOp,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const gate = graph.nodes[gateId]
  if (gate?.kind !== 'logic_gate') return graph

  const nextInputCount = op === 'not' ? 1 : Math.max(2, gate.inputCount)
  const nextNodes: Record<string, FlowNode> = {
    ...graph.nodes,
    [gateId]: { ...gate, op, inputCount: nextInputCount },
  }

  let nextEdges = graph.edges
  if (op === 'not') {
    const incoming = graph.edges
      .filter(
        (e) =>
          e.kind === 'bool' &&
          e.toNodeId === gateId &&
          /^in:\d+$/.test(e.toPortId),
      )
      .sort(
        (a, b) =>
          Number.parseInt(a.toPortId.slice(3), 10) -
          Number.parseInt(b.toPortId.slice(3), 10),
      )
    const first = incoming[0]
    nextEdges = graph.edges.flatMap((e): FlowEdge[] => {
      if (
        e.kind === 'bool' &&
        e.toNodeId === gateId &&
        /^in:\d+$/.test(e.toPortId)
      ) {
        if (!first || e.id !== first.id) return []
        if (e.toPortId === 'in:0') return [e]
        return [
          {
            ...e,
            toPortId: 'in:0',
            id: makeEdgeId('bool', e.fromNodeId, e.fromPortId, gateId, 'in:0'),
          },
        ]
      }
      return [e]
    })
  }

  return refreshTransformTypes(
    { ...graph, nodes: nextNodes, edges: nextEdges },
    values,
    catalog,
  )
}

/**
 * Removes `nodeId` (plus inner body nodes if `ForEach`) and ONLY incident edges.
 * Refuses deleting the last `Trigger` / `FormulaSource`. Zero remaining cards move.
 */
export function removeNode(
  graph: FlowGraph,
  nodeId: string,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const target = graph.nodes[nodeId]
  if (!target) return graph

  // Anchored `loop_start` and `loop_end` nodes cannot be removed directly (`FR-AUTO-253`, `FR-AUTO-254`).
  if (target.kind === 'loop_start' || target.kind === 'loop_end') {
    return graph
  }

  if (target.kind === 'trigger' || target.kind === 'formula_source') {
    const rootCount = Object.values(graph.nodes).filter(
      (n) => n.kind === 'trigger' || n.kind === 'formula_source',
    ).length
    if (rootCount <= 1) return graph
  }

  const removedIds = new Set<string>([nodeId])
  if (isLoopContainerNode(target)) {
    for (const node of Object.values(graph.nodes)) {
      if (node.parentLoopId === nodeId) removedIds.add(node.id)
    }
    for (const bid of target.bodyNodeIds) removedIds.add(bid)
  }

  const nextNodes: Record<string, FlowNode> = {}
  for (const [id, node] of Object.entries(graph.nodes)) {
    if (removedIds.has(id)) continue
    let nextNode = node
    if (
      isLoopContainerNode(node) &&
      node.bodyNodeIds.some((bid) => removedIds.has(bid))
    ) {
      nextNode = {
        ...node,
        bodyNodeIds: node.bodyNodeIds.filter((bid) => !removedIds.has(bid)),
      }
    }
    // Scrub dangling inline `transform_output` refs inside templates/conditionals/predicates/records
    if (nextNode.kind === 'value_source' && nextNode.value) {
      nextNode = {
        ...nextNode,
        value: scrubDeletedNodeFromSlot(nextNode.value, removedIds),
      }
    } else if (nextNode.kind === 'set' || nextNode.kind === 'append') {
      nextNode = {
        ...nextNode,
        value: scrubDeletedNodeFromSlot(nextNode.value, removedIds),
      }
    } else if (nextNode.kind === 'for_each' || nextNode.kind === 'map_list') {
      nextNode = {
        ...nextNode,
        list: scrubDeletedNodeFromSlot(nextNode.list, removedIds),
      }
    } else if (nextNode.kind === 'loop_end' && nextNode.result) {
      nextNode = {
        ...nextNode,
        result: scrubDeletedNodeFromSlot(nextNode.result, removedIds),
      }
    } else if (nextNode.kind === 'call') {
      nextNode = {
        ...nextNode,
        args: nextNode.args.map((a) => scrubDeletedNodeFromSlot(a, removedIds)),
      }
    } else if (
      nextNode.kind === 'condition' &&
      nextNode.row.kind === 'compare'
    ) {
      nextNode = {
        ...nextNode,
        row: {
          ...nextNode.row,
          left: scrubDeletedNodeFromSlot(nextNode.row.left, removedIds),
          right: scrubDeletedNodeFromSlot(nextNode.row.right, removedIds),
          ...(nextNode.row.itemPredicate
            ? {
                itemPredicate: scrubDeletedNodeFromGroup(
                  nextNode.row.itemPredicate,
                  removedIds,
                ),
              }
            : {}),
        },
      }
    } else if (nextNode.kind === 'transform') {
      const cfg = nextNode.config
      if (cfg.kind === 'filter_rows') {
        const src =
          cfg.source?.kind === 'transform_output' &&
          removedIds.has(cfg.source.nodeId)
            ? null
            : cfg.source
        nextNode = {
          ...nextNode,
          config: {
            ...cfg,
            source: src,
            predicate: scrubDeletedNodeFromGroup(cfg.predicate, removedIds),
          },
        }
      } else if (cfg.kind === 'column_aggregate') {
        const src =
          cfg.source?.kind === 'transform_output' &&
          removedIds.has(cfg.source.nodeId)
            ? null
            : cfg.source
        nextNode = { ...nextNode, config: { ...cfg, source: src } }
      } else if (cfg.kind === 'list_item') {
        const src =
          cfg.source?.kind === 'transform_output' &&
          removedIds.has(cfg.source.nodeId)
            ? null
            : cfg.source
        nextNode = {
          ...nextNode,
          config: {
            ...cfg,
            source: src,
            index: scrubDeletedNodeFromSlot(cfg.index, removedIds),
          },
        }
      } else if (cfg.kind === 'object_transform') {
        const src =
          cfg.source?.kind === 'transform_output' &&
          removedIds.has(cfg.source.nodeId)
            ? null
            : cfg.source
        nextNode = {
          ...nextNode,
          config: {
            ...cfg,
            source: src,
            fields: cfg.fields.map((f) => ({
              ...f,
              value: scrubDeletedNodeFromSlot(f.value, removedIds),
            })),
          },
        }
      } else if (cfg.kind === 'math') {
        nextNode = {
          ...nextNode,
          config: {
            ...cfg,
            left: scrubDeletedNodeFromSlot(cfg.left, removedIds),
            ...(cfg.right
              ? { right: scrubDeletedNodeFromSlot(cfg.right, removedIds) }
              : {}),
            ...(cfg.min
              ? { min: scrubDeletedNodeFromSlot(cfg.min, removedIds) }
              : {}),
            ...(cfg.max
              ? { max: scrubDeletedNodeFromSlot(cfg.max, removedIds) }
              : {}),
          },
        }
      } else if (cfg.kind === 'date_calc') {
        nextNode = {
          ...nextNode,
          config: {
            ...cfg,
            base: scrubDeletedNodeFromSlot(cfg.base, removedIds),
            ...(cfg.amount
              ? { amount: scrubDeletedNodeFromSlot(cfg.amount, removedIds) }
              : {}),
          },
        }
      } else if (cfg.kind === 'string_op') {
        nextNode = {
          ...nextNode,
          config: {
            ...cfg,
            input: scrubDeletedNodeFromSlot(cfg.input, removedIds),
          },
        }
      } else if (cfg.kind === 'plugin_query') {
        nextNode = {
          ...nextNode,
          config: {
            ...cfg,
            args: cfg.args.map((a) => scrubDeletedNodeFromSlot(a, removedIds)),
          },
        }
      }
    }
    nextNodes[id] = nextNode
  }

  const removedEdges = graph.edges.filter(
    (e) => removedIds.has(e.fromNodeId) || removedIds.has(e.toNodeId),
  )
  let nextEdges = graph.edges.filter(
    (e) => !removedIds.has(e.fromNodeId) && !removedIds.has(e.toNodeId),
  )
  const prunedNodes = pruneUnwiredEmptyComposeFields(
    nextNodes,
    removedEdges,
    nextEdges,
  )

  // If a body action inside a ForEach was deleted, keep the remaining body actions chained
  if (
    target.parentLoopId &&
    prunedNodes[target.parentLoopId]?.kind === 'for_each'
  ) {
    const loop = prunedNodes[target.parentLoopId] as ForEachNode
    nextEdges = syncForEachBodyExecEdges(
      nextEdges,
      loop.id,
      loop.bodyNodeIds,
      prunedNodes,
    )
  }

  return refreshTransformTypes(
    { ...graph, nodes: prunedNodes, edges: nextEdges },
    values,
    catalog,
  )
}

/** Reorders an action inside a `ForEach` container (`direction`: `-1` left, `+1` right). */
export function moveLoopBodyAction(
  graph: FlowGraph,
  nodeId: string,
  direction: -1 | 1,
): FlowGraph {
  const node = graph.nodes[nodeId]
  if (!node?.parentLoopId) return graph
  const loop = graph.nodes[node.parentLoopId]
  if (loop?.kind !== 'for_each') return graph
  const idx = loop.bodyNodeIds.indexOf(nodeId)
  const targetIdx = idx + direction
  if (idx < 0 || targetIdx < 0 || targetIdx >= loop.bodyNodeIds.length) {
    return graph
  }
  const firstId = direction === 1 ? nodeId : loop.bodyNodeIds[targetIdx]
  const secondId = direction === 1 ? loop.bodyNodeIds[targetIdx] : nodeId
  const nonLoopChainEdges = graph.edges.filter(
    (e) =>
      !(
        e.kind === 'bool' &&
        graph.nodes[e.fromNodeId]?.parentLoopId === loop.id &&
        graph.nodes[e.toNodeId]?.parentLoopId === loop.id
      ),
  )
  if (canReachNode(nonLoopChainEdges, firstId, secondId)) {
    return graph
  }
  const nextBody = [...loop.bodyNodeIds]
  const [moved] = nextBody.splice(idx, 1)
  nextBody.splice(targetIdx, 0, moved)
  const nextNodes: Record<string, FlowNode> = {
    ...graph.nodes,
    [loop.id]: { ...loop, bodyNodeIds: nextBody },
  }
  const nextEdges = syncForEachBodyExecEdges(
    graph.edges,
    loop.id,
    nextBody,
    nextNodes,
  )
  return { ...graph, nodes: nextNodes, edges: nextEdges }
}

function findSwappableActionPair(
  graph: FlowGraph,
  nodeId: string,
  direction: -1 | 1,
): { firstId: string; secondId: string; directEdge: FlowEdge } | null {
  const node = graph.nodes[nodeId]
  if (!node || node.parentLoopId) return null
  const isTopAction = (n: FlowNode | undefined): boolean =>
    Boolean(
      n &&
        !n.parentLoopId &&
        (n.kind === 'set' ||
          n.kind === 'append' ||
          n.kind === 'for_each' ||
          n.kind === 'call'),
    )
  if (!isTopAction(node)) return null

  const isFlowChainEdge = (e: FlowEdge): boolean =>
    e.kind === 'bool' &&
    (e.fromPortId === 'then' ||
      graph.nodes[e.fromNodeId]?.kind === 'trigger' ||
      graph.nodes[e.fromNodeId]?.kind === 'formula_source' ||
      nodeHasUpstreamTrigger(graph, e.fromNodeId))

  let firstId: string
  let secondId: string
  if (direction === -1) {
    const inc = graph.edges.filter(
      (e) =>
        isFlowChainEdge(e) && e.toNodeId === nodeId && e.toPortId === 'gate',
    )
    if (inc.length !== 1 || !isTopAction(graph.nodes[inc[0].fromNodeId])) {
      return null
    }
    firstId = inc[0].fromNodeId
    secondId = nodeId
  } else {
    const out = graph.edges.filter(
      (e) =>
        e.kind === 'bool' && e.fromNodeId === nodeId && e.fromPortId === 'then',
    )
    if (out.length !== 1 || !isTopAction(graph.nodes[out[0].toNodeId])) {
      return null
    }
    firstId = nodeId
    secondId = out[0].toNodeId
  }

  const directEdge = graph.edges.find(
    (e) =>
      e.kind === 'bool' &&
      e.fromNodeId === firstId &&
      e.fromPortId === 'then' &&
      e.toNodeId === secondId &&
      e.toPortId === 'gate',
  )
  if (!directEdge) return null

  // Refuse swaps that would create a directed cycle via data/bool/indirect paths (e.g. Call.result -> Set)
  const otherEdges = graph.edges.filter((e) => e.id !== directEdge.id)
  if (canReachNode(otherEdges, firstId, secondId)) return null

  return { firstId, secondId, directEdge }
}

/** Reports whether `moveActionNode(graph, nodeId, direction)` can legally reorder `nodeId`. */
export function canMoveActionNode(
  graph: FlowGraph,
  nodeId: string,
  direction: -1 | 1,
): boolean {
  const node = graph.nodes[nodeId]
  if (!node) return false
  if (node.parentLoopId) {
    const loop = graph.nodes[node.parentLoopId]
    if (loop?.kind !== 'for_each') return false
    const idx = loop.bodyNodeIds.indexOf(nodeId)
    const targetIdx = idx + direction
    if (idx < 0 || targetIdx < 0 || targetIdx >= loop.bodyNodeIds.length) {
      return false
    }
    const firstId = direction === 1 ? nodeId : loop.bodyNodeIds[targetIdx]
    const secondId = direction === 1 ? loop.bodyNodeIds[targetIdx] : nodeId
    return !canReachNode(
      graph.edges.filter(
        (e) =>
          !(
            e.kind === 'bool' &&
            graph.nodes[e.fromNodeId]?.parentLoopId === loop.id &&
            graph.nodes[e.toNodeId]?.parentLoopId === loop.id
          ),
      ),
      firstId,
      secondId,
    )
  }
  return findSwappableActionPair(graph, nodeId, direction) !== null
}

/**
 * Reorders an action inside a `ForEach` container OR swaps two adjacent
 * top-level actions along a linear `Then -> When` edge without touching
 * unrelated edges or introducing data/execution cycles.
 */
export function moveActionNode(
  graph: FlowGraph,
  nodeId: string,
  direction: -1 | 1,
): FlowGraph {
  const node = graph.nodes[nodeId]
  if (!node) return graph
  if (node.parentLoopId) return moveLoopBodyAction(graph, nodeId, direction)

  const pair = findSwappableActionPair(graph, nodeId, direction)
  if (!pair) return graph
  const { firstId, secondId, directEdge } = pair

  const isFlowChainEdge = (e: FlowEdge): boolean =>
    e.kind === 'bool' &&
    (e.id === directEdge.id ||
      e.fromPortId === 'then' ||
      graph.nodes[e.fromNodeId]?.kind === 'trigger' ||
      graph.nodes[e.fromNodeId]?.kind === 'formula_source' ||
      nodeHasUpstreamTrigger(graph, e.fromNodeId))

  const remapped: FlowEdge[] = []
  for (const e of graph.edges) {
    if (!isFlowChainEdge(e)) {
      remapped.push(e)
      continue
    }
    if (e.id === directEdge.id) {
      remapped.push({
        id: makeEdgeId('bool', secondId, 'then', firstId, 'gate', remapped),
        kind: 'bool',
        fromNodeId: secondId,
        fromPortId: 'then',
        toNodeId: firstId,
        toPortId: 'gate',
      })
      continue
    }
    let fromNodeId = e.fromNodeId
    let toNodeId = e.toNodeId
    if (toNodeId === firstId) toNodeId = secondId
    else if (toNodeId === secondId) toNodeId = firstId
    if (fromNodeId === firstId) fromNodeId = secondId
    else if (fromNodeId === secondId) fromNodeId = firstId
    remapped.push({
      ...e,
      fromNodeId,
      toNodeId,
      id: makeEdgeId(
        'bool',
        fromNodeId,
        e.fromPortId,
        toNodeId,
        e.toPortId,
        remapped,
      ),
    })
  }
  return { ...graph, edges: remapped }
}

/** Updates ONLY `nodes[nodeId].pos` (clamped & finite). Zero other nodes or edges change. */
export function setNodePosition(
  graph: FlowGraph,
  nodeId: string,
  pos: NodePosition,
): FlowGraph {
  const existing = graph.nodes[nodeId]
  if (!existing) return graph
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return graph
  const normalized = clampAndNormalizePos(pos)
  if (existing.pos.x === normalized.x && existing.pos.y === normalized.y) {
    return graph
  }
  return {
    ...graph,
    nodes: {
      ...graph.nodes,
      [nodeId]: { ...existing, pos: normalized },
    },
  }
}

/** Recomputes crisp 20px-grid layered DAG positions for every top-level node on demand. */
export function tidyFlowLayout(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowGraph {
  const tidy = computeTidyPositions(graph, values, catalog)
  const nextNodes: Record<string, FlowNode> = {}
  for (const [id, node] of Object.entries(graph.nodes)) {
    const pos = tidy[id]
    nextNodes[id] = pos ? { ...node, pos } : node
  }
  return { ...graph, nodes: nextNodes }
}

/** Converts a Formula flow to a Triggered Rules flow in-place, preserving IDs, positions, and edges. */
export function convertFormulaToRules(graph: FlowGraph): FlowGraph {
  if (graph.mode === 'rules') return graph
  const nextNodes: Record<string, FlowNode> = {}
  for (const [id, node] of Object.entries(graph.nodes)) {
    if (node.kind === 'formula_source') {
      nextNodes[id] = {
        id: node.id,
        category: 'trigger',
        kind: 'trigger',
        pos: node.pos,
        events: [],
      }
    } else {
      nextNodes[id] = node
    }
  }
  return { ...graph, mode: 'rules', nodes: nextNodes }
}
