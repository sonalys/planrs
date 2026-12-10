/**
 * Pure Trace-to-FlowGraph path overlay builder (`DR-0096`, `FR-AUTO-290`).
 *
 * Maps an {@link AutomationTrace} onto a {@link FlowGraph} so the visual canvas
 * can highlight taken execution paths, errored steps/edges, skipped steps,
 * per-block durations, and feeding value sources, and detect when the graph
 * has been edited since the trace was recorded (`staleGraph`).
 */

import type { AutomationTrace, TraceStep, TraceStepStatus } from './automations'
import { type FlowEdge, type FlowGraph, isControlFlowEdge } from './flowCatalog'

export interface FlowTraceOverlay {
  /** All canvas nodes touched by the selected trace (executed steps, bridged pass-through gates, and feeding value sources). */
  visitedNodeIds: Set<string>
  /** Canvas nodes whose recorded trace step(s) ended in `error`. */
  erroredNodeIds: Set<string>
  /** Canvas nodes whose only recorded trace step(s) were `skipped` (e.g. `already_ran` without an `ok`/`error` run). */
  skippedNodeIds: Set<string>
  /** Taken `bool` control-flow edges, bridged pass-through gate edges, and incoming `data` / `when` edges feeding visited nodes. */
  visitedEdgeIds: Set<string>
  /** Control-flow edges leading directly into an errored canvas node. */
  erroredEdgeIds: Set<string>
  /** Cumulative execution duration in microseconds per canvas node ID (only for nodes with recorded steps). */
  durationByNodeId: Map<string, number>
  /** Highest-severity status per canvas node ID (`error` > `ok` > `skipped`). */
  statusByNodeId: Map<string, TraceStepStatus>
  /** Recorded {@link TraceStep}s grouped by canvas node ID in execution order. */
  stepsByNodeId: Map<string, TraceStep[]>
  /** `true` when any recorded step references a `node_id` no longer present in `graph.nodes`. */
  staleGraph: boolean
  /** Distinct missing `node_id` values referenced by the trace when `staleGraph` is `true`. */
  missingNodeIds: string[]
}

function emptyOverlay(): FlowTraceOverlay {
  return {
    visitedNodeIds: new Set(),
    erroredNodeIds: new Set(),
    skippedNodeIds: new Set(),
    visitedEdgeIds: new Set(),
    erroredEdgeIds: new Set(),
    durationByNodeId: new Map(),
    statusByNodeId: new Map(),
    stepsByNodeId: new Map(),
    staleGraph: false,
    missingNodeIds: [],
  }
}

function stepOutputTruthy(step: TraceStep): boolean | null {
  if (step.branch === 'then' || step.branch === 'true') return true
  if (step.branch === 'else' || step.branch === 'false') return false
  if (typeof step.output === 'boolean') return step.output
  if (
    step.output &&
    typeof step.output === 'object' &&
    !Array.isArray(step.output) &&
    Object.hasOwn(step.output, 'truthy') &&
    typeof (step.output as { truthy?: unknown }).truthy === 'boolean'
  ) {
    return (step.output as { truthy: boolean }).truthy
  }
  return null
}

function conditionPolarities(steps: readonly TraceStep[] | undefined): {
  positive: boolean
  negative: boolean
} {
  let positive = false
  let negative = false
  if (!steps) return { positive, negative }
  for (const step of steps) {
    if (step.status === 'error') continue
    const truth = stepOutputTruthy(step)
    if (truth === true) positive = true
    else if (truth === false) negative = true
  }
  return { positive, negative }
}

function statusSeverity(status: TraceStepStatus): number {
  if (status === 'error') return 3
  if (status === 'ok') return 2
  return 1
}

/**
 * Projects a single {@link AutomationTrace} onto `graph`, returning node and
 * edge highlight sets, cumulative per-node durations, step lookups, and
 * stale-graph detection (`DR-0096`, `FR-AUTO-290`).
 */
export function buildFlowTraceOverlay(
  graph: FlowGraph,
  trace: AutomationTrace | null,
): FlowTraceOverlay {
  if (!trace) return emptyOverlay()

  const overlay = emptyOverlay()
  const {
    visitedNodeIds,
    erroredNodeIds,
    skippedNodeIds,
    visitedEdgeIds,
    erroredEdgeIds,
    durationByNodeId,
    statusByNodeId,
    stepsByNodeId,
    missingNodeIds,
  } = overlay

  const missingSet = new Set<string>()
  const validSteps: TraceStep[] = []
  for (const step of trace.steps) {
    const nodeId = step.node_id
    if (!nodeId) continue
    if (!Object.hasOwn(graph.nodes, nodeId)) {
      overlay.staleGraph = true
      if (!missingSet.has(nodeId)) {
        missingSet.add(nodeId)
        missingNodeIds.push(nodeId)
      }
      continue
    }
    validSteps.push(step)
  }

  // Group recorded steps per existing canvas node ID in execution order.
  const grouped = new Map<string, TraceStep[]>()
  for (const step of validSteps) {
    const key = step.node_id as string
    const list = grouped.get(key)
    if (list) list.push(step)
    else grouped.set(key, [step])
  }
  const executedNodeIds = new Set<string>()

  for (const [nodeId, nodeSteps] of grouped.entries()) {
    stepsByNodeId.set(nodeId, nodeSteps)
    let totalDuration = 0
    let bestStatus: TraceStepStatus = 'skipped'
    for (const step of nodeSteps) {
      totalDuration += Math.max(0, step.duration_us)
      if (statusSeverity(step.status) > statusSeverity(bestStatus)) {
        bestStatus = step.status
      }
    }
    durationByNodeId.set(nodeId, totalDuration)
    statusByNodeId.set(nodeId, bestStatus)

    if (bestStatus === 'error') {
      erroredNodeIds.add(nodeId)
      visitedNodeIds.add(nodeId)
      executedNodeIds.add(nodeId)
    } else if (bestStatus === 'ok') {
      visitedNodeIds.add(nodeId)
      executedNodeIds.add(nodeId)
    } else {
      skippedNodeIds.add(nodeId)
    }
  }

  // Index control-flow adjacency once for deterministic traversal.
  const ctrlOut = new Map<string, FlowEdge[]>()
  const ctrlIn = new Map<string, FlowEdge[]>()
  const hasNonElseOut = new Set<string>()

  for (const edge of graph.edges) {
    if (!isControlFlowEdge(graph, edge)) continue
    const outList = ctrlOut.get(edge.fromNodeId)
    if (outList) outList.push(edge)
    else ctrlOut.set(edge.fromNodeId, [edge])
    const inList = ctrlIn.get(edge.toNodeId)
    if (inList) inList.push(edge)
    else ctrlIn.set(edge.toNodeId, [edge])
    if (edge.fromPortId !== 'else') hasNonElseOut.add(edge.fromNodeId)
  }

  const markControlEdge = (edge: FlowEdge): void => {
    visitedEdgeIds.add(edge.id)
    if (erroredNodeIds.has(edge.toNodeId)) {
      erroredEdgeIds.add(edge.id)
    }
  }

  // Determine whether a control-flow edge from `fromNode` was taken toward `toNode`.
  const isSourcePortActive = (
    edge: FlowEdge,
    targetIsExecutedGate: boolean,
  ): boolean => {
    const fromNode = graph.nodes[edge.fromNodeId]
    if (!fromNode || !visitedNodeIds.has(fromNode.id)) return false
    if (erroredNodeIds.has(fromNode.id)) return false

    if (fromNode.kind === 'condition') {
      if (targetIsExecutedGate) return true
      const { positive, negative } = conditionPolarities(
        stepsByNodeId.get(fromNode.id),
      )
      if (edge.fromPortId === 'else') {
        if (negative) return true
        // Direct `Cond.else -> Target` with no `out` branch compiles as `!(Cond)`:
        // when the negated expression evaluates true, the `else` port is taken.
        return positive && !hasNonElseOut.has(fromNode.id)
      }
      return positive
    }

    if (fromNode.kind === 'logic_gate') {
      if (targetIsExecutedGate) return true
      if (!executedNodeIds.has(fromNode.id)) {
        // Bridged pass-through `NOT` / fan-in `OR` gate already proven active.
        return true
      }
      const { positive } = conditionPolarities(stepsByNodeId.get(fromNode.id))
      return positive
    }

    return true
  }

  // Pass 1: Bridge pass-through `NOT` (folded into `Condition.else`) and
  // fan-in convergence `OR` gates that don't emit their own TraceStep.
  const bridgedGateIds = new Set<string>()
  let bridgedChanged = true
  while (bridgedChanged) {
    bridgedChanged = false
    for (const node of Object.values(graph.nodes)) {
      if (
        node.kind !== 'logic_gate' ||
        node.parentLoopId ||
        executedNodeIds.has(node.id) ||
        bridgedGateIds.has(node.id)
      ) {
        continue
      }
      const incoming = ctrlIn.get(node.id) ?? []
      const outgoing = ctrlOut.get(node.id) ?? []
      const activeOutgoing = outgoing.filter((e) =>
        visitedNodeIds.has(e.toNodeId),
      )
      if (activeOutgoing.length === 0) continue

      if (node.op === 'not' && incoming.length === 1) {
        const inEdge = incoming[0]
        const src = graph.nodes[inEdge.fromNodeId]
        if (!src || !visitedNodeIds.has(src.id) || erroredNodeIds.has(src.id)) {
          continue
        }
        let invertedTaken = false
        if (src.kind === 'condition') {
          const { positive, negative } = conditionPolarities(
            stepsByNodeId.get(src.id),
          )
          // `Cond.out -> NOT -> X` fires when `Cond` is false; `Cond.else -> NOT -> X` fires when `Cond` is true.
          invertedTaken = inEdge.fromPortId === 'else' ? positive : negative
        } else if (src.kind === 'logic_gate') {
          const { negative } = conditionPolarities(stepsByNodeId.get(src.id))
          invertedTaken = executedNodeIds.has(src.id) && negative
        } else {
          invertedTaken = isSourcePortActive(inEdge, false)
        }
        if (invertedTaken) {
          bridgedGateIds.add(node.id)
          visitedNodeIds.add(node.id)
          markControlEdge(inEdge)
          for (const outEdge of activeOutgoing) markControlEdge(outEdge)
          bridgedChanged = true
        }
      } else if (node.op === 'or') {
        const activeIncoming = incoming.filter((inEdge) =>
          isSourcePortActive(inEdge, false),
        )
        if (activeIncoming.length > 0) {
          bridgedGateIds.add(node.id)
          visitedNodeIds.add(node.id)
          for (const inEdge of activeIncoming) markControlEdge(inEdge)
          for (const outEdge of activeOutgoing) markControlEdge(outEdge)
          bridgedChanged = true
        }
      }
    }
  }

  // Pass 2: Highlight taken control-flow edges between visited nodes.
  for (const edge of graph.edges) {
    if (!isControlFlowEdge(graph, edge)) continue
    if (!visitedNodeIds.has(edge.fromNodeId)) continue
    if (!visitedNodeIds.has(edge.toNodeId)) continue
    const toNode = graph.nodes[edge.toNodeId]
    const targetIsExecutedGate = Boolean(
      toNode?.kind === 'logic_gate' && executedNodeIds.has(toNode.id),
    )
    if (isSourcePortActive(edge, targetIsExecutedGate)) {
      markControlEdge(edge)
    }
  }

  // Pass 3: Walk backward along `data` edges (and `conditional:when` predicate
  // wires, including upstream `logic_gate` + `condition` subtrees) from every
  // visited node to highlight feeding data wires and pure `value_source` cards.
  const dataWalked = new Set<string>(visitedNodeIds)
  const predicateGateWalked = new Set<string>()
  const queue = [...visitedNodeIds]
  while (queue.length > 0) {
    const curId = queue.shift()
    if (curId === undefined) break
    const curNode = graph.nodes[curId]
    if (!curNode) continue

    for (const edge of graph.edges) {
      if (edge.toNodeId !== curId) continue
      if (
        curNode.kind === 'value_source' &&
        !executedNodeIds.has(curId) &&
        (edge.toPortId === 'set' || edge.toPortId === 'append')
      ) {
        continue
      }
      const isConditionalWhen =
        edge.kind === 'bool' &&
        edge.toPortId === 'when' &&
        curNode.kind === 'transform' &&
        curNode.config.kind === 'conditional'
      const isPredicateGateInput =
        edge.kind === 'bool' &&
        curNode.kind === 'logic_gate' &&
        predicateGateWalked.has(curId)
      const isPredicateWire = isConditionalWhen || isPredicateGateInput
      if (edge.kind !== 'data' && !isPredicateWire) continue

      const src = graph.nodes[edge.fromNodeId]
      if (!src) continue

      if (src.kind === 'value_source') {
        visitedEdgeIds.add(edge.id)
        visitedNodeIds.add(src.id)
        if (!dataWalked.has(src.id)) {
          dataWalked.add(src.id)
          queue.push(src.id)
        }
      } else if (
        isPredicateWire &&
        (src.kind === 'condition' || src.kind === 'logic_gate')
      ) {
        visitedEdgeIds.add(edge.id)
        visitedNodeIds.add(src.id)
        const shouldTraversePredicateGate =
          src.kind === 'logic_gate' &&
          !executedNodeIds.has(src.id) &&
          !predicateGateWalked.has(src.id)
        if (shouldTraversePredicateGate) {
          predicateGateWalked.add(src.id)
        }
        if (!dataWalked.has(src.id) || shouldTraversePredicateGate) {
          dataWalked.add(src.id)
          queue.push(src.id)
        }
      } else if (visitedNodeIds.has(src.id)) {
        visitedEdgeIds.add(edge.id)
      }
    }
  }

  return overlay
}
