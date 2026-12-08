/**
 * Graph-First Visual Automation Flow mutations, port wiring validation,
 * bidirectional type-constrained wire splicing (`FR-AUTO-236`), data-pill
 * scope resolution, completeness/semantic diagnostics, and card summaries
 * (`DR-0077`, `FR-AUTO-229`–`FR-AUTO-237`).
 *
 * Non-negotiable Graph-First invariants:
 * - Zero `lanes[]`, zero `laneIndex`, zero `orderIndex`, zero `reindexGraph()`,
 *   zero `finalizeGraph()` synthesizing edges.
 * - Every mutation is strictly localized: adding/wiring/disconnecting/splicing
 *   NEVER moves existing cards, NEVER changes node IDs, and NEVER alters
 *   unrelated edges.
 */
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import {
  type AutomationProblem,
  type DslType,
  handleType,
  scheduleDescription,
} from './automations'
import {
  type AddableNodeKind,
  aggregateOpSpec,
  aggregateOpsForType,
  type CompiledFunctionNodeMap,
  type CompiledRuleNodeMap,
  type ConditionGroup,
  type ConditionOperator,
  type ConditionRow,
  canReadOldFromRef,
  canReadOldLoopItem,
  changeOfsForParts,
  compactTypeLabel,
  compareNodeIds,
  createEmptyConditionGroup,
  createEmptyConditionRow,
  type DataPill,
  dateOpSpec,
  dateOpsForType,
  dslTypeOfExpressionValue,
  edgeSourceValueRef,
  effectiveActionTarget,
  effectiveObjectSourceSlot,
  effectivePortSlot,
  effectiveTransformSource,
  effectiveValueSourceSlot,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  type FlowNodeCategory,
  type FlowProblem,
  type ForEachNode,
  fieldTypeOnListOrRecord,
  findLoopEndNode,
  findLoopStartNode,
  findVariableByAttrs,
  flowTypeLabel,
  type InsertableStep,
  incomingBoolEdges,
  incomingDataEdge,
  isItemTarget,
  isLoopContainerNode,
  isLoopReadOnly,
  isTriggerSpecificRef,
  isTypeCompatible,
  isXmlEmpty,
  type LiteralValueType,
  type LogicGateOp,
  listBlockFromRef,
  logicGateInputIds,
  loopContainerItemName,
  loopItemFieldOutputs,
  MAX_EVENTS,
  MAX_FLOW_NODES,
  MAX_RULES,
  MAX_UI_COORD,
  type MapListNode,
  MIN_UI_COORD,
  makeEdgeId,
  mapListDefaultLabel,
  mathOpSpec,
  mathOpsForType,
  type NodePosition,
  nodeHasUpstreamTrigger,
  operatorSpec,
  operatorsForType,
  type PortConnectionCheck,
  precedingCallNodes,
  type RuleTarget,
  recordShapeOf,
  resolveLoopItemType,
  resolveMapListOutputType,
  resolvePortExpectedType,
  resolvePortOutputType,
  resolveSlotValueType,
  resolveTransformOutputType,
  resolveValueRefType,
  type SlotValue,
  sameValueAttrs,
  singleTriggerScope,
  slotShortSummary,
  stringOpsForType,
  type TransformConfig,
  type TransformNode,
  type TriggerEvent,
  type TriggerNode,
  targetDisplayName,
  transformDefaultLabel,
  transformFieldOutputs,
  triggerScopeOf,
  upstreamTriggerIds,
  type ValueRef,
  valueRefToRuleTarget,
  valueSourceDisplayLabel,
} from './flowCatalog'
import { compileFlowWithMap } from './flowCompile'
import {
  computeNodePorts,
  computeTidyPositions,
  findFreeNodePosition,
  GATE_NODE_HEIGHT,
  GATE_NODE_WIDTH,
  LOOP_PORT_Y,
  NODE_HEIGHT,
  NODE_PORT_Y,
  NODE_WIDTH,
  snapToFlowGrid,
  VALUE_NODE_HEIGHT,
  VALUE_NODE_WIDTH,
} from './flowLayout'

export * from './flowCatalog'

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

export interface CanAddNodeOptions {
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
): { width: number; height: number } {
  if (kind === 'value_source') {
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
        after.kind === 'value_source'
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
function canReachNode(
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
function collectDirectConsumedRefs(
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
function upstreamTriggerSpecificRefs(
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
function refreshTransformTypes(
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

export interface AddNodeOptions {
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
        estimatedSizeForKind(kind, gateOp),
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
  } else if (!parentLoopId && isAction && opts?.afterNodeId) {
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
          (slotValue.kind === 'record' ? NODE_WIDTH : VALUE_NODE_WIDTH) -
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
        : e.toPortId === targetPortId),
  )
  if (!edge) return null
  return { graph: connected, nodeId: added.nodeId, edgeId: edge.id }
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

  const duplicate = graph.edges.some(
    (e) =>
      e.kind === fromPort.kind &&
      e.fromNodeId === fromNodeId &&
      e.fromPortId === fromPortId &&
      e.toNodeId === toNodeId &&
      e.toPortId === toPortId,
  )
  if (duplicate) {
    return { ok: false, reason: 'These ports are already connected' }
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
  if (!check.ok) return graph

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

    const sanitizeKey = (raw: string): string => {
      const cleaned = raw
        .trim()
        .replace(/^#/, '')
        .replace(/[^A-Za-z0-9_]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toLowerCase()
      if (!cleaned) return ''
      return /^[A-Za-z_]/.test(cleaned) ? cleaned : `f_${cleaned}`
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
    const baseKey = sanitizeKey(rawSeed) || `field_${cfg.fields.length + 1}`
    const takenKeys = new Set(cfg.fields.map((f) => f.key.trim()))
    let uniqueKey = baseKey
    let suffix = 2
    while (takenKeys.has(uniqueKey)) {
      uniqueKey = `${baseKey}_${suffix}`
      suffix += 1
    }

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
    const candidateTarget = toPorts.find(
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
 * FR-AUTO-246: when a wire is unplugged from (or its upstream node is deleted
 * for) a Compose block's `field:<id>` input port, prune that field/item row if
 * it has no inline value or source fallback and no remaining incoming wire.
 */
function pruneUnwiredEmptyComposeFields(
  nodes: Record<string, FlowNode>,
  removedEdges: readonly FlowEdge[],
  remainingEdges: readonly FlowEdge[],
): Record<string, FlowNode> {
  const candidatesByNode = new Map<string, Set<string>>()
  for (const edge of removedEdges) {
    if (
      edge.kind !== 'data' ||
      !edge.toPortId.startsWith('field:') ||
      edge.toPortId === 'field:__add__'
    ) {
      continue
    }
    const fieldId = edge.toPortId.slice('field:'.length)
    let set = candidatesByNode.get(edge.toNodeId)
    if (!set) {
      set = new Set<string>()
      candidatesByNode.set(edge.toNodeId, set)
    }
    set.add(fieldId)
  }
  if (candidatesByNode.size === 0) return nodes

  let nextNodes = nodes
  for (const [nodeId, fieldIds] of candidatesByNode) {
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
    inLoop?: boolean
    inMapList?: boolean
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
    if (options.laneIsFormula || options.inLoop) return []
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
    !options?.laneIsFormula &&
    !options?.inLoop &&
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

  // 3. Data -> Data transforms (disallowed inside For-Each loop bodies; allowed inside Map List)
  if (options?.inLoop && !options?.inMapList) return []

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

  // 3d. List / Table / Checklist operations (`map_list`, `filter_rows`, `list_item`, `object_transform`, `column_aggregate`)
  if (sourceType.type === 'list') {
    const itemType = sourceType.item ?? ({ type: 'any' } as DslType)
    if (
      !options?.inLoop &&
      !options?.inMapList &&
      fitsRight({ type: 'list', item: { type: 'any' } })
    ) {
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
      if (fitsRight(sourceType)) {
        steps.push({
          id: 'tx:filter_rows',
          category: 'transform',
          kind: 'filter_rows',
          label: 'Filter Rows',
          detail: 'Keep only rows/entries matching a predicate',
          inputType: sourceType,
          outputType: sourceType,
        })
      }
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
  if (
    options?.isScheduled &&
    options.catalog &&
    !options.laneIsFormula &&
    (!options.inLoop || options.inMapList)
  ) {
    for (const plugin of options.catalog.plugins) {
      for (const fn of plugin.functions) {
        if (fn.kind !== 'query' || fn.params.length !== 1) continue
        if (!isTypeCompatible(sourceType, fn.params[0].type)) continue
        if (fitsRight(fn.returns)) {
          steps.push({
            id: `plugin_query:${plugin.alias}.${fn.name}`,
            category: 'plugin',
            kind: 'plugin_query',
            label: `${plugin.name}: ${fn.name}`,
            detail: fn.about ?? `${plugin.alias}.${fn.name}`,
            inputType: fn.params[0].type,
            outputType: fn.returns,
            preset: { pluginAlias: plugin.alias, functionName: fn.name },
          })
        }
        if (fn.returns.type === 'record') {
          for (const [fieldName, fieldType] of Object.entries(
            fn.returns.fields,
          )) {
            if (fitsRight(fieldType)) {
              steps.push({
                id: `plugin_query:${plugin.alias}.${fn.name}.${fieldName}`,
                category: 'plugin',
                kind: 'plugin_query',
                label: `${plugin.name}: ${fn.name}.${fieldName}`,
                detail:
                  fn.fields?.[fieldName] ??
                  fn.about ??
                  `${plugin.alias}.${fn.name}.${fieldName}`,
                inputType: fn.params[0].type,
                outputType: fieldType,
                preset: {
                  pluginAlias: plugin.alias,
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
    const isActionNode = (n: FlowNode): boolean =>
      n.kind === 'set' ||
      n.kind === 'append' ||
      n.kind === 'for_each' ||
      n.kind === 'call'
    const fromCarriesFlow =
      fromNode.kind === 'trigger' ||
      fromNode.kind === 'formula_source' ||
      fromNode.kind === 'loop_start' ||
      isActionNode(fromNode) ||
      nodeHasUpstreamTrigger(graph, fromNode.id)

    const steps: InsertableStep[] = []

    if (!parentLoopId && graph.mode === 'rules') {
      if (fromCarriesFlow && toNode.kind !== 'logic_gate') {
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
          laneIsFormula: false,
          inLoop: false,
          sourcePortKind: 'bool',
          targetPortKind: 'bool',
        },
      )
      const allowedNotSource =
        fromNode.kind === 'condition' ||
        (fromNode.kind === 'logic_gate' &&
          !nodeHasUpstreamTrigger(graph, fromNode.id))
      for (const gs of gateSteps) {
        if (gs.preset?.gateOp === 'not' && !allowedNotSource) continue
        steps.push(gs)
      }
    }

    if (parentLoopId || fromCarriesFlow) {
      const candidates: Array<{
        kind: 'set' | 'append' | 'for_each' | 'call'
        category: FlowNodeCategory
        label: string
        detail: string
      }> = [
        {
          kind: 'set',
          category: 'action',
          label: 'Set Value',
          detail: 'Assign a property, cell, or item field',
        },
        {
          kind: 'append',
          category: 'action',
          label: 'Add to List',
          detail: 'Append an item to a list property or cell',
        },
        {
          kind: 'for_each',
          category: 'for_each',
          label: 'For-Each Loop',
          detail: 'Repeat actions for every row or entry',
        },
        {
          kind: 'call',
          category: 'plugin',
          label: 'Plugin Call',
          detail: 'Run a scheduled plugin command',
        },
      ]
      for (const c of candidates) {
        if (
          canAddNodeKind(graph, c.kind, {
            parentLoopId,
            afterNodeId: fromNode.id,
            catalog,
          }).allowed
        ) {
          steps.push({
            id: `action:${c.kind}`,
            category: c.category,
            kind: c.kind,
            label: c.label,
            detail: c.detail,
            inputType: null,
            outputType: null,
          })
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
    toTriggers.some((t) => t.events.some((e) => e.kind === 'schedule')) &&
    !toTriggers.some((t) => t.events.some((e) => e.kind === 'value_change'))
  const parentContainer = toNode.parentLoopId
    ? graph.nodes[toNode.parentLoopId]
    : undefined

  return insertableStepsForTypes(sourceType, targetExpected, {
    laneIsFormula: graph.mode === 'formula',
    inLoop: parentContainer?.kind === 'for_each',
    inMapList: parentContainer?.kind === 'map_list',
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
    case 'plugin_query':
      return {
        primaryInPortId: 'arg:0',
        config: {
          kind: 'plugin_query',
          pluginAlias: step.preset?.pluginAlias ?? '',
          functionName: step.preset?.functionName ?? '',
          args: [{ kind: 'empty' }],
          ...(step.preset?.field ? { field: step.preset.field } : {}),
        },
      }
    default:
      return null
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

  // 1. Unified `bool` (`When`) edge splice: Condition, LogicGate, or Action between `from` and `to`
  if (edge.kind === 'bool') {
    if (
      step.kind === 'set' ||
      step.kind === 'append' ||
      step.kind === 'for_each' ||
      step.kind === 'call'
    ) {
      const parentLoopId =
        fromNode.parentLoopId && fromNode.parentLoopId === toNode.parentLoopId
          ? fromNode.parentLoopId
          : undefined
      if (parentLoopId) {
        return addNode(graph, step.kind, {
          parentLoopId,
          afterNodeId: fromNode.id,
          values,
          catalog,
        })
      }
      const actGuard = canAddNodeKind(graph, step.kind, {
        parentLoopId,
        afterNodeId: fromNode.id,
        catalog,
      })
      if (!actGuard.allowed) return null
      const added = addNode(graph, step.kind, {
        pos: mid,
        afterNodeId: undefined,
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
    const added = addNode(graph, 'logic_gate', {
      pos: mid,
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

  // 3. Data edge splice: insert Map List, Compose Object, or Transform between `from` and `to`
  const spliceParentLoopId =
    toNode.parentLoopId && graph.nodes[toNode.parentLoopId]?.kind === 'map_list'
      ? toNode.parentLoopId
      : undefined

  if (step.kind === 'map_list') {
    if (spliceParentLoopId) return null
    const added = addNode(graph, 'map_list', {
      pos: mid,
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
      { ...added.graph, edges: nextEdges },
      values,
      catalog,
    )
    return { graph: wired, nodeId: added.nodeId }
  }

  if (step.kind === 'compose') {
    const added = addNode(graph, 'compose', {
      pos: mid,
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
    return { graph: wiredBoth, nodeId: added.nodeId }
  }

  const built = buildSplicedTransformConfig(step)
  if (!built) return null
  const added = addNode(
    graph,
    step.kind as
      | 'filter_rows'
      | 'column_aggregate'
      | 'list_item'
      | 'object_transform'
      | 'math'
      | 'date_calc'
      | 'string_op'
      | 'plugin_query',
    {
      pos: mid,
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
    { ...added.graph, edges: nextEdges },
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
  if (graph.mode === 'formula') return null
  const fromNode = graph.nodes[fromNodeId]
  const toNode = graph.nodes[toNodeId]
  if (!fromNode || !toNode) return null
  if (fromNode.parentLoopId || toNode.parentLoopId) return null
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

  const wiredBoth = connectPorts(
    wiredData,
    added.nodeId,
    'out',
    toNodeId,
    toPortId,
    opts?.values,
    opts?.catalog,
  )
  return { graph: wiredBoth, nodeId: added.nodeId }
}

// ---------------------------------------------------------------------------
// Wire-drop-to-empty-canvas contextual creation (`FR-AUTO-233`, DR-0077)
// ---------------------------------------------------------------------------

/** One contextually valid block offered when dragging a wire into empty canvas space. */
export interface DroppableStep {
  id: string
  kind: AddableNodeKind
  gateOp?: LogicGateOp
  objectTransformMode?: 'object' | 'merge' | 'list' | 'extract'
  pluginAlias?: string
  functionName?: string
  /** Port ID on the newly spawned node that wires to the dragged anchor port. */
  connectPortId: string
  group: 'Inputs & Logic' | 'Transforms' | 'Actions' | 'Plugins'
  category:
    | 'trigger'
    | 'value_source'
    | 'condition'
    | 'logic_gate'
    | 'transform'
    | 'loop'
    | 'action'
    | 'plugin'
  title: string
  description: string
  disabledReason: string | null
}

/**
 * Returns type- and mode-filtered blocks that can be created and immediately
 * wired when dragging a wire out from `anchorNodeId:anchorPortId` and dropping
 * it in empty canvas space (`FR-AUTO-233`, DR-0077).
 */
export function droppableStepsForPort(
  graph: FlowGraph,
  anchorNodeId: string,
  anchorPortId: string,
  direction: 'out' | 'in',
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): DroppableStep[] {
  const anchorNode = graph.nodes[anchorNodeId]
  if (!anchorNode) return []
  const port = computeNodePorts(anchorNode, graph, values, catalog).find(
    (p) => p.side === direction && p.id === anchorPortId,
  )
  if (!port) return []

  const parentLoopId = anchorNode.parentLoopId
  const parentContainer = parentLoopId ? graph.nodes[parentLoopId] : undefined
  const inForEach = parentContainer?.kind === 'for_each'
  const inMapList = parentContainer?.kind === 'map_list'
  const outSteps: DroppableStep[] = []
  const addKindOption = (
    spec: Omit<DroppableStep, 'disabledReason'>,
    opts?: { afterNodeId?: string },
  ) => {
    const check = canAddNodeKind(graph, spec.kind, {
      parentLoopId,
      afterNodeId: opts?.afterNodeId,
      catalog,
    })
    outSteps.push({
      ...spec,
      disabledReason: check.allowed ? null : check.reason,
    })
  }

  if (direction === 'out') {
    if (port.kind === 'bool') {
      const anchorCarriesFlow =
        anchorNode.kind === 'trigger' ||
        anchorNode.kind === 'formula_source' ||
        anchorNode.kind === 'loop_start' ||
        anchorNode.kind === 'set' ||
        anchorNode.kind === 'append' ||
        anchorNode.kind === 'for_each' ||
        anchorNode.kind === 'call' ||
        nodeHasUpstreamTrigger(graph, anchorNodeId)

      if (!parentLoopId && graph.mode === 'rules') {
        addKindOption({
          id: 'drop:condition:gate',
          kind: 'condition',
          connectPortId: 'gate',
          group: 'Inputs & Logic',
          category: 'condition',
          title: 'Condition',
          description: 'Filter this branch with a value comparison.',
        })
        addKindOption({
          id: 'drop:gate:and',
          kind: 'logic_gate',
          gateOp: 'and',
          connectPortId: 'in:0',
          group: 'Inputs & Logic',
          category: 'logic_gate',
          title: 'Match All (AND)',
          description: 'Require every connected input to hold.',
        })
        addKindOption({
          id: 'drop:gate:or',
          kind: 'logic_gate',
          gateOp: 'or',
          connectPortId: 'in:0',
          group: 'Inputs & Logic',
          category: 'logic_gate',
          title: 'Match Any (OR)',
          description: 'Pass when any connected input holds.',
        })
        if (!anchorCarriesFlow) {
          addKindOption({
            id: 'drop:gate:not',
            kind: 'logic_gate',
            gateOp: 'not',
            connectPortId: 'in:0',
            group: 'Inputs & Logic',
            category: 'logic_gate',
            title: 'NOT',
            description: 'Invert the connected condition.',
          })
        }
      }
      addKindOption(
        {
          id: 'drop:set:gate',
          kind: 'set',
          connectPortId: 'gate',
          group: 'Actions',
          category: 'action',
          title: 'Set Value',
          description: 'Write a literal, wired value, text template, or clear.',
        },
        { afterNodeId: anchorNodeId },
      )
      if (graph.mode === 'rules') {
        addKindOption(
          {
            id: 'drop:append:gate',
            kind: 'append',
            connectPortId: 'gate',
            group: 'Actions',
            category: 'action',
            title: 'Add to List',
            description: 'Append a typed item to a list property or cell.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:for_each:gate',
            kind: 'for_each',
            connectPortId: 'gate',
            group: 'Actions',
            category: 'loop',
            title: 'For Each Loop',
            description: 'Run actions for every row or entry in a list.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:call:gate',
            kind: 'call',
            connectPortId: 'gate',
            group: 'Plugins',
            category: 'plugin',
            title: 'Plugin Call',
            description: 'Run an installed plugin command (scheduled flows).',
          },
          { afterNodeId: anchorNodeId },
        )
      }
      return outSteps
    }

    // `data` output -> offer type-compatible Conditions, Transforms, Actions, and Plugins
    const outType = resolvePortOutputType(
      anchorNode,
      anchorPortId,
      graph,
      values,
      catalog,
    )
    const isAny = !outType || outType.type === 'any'

    if ((!parentLoopId || inMapList) && graph.mode === 'rules') {
      addKindOption({
        id: 'drop:condition',
        kind: 'condition',
        connectPortId: 'left',
        group: 'Inputs & Logic',
        category: 'condition',
        title: 'Condition',
        description: 'Compare this value and output a boolean check.',
      })
    }

    if (!inForEach) {
      if (isAny || outType.type === 'list') {
        const listHasStructuredItems =
          isAny ||
          (outType.type === 'list' &&
            (!outType.item ||
              outType.item.type === 'any' ||
              outType.item.type === 'record' ||
              outType.item.type === 'dict' ||
              outType.item.type === 'coordinates'))
        if (!inMapList) {
          addKindOption({
            id: 'drop:map_list',
            kind: 'map_list',
            connectPortId: 'list',
            group: 'Transforms',
            category: 'transform',
            title: 'Map List',
            description:
              'Transform every item in this list into a new value (list.map).',
          })
        }
        addKindOption({
          id: 'drop:list_item',
          kind: 'list_item',
          connectPortId: 'source',
          group: 'Transforms',
          category: 'transform',
          title: 'Get List Item',
          description:
            'Read the first, last, or indexed item/object from this list.',
        })
        if (listHasStructuredItems) {
          addKindOption({
            id: 'drop:object_transform',
            kind: 'object_transform',
            objectTransformMode: 'extract',
            connectPortId: 'source',
            group: 'Transforms',
            category: 'transform',
            title: 'Unpack Fields',
            description:
              'Expose an output port for every field or column in this list.',
          })
          addKindOption({
            id: 'drop:object_transform:merge',
            kind: 'object_transform',
            objectTransformMode: 'merge',
            connectPortId: 'source',
            group: 'Transforms',
            category: 'transform',
            title: 'Update Object',
            description:
              'Override fields on every object in this list (e.g. check all entries).',
          })
        }
        addKindOption({
          id: 'drop:filter_rows',
          kind: 'filter_rows',
          connectPortId: 'source',
          group: 'Transforms',
          category: 'transform',
          title: 'Filter Rows / Entries',
          description:
            'Keep table rows or checklist items matching a predicate.',
        })
        addKindOption({
          id: 'drop:column_aggregate',
          kind: 'column_aggregate',
          connectPortId: 'source',
          group: 'Transforms',
          category: 'transform',
          title: 'Column Aggregate',
          description: 'Sum, average, count, min, max, unique, or join a list.',
        })
      } else if (
        outType.type === 'record' ||
        outType.type === 'dict' ||
        outType.type === 'coordinates'
      ) {
        addKindOption({
          id: 'drop:object_transform',
          kind: 'object_transform',
          objectTransformMode: 'extract',
          connectPortId: 'source',
          group: 'Transforms',
          category: 'transform',
          title: 'Unpack Fields',
          description: 'Expose an output port for every field on this object.',
        })
        addKindOption({
          id: 'drop:object_transform:merge',
          kind: 'object_transform',
          objectTransformMode: 'merge',
          connectPortId: 'source',
          group: 'Transforms',
          category: 'transform',
          title: 'Update Object',
          description: 'Override or add fields on this object.',
        })
      }
      addKindOption({
        id: 'drop:compose:object',
        kind: 'compose',
        objectTransformMode: 'object',
        connectPortId: 'field:__add__',
        group: 'Transforms',
        category: 'transform',
        title: 'Compose Object',
        description:
          'Drop values into named input dots to build a single object output.',
      })
      addKindOption({
        id: 'drop:compose:list',
        kind: 'compose',
        objectTransformMode: 'list',
        connectPortId: 'field:__add__',
        group: 'Transforms',
        category: 'transform',
        title: 'Compose List',
        description:
          'Drop values into input dots to build a single list output.',
      })
      if (
        isAny ||
        outType.type === 'integer' ||
        outType.type === 'float' ||
        outType.type === 'duration'
      ) {
        addKindOption({
          id: 'drop:math',
          kind: 'math',
          connectPortId: 'left',
          group: 'Transforms',
          category: 'transform',
          title: 'Math',
          description: 'Add, subtract, multiply, divide, round, abs, or clamp.',
        })
      }
      if (isAny || outType.type === 'time') {
        addKindOption({
          id: 'drop:date_calc',
          kind: 'date_calc',
          connectPortId: 'base',
          group: 'Transforms',
          category: 'transform',
          title: 'Date / Time',
          description: 'Offset a date by days or hours, or format it.',
        })
      }
      if (
        isAny ||
        outType.type === 'string' ||
        outType.type === 'url' ||
        outType.type === 'color'
      ) {
        addKindOption({
          id: 'drop:string_op',
          kind: 'string_op',
          connectPortId: 'input',
          group: 'Transforms',
          category: 'transform',
          title: 'Text Transform',
          description: 'Trim whitespace, lowercase, uppercase, or length.',
        })
      }
    }

    if (!inMapList) {
      addKindOption({
        id: 'drop:set:val',
        kind: 'set',
        connectPortId: 'value',
        group: 'Actions',
        category: 'action',
        title: 'Set Value',
        description: 'Write this value into a page property or cell.',
      })
      if (graph.mode === 'rules') {
        addKindOption({
          id: 'drop:append:val',
          kind: 'append',
          connectPortId: 'value',
          group: 'Actions',
          category: 'action',
          title: 'Add to List',
          description: 'Append this value onto a list property or cell.',
        })
      }
      if (
        !parentLoopId &&
        graph.mode === 'rules' &&
        (isAny || outType.type === 'list')
      ) {
        addKindOption({
          id: 'drop:for_each:list',
          kind: 'for_each',
          connectPortId: 'list',
          group: 'Actions',
          category: 'loop',
          title: 'For Each Loop',
          description: 'Loop over every item in this list.',
        })
      }
    }

    // Compatible installed Plugin Queries & Commands accepting `outType` as param 0
    if (catalog && graph.mode === 'rules' && !inForEach) {
      const pqCheck = canAddNodeKind(graph, 'plugin_query', {
        parentLoopId,
        catalog,
      })
      const callCheck = canAddNodeKind(graph, 'call', { catalog })
      for (const plugin of catalog.plugins) {
        for (const fn of plugin.functions) {
          if (fn.params.length === 0) continue
          const p0 = fn.params[0]
          if (!isAny && !isTypeCompatible(outType, p0.type)) continue
          if (fn.kind === 'query') {
            outSteps.push({
              id: `drop:pq:${plugin.alias}.${fn.name}`,
              kind: 'plugin_query',
              pluginAlias: plugin.alias,
              functionName: fn.name,
              connectPortId: 'arg:0',
              group: 'Plugins',
              category: 'plugin',
              title: `${plugin.name}: ${fn.name}(${p0.name})`,
              description:
                fn.about ||
                `Call ${plugin.alias}.${fn.name} and use its ${compactTypeLabel(fn.returns)} result.`,
              disabledReason: pqCheck.allowed ? null : pqCheck.reason,
            })
          } else if (fn.kind === 'command' && !parentLoopId) {
            outSteps.push({
              id: `drop:call:${plugin.alias}.${fn.name}`,
              kind: 'call',
              pluginAlias: plugin.alias,
              functionName: fn.name,
              connectPortId: 'arg:0',
              group: 'Plugins',
              category: 'plugin',
              title: `${plugin.name}: ${fn.name}(${p0.name})`,
              description:
                fn.about || `Run ${plugin.alias}.${fn.name} command.`,
              disabledReason: callCheck.allowed ? null : callCheck.reason,
            })
          }
        }
      }
    }
    return outSteps
  }

  // `direction === 'in'`: dragging backward from a `bool` (`When`) input port
  if (port.kind === 'bool') {
    const isNotGate =
      anchorNode.kind === 'logic_gate' && anchorNode.op === 'not'
    if (!parentLoopId && graph.mode === 'rules') {
      if (!isNotGate) {
        addKindOption({
          id: 'drop:in:trigger',
          kind: 'trigger',
          connectPortId: 'out',
          group: 'Inputs & Logic',
          category: 'trigger',
          title: 'Trigger',
          description: 'Start this branch from a value change or schedule.',
        })
      }
      addKindOption({
        id: 'drop:in:condition',
        kind: 'condition',
        connectPortId: 'out',
        group: 'Inputs & Logic',
        category: 'condition',
        title: 'Condition',
        description: 'Compare a value and wire its match into this port.',
      })
      addKindOption({
        id: 'drop:in:gate:and',
        kind: 'logic_gate',
        gateOp: 'and',
        connectPortId: 'out',
        group: 'Inputs & Logic',
        category: 'logic_gate',
        title: 'Match All (AND)',
        description: 'Combine multiple inputs with AND.',
      })
      addKindOption({
        id: 'drop:in:gate:or',
        kind: 'logic_gate',
        gateOp: 'or',
        connectPortId: 'out',
        group: 'Inputs & Logic',
        category: 'logic_gate',
        title: 'Match Any (OR)',
        description: 'Combine multiple inputs with OR.',
      })
      addKindOption({
        id: 'drop:in:gate:not',
        kind: 'logic_gate',
        gateOp: 'not',
        connectPortId: 'out',
        group: 'Inputs & Logic',
        category: 'logic_gate',
        title: 'NOT',
        description: 'Invert a condition before wiring here.',
      })
    }
    if (!isNotGate && anchorNode.kind !== 'logic_gate') {
      addKindOption({
        id: 'drop:in:set',
        kind: 'set',
        connectPortId: 'then',
        group: 'Actions',
        category: 'action',
        title: 'Set Value',
        description: 'Run a Set Value step right before this block.',
      })
      if (graph.mode === 'rules') {
        addKindOption({
          id: 'drop:in:append',
          kind: 'append',
          connectPortId: 'then',
          group: 'Actions',
          category: 'action',
          title: 'Add to List',
          description: 'Run an Add to List step right before this block.',
        })
        addKindOption({
          id: 'drop:in:for_each',
          kind: 'for_each',
          connectPortId: 'then',
          group: 'Actions',
          category: 'loop',
          title: 'For Each Loop',
          description: 'Run a For Each Loop right before this block.',
        })
        addKindOption({
          id: 'drop:in:call',
          kind: 'call',
          connectPortId: 'then',
          group: 'Plugins',
          category: 'plugin',
          title: 'Plugin Call',
          description: 'Run a Plugin Call step right before this block.',
        })
      }
    }
    return outSteps
  }

  return outSteps
}

/**
 * Spawns a new block from `step` at grid-snapped `dropPos` and immediately
 * wires it to `anchorNodeId:anchorPortId` without shifting any existing cards.
 */
export function createNodeFromWireDrop(
  graph: FlowGraph,
  anchorNodeId: string,
  anchorPortId: string,
  direction: 'out' | 'in',
  step: DroppableStep,
  dropPos: NodePosition,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): { graph: FlowGraph; nodeId: string } | null {
  const anchorNode = graph.nodes[anchorNodeId]
  if (!anchorNode || step.disabledReason) return null

  const cardWidth =
    step.kind === 'logic_gate'
      ? GATE_NODE_WIDTH
      : step.kind === 'value_source'
        ? VALUE_NODE_WIDTH
        : step.kind === 'for_each' || step.kind === 'map_list'
          ? 480
          : NODE_WIDTH
  const portY =
    step.kind === 'logic_gate'
      ? Math.round(GATE_NODE_HEIGHT / 2)
      : step.kind === 'value_source'
        ? Math.round(VALUE_NODE_HEIGHT / 2)
        : step.kind === 'for_each' || step.kind === 'map_list'
          ? LOOP_PORT_Y
          : NODE_PORT_Y
  const preferredPos = snapToFlowGrid({
    x: direction === 'out' ? dropPos.x : dropPos.x - cardWidth,
    y: dropPos.y - portY,
  })

  let transformConfig: TransformConfig | undefined
  if (
    (step.kind === 'compose' || step.kind === 'object_transform') &&
    step.objectTransformMode
  ) {
    transformConfig = {
      kind: 'object_transform',
      source: null,
      itemName: 'entry',
      mode: step.objectTransformMode,
      fields: [],
    }
  } else if (
    step.kind === 'plugin_query' &&
    step.pluginAlias &&
    step.functionName
  ) {
    const fn = catalog?.plugins
      .find((p) => p.alias === step.pluginAlias)
      ?.functions.find(
        (f) => f.name === step.functionName && f.kind === 'query',
      )
    transformConfig = {
      kind: 'plugin_query',
      pluginAlias: step.pluginAlias,
      functionName: step.functionName,
      args: Array.from({ length: fn?.params.length ?? 1 }, () => ({
        kind: 'empty' as const,
      })),
    }
  }

  const created = addNode(graph, step.kind, {
    pos: preferredPos,
    gateOp: step.gateOp,
    parentLoopId: anchorNode.parentLoopId,
    ...(anchorNode.kind === 'loop_start' && direction === 'out'
      ? { afterNodeId: anchorNodeId }
      : {}),
    transformConfig,
    values,
    catalog,
  })
  if (!created) return null

  let next = created.graph
  if (step.kind === 'call' && step.pluginAlias && step.functionName) {
    const fn = catalog?.plugins
      .find((p) => p.alias === step.pluginAlias)
      ?.functions.find((f) => f.name === step.functionName)
    next = updateNode(
      next,
      created.nodeId,
      (n) =>
        n.kind === 'call'
          ? {
              ...n,
              pluginAlias: step.pluginAlias ?? '',
              functionName: step.functionName ?? '',
              args: Array.from({ length: fn?.params.length ?? 1 }, () => ({
                kind: 'empty' as const,
              })),
            }
          : n,
      values,
      catalog,
    )
  }

  const wired =
    direction === 'out'
      ? connectPorts(
          next,
          anchorNodeId,
          anchorPortId,
          created.nodeId,
          step.connectPortId,
          values,
          catalog,
        )
      : connectPorts(
          next,
          created.nodeId,
          step.connectPortId,
          anchorNodeId,
          anchorPortId,
          values,
          catalog,
        )

  return { graph: wired, nodeId: created.nodeId }
}

// ---------------------------------------------------------------------------
// Available Data Pills (Connect-a-Value popover & slot pickers)
// ---------------------------------------------------------------------------

function reachableDataDescendants(
  graph: FlowGraph,
  startId: string,
): Set<string> {
  const seen = new Set<string>()
  const queue = [startId]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
    for (const edge of graph.edges) {
      if (edge.fromNodeId !== cur) continue
      if (!seen.has(edge.toNodeId)) {
        seen.add(edge.toNodeId)
        queue.push(edge.toNodeId)
      }
    }
  }
  return seen
}

/**
 * Computes all valid `DataPill`s available at `nodeId`, respecting graph
 * reachability (`FR-AUTO-236`), loop item scope, preceding Plugin Calls,
 * upstream Transforms (cycle-free), clock built-ins, and page values.
 */
export function availableDataPills(
  graph: FlowGraph,
  nodeId: string,
  values: ExpressionValues,
  catalog?: PluginCatalog | null,
): DataPill[] {
  const node = graph.nodes[nodeId]
  if (!node) return []
  const pills: DataPill[] = []

  // 1. Trigger outputs: ONLY on an exclusive single-trigger branch (`FR-AUTO-162`, `FR-AUTO-236`).
  //    On an unconnected draft node when the entire canvas has strictly 1 Trigger, expose that trigger's scope.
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

  // 2. Loop item fields (For-Each body OR Filter Rows predicate)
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
      const allowOld =
        loop.kind === 'for_each' && canReadOldLoopItem(loop, scope, graph)
      const suffix = loop.kind === 'map_list' ? 'map item' : 'loop item'
      pills.push({
        id: 'loop:__whole__',
        label: itemName,
        group: 'loop',
        detail: `Current item (${suffix})`,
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
          detail: `${loop.kind === 'map_list' ? 'Map' : 'Loop'} item field`,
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
            detail: 'Before change (loop item)',
            type: fo.type,
            typeLabel: flowTypeLabel(fo.type),
            ref: { ...ref, old: true },
            sourceNodeId,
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

  // 3. Upstream Transform and Map List outputs (exclude self, descendants, and out-of-scope inner nodes to prevent cycles)
  const descendants = reachableDataDescendants(graph, nodeId)
  const parentDescendants = node.parentLoopId
    ? reachableDataDescendants(graph, node.parentLoopId)
    : new Set<string>()
  const transforms = Object.values(graph.nodes)
    .filter((n): n is TransformNode => n.kind === 'transform')
    .sort((a, b) => compareNodeIds(a.id, b.id))
  for (const tx of transforms) {
    if (tx.id === nodeId || descendants.has(tx.id)) continue
    if (tx.parentLoopId && tx.parentLoopId !== node.parentLoopId) continue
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
    .filter((n): n is MapListNode => n.kind === 'map_list')
    .sort((a, b) => compareNodeIds(a.id, b.id))
  for (const ml of mapLists) {
    if (
      ml.id === nodeId ||
      ml.id === node.parentLoopId ||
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
      detail: 'Map List output',
      type: outType,
      typeLabel: flowTypeLabel(outType),
      ref: { kind: 'transform_output', nodeId: ml.id },
      sourceNodeId: ml.id,
    })
  }

  // 4. Upstream Plugin Call outputs (earlier Call nodes in execution order with `as`)
  for (const call of precedingCallNodes(graph, nodeId)) {
    const alias = call.as.trim()
    if (!alias) continue
    const retType = resolveValueRefType(
      { kind: 'call_result', alias },
      graph,
      values,
      catalog,
    )
    pills.push({
      id: `call:${call.id}`,
      label: alias,
      group: 'upstream',
      detail: `${call.pluginAlias}.${call.functionName}() result`,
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
          detail: `${call.pluginAlias}.${call.functionName}() field`,
          type: fieldTy,
          typeLabel: flowTypeLabel(fieldTy),
          ref: { kind: 'call_result', alias, field },
          sourceNodeId: call.id,
        })
      }
    }
  }

  // 5. Clock built-ins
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

  // 6. Page values (and Stage 3 table column projections `#Table.#Col`)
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
        const listTy: DslType = { type: 'list', item: colTy }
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

/** One type-compatible inline block creation option offered in `Connect a value` (`FR-AUTO-251`). */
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

/**
 * Filters `availableDataPills` strictly to values whose type and scope fit
 * `(nodeId, portId)` (`FR-AUTO-233`, `FR-AUTO-251`).
 */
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

    // Never suggest `today` / `now` on Set Value or Add to List unless the target expects a date/time
    if (isActionNode && pill.group === 'time' && expected?.type !== 'time') {
      return false
    }

    // Plugin Call results cannot feed Conditions or Logic Gates before the Call runs
    if (
      pill.ref.kind === 'call_result' &&
      (targetNode.kind === 'condition' || targetNode.kind === 'logic_gate')
    ) {
      return false
    }

    if (objectSourcePort && !fitsObjectTransformSourceType(pill.type)) {
      return false
    }

    if (expected && expected.type !== 'any') {
      const fits =
        isTypeCompatible(pill.type, expected) ||
        (mathAbsLeft && pill.type.type === 'duration')
      if (!fits) return false
    }

    // Confirm existing canvas nodes satisfy all live port-wiring checks (cycles, scope, etc.)
    if (pill.ref.kind === 'transform_output') {
      const fromPortId = pill.ref.column
        ? `col_out:${pill.ref.column}`
        : pill.ref.field
          ? `field_out:${pill.ref.field}`
          : 'out'
      return canConnectPorts(
        graph,
        pill.ref.nodeId,
        fromPortId,
        nodeId,
        portId,
        values,
        catalog,
      ).ok
    }
    if (
      pill.ref.kind === 'call_result' &&
      !pill.ref.field &&
      pill.sourceNodeId
    ) {
      return canConnectPorts(
        graph,
        pill.sourceNodeId,
        'result',
        nodeId,
        portId,
        values,
        catalog,
      ).ok
    }

    return true
  })
}

/**
 * Returns ONLY inline block creation options whose resulting output fits
 * `(nodeId, portId)` (`FR-AUTO-233`, `FR-AUTO-251`). Never falls back to a
 * `text` constant for non-text types such as `place` (`coordinates`), `dict`,
 * `record`, `list`, `reference`, `url`, `color`, or `duration`.
 */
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
      !targetNode.parentLoopId &&
      targetNode.kind !== 'for_each' &&
      !(
        targetNode.kind === 'transform' &&
        targetNode.config.kind === 'filter_rows'
      ) &&
      canAddNodeKind(graph, 'compose', { catalog }).allowed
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
            group: 'Transforms',
            category: 'transform',
            title: 'Compose List',
            description: 'Build a list from wired items.',
            disabledReason: null,
          },
        },
        keywords: `create new list compose array items inline ${listCompact}`,
      })
    }
    const canMapList =
      opts?.allowBlockDrop !== false &&
      !targetNode.parentLoopId &&
      canAddNodeKind(graph, 'map_list', { catalog }).allowed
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
            group: 'Transforms',
            category: 'transform',
            title: 'Map List',
            description: 'Transform every item in a list (list.map).',
            disabledReason: null,
          },
        },
        keywords: `create new map list transform array items ${listCompact}`,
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

// ---------------------------------------------------------------------------
// Graph Diagnostics, Cycle Detection, Calm Onboarding & Node Problem Mapping
// ---------------------------------------------------------------------------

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
        case 'integer':
        case 'float':
          return typeof slot.value === 'number'
            ? Number.isFinite(slot.value)
            : String(slot.value).trim() !== ''
        case 'date':
        case 'user':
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
      return true
    case 'record': {
      const vals = Object.values(slot.fields)
      const nonEmpty = vals.filter((v) => v.kind !== 'empty')
      if (nonEmpty.length === 0) return false
      return nonEmpty.every((v) => isSlotComplete(v, graph, visited))
    }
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
    return [
      `${label}: connect an input value and enter or connect a comparison value`,
    ]
  }
  if (!leftOk) return [`${label}: connect or pick an input value`]
  if (!rightOk) return [`${label}: enter or connect a comparison value`]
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

/** Finds all node IDs participating in any directed cycle across `graph.edges`. */
function cycleNodeIds(graph: FlowGraph): Set<string> {
  const state = new Map<string, 0 | 1 | 2>()
  const inCycle = new Set<string>()
  const stack: string[] = []

  const dfs = (id: string): void => {
    state.set(id, 1)
    stack.push(id)
    for (const edge of graph.edges) {
      if (edge.fromNodeId !== id) continue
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
    stack.pop()
    state.set(id, 2)
  }

  for (const id of Object.keys(graph.nodes)) {
    if ((state.get(id) ?? 0) === 0) dfs(id)
  }
  return inCycle
}

/** Computes the active (connected) subgraph of `graph` whose nodes participate in execution. */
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
      const an = graph.nodes[aid]
      if (an?.kind === 'for_each') {
        for (const bid of an.bodyNodeIds) enqueue(bid)
        const s = findLoopStartNode(graph, an.id)
        const e = findLoopEndNode(graph, an.id)
        if (s) enqueue(s.id)
        if (e) enqueue(e.id)
      }
    }
    for (const eid of entry.extraActiveIds ?? []) {
      enqueue(eid)
    }
  }

  // Backward traverse `bool` and `data` edges + inline `transform_output` refs
  // (plus anchored `loop_start`/`loop_end` inside active `for_each` and `map_list` containers)
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
    const node = graph.nodes[cur]
    if (!node) continue
    if (node.kind === 'map_list') {
      const s = findLoopStartNode(graph, node.id)
      const e = findLoopEndNode(graph, node.id)
      if (s) enqueue(s.id)
      if (e) enqueue(e.id)
    }
    for (const edge of graph.edges) {
      if (edge.toNodeId === cur) {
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

/**
 * Graph-First completeness and semantic invariant checker (`DR-0077`,
 * `FR-AUTO-230`, `FR-AUTO-231`, `FR-AUTO-236`, `FR-AUTO-237`):
 * - Checks cycles across the whole graph.
 * - Checks Save-time completeness (at least 1 connected trigger+action or formula action).
 * - Checks ONLY active (connected) Conditions, Logic Gates, Transforms, and Actions
 *   so unconnected draft cards NEVER block saving a valid connected flow!
 * - Flags `FR-AUTO-236` trigger-specific outputs on shared/multi-value/scheduled branches,
 *   `FR-AUTO-133` Plugin Calls on non-scheduled triggers, `MAX_EVENTS` & `MAX_RULES`,
 *   and `FR-AUTO-198` cross-rule target collisions.
 */
export function graphProblems(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): FlowProblem[] {
  const problems: FlowProblem[] = []
  const { draft, ruleNodeMap } = compileFlowWithMap(graph, values, catalog)

  // 0. Cycles anywhere in the graph are always live semantic errors
  for (const cid of cycleNodeIds(graph)) {
    problems.push({
      part: 'definition',
      nodeId: cid,
      live: true,
      incomplete: false,
      message: 'This connection creates a cycle',
    })
  }

  // 1. Compiled rule count & cross-rule checks (MAX_RULES, MAX_EVENTS, FR-AUTO-133, FR-AUTO-198)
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

  // Per-rule checks (events limit, FR-AUTO-133, FR-AUTO-198 & FR-AUTO-242)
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
      if (tn.events.some((e) => e.kind === 'value_change')) {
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
        if (an?.kind === 'for_each') {
          return an.bodyNodeIds
            .filter((bid) => graph.nodes[bid]?.kind === 'call')
            .map((bid) => ({ nodeId: bid, actionIndex: actIdx }))
        }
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
      if (!an || (an.kind !== 'set' && an.kind !== 'append')) continue
      const target = effectiveActionTarget(graph, an, values)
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
          kind: an.kind,
          key,
          target,
          ...(originFn ? { originFn } : {}),
        })
      }
    }
    writesByRule.push(ruleWrites)
  })

  // FR-AUTO-198 & FR-AUTO-242: two distinct rules cannot both write the same target
  // when either is `set`, unless both invoke the exact same shared helper function
  // (which runs at most once per snapshot).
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

  // 2. Active node completeness & FR-AUTO-236 trigger-scope checks
  const sortedActive = [...active].sort(compareNodeIds)
  for (const id of sortedActive) {
    const node = graph.nodes[id]
    if (!node) continue

    if (node.kind === 'loop_start' || node.kind === 'loop_end') {
      continue
    }

    if (node.kind === 'map_list') {
      const listSlot = effectivePortSlot(graph, node.id, 'list', node.list)
      if (!isSlotComplete(listSlot, graph)) {
        problems.push({
          part: 'definition',
          nodeId: node.id,
          incomplete: true,
          message: 'Map List: connect or pick a list',
        })
      }
      const endNode = findLoopEndNode(graph, node.id)
      const resultSlot = endNode
        ? effectivePortSlot(graph, endNode.id, 'result', endNode.result)
        : ({ kind: 'empty' } as const)
      if (!isSlotComplete(resultSlot, graph)) {
        problems.push({
          part: 'definition',
          nodeId: node.id,
          incomplete: true,
          message: 'Map List: connect a value or transform to Map End',
        })
      }
    } else if (node.kind === 'trigger') {
      if (graph.mode === 'rules' && node.events.length === 0) {
        const ruleIdx = Math.max(
          0,
          ruleNodeMap.findIndex((r) => r.triggerIds.includes(node.id)),
        )
        problems.push({
          part: 'header',
          rule: ruleIdx,
          nodeId: node.id,
          incomplete: true,
          message: 'Pick a trigger event or schedule',
        })
      }
      continue
    }

    if (node.kind === 'value_source' && node.value) {
      const effSlot = effectiveValueSourceSlot(graph, node)
      if (!isSlotComplete(effSlot, graph)) {
        problems.push({
          part: 'definition',
          nodeId: node.id,
          incomplete: true,
          message:
            effSlot.kind === 'record'
              ? 'Object value: fill or connect at least one field'
              : 'Enter a value',
        })
      }
      continue
    }

    if (node.kind === 'condition') {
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
          incomplete: true,
          message,
        })
      }
    } else if (node.kind === 'logic_gate') {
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
          incomplete: true,
          message: `${label} gate: connect at least one trigger or condition, or remove this gate`,
        })
      }
    } else if (node.kind === 'transform') {
      const cfg = node.config
      switch (cfg.kind) {
        case 'filter_rows': {
          if (!effectiveTransformSource(graph, node)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              incomplete: true,
              message:
                'Filter Rows: connect or pick a table, checklist, or list',
            })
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
          if (!effectiveTransformSource(graph, node)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              incomplete: true,
              message: 'Aggregate: connect or pick a table, checklist, or list',
            })
          }
          break
        }
        case 'list_item': {
          if (!effectiveTransformSource(graph, node)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              incomplete: true,
              message: 'Get List Item: connect a list, table, or checklist',
            })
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
                incomplete: true,
                message: 'Get List Item: enter or connect a 0-based index',
              })
            }
          }
          break
        }
        case 'object_transform': {
          const srcSlot = effectiveObjectSourceSlot(graph, node)
          const hasSource = srcSlot.kind !== 'empty'
          if ((cfg.mode === 'merge' || cfg.mode === 'extract') && !hasSource) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              incomplete: true,
              message:
                cfg.mode === 'extract'
                  ? 'Unpack Fields: connect an input object or list'
                  : 'Update Object: connect a base object or list',
            })
          }
          if (cfg.mode === 'extract') {
            // Unpack Fields exposes each field/column as a right-hand output dot;
            // `extractField`/`extractColumn` is optional (only needed for legacy single-field `out`).
          } else if (cfg.mode === 'list') {
            if (cfg.fields.length === 0) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                incomplete: true,
                message: 'Compose List: drop or add at least one item',
              })
            } else {
              cfg.fields.forEach((row, idx) => {
                const wired = incomingDataEdge(
                  graph,
                  node.id,
                  `field:${row.id}`,
                )
                const fromSrc = Boolean(
                  hasSource && (row.fromField || row.fromColumn),
                )
                if (!wired && !fromSrc && !isSlotComplete(row.value, graph)) {
                  problems.push({
                    part: 'definition',
                    nodeId: node.id,
                    incomplete: true,
                    message: `Compose List: connect or enter a value for Item ${idx + 1}`,
                  })
                }
              })
            }
          } else {
            const validFields = cfg.fields.filter((f) =>
              /^[A-Za-z_][A-Za-z0-9_]*$/.test(f.key.trim()),
            )
            if (validFields.length === 0) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                incomplete: true,
                message: 'Compose Object: drop or add at least one named field',
              })
            } else {
              for (const row of validFields) {
                const wired = incomingDataEdge(
                  graph,
                  node.id,
                  `field:${row.id}`,
                )
                const fromSrc = Boolean(
                  hasSource && (row.fromField || row.fromColumn),
                )
                if (!wired && !fromSrc && !isSlotComplete(row.value, graph)) {
                  problems.push({
                    part: 'definition',
                    nodeId: node.id,
                    incomplete: true,
                    message: `Compose Object: connect, copy, or enter a value for "${row.key.trim()}"`,
                  })
                }
              }
            }
          }
          break
        }
        case 'math': {
          const left = effectivePortSlot(graph, node.id, 'left', cfg.left)
          if (!isSlotComplete(left, graph)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              incomplete: true,
              message: 'Math: connect or enter the left value',
            })
          }
          const arity = mathOpSpec(cfg.op).arity
          if (arity === 'binary') {
            const right = effectivePortSlot(graph, node.id, 'right', cfg.right)
            if (!isSlotComplete(right, graph)) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                incomplete: true,
                message: 'Math: connect or enter the right value',
              })
            }
          }
          if (arity === 'ternary') {
            const min = effectivePortSlot(graph, node.id, 'min', cfg.min)
            const max = effectivePortSlot(graph, node.id, 'max', cfg.max)
            if (!isSlotComplete(min, graph) || !isSlotComplete(max, graph)) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                incomplete: true,
                message: 'Math (clamp): enter both minimum and maximum bounds',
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
              incomplete: true,
              message: 'Date calculation: connect or pick a date value',
            })
          }
          if (dateOpSpec(cfg.op).takesAmount) {
            const amt = effectivePortSlot(graph, node.id, 'amount', cfg.amount)
            if (!isSlotComplete(amt, graph)) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                incomplete: true,
                message: 'Date calculation: enter an amount',
              })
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
              incomplete: true,
              message: 'Text transform: connect or enter a text value',
            })
          }
          break
        }
        case 'plugin_query': {
          if (!cfg.pluginAlias.trim() || !cfg.functionName.trim()) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              incomplete: true,
              message: 'Pick a plugin query',
            })
          } else {
            const plugin = catalog?.plugins.find(
              (p) => p.alias === cfg.pluginAlias,
            )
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
                  incomplete: true,
                  message: `Plugin query: connect or enter ${paramName}`,
                })
              }
            }
          }
          const hasValueTrigger = upstreamTriggerIds(graph, node.id).some(
            (tid) => {
              const tn = graph.nodes[tid]
              return (
                tn?.kind === 'trigger' &&
                tn.events.some((e) => e.kind === 'value_change')
              )
            },
          )
          if (hasValueTrigger) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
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
          incomplete: true,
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
          incomplete: true,
          message:
            node.kind === 'append'
              ? 'Connect an item value to Item'
              : 'Connect a value block to Value',
        })
      } else {
        collectConditionalSlotProblems(val, graph, node.id, problems)
      }
    } else if (node.kind === 'for_each') {
      const list = effectivePortSlot(graph, node.id, 'list', node.list)
      if (!isSlotComplete(list, graph)) {
        problems.push({
          part: 'action',
          index: 0,
          nodeId: node.id,
          incomplete: true,
          message: 'Connect or pick a list to loop over',
        })
      }
    } else if (node.kind === 'call') {
      if (
        node.rawXml === undefined &&
        (!node.pluginAlias.trim() || !node.functionName.trim())
      ) {
        problems.push({
          part: 'action',
          index: 0,
          nodeId: node.id,
          incomplete: true,
          message: 'Pick a plugin command',
        })
      } else if (node.rawXml === undefined) {
        const plugin = catalog?.plugins.find(
          (p) => p.alias === node.pluginAlias,
        )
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
              incomplete: true,
              message: `Plugin command: connect or enter ${paramName}`,
            })
          } else {
            collectConditionalSlotProblems(eff, graph, node.id, problems)
          }
        }
      }
    }

    // FR-AUTO-236 trigger-specific output gating on active consuming nodes
    if (
      graph.mode === 'rules' &&
      node.kind !== 'value_source' &&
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
                : node.kind === 'transform' || node.kind === 'map_list'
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
                  : node.kind === 'transform' || node.kind === 'map_list'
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
    }
  }

  // 3. Live semantic data-edge type-mismatch diagnostics (FR-AUTO-251, FR-AUTO-254):
  // surface incompatible connected wires immediately even when an upstream
  // block is partially unfilled and has not yet compiled for WASM checking.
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
        toNode.kind === 'set' &&
        edge.toPortId === 'value' &&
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
                  toNode.kind === 'map_list' ||
                  toNode.kind === 'value_source'
                ? 'definition'
                : 'action',
          index: 0,
          nodeId: toNode.id,
          live: true,
          incomplete: false,
          message: `Type mismatch: ${portLabel} expects ${flowTypeLabel(toExpected)}, got ${flowTypeLabel(fromType)}`,
        })
      }
    }
  }

  // Deduplicate problems by `(nodeId, message)` so errors never repeat (`FR-AUTO-255`).
  const deduped: FlowProblem[] = []
  const seenProblemKey = new Set<string>()
  for (const problem of problems) {
    const key = `${problem.nodeId ?? ''}::${problem.message}`
    if (seenProblemKey.has(key)) continue
    seenProblemKey.add(key)
    deduped.push(problem)
  }

  return deduped
}

const ONBOARDING_INCOMPLETE_RE =
  /^(needs a name|needs an action|needs a trigger|needs a value|needs a list|needs an event|pick a |pick what |write an? |connect |enter )/i

function isIncompleteProblem(problem: FlowProblem): boolean {
  if (problem.incomplete === true) return true
  if (problem.incomplete === false || problem.live === true) return false
  if (problem.positions !== undefined) return false
  return ONBOARDING_INCOMPLETE_RE.test(problem.message.trim())
}

/**
 * Filters combined WASM + client `FlowProblem`s for calm new-flow onboarding
 * (`DR-0076`, `DR-0077`): on a brand-new flow before Save is attempted,
 * suppresses incomplete/unconfigured notices while surfacing real semantic
 * errors immediately.
 */
export function visibleFlowProblems(
  problems: readonly FlowProblem[],
  options: { isNew: boolean; saveAttempted: boolean },
): FlowProblem[] {
  if (!options.isNew || options.saveAttempted) return [...problems]
  return problems.filter((p) => !isIncompleteProblem(p))
}

/** Maps Rust `AutomationProblem[]` (by `nodeId`, `function`, or `rule`, `part`, `index` via `ruleMap`) to canvas `nodeId`s. */
export function mapProblemsToNodes(
  graph: FlowGraph,
  problems: readonly AutomationProblem[],
  ruleMap?: readonly CompiledRuleNodeMap[],
  functionMap?: Readonly<Record<string, CompiledFunctionNodeMap>>,
): {
  byNode: Record<string, AutomationProblem[]>
  global: AutomationProblem[]
} {
  const byNode: Record<string, AutomationProblem[]> = {}
  const global: AutomationProblem[] = []
  const push = (id: string, problem: AutomationProblem): void => {
    const list = byNode[id]
    if (list) list.push(problem)
    else byNode[id] = [problem]
  }

  let resolvedRuleMap = ruleMap
  let resolvedFnMap = functionMap
  if (!resolvedRuleMap || !resolvedFnMap) {
    const compiled = compileFlowWithMap(graph)
    resolvedRuleMap = resolvedRuleMap ?? compiled.ruleNodeMap
    resolvedFnMap = resolvedFnMap ?? compiled.functionNodeMap
  }

  for (const problem of problems) {
    if (problem.nodeId && graph.nodes[problem.nodeId]) {
      push(problem.nodeId, problem)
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
          push(targetId, problem)
          continue
        }
      }
    }
    const entry =
      problem.rule !== undefined ? resolvedRuleMap[problem.rule] : undefined
    if (!entry) {
      global.push(problem)
      continue
    }
    const fallbackRoot = entry.triggerIds[0]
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
      if (targetId) push(targetId, problem)
      else global.push(problem)
      continue
    }
    global.push(problem)
  }
  return { byNode, global }
}

/** Blocks and edges directly participating in a specific validation error. */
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

  // Reverse BFS from `endId` to discover every bool edge/node that can reach `endId`,
  // then forward BFS from `startIds` restricted to that reachable set so only edges on
  // an actual directed path `start ->* end` are included.
  const canReachEnd = new Set<string>([endId])
  const revQueue: string[] = [endId]
  while (revQueue.length > 0) {
    const cur = revQueue.shift() as string
    for (const e of graph.edges) {
      if (e.kind !== 'bool' || e.toNodeId !== cur) continue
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
  while (fwdQueue.length > 0) {
    const cur = fwdQueue.shift() as string
    for (const e of graph.edges) {
      if (e.kind !== 'bool' || e.fromNodeId !== cur) continue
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

  const toExpected = resolvePortExpectedType(
    toNode,
    edge.toPortId,
    graph,
    values,
    catalog,
  )
  if (fromType && toExpected) {
    const clearSetAllowed =
      toNode.kind === 'set' &&
      edge.toPortId === 'value' &&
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

/**
 * Resolves the exact set of canvas blocks and arrows related to a single
 * validation error so errored blocks and offending wires turn red together.
 */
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
  let primaryId: string | undefined
  if (problem.nodeId && graph.nodes[problem.nodeId]) {
    primaryId = problem.nodeId
  } else if (problem.function && functionMap?.[problem.function]) {
    const fnEntry = functionMap[problem.function]
    primaryId =
      problem.part === 'action'
        ? (fnEntry.actionIds[problem.index] ?? fnEntry.entryNodeId)
        : fnEntry.entryNodeId
  } else if (entry) {
    const fallbackRoot = entry.triggerIds[0]
    if (problem.part === 'header' || problem.part === 'definition') {
      primaryId = fallbackRoot
    } else if (problem.part === 'condition') {
      primaryId =
        entry.conditionIds[problem.index] ??
        entry.conditionIds[0] ??
        fallbackRoot
    } else if (problem.part === 'action') {
      primaryId = entry.actionIds[problem.index] ?? fallbackRoot
    }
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

  // 1. Trigger-specific output (`old()`/`added()`/`removed()`/`edited()`) scope error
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
      for (const e of graph.edges) {
        if (e.kind !== 'data' || e.toNodeId !== cid) continue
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

  // 2. Schedule cross-page restriction (FR-AUTO-042)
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
      for (const e of graph.edges) {
        if (e.kind !== 'data' || e.toNodeId !== nid) continue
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

  // 3. Same-target write collision across lanes (FR-AUTO-198)
  if (
    /same (value|target)|two rules|already written|more than one rule|writes to the same/i.test(
      msg,
    )
  ) {
    const collidingSets = new Set<string>()
    const targetKeys = new Set<string>()
    const checkSet = (nid: string) => {
      const n = graph.nodes[nid]
      if (n?.kind !== 'set') return
      const t = effectiveActionTarget(graph, n, values)
      if (!t || 'item' in t) return
      const key = JSON.stringify(t)
      targetKeys.add(key)
      collidingSets.add(nid)
    }
    if (primaryId) checkSet(primaryId)
    for (const aid of entry?.actionIds ?? []) checkSet(aid)
    if (targetKeys.size > 0) {
      for (const n of Object.values(graph.nodes)) {
        if (n.kind !== 'set') continue
        const t = effectiveActionTarget(graph, n, values)
        if (!t || 'item' in t) continue
        if (targetKeys.has(JSON.stringify(t))) {
          collidingSets.add(n.id)
        }
      }
    }
    for (const sid of collidingSets) {
      nodeIds.add(sid)
      addDataEdgeAndSource(incomingDataEdge(graph, sid, 'target'))
      for (const e of graph.edges) {
        if (e.kind === 'bool' && e.toNodeId === sid) {
          edgeIds.add(e.id)
          nodeIds.add(e.fromNodeId)
        }
      }
    }
  }

  // 4. Circular watch/write self-loop (FR-AUTO-175)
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
      return n?.kind === 'set' || n?.kind === 'append'
    })
    for (const wid of writers) {
      nodeIds.add(wid)
      addDataEdgeAndSource(incomingDataEdge(graph, wid, 'target'))
      const traced = traceBoolPathsBetween(graph, trigIds, wid)
      for (const id of traced.nodeIds) nodeIds.add(id)
      for (const id of traced.edgeIds) edgeIds.add(id)
    }
  }

  // 5. Plugin Call under a value-change trigger (FR-AUTO-133)
  if (
    /plugin.*schedule|only.*schedule|command.*schedule|scheduled rule/i.test(
      msg,
    )
  ) {
    const callIds = new Set<string>()
    if (primaryNode?.kind === 'call') callIds.add(primaryNode.id)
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
            t.events.some((ev) => ev.kind === 'value_change')
          )
        }),
      )
      const traced = traceBoolPathsBetween(graph, valTrigs, cid)
      for (const id of traced.nodeIds) nodeIds.add(id)
      for (const id of traced.edgeIds) edgeIds.add(id)
    }
  }

  // 6. Read-only removed(...) loop error (FR-AUTO-169)
  if (/read-only|removed\(/i.test(msg)) {
    const loopId =
      primaryNode?.kind === 'for_each'
        ? primaryNode.id
        : primaryNode?.parentLoopId
    if (loopId && graph.nodes[loopId]) {
      nodeIds.add(loopId)
      addDataEdgeAndSource(incomingDataEdge(graph, loopId, 'list'))
    }
  }

  // 7. Direct invalid / incompatible incoming data edges on the primary node
  if (primaryId && primaryNode) {
    for (const e of graph.edges) {
      if (e.kind !== 'data' || e.toNodeId !== primaryId) continue
      if (isDataEdgeInvalid(graph, e, values, catalog)) {
        addDataEdgeAndSource(e)
      }
    }

    // Fallback hints for WASM diagnostics on typed input ports when no edge was flagged yet
    if (edgeIds.size === 0) {
      if (primaryNode.kind === 'set' || primaryNode.kind === 'append') {
        if (/target|list|checklist|writable|read-only/i.test(msg)) {
          addDataEdgeAndSource(incomingDataEdge(graph, primaryId, 'target'))
        } else if (
          /value|item|type|expected|mismatch|boolean|integer|float|string|record|checked|label|entry|cannot|assign|append/i.test(
            msg,
          )
        ) {
          addDataEdgeAndSource(incomingDataEdge(graph, primaryId, 'value'))
        }
      } else if (primaryNode.kind === 'condition') {
        if (
          /type|expected|mismatch|operator|compare|list|record|boolean|number|string/i.test(
            msg,
          )
        ) {
          addDataEdgeAndSource(incomingDataEdge(graph, primaryId, 'left'))
          addDataEdgeAndSource(incomingDataEdge(graph, primaryId, 'right'))
        }
      } else if (primaryNode.kind === 'transform') {
        if (
          /type|expected|mismatch|list|record|field|number|string|date|time|index/i.test(
            msg,
          )
        ) {
          addDataEdgeAndSource(incomingDataEdge(graph, primaryId, 'source'))
        }
      } else if (primaryNode.kind === 'map_list') {
        if (/list|type|expected|mismatch/i.test(msg)) {
          addDataEdgeAndSource(incomingDataEdge(graph, primaryId, 'list'))
        }
        if (/map end|output|result|type|expected|mismatch/i.test(msg)) {
          const endNode = findLoopEndNode(graph, primaryId)
          if (endNode) {
            addDataEdgeAndSource(incomingDataEdge(graph, endNode.id, 'result'))
          }
        }
      }
    }
  }

  // Include every edge whose both endpoints participate in this error
  for (const e of graph.edges) {
    if (nodeIds.has(e.fromNodeId) && nodeIds.has(e.toNodeId)) {
      edgeIds.add(e.id)
    }
  }

  return { nodeIds, edgeIds }
}

/**
 * Aggregates per-problem and total red error highlight scopes across every
 * visible `FlowProblem` in the graph.
 */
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

// ---------------------------------------------------------------------------
// Card 1-line summaries
// ---------------------------------------------------------------------------

function compactConditionOp(op: ConditionOperator, leftType?: DslType): string {
  return operatorSpec(op, leftType).label
}

/** Concise 1-line preview shown directly on a canvas node card. */
export function nodeSummary(
  node: FlowNode,
  values?: ExpressionValues,
  graph?: FlowGraph,
): string {
  switch (node.kind) {
    case 'trigger': {
      if (node.events.length === 0) return 'Pick an event or schedule'
      return node.events
        .map((e) => {
          if (e.kind === 'schedule') return scheduleDescription(e.schedule)
          if (e.kind === 'expr') return 'Custom trigger'
          const base = values
            ? `#${findVariableByAttrs(e.attrs, values)?.exprValue.name ?? 'Missing value'}`
            : 'Value'
          if (e.column) {
            const col =
              values?.columns.find((c) => c.attrs.id === e.column)?.name ??
              'column'
            return `${base}.#${col} ${e.event}`
          }
          if (e.field) return `${base}.${e.field} ${e.event}`
          if (e.keys?.length) return `${base}.${e.keys.join('.')} ${e.event}`
          return `${base} ${e.event}`
        })
        .join(' or ')
    }
    case 'formula_source':
      return node.watches.length > 0
        ? `Watches ${node.watches.join(', ')}`
        : 'Updates automatically when inputs change'
    case 'value_source':
      return valueSourceDisplayLabel(node, values, graph)
    case 'condition': {
      const row = node.row
      if (row.kind === 'expr') {
        return isXmlEmpty(row.xml)
          ? 'Write condition expression'
          : 'Custom expression'
      }
      const leftEdge = graph
        ? incomingDataEdge(graph, node.id, 'left')
        : undefined
      const leftSlot = graph
        ? effectivePortSlot(graph, node.id, 'left', row.left)
        : row.left
      if (leftSlot.kind === 'empty') return 'Pick input & condition'
      const rightSlot = graph
        ? effectivePortSlot(graph, node.id, 'right', row.right)
        : row.right
      const leftType =
        graph && values
          ? resolveSlotValueType(leftSlot, graph, values)
          : undefined
      const opText = compactConditionOp(row.operator, leftType)
      const takesRight = operatorSpec(row.operator, leftType).takesRight
      const predicate = takesRight
        ? `${opText} ${slotShortSummary(rightSlot, values, graph)}`
        : opText
      return leftEdge
        ? predicate
        : `${slotShortSummary(leftSlot, values, graph)} ${predicate}`
    }
    case 'logic_gate':
      if (node.op === 'and') return 'Match All (AND)'
      if (node.op === 'or') return 'Match Any (OR)'
      return 'NOT'
    case 'transform':
      return node.label?.trim() || transformDefaultLabel(node, values, graph)
    case 'for_each': {
      const listSlot = graph
        ? effectivePortSlot(graph, node.id, 'list', node.list)
        : node.list
      return `For each ${node.item || 'item'} in ${slotShortSummary(listSlot, values, graph)}`
    }
    case 'map_list': {
      const listSlot = graph
        ? effectivePortSlot(graph, node.id, 'list', node.list)
        : node.list
      return `Map each ${loopContainerItemName(node)} in ${slotShortSummary(listSlot, values, graph)}`
    }
    case 'loop_start': {
      const parent = graph?.nodes[node.parentLoopId]
      const itemName = isLoopContainerNode(parent)
        ? loopContainerItemName(parent)
        : 'item'
      return parent?.kind === 'map_list'
        ? `Each ${itemName}`
        : `Start (${itemName})`
    }
    case 'loop_end': {
      const parent = graph?.nodes[node.parentLoopId]
      if (parent?.kind === 'map_list') {
        const resSlot = graph
          ? effectivePortSlot(graph, node.id, 'result', node.result)
          : (node.result ?? { kind: 'empty' as const })
        return resSlot.kind !== 'empty'
          ? `Output ${slotShortSummary(resSlot, values, graph)}`
          : 'Mapped output'
      }
      return 'End of iteration'
    }
    case 'set': {
      const parentLoop = node.parentLoopId
        ? graph?.nodes[node.parentLoopId]
        : undefined
      const itemName =
        parentLoop?.kind === 'for_each' ? parentLoop.item : 'item'
      const target = graph
        ? effectiveActionTarget(graph, node, values)
        : node.target
      const valSlot = graph
        ? effectivePortSlot(graph, node.id, 'value', node.value)
        : node.value
      return `Set ${targetDisplayName(target, values, itemName)} = ${slotShortSummary(valSlot, values, graph)}`
    }
    case 'append': {
      const parentLoop = node.parentLoopId
        ? graph?.nodes[node.parentLoopId]
        : undefined
      const itemName =
        parentLoop?.kind === 'for_each' ? parentLoop.item : 'item'
      const target = graph
        ? effectiveActionTarget(graph, node, values)
        : node.target
      const valSlot = graph
        ? effectivePortSlot(graph, node.id, 'value', node.value)
        : node.value
      return `Add ${slotShortSummary(valSlot, values, graph)} to ${targetDisplayName(target, values, itemName)}`
    }
    case 'call':
      if (!node.pluginAlias || !node.functionName) {
        return 'Pick a plugin command'
      }
      return `${node.pluginAlias}.${node.functionName}(…)${node.as ? ` → ${node.as}` : ''}`
  }
}
