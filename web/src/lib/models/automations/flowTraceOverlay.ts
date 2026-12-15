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
  findLoopEndNode,
  findLoopStartNode,
  isControlFlowEdge,
  isLoopContainerNode,
  type NodePort,
  type SlotValue,
  valueSourceDisplayLabel,
} from './flowCatalog'
import { computeNodePorts } from './flowGeometry'

export interface FlowTraceOverlay {
  visitedNodeIds: Set<string>

  erroredNodeIds: Set<string>

  skippedNodeIds: Set<string>

  visitedEdgeIds: Set<string>

  erroredEdgeIds: Set<string>

  durationByNodeId: Map<string, number>

  statusByNodeId: Map<string, TraceStepStatus>

  stepsByNodeId: Map<string, TraceStep[]>

  staleGraph: boolean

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

interface MultiBoolSummary {
  results: boolean[]
  true_count: number
  false_count: number
}

function multiBoolOutput(output: unknown): MultiBoolSummary | null {
  if (!output || typeof output !== 'object' || Array.isArray(output))
    return null
  const rec = output as Record<string, unknown>
  if (
    typeof rec.true_count !== 'number' ||
    typeof rec.false_count !== 'number' ||
    !Array.isArray(rec.results)
  ) {
    return null
  }
  return {
    results: rec.results.filter((v): v is boolean => typeof v === 'boolean'),
    true_count: rec.true_count,
    false_count: rec.false_count,
  }
}

function stepOutputTruthy(step: TraceStep): boolean | null {
  if (step.branch === 'then' || step.branch === 'true') return true
  if (step.branch === 'else' || step.branch === 'false') return false
  if (typeof step.output === 'boolean') return step.output
  const multi = multiBoolOutput(step.output)
  if (multi) {
    if (multi.true_count > 0 && multi.false_count === 0) return true
    if (multi.false_count > 0 && multi.true_count === 0) return false
    return null
  }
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

function stepBoolPortValue(
  step: TraceStep | undefined,
  negated: boolean,
): { hasValue: boolean; value?: unknown } {
  if (!step) return { hasValue: false }
  const multi = multiBoolOutput(step.output)
  if (multi) {
    if (!negated) return { hasValue: true, value: multi }
    return {
      hasValue: true,
      value: {
        results: multi.results.map((v) => !v),
        true_count: multi.false_count,
        false_count: multi.true_count,
      },
    }
  }
  const truth = stepOutputTruthy(step)
  if (truth !== null) {
    return { hasValue: true, value: negated ? !truth : truth }
  }
  return { hasValue: false }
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
    const multi = multiBoolOutput(step.output)
    if (multi) {
      if (multi.true_count > 0) positive = true
      if (multi.false_count > 0) negative = true
      continue
    }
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
  const isOverlayBoolEdge = (edge: FlowEdge): boolean => {
    if (isControlFlowEdge(graph, edge)) return true
    if (edge.kind !== 'bool') return false
    const toNode = graph.nodes[edge.toNodeId]
    return (
      toNode?.kind === 'loop_end' &&
      (edge.toPortId === 'keep' || edge.toPortId === 'discard')
    )
  }

  const ctrlOut = new Map<string, FlowEdge[]>()
  const ctrlIn = new Map<string, FlowEdge[]>()
  const hasNonElseOut = new Set<string>()

  for (const edge of graph.edges) {
    if (!isOverlayBoolEdge(edge)) continue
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
        return positive && !hasNonElseOut.has(fromNode.id)
      }
      return positive
    }

    if (fromNode.kind === 'logic_gate') {
      if (targetIsExecutedGate) return true
      if (!executedNodeIds.has(fromNode.id)) {
        return true
      }
      const { positive } = conditionPolarities(stepsByNodeId.get(fromNode.id))
      return positive
    }

    return true
  }
  const bridgedGateIds = new Set<string>()
  let bridgedChanged = true
  while (bridgedChanged) {
    bridgedChanged = false
    for (const node of Object.values(graph.nodes)) {
      if (
        node.kind !== 'logic_gate' ||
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
  for (const edge of graph.edges) {
    if (!isOverlayBoolEdge(edge)) continue
    if (!visitedNodeIds.has(edge.fromNodeId)) continue
    if (!visitedNodeIds.has(edge.toNodeId)) continue
    const toNode = graph.nodes[edge.toNodeId]
    const targetIsExecutedGate = Boolean(
      (toNode?.kind === 'logic_gate' || toNode?.kind === 'loop_end') &&
        executedNodeIds.has(toNode.id),
    )
    if (isSourcePortActive(edge, targetIsExecutedGate)) {
      markControlEdge(edge)
    }
  }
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
  const propagateHistoricalLoopScope = (
    containerId: string,
    containerStatus: TraceStepStatus,
    containerOutput: unknown,
    seenLoops: Set<string>,
  ): void => {
    if (seenLoops.has(containerId)) return
    seenLoops.add(containerId)
    const directChildren = Object.values(graph.nodes).filter(
      (n) => n.parentLoopId === containerId,
    )
    if (directChildren.length === 0) return
    const hasRecordedChild = directChildren.some(
      (child) =>
        stepsByNodeId.has(child.id) ||
        executedNodeIds.has(child.id) ||
        skippedNodeIds.has(child.id),
    )
    if (hasRecordedChild) return

    const startNode = findLoopStartNode(graph, containerId)
    const endNode = findLoopEndNode(graph, containerId)
    const containerNode = graph.nodes[containerId]
    const listEdge = graph.edges.find(
      (e) =>
        e.kind === 'data' &&
        e.toNodeId === containerId &&
        e.toPortId === 'list',
    )
    const inputListOut = listEdge
      ? stepsByNodeId.get(listEdge.fromNodeId)?.at(-1)?.output
      : undefined
    const knownEmptyInput =
      containerNode?.kind === 'map_list'
        ? Array.isArray(containerOutput) && containerOutput.length === 0
        : Array.isArray(inputListOut) && inputListOut.length === 0
    if (containerStatus === 'ok' && knownEmptyInput) {
      if (startNode) {
        skippedNodeIds.add(startNode.id)
        statusByNodeId.set(startNode.id, 'skipped')
      }
      if (endNode) {
        skippedNodeIds.add(endNode.id)
        statusByNodeId.set(endNode.id, 'skipped')
      }
      return
    }

    const reachableIds = new Set<string>()
    const bfs: string[] = []
    if (endNode) {
      reachableIds.add(endNode.id)
      bfs.push(endNode.id)
    } else if (startNode) {
      reachableIds.add(startNode.id)
      bfs.push(startNode.id)
    }
    while (bfs.length > 0) {
      const curId = bfs.shift()
      if (curId === undefined) break
      for (const edge of graph.edges) {
        if (edge.toNodeId !== curId) continue
        const src = graph.nodes[edge.fromNodeId]
        if (!src || src.parentLoopId !== containerId) continue
        visitedEdgeIds.add(edge.id)
        if (containerStatus === 'error') {
          erroredEdgeIds.add(edge.id)
        }
        if (!reachableIds.has(src.id)) {
          reachableIds.add(src.id)
          bfs.push(src.id)
        }
      }
    }
    for (const rid of reachableIds) {
      visitedNodeIds.add(rid)
      if (containerStatus === 'error') {
        erroredNodeIds.add(rid)
        statusByNodeId.set(rid, 'error')
      } else {
        statusByNodeId.set(rid, 'ok')
      }
      const childNode = graph.nodes[rid]
      if (isLoopContainerNode(childNode)) {
        propagateHistoricalLoopScope(
          childNode.id,
          containerStatus,
          undefined,
          seenLoops,
        )
      }
    }
  }

  const historicalSeen = new Set<string>()
  for (const node of Object.values(graph.nodes)) {
    if (!isLoopContainerNode(node)) continue
    if (!executedNodeIds.has(node.id)) continue
    const cStatus = statusByNodeId.get(node.id)
    if (!cStatus) continue
    const lastStep = stepsByNodeId.get(node.id)?.at(-1)
    propagateHistoricalLoopScope(
      node.id,
      cStatus,
      lastStep?.output,
      historicalSeen,
    )
  }

  return overlay
}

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
  if (slot.kind === 'list') {
    const out: unknown[] = []
    for (const item of slot.items) {
      const resolved = staticSlotValue(item)
      if (resolved.hasValue) out.push(resolved.value)
    }
    return { hasValue: true, value: out }
  }
  return { hasValue: false }
}

function inlineSlotForInputPort(
  node: FlowNode,
  portId: string,
): SlotValue | undefined {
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
    case 'notify':
      if (portId === 'title') return node.title
      if (portId === 'body') return node.body
      if (portId === 'recipient') return node.recipient
      return undefined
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

  if (
    !graph ||
    !values ||
    !step.node_id ||
    !Object.hasOwn(graph.nodes, step.node_id)
  ) {
    return fallback()
  }

  const node = graph.nodes[step.node_id]
  const ports = computeNodePorts(node, graph, values, catalog).filter(
    (p) => !isPlaceholderPortId(p.id),
  )
  const steps = trace?.steps ?? [step]

  const latestStepFor = (
    nodeId: string,
    upToIndex: number,
  ): TraceStep | undefined => {
    let best: TraceStep | undefined
    for (const candidate of steps) {
      if (candidate.node_id !== nodeId) continue
      if (candidate.index <= upToIndex) best = candidate
      else if (!best) best = candidate
    }
    return best
  }

  const readStructuredField = (
    record: Record<string, unknown>,
    portId: string,
  ): { hasValue: boolean; value?: unknown } => {
    if (portId.startsWith('col_out:')) {
      const raw = portId.slice('col_out:'.length)
      const colKey = `v_col_${raw.replaceAll('-', '_')}`
      if (Object.hasOwn(record, colKey)) {
        return { hasValue: true, value: record[colKey] }
      }
      if (Object.hasOwn(record, raw)) {
        return { hasValue: true, value: record[raw] }
      }
      return { hasValue: false }
    }
    const key = portId.slice('field_out:'.length)
    if (Object.hasOwn(record, key)) {
      return { hasValue: true, value: record[key] }
    }
    return { hasValue: false }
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

    if (
      fromPortId.startsWith('field_out:') ||
      fromPortId.startsWith('col_out:')
    ) {
      if (isPlainRecord(srcStep?.output)) {
        const found = readStructuredField(srcStep.output, fromPortId)
        if (found.hasValue) return found
      }
      if (fromNode.kind === 'loop_start' && Array.isArray(srcStep?.output)) {
        return {
          hasValue: true,
          value: srcStep.output.map((item) => {
            if (!isPlainRecord(item)) return null
            const found = readStructuredField(item, fromPortId)
            return found.hasValue ? found.value : null
          }),
        }
      }
      const field = fromPortId.startsWith('field_out:')
        ? fromPortId.slice('field_out:'.length)
        : fromPortId.slice('col_out:'.length)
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
      if (
        fromNode.kind === 'value_source' &&
        fromNode.value?.kind === 'record'
      ) {
        const fieldEdges = graph.edges.filter(
          (e) =>
            e.kind === 'data' &&
            e.toNodeId === fromNode.id &&
            e.toPortId === `field:${field}`,
        )
        if (fieldEdges.length === 1) {
          const parent = graph.nodes[fieldEdges[0].fromNodeId]
          if (parent) {
            return resolvePortOutput(
              parent,
              fieldEdges[0].fromPortId,
              upToIndex,
              visited,
            )
          }
        } else if (fieldEdges.length > 1) {
          const combined: unknown[] = []
          let anyResolved = false
          for (const edge of fieldEdges) {
            const parent = graph.nodes[edge.fromNodeId]
            if (!parent) continue
            const item = resolvePortOutput(
              parent,
              edge.fromPortId,
              upToIndex,
              visited,
            )
            if (item.hasValue) {
              anyResolved = true
              if (Array.isArray(item.value)) combined.push(...item.value)
              else combined.push(item.value)
            }
          }
          if (anyResolved) return { hasValue: true, value: combined }
        }
        return staticSlotValue(fromNode.value.fields[field])
      }
    }

    if (
      fromNode.kind === 'condition' &&
      (fromPortId === 'out' || fromPortId === 'else')
    ) {
      const resolvedBool = stepBoolPortValue(srcStep, fromPortId === 'else')
      if (resolvedBool.hasValue) return resolvedBool
    }

    if (fromNode.kind === 'logic_gate' && fromPortId === 'out') {
      const resolvedBool = stepBoolPortValue(srcStep, false)
      if (resolvedBool.hasValue) return resolvedBool
    }

    if (fromNode.kind === 'loop_start' && fromPortId === 'always') {
      return {
        hasValue: Boolean(srcStep),
        value: srcStep ? srcStep.status !== 'skipped' : undefined,
      }
    }

    if (fromNode.kind === 'trigger' && fromPortId === 'out') {
      return {
        hasValue: Boolean(srcStep),
        value: srcStep ? srcStep.status !== 'error' : undefined,
      }
    }

    if (fromPortId === 'then') {
      return {
        hasValue: Boolean(srcStep),
        value: srcStep ? srcStep.status === 'ok' : undefined,
      }
    }

    if (srcStep && srcStep.output !== undefined) {
      return { hasValue: true, value: srcStep.output }
    }

    if (fromNode.kind === 'value_source') {
      if (fromNode.value) {
        if (fromNode.value.kind === 'record') {
          const out: Record<string, unknown> = {}
          for (const [k, slot] of Object.entries(fromNode.value.fields)) {
            const edges = graph.edges.filter(
              (e) =>
                e.kind === 'data' &&
                e.toNodeId === fromNode.id &&
                e.toPortId === `field:${k}`,
            )
            if (edges.length === 1 && graph.nodes[edges[0].fromNodeId]) {
              const resolved = resolvePortOutput(
                graph.nodes[edges[0].fromNodeId],
                edges[0].fromPortId,
                upToIndex,
                visited,
              )
              if (resolved.hasValue) {
                out[k] = resolved.value
                continue
              }
            } else if (edges.length > 1) {
              const combined: unknown[] = []
              let anyResolved = false
              for (const edge of edges) {
                if (!graph.nodes[edge.fromNodeId]) continue
                const resolved = resolvePortOutput(
                  graph.nodes[edge.fromNodeId],
                  edge.fromPortId,
                  upToIndex,
                  visited,
                )
                if (resolved.hasValue) {
                  anyResolved = true
                  if (Array.isArray(resolved.value)) {
                    combined.push(...resolved.value)
                  } else {
                    combined.push(resolved.value)
                  }
                }
              }
              if (anyResolved) {
                out[k] = combined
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
    let resolved: { hasValue: boolean; value?: unknown } = { hasValue: false }
    if (connected) {
      const edge = inEdges[0]
      const srcNode = edge ? graph.nodes[edge.fromNodeId] : undefined
      if (srcNode && edge) {
        resolved = resolvePortOutput(
          srcNode,
          edge.fromPortId,
          step.index,
          new Set(),
        )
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
    if (
      !resolved.hasValue &&
      dataInputPorts.length === 1 &&
      inputEntries.length === 1
    ) {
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
        outputs.push(
          makeGate(
            port,
            connected,
            stepBoolPortValue(step, port.id === 'else'),
          ),
        )
        continue
      }
      if (node.kind === 'logic_gate') {
        outputs.push(makeGate(port, connected, stepBoolPortValue(step, false)))
        continue
      }
      if (node.kind === 'loop_start' && port.id === 'always') {
        if (!connected) continue
        outputs.push(
          makeGate(port, connected, {
            hasValue: true,
            value: step.status !== 'skipped',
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
    let resolved: { hasValue: boolean; value?: unknown } = { hasValue: false }
    if (port.id.startsWith('field_out:') || port.id.startsWith('col_out:')) {
      if (isPlainRecord(step.output)) {
        resolved = readStructuredField(step.output, port.id)
      } else if (node.kind === 'loop_start' && Array.isArray(step.output)) {
        resolved = {
          hasValue: true,
          value: step.output.map((item) => {
            if (!isPlainRecord(item)) return null
            const found = readStructuredField(item, port.id)
            return found.hasValue ? found.value : null
          }),
        }
      }
    } else if (step.output !== undefined) {
      resolved = { hasValue: true, value: step.output }
    }
    if (!connected && !resolved.hasValue) continue
    outputs.push(makeGate(port, connected, resolved))
  }
  if (
    node.kind === 'loop_end' &&
    outputs.length === 0 &&
    step.output !== undefined
  ) {
    const parentLoop = node.parentLoopId
      ? graph.nodes[node.parentLoopId]
      : undefined
    outputs.push({
      portId: 'result',
      label: parentLoop?.kind === 'filter_list' ? 'Kept items' : 'Mapped items',
      kind: 'data',
      connected: true,
      hasValue: true,
      value: step.output,
    })
  }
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
