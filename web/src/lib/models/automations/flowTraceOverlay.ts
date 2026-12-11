/**
 * Pure Trace-to-FlowGraph path overlay builder (`DR-0096`, `FR-AUTO-290`).
 *
 * Maps an {@link AutomationTrace} onto a {@link FlowGraph} so the visual canvas
 * can highlight taken execution paths, errored steps/edges, skipped steps,
 * per-block durations, and feeding value sources, and detect when the graph
 * has been edited since the trace was recorded (`staleGraph`).
 */

import type {
  AutomationTrace,
  DslType,
  PluginCatalog,
  TraceStep,
  TraceStepStatus,
} from './automations'
import type { ExpressionValues } from './expressionValues'
import {
  compactTypeLabel,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  isControlFlowEdge,
  type NodePort,
  type SlotValue,
  valueSourceDisplayLabel,
} from './flowCatalog'
import { computeNodePorts } from './flowGeometry'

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

/** One resolved input or output gate entry for the trace Step Detail inspector (`FR-AUTO-296`). */
export interface TraceGateValue {
  portId: string
  label: string
  kind: 'bool' | 'data'
  valueType?: DslType['type']
  typeLabel?: string
  connected: boolean
  hasValue: boolean
  value?: unknown
}

export interface TraceStepGates {
  inputs: TraceGateValue[]
  outputs: TraceGateValue[]
  matchedNode: boolean
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPlaceholderPortId(portId: string): boolean {
  return portId === 'field:__add__' || portId === 'input:__add__'
}

function staticSlotValue(slot: SlotValue | undefined): {
  hasValue: boolean
  value?: unknown
} {
  if (!slot || slot.kind === 'empty') return { hasValue: false }
  if (slot.kind === 'literal') return { hasValue: true, value: slot.value }
  if (slot.kind === 'clear') return { hasValue: true, value: null }
  if (slot.kind === 'record') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(slot.fields)) {
      const resolved = staticSlotValue(v)
      if (resolved.hasValue) out[k] = resolved.value
    }
    return { hasValue: true, value: out }
  }
  return { hasValue: false }
}

function inlineSlotForInputPort(node: FlowNode, portId: string): SlotValue | undefined {
  switch (node.kind) {
    case 'condition':
      if (node.row.kind !== 'compare') return undefined
      if (portId === 'left') return node.row.left
      if (portId === 'right') return node.row.right
      return undefined
    case 'set':
    case 'append':
      return portId === 'value' ? node.value : undefined
    case 'call': {
      const m = /^arg:(\d+)$/.exec(portId)
      return m ? node.args[Number.parseInt(m[1], 10)] : undefined
    }
    case 'trigger': {
      const m = /^arg:(\d+)$/.exec(portId)
      const ev = node.events[0]
      if (!m || ev?.kind !== 'plugin_trigger') return undefined
      return ev.args?.[Number.parseInt(m[1], 10)]
    }
    case 'transform': {
      const cfg = node.config
      if (cfg.kind === 'math') {
        if (portId === 'left') return cfg.left
        if (portId === 'right') return cfg.right
        if (portId === 'min') return cfg.min
        if (portId === 'max') return cfg.max
      } else if (cfg.kind === 'date_calc') {
        if (portId === 'base') return cfg.base
        if (portId === 'amount') return cfg.amount
      } else if (cfg.kind === 'string_op') {
        if (portId === 'input') return cfg.input
      } else if (cfg.kind === 'list_item') {
        if (portId === 'index') return cfg.index
      } else if (cfg.kind === 'conditional') {
        if (portId === 'then') return cfg.whenTrue
        if (portId === 'else') return cfg.whenFalse
      } else if (cfg.kind === 'plugin_query') {
        const m = /^arg:(\d+)$/.exec(portId)
        return m ? cfg.args[Number.parseInt(m[1], 10)] : undefined
      } else if (cfg.kind === 'object_transform') {
        if (portId.startsWith('field:')) {
          const key = portId.slice('field:'.length)
          return cfg.fields.find((f) => f.key === key || f.id === key)?.value
        }
      }
      return undefined
    }
    case 'value_source':
      if (node.value?.kind === 'record' && portId.startsWith('field:')) {
        const key = portId.slice('field:'.length)
        return node.value.fields[key]
      }
      return undefined
    default:
      return undefined
  }
}

function lookupRecordInput(
  inputRecord: Record<string, unknown> | null,
  candidates: readonly string[],
): { hasValue: boolean; value?: unknown } {
  if (!inputRecord) return { hasValue: false }
  for (const key of candidates) {
    if (!key) continue
    if (Object.hasOwn(inputRecord, key)) {
      return { hasValue: true, value: inputRecord[key] }
    }
    const stripped = key.startsWith('#') ? key.slice(1) : `#${key}`
    if (Object.hasOwn(inputRecord, stripped)) {
      return { hasValue: true, value: inputRecord[stripped] }
    }
  }
  return { hasValue: false }
}

/**
 * Resolves a {@link TraceStep}'s recorded runtime inputs and outputs onto the
 * exact input and output gates displayed on its canvas {@link FlowNode}
 * (`FR-AUTO-296`), falling back gracefully for legacy or stale-graph traces.
 */
export function resolveTraceStepGates(
  step: TraceStep,
  trace: AutomationTrace | null,
  graph?: FlowGraph | null,
  values?: ExpressionValues | null,
  catalog?: PluginCatalog | null,
): TraceStepGates {
  const inputRecord = isPlainRecord(step.input) ? step.input : null

  const fallback = (): TraceStepGates => {
    const inputs: TraceGateValue[] = []
    if (inputRecord) {
      for (const [key, value] of Object.entries(inputRecord)) {
        inputs.push({
          portId: key,
          label: key,
          kind: 'data',
          connected: true,
          hasValue: true,
          value,
        })
      }
    } else if (step.input !== undefined) {
      inputs.push({
        portId: 'input',
        label: 'Value',
        kind: 'data',
        connected: true,
        hasValue: true,
        value: step.input,
      })
    }
    const outputs: TraceGateValue[] = []
    if (step.output !== undefined) {
      outputs.push({
        portId: 'output',
        label: 'Result',
        kind: 'data',
        connected: true,
        hasValue: true,
        value: step.output,
      })
    }
    return { inputs, outputs, matchedNode: false }
  }

  if (!graph || !values || !step.node_id || !Object.hasOwn(graph.nodes, step.node_id)) {
    return fallback()
  }

  const node = graph.nodes[step.node_id]
  const ports = computeNodePorts(node, graph, values, catalog).filter(
    (p) => !isPlaceholderPortId(p.id),
  )
  const steps = trace?.steps ?? [step]

  const latestStepFor = (nodeId: string, upToIndex: number): TraceStep | undefined => {
    let best: TraceStep | undefined
    for (const candidate of steps) {
      if (candidate.node_id !== nodeId) continue
      if (candidate.index <= upToIndex) best = candidate
      else if (!best) best = candidate
    }
    return best
  }

  const resolvePortOutput = (
    fromNode: FlowNode,
    fromPortId: string,
    upToIndex: number,
    visited: Set<string>,
  ): { hasValue: boolean; value?: unknown } => {
    const visitKey = `${fromNode.id}:${fromPortId}`
    if (visited.has(visitKey)) return { hasValue: false }
    visited.add(visitKey)

    const srcStep = latestStepFor(fromNode.id, upToIndex)

    if (fromPortId.startsWith('field_out:')) {
      const field = fromPortId.slice('field_out:'.length)
      if (isPlainRecord(srcStep?.output) && Object.hasOwn(srcStep.output, field)) {
        return { hasValue: true, value: srcStep.output[field] }
      }
      if (
        fromNode.kind === 'transform' &&
        fromNode.config.kind === 'object_transform' &&
        fromNode.config.mode === 'extract'
      ) {
        const srcEdge = graph.edges.find(
          (e) =>
            e.kind === 'data' &&
            e.toNodeId === fromNode.id &&
            e.toPortId === 'source',
        )
        if (srcEdge) {
          const parent = graph.nodes[srcEdge.fromNodeId]
          if (parent) {
            const parentVal = resolvePortOutput(
              parent,
              srcEdge.fromPortId,
              upToIndex,
              visited,
            )
            if (
              parentVal.hasValue &&
              isPlainRecord(parentVal.value) &&
              Object.hasOwn(parentVal.value, field)
            ) {
              return { hasValue: true, value: parentVal.value[field] }
            }
          }
        }
      }
      if (fromNode.kind === 'value_source' && fromNode.value?.kind === 'record') {
        const fieldEdge = graph.edges.find(
          (e) =>
            e.kind === 'data' &&
            e.toNodeId === fromNode.id &&
            e.toPortId === `field:${field}`,
        )
        if (fieldEdge) {
          const parent = graph.nodes[fieldEdge.fromNodeId]
          if (parent) {
            return resolvePortOutput(parent, fieldEdge.fromPortId, upToIndex, visited)
          }
        }
        return staticSlotValue(fromNode.value.fields[field])
      }
    }

    if (fromNode.kind === 'condition' && (fromPortId === 'out' || fromPortId === 'else')) {
      const truth = srcStep ? stepOutputTruthy(srcStep) : null
      if (truth !== null) {
        return { hasValue: true, value: fromPortId === 'else' ? !truth : truth }
      }
    }

    if (fromNode.kind === 'logic_gate' && fromPortId === 'out') {
      const truth = srcStep ? stepOutputTruthy(srcStep) : null
      if (truth !== null) return { hasValue: true, value: truth }
    }

    if (fromNode.kind === 'trigger' && fromPortId === 'out') {
      return { hasValue: Boolean(srcStep), value: srcStep ? srcStep.status !== 'error' : undefined }
    }

    if (fromPortId === 'then') {
      return { hasValue: Boolean(srcStep), value: srcStep ? srcStep.status === 'ok' : undefined }
    }

    if (srcStep && srcStep.output !== undefined) {
      return { hasValue: true, value: srcStep.output }
    }

    if (fromNode.kind === 'value_source') {
      if (fromNode.value) {
        if (fromNode.value.kind === 'record') {
          const out: Record<string, unknown> = {}
          for (const [k, slot] of Object.entries(fromNode.value.fields)) {
            const edge = graph.edges.find(
              (e) =>
                e.kind === 'data' &&
                e.toNodeId === fromNode.id &&
                e.toPortId === `field:${k}`,
            )
            if (edge && graph.nodes[edge.fromNodeId]) {
              const resolved = resolvePortOutput(
                graph.nodes[edge.fromNodeId],
                edge.fromPortId,
                upToIndex,
                visited,
              )
              if (resolved.hasValue) {
                out[k] = resolved.value
                continue
              }
            }
            const stat = staticSlotValue(slot)
            if (stat.hasValue) out[k] = stat.value
          }
          return { hasValue: true, value: out }
        }
        return staticSlotValue(fromNode.value)
      }
      // Page value reference: look up its display name in the consumer's `step.input`.
      const refLabel = valueSourceDisplayLabel(fromNode, values, graph)
      return lookupRecordInput(inputRecord, [refLabel])
    }

    return { hasValue: false }
  }

  const makeGate = (
    port: NodePort,
    connected: boolean,
    resolved: { hasValue: boolean; value?: unknown },
  ): TraceGateValue => ({
    portId: port.id,
    label: port.label,
    kind: port.kind,
    valueType: port.kind === 'bool' ? 'boolean' : port.valueType?.type,
    typeLabel:
      port.kind === 'bool'
        ? 'bool'
        : port.valueType
          ? compactTypeLabel(port.valueType)
          : undefined,
    connected,
    hasValue: resolved.hasValue,
    value: resolved.value,
  })

  const inputPorts = ports.filter((p) => p.side === 'in')
  const dataInputPorts = inputPorts.filter((p) => p.kind === 'data')
  const inputEntries = inputRecord ? Object.entries(inputRecord) : []

  const inputs: TraceGateValue[] = []
  for (const port of inputPorts) {
    const inEdges = graph.edges.filter(
      (e) => e.toNodeId === node.id && e.toPortId === port.id,
    )
    const connected = inEdges.length > 0

    if (port.kind === 'bool') {
      if (port.id === 'gate') {
        if (!connected) continue
        inputs.push(
          makeGate(port, true, {
            hasValue: true,
            value: step.status !== 'skipped',
          }),
        )
        continue
      }
      if (!connected) continue
      let resolved: { hasValue: boolean; value?: unknown } = { hasValue: false }
      for (const edge of inEdges) {
        const srcNode = graph.nodes[edge.fromNodeId]
        if (!srcNode) continue
        const candidate = resolvePortOutput(
          srcNode,
          edge.fromPortId,
          step.index,
          new Set(),
        )
        if (candidate.hasValue) {
          resolved = candidate
          break
        }
      }
      inputs.push(makeGate(port, true, resolved))
      continue
    }

    // Data input port: resolve via incoming edge -> step.input -> inline slot -> write fallback.
    let resolved: { hasValue: boolean; value?: unknown } = { hasValue: false }
    if (connected) {
      const edge = inEdges[0]
      const srcNode = edge ? graph.nodes[edge.fromNodeId] : undefined
      if (srcNode && edge) {
        resolved = resolvePortOutput(srcNode, edge.fromPortId, step.index, new Set())
      }
    }
    if (!resolved.hasValue && inputRecord) {
      const candidates = [port.label]
      if (port.id.startsWith('field:')) {
        candidates.push(port.id.slice('field:'.length))
      } else if (port.id.startsWith('input:')) {
        candidates.push(port.id.slice('input:'.length))
      }
      resolved = lookupRecordInput(inputRecord, candidates)
    }
    if (!resolved.hasValue && dataInputPorts.length === 1 && inputEntries.length === 1) {
      resolved = { hasValue: true, value: inputEntries[0][1] }
    }
    if (!resolved.hasValue && !connected) {
      resolved = staticSlotValue(inlineSlotForInputPort(node, port.id))
    }
    if (
      !resolved.hasValue &&
      connected &&
      (port.id === 'set' || port.id === 'append' || port.id === 'value') &&
      (step.kind === 'set' || step.kind === 'append') &&
      step.output !== undefined
    ) {
      resolved = { hasValue: true, value: step.output }
    }
    if (!connected && !resolved.hasValue) continue
    inputs.push(makeGate(port, connected, resolved))
  }

  // Trigger change steps carry prior value(s) in `step.input` even with no input gates.
  if (node.kind === 'trigger' && inputs.length === 0 && inputRecord) {
    for (const [key, value] of Object.entries(inputRecord)) {
      inputs.push({
        portId: `before:${key}`,
        label: `Before (${key})`,
        kind: 'data',
        connected: true,
        hasValue: true,
        value,
      })
    }
  }

  const outputPorts = ports.filter((p) => p.side === 'out')
  const outputs: TraceGateValue[] = []
  for (const port of outputPorts) {
    const connected = graph.edges.some(
      (e) => e.fromNodeId === node.id && e.fromPortId === port.id,
    )
    if (port.kind === 'bool') {
      if (node.kind === 'condition') {
        const truth = stepOutputTruthy(step)
        outputs.push(
          makeGate(port, connected, {
            hasValue: truth !== null,
            value: truth !== null ? (port.id === 'else' ? !truth : truth) : undefined,
          }),
        )
        continue
      }
      if (node.kind === 'logic_gate') {
        const truth = stepOutputTruthy(step)
        outputs.push(
          makeGate(port, connected, {
            hasValue: truth !== null,
            value: truth ?? undefined,
          }),
        )
        continue
      }
      if (node.kind === 'trigger' && port.id === 'out') {
        outputs.push(
          makeGate(port, connected, {
            hasValue: true,
            value: step.status !== 'error',
          }),
        )
        continue
      }
      // On pure `read` steps, skip unwired `When` trigger affordance port.
      if (step.kind === 'read' && !connected) continue
      if (port.id === 'then') {
        if (!connected && step.status !== 'ok') continue
        outputs.push(
          makeGate(port, connected, {
            hasValue: true,
            value: step.status === 'ok',
          }),
        )
        continue
      }
      continue
    }

    // Data output port.
    let resolved: { hasValue: boolean; value?: unknown } = { hasValue: false }
    if (port.id.startsWith('field_out:')) {
      const field = port.id.slice('field_out:'.length)
      if (isPlainRecord(step.output) && Object.hasOwn(step.output, field)) {
        resolved = { hasValue: true, value: step.output[field] }
      }
    } else if (step.output !== undefined) {
      resolved = { hasValue: true, value: step.output }
    }
    if (!connected && !resolved.hasValue) continue
    outputs.push(makeGate(port, connected, resolved))
  }

  // Trigger change steps carry new value(s) in `step.output` even when no data output port exists.
  if (
    node.kind === 'trigger' &&
    !outputs.some((g) => g.kind === 'data') &&
    step.output !== undefined
  ) {
    if (isPlainRecord(step.output)) {
      for (const [key, value] of Object.entries(step.output)) {
        outputs.push({
          portId: `after:${key}`,
          label: key,
          kind: 'data',
          connected: true,
          hasValue: true,
          value,
        })
      }
    } else {
      outputs.push({
        portId: 'after',
        label: 'Value',
        kind: 'data',
        connected: true,
        hasValue: true,
        value: step.output,
      })
    }
  }

  return { inputs, outputs, matchedNode: true }
}
