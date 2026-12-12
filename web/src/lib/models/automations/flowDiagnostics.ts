/**
 * Flow graph diagnostics, cycle detection, calm onboarding problem filtering,
 * node problem mapping, and error scope/edge highlighting (`DR-0077`).
 */

import type { ExpressionValues } from './expressionValues'
import type { AutomationProblem, PluginCatalog } from './automations'
import {
  canReachControlFlow,
  compareNodeIds,
  type CompiledFunctionNodeMap,
  type CompiledRuleNodeMap,
  type ConditionGroup,
  type ConditionRow,
  dateOpSpec,
  edgeSourceValueRef,
  effectiveActionTarget,
  effectiveObjectSourceSlot,
  effectivePortSlot,
  effectiveReferenceWriteSlot,
  effectiveTransformSource,
  effectiveValueSourceSlot,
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
  incomingBoolEdges,
  incomingDataEdge,
  isCausalOperationNode,
  isControlFlowEdge,
  isDeviceSideTriggerEvent,
  isItemTarget,
  isLoopContainerNode,
  isLoopReadOnly,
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
  type RuleTarget,
  sameValueAttrs,
  type SlotValue,
  targetDisplayName,
  transformDefaultLabel,
  triggerScopeOf,
  upstreamTriggerIds,
  type ValueRef,
  valueRefToRuleTarget,
  valueSourceDisplayLabel,
} from './flowCatalog'
import { compileFlowWithMap } from './flowCompile'
import { computeNodePorts } from './flowLayout'
import {
  collectDirectConsumedRefs,
  invalidTriggerInputReason,
  upstreamTriggerSpecificRefs,
} from './flowGraphMutations'

// ---------------------------------------------------------------------------
// Graph Diagnostics, Cycle Detection, Calm Onboarding & Node Problem Mapping
// ---------------------------------------------------------------------------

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
    }
    for (const eid of entry.extraActiveIds ?? []) {
      enqueue(eid)
    }
  }
  // FR-AUTO-268: a root-canvas reference block with an explicit Set / Add item
  // write wired (even before `When` is connected) is active and must report
  // missing `When` causality immediately.
  for (const node of Object.values(graph.nodes)) {
    if (
      node.kind === 'value_source' &&
      !node.parentLoopId &&
      referenceWriteActionKind(graph, node) !== null
    ) {
      enqueue(node.id)
    }
  }

  // Backward traverse `bool` and `data` edges + inline `transform_output` refs
  // (plus anchored `loop_start`/`loop_end`/`map_input` inside active `map_list` blocks)
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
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
  if (node.kind === 'value_source') {
    return valueSourceDisplayLabel(node, values, graph)
  }
  return node.id
}

/**
 * Finds direct upstream root-canvas causal operation producers (`transform`,
 * `map_list`, `call`, or active reference write gates) that feed data into
 * `consumerId`, walking backward transparently through pure unwired
 * `value_source` blocks (e.g. `Text Template` or inline records) and stopping
 * at the first causal producer (`DR-0089`, `DR-0090`, `FR-AUTO-267`,
 * `FR-AUTO-268`).
 */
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

    for (const edge of graph.edges) {
      if (edge.kind !== 'data' || edge.toNodeId !== curId) continue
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

    if (
      node.kind === 'loop_start' ||
      node.kind === 'loop_end' ||
      node.kind === 'map_input'
    ) {
      continue
    }

    if (isLoopContainerNode(node)) {
      const label = node.kind === 'filter_list' ? 'Filter List' : 'Map List'
      const listSlot = effectivePortSlot(graph, node.id, 'list', node.list)
      if (!isSlotComplete(listSlot, graph)) {
        problems.push({
          part: 'definition',
          nodeId: node.id,
          portId: 'list',
          incomplete: true,
          message: `${label}: connect or pick a list`,
        })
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
        }
      }
      // FR-AUTO-262 & FR-AUTO-273: validate pass-through input names and flag unwired inputs still used inside
      const passInputs = node.passInputs ?? []
      const seenPassKeys = new Set<string>()
      for (const inp of passInputs) {
        const trimmed = inp.key.trim()
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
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
      } else if (
        graph.mode === 'rules' &&
        node.events.length === 1 &&
        node.events[0].kind === 'plugin_trigger'
      ) {
        const ev = node.events[0]
        const ruleIdx = Math.max(
          0,
          ruleNodeMap.findIndex((r) => r.triggerIds.includes(node.id)),
        )
        if (!ev.pluginInstallationId.trim() || !ev.triggerName.trim()) {
          problems.push({
            part: 'header',
            rule: ruleIdx,
            nodeId: node.id,
            incomplete: true,
            message: 'Pick a plugin trigger',
          })
        } else if (
          catalog &&
          !catalog.plugins.some((p) => p.id === ev.pluginInstallationId.trim())
        ) {
          problems.push({
            part: 'header',
            rule: ruleIdx,
            nodeId: node.id,
            live: true,
            incomplete: false,
            message: 'This plugin is not installed or is turned off',
          })
        } else {
          // FR-AUTO-280: validate parameterized plugin trigger inputs (`arg:0..N`).
          const info = resolvePluginTriggerPayload(node, catalog)
          const pluginLabel = pluginDisplayName(ev.pluginInstallationId, catalog)
          const params = info?.trigger.params ?? []
          for (let i = 0; i < params.length; i += 1) {
            const param = params[i]
            const portId = `arg:${i}`
            const wiredEdge = incomingDataEdge(graph, node.id, portId)
            if (wiredEdge) {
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
      continue
    }

    if (node.kind === 'value_source' && !node.value) {
      if (isReferenceWriteGate(graph, node, values)) {
        const writeKind = referenceWriteActionKind(graph, node)
        if (valueRefToRuleTarget(node.ref, writeKind ?? 'set', values) === null) {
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
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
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
        const flaggedInputs = new Set<string>()
        for (const seg of node.value.segments) {
          if (seg.kind !== 'input' || flaggedInputs.has(seg.inputId)) continue
          const inp = inputs.find((i) => i.id === seg.inputId)
          if (!inp || !incomingDataEdge(graph, node.id, `input:${seg.inputId}`)) {
            flaggedInputs.add(seg.inputId)
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: `input:${seg.inputId}`,
              incomplete: true,
              message: `Text template: connect a value to "#${inp?.key.trim() || seg.inputId}" or remove it`,
            })
          }
        }
        continue
      }
      const effSlot = effectiveValueSourceSlot(graph, node)
      if (
        effSlot.kind === 'literal' &&
        effSlot.valueType === 'url' &&
        String(effSlot.value).trim() !== '' &&
        !isHttpUrl(String(effSlot.value))
      ) {
        problems.push({
          part: 'definition',
          nodeId: node.id,
          live: true,
          incomplete: false,
          message: 'URL value must start with http:// or https://',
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
        const leftSlot = effectivePortSlot(graph, node.id, 'left', node.row.left)
        if (!isSlotComplete(leftSlot, graph)) missingPorts.push('left')
        if (operatorSpec(node.row.operator).takesRight) {
          const rightSlot = effectivePortSlot(
            graph,
            node.id,
            'right',
            node.row.right,
          )
          if (!isSlotComplete(rightSlot, graph)) missingPorts.push('right')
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
          if (!effectiveTransformSource(graph, node)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'source',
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
              portId: 'source',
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
              portId: 'source',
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
                portId: 'index',
                incomplete: true,
                message: 'Get List Item: connect a 0-based index',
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
              portId: 'source',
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
                portId: 'field:__add__',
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
                // FR-AUTO-266: every item port must be visibly wired from a canvas block (no hidden inline values).
                if (!wired && !fromSrc) {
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
            const validFields = cfg.fields.filter(
              (f) =>
                Boolean(f.keyColumn) ||
                /^[A-Za-z_][A-Za-z0-9_]*$/.test(f.key.trim()),
            )
            if (validFields.length === 0) {
              problems.push({
                part: 'definition',
                nodeId: node.id,
                portId: 'field:__add__',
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
                // FR-AUTO-266: every field port must be visibly wired from a canvas block (no hidden inline values).
                if (!wired && !fromSrc) {
                  const title =
                    cfg.mode === 'merge' ? 'Update Object' : 'Compose Object'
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
          }
          break
        }
        case 'math': {
          const left = effectivePortSlot(graph, node.id, 'left', cfg.left)
          if (!isSlotComplete(left, graph)) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              portId: 'left',
              incomplete: true,
              message: 'Math: connect the left value',
            })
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
            }
          }
          if (arity === 'ternary') {
            const min = effectivePortSlot(graph, node.id, 'min', cfg.min)
            const max = effectivePortSlot(graph, node.id, 'max', cfg.max)
            const missingBounds: string[] = []
            if (!isSlotComplete(min, graph)) missingBounds.push('min')
            if (!isSlotComplete(max, graph)) missingBounds.push('max')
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
          if (!cfg.pluginInstallationId.trim() || !cfg.functionName.trim()) {
            problems.push({
              part: 'definition',
              nodeId: node.id,
              incomplete: true,
              message: 'Pick a plugin query',
            })
          } else {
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
              : 'Connect a value block to Value',
        })
      } else {
        collectConditionalSlotProblems(val, graph, node.id, problems)
      }
    } else if (node.kind === 'call') {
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
          }
        }
      }
    }

    // FR-AUTO-267 (DR-0089) & FR-AUTO-268 (DR-0090): strict root-canvas
    // `When` -> `Then` causality on every active root-canvas non-value block
    // (`condition`, `logic_gate`, `transform`, `map_list`, `set`, `append`,
    // `call`) AND every active reference write gate (`value_source` with
    // `Set`/`Add item`/`When`/`Then`). Pure unwired reference blocks remain exempt.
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

    // FR-AUTO-236 trigger-specific output gating on active consuming nodes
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

      // FR-AUTO-279, FR-AUTO-308: Trigger payload refs can be consumed downstream of their trigger
      // or downstream of merged compatible triggers sharing the same payload schema.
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

  // 2b. Live FR-AUTO-133 check on any `plugin_query` wired to a value-change
  // trigger via `When` (`gate`), even before a downstream action is connected (`FR-AUTO-257`).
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

  // 2c. Live missing-target check on any Set / Append action that already has a
  // wired or filled value even before a Trigger `When` wire is connected.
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

  // 2d. Live mutual-exclusivity check on any Filter List exit node where both Keep and Discard are wired (`FR-AUTO-273`).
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

/**
 * Filters combined WASM + client `FlowProblem`s for calm new-flow onboarding
 * and draft-node editing (`DR-0076`, `DR-0077`, `FR-AUTO-293`): before Save is
 * attempted, suppresses incomplete/unconfigured notices on brand-new flows and
 * on newly added draft nodes while still surfacing real semantic errors
 * immediately.
 */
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

/** Maps Rust `AutomationProblem[]` / `FlowProblem[]` (by `nodeId`, `function`, or `rule`, `part`, `index` via `ruleMap`) to canvas `nodeId`s. */
export function mapProblemsToNodes(
  graph: FlowGraph,
  problems: readonly FlowProblem[],
  ruleMap?: readonly CompiledRuleNodeMap[],
  functionMap?: Readonly<Record<string, CompiledFunctionNodeMap>>,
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
      if (!isControlFlowEdge(graph, e) || e.toNodeId !== cur) continue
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
      if (!isControlFlowEdge(graph, e) || e.fromNodeId !== cur) continue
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
      for (const e of graph.edges) {
        if (isControlFlowEdge(graph, e) && e.toNodeId === sid) {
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

  // 5. Plugin Call / Query under a value-change trigger (FR-AUTO-133, FR-AUTO-257)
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

  // 6. Read-only removed(...) error (FR-AUTO-169)
  if (/read-only|removed\(/i.test(msg)) {
    const loopId = isLoopContainerNode(primaryNode)
      ? primaryNode.id
      : primaryNode?.parentLoopId
    if (loopId && graph.nodes[loopId]) {
      nodeIds.add(loopId)
      addDataEdgeAndSource(incomingDataEdge(graph, loopId, 'list'))
    }
  }

  // 6b. Strict root-canvas causality ordering error (FR-AUTO-267)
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
      } else if (isReferenceWriteGate(graph, primaryNode, values)) {
        if (
          /value|item|type|expected|mismatch|boolean|integer|float|string|record|checked|label|entry|cannot|assign|append/i.test(
            msg,
          )
        ) {
          addDataEdgeAndSource(
            incomingDataEdge(graph, primaryId, 'set') ??
              incomingDataEdge(graph, primaryId, 'append'),
          )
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

/**
 * Aggregates every validation problem belonging to `mapNodeId` itself OR any
 * transitive descendant node inside `mapNodeId` (including nested `map_list`s)
 * so collapsed `Map List` cards surface an accurate error badge (`FR-AUTO-261`).
 */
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
