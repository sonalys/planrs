import type { PluginCatalog } from '@/lib/api/plugins'
import {
  type AutomationProblem,
  type ConcurrencyPolicy,
  type DslType,
  normalizeConcurrencyPolicy,
} from '@/lib/models/automations/automations'
import {
  type ExpressionValues,
  forEachListBlock as forEachListBlockXml,
} from '@/lib/models/automations/expressionValues'
import type { compileFlowWithMap } from '@/lib/models/automations/flowCompile'
import {
  type AddableNodeKind,
  addNode,
  type ConditionOperator,
  compareNodeIds,
  connectPorts,
  convertFormulaToRules,
  createNodeFromWireDrop,
  type DroppableStep,
  disconnectEdge,
  effectiveActionTarget,
  effectivePortSlot,
  effectiveTransformSource,
  type FlowGraph,
  type FlowNode,
  type FlowProblem,
  flipFilterLoopEndPort,
  type InsertableStep,
  incomingBoolEdges,
  insertBridgeConditionBetween,
  insertStepOnEdge,
  isControlFlowEdge,
  isReferenceWriteGate,
  type LogicGateOp,
  type LoopContainerNode,
  moveActionNode,
  type NodePosition,
  referenceWriteActionKind,
  removeMapPassInput,
  removeNode,
  renameMapPassInput,
  type SlotValue,
  setLogicGateOp,
  setNodePosition,
  spawnConstantForPort,
  spawnValueForPort,
  tidyFlowLayout,
  updateNode,
  upstreamTriggerIds,
  type ValueRef,
  valueRefCanonicalKey,
  valueRefToRuleTarget,
} from '@/lib/models/automations/flowGraph'
import { NODE_WIDTH, snapToFlowGrid } from '@/lib/models/automations/flowLayout'
import type { FlowUndoHistory } from './flowUndoHistory.svelte'

type FlowCompileResult = ReturnType<typeof compileFlowWithMap>
type RuleNodeMap = FlowCompileResult['ruleNodeMap']
type FunctionNodeMap = FlowCompileResult['functionNodeMap']

export function firstRootNodeId(g: FlowGraph): string | null {
  const roots = Object.values(g.nodes)
    .filter((n) => n.kind === 'trigger' || n.kind === 'formula_source')
    .sort((a, b) => compareNodeIds(a.id, b.id))
  if (roots[0]) return roots[0].id
  const all = Object.keys(g.nodes).sort(compareNodeIds)
  return all[0] ?? null
}

export function resolveProblemNodeId(
  targetGraph: FlowGraph,
  p: FlowProblem,
  ruleMap: RuleNodeMap,
  functionMap: FunctionNodeMap,
): string {
  if (p.nodeId && targetGraph.nodes[p.nodeId]) return p.nodeId
  if (p.function && functionMap[p.function]) {
    const fnEntry = functionMap[p.function]
    return p.part === 'action'
      ? (fnEntry.actionIds[p.index] ?? fnEntry.entryNodeId)
      : fnEntry.entryNodeId
  }
  const entry = p.rule !== undefined ? ruleMap[p.rule] : undefined
  if (!entry) return ''
  if (p.part === 'header') return entry.triggerIds[0] ?? ''
  if (p.part === 'action') return entry.actionIds[p.index] ?? ''
  if (p.part === 'condition') return entry.conditionIds[p.index] ?? ''
  return entry.triggerIds[0] ?? ''
}

export function mergeUniqueProblems(
  targetGraph: FlowGraph,
  ruleMap: RuleNodeMap,
  functionMap: FunctionNodeMap,
  graphProbs: readonly FlowProblem[],
  wasmProbs: readonly AutomationProblem[],
): FlowProblem[] {
  const combined: FlowProblem[] = []
  const seen = new Set<string>()
  const resolveTargetId = (p: FlowProblem): string =>
    resolveProblemNodeId(targetGraph, p, ruleMap, functionMap)
  const pushUnique = (p: FlowProblem) => {
    const key = `${resolveTargetId(p)}::${p.message.trim().toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    combined.push(p)
  }
  const wasmSemanticTargets = new Set<string>()
  for (const p of wasmProbs) {
    if (
      p.positions !== undefined ||
      !/^(needs a |pick a |write an? |connect |enter )/i.test(p.message.trim())
    ) {
      const tid = resolveTargetId(p)
      if (tid) wasmSemanticTargets.add(tid)
    }
  }
  for (const p of graphProbs) {
    if (
      p.message.startsWith('Type mismatch:') &&
      wasmSemanticTargets.has(resolveTargetId(p))
    ) {
      continue
    }
    pushUnique(p)
  }
  for (const p of wasmProbs) {
    // FR-AUTO-255: deduplicate missing-name error (tracked once via the Name field & diagnostics item).
    if (p.part === 'definition' && /^needs a name$/i.test(p.message.trim())) {
      continue
    }
    // Suppress spurious `needs an action` on a trigger/rule whose action was only
    // omitted from `targeted(...)` because its target isn't wired yet.
    if (
      (p.part === 'definition' || p.part === 'header') &&
      p.rule !== undefined &&
      /needs an action/i.test(p.message) &&
      (ruleMap[p.rule]?.actionIds.length ?? 0) > 0
    ) {
      continue
    }
    pushUnique(p)
  }
  return combined
}

/**
 * FR-AUTO-198 & FR-AUTO-242: live detection of cross-rule Set nodes targeting
 * the same page value, excluding identical shared helper-function writers.
 */
export function detectCollisionNodeIds(
  graph: FlowGraph,
  ruleNodeMap: RuleNodeMap,
  values: ExpressionValues,
): Set<string> {
  const byTarget = new Map<
    string,
    Array<{ nodeId: string; ruleIndex: number; originFn?: string }>
  >()
  ruleNodeMap.forEach((entry, ruleIndex) => {
    const sites =
      entry.writeSites ??
      entry.actionIds.map((aid, idx) => ({ nodeId: aid, actionIndex: idx }))
    for (const site of sites) {
      const node = graph.nodes[site.nodeId]
      let effTarget = null
      if (node?.kind === 'set') {
        effTarget = effectiveActionTarget(graph, node, values)
      } else if (
        node?.kind === 'value_source' &&
        isReferenceWriteGate(graph, node, values) &&
        referenceWriteActionKind(graph, node) === 'set'
      ) {
        effTarget = valueRefToRuleTarget(node.ref, 'set', values)
      }
      if (!node || !effTarget || 'item' in effTarget) continue
      const key = JSON.stringify(
        Object.entries(effTarget)
          .filter(([k, v]) => k !== 'of' && v !== '')
          .sort(([a], [b]) => a.localeCompare(b)),
      )
      const list = byTarget.get(key) ?? []
      const originFn =
        'originFn' in site && typeof site.originFn === 'string'
          ? site.originFn
          : undefined
      list.push({
        nodeId: node.id,
        ruleIndex,
        ...(originFn ? { originFn } : {}),
      })
      byTarget.set(key, list)
    }
  })
  const collided = new Set<string>()
  for (const entries of byTarget.values()) {
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i]
        const b = entries[j]
        if (a.ruleIndex === b.ruleIndex) continue
        if (a.originFn && a.originFn === b.originFn) continue
        collided.add(a.nodeId)
        collided.add(b.nodeId)
      }
    }
  }
  return collided
}

/**
 * Traces the list block of an enclosing For-Each or Map-List container
 * (including explicit data wires & Filter Rows).
 */
export function forEachListBlock(
  graph: FlowGraph,
  loopNode: LoopContainerNode,
): string | null {
  const traceRef = (
    ref: ValueRef | null | undefined,
    seen = new Set<string>(),
  ): string | null => {
    if (!ref) return null
    if (ref.kind === 'page_value') {
      if (
        ref.column ||
        ref.field ||
        (ref.path && ref.path.length > 0) ||
        ref.attrs.row ||
        ref.attrs.column ||
        ref.attrs.field ||
        ref.attrs.property
      ) {
        return null
      }
      return ref.attrs.block ?? null
    }
    if (ref.kind === 'transform_output' && !seen.has(ref.nodeId)) {
      seen.add(ref.nodeId)
      const tx = graph.nodes[ref.nodeId]
      if (tx?.kind === 'filter_list') {
        const slot = effectivePortSlot(graph, tx.id, 'list', tx.list)
        return slot.kind === 'ref' ? traceRef(slot.ref, seen) : null
      }
      if (tx?.kind === 'transform' && tx.config.kind === 'filter_rows') {
        return traceRef(effectiveTransformSource(graph, tx), seen)
      }
    }
    return null
  }
  const listSlot = effectivePortSlot(graph, loopNode.id, 'list', loopNode.list)
  if (listSlot.kind === 'ref') return traceRef(listSlot.ref)
  if (listSlot.kind === 'expr') {
    return forEachListBlockXml(listSlot.xml)
  }
  return null
}

function defaultValueSourceRef(
  graph: FlowGraph,
  baseValues: ExpressionValues,
): ValueRef {
  const used = new Set<string>()
  for (const node of Object.values(graph.nodes)) {
    if (node.kind === 'value_source' && !node.parentLoopId) {
      used.add(valueRefCanonicalKey(node.ref))
    }
  }
  const pageValues = baseValues.values.filter((v) => v.node === 'value')
  for (const pv of pageValues) {
    const candidate: ValueRef = { kind: 'page_value', attrs: { ...pv.attrs } }
    if (!used.has(valueRefCanonicalKey(candidate))) return candidate
  }
  const clocks: ValueRef[] = [
    { kind: 'clock', which: 'today' },
    { kind: 'clock', which: 'now' },
  ]
  for (const clk of clocks) {
    if (!used.has(valueRefCanonicalKey(clk))) return clk
  }
  if (pageValues[0]) {
    return { kind: 'page_value', attrs: { ...pageValues[0].attrs } }
  }
  return { kind: 'clock', which: 'today' }
}

export interface FlowGraphActionsDeps {
  getGraph: () => FlowGraph
  getGraphSnapshot: () => FlowGraph
  getValues: () => ExpressionValues
  getCatalog: () => PluginCatalog | null
  canEdit: () => boolean
  getSelectedNodeId: () => string | null
  setSelectedNodeId: (id: string | null) => void
  getScopeId?: () => string | null
  history: FlowUndoHistory
  announce: (message: string) => void
  stopFollowing: () => void
}

/**
 * Graph mutation command handlers extracted from `AutomationFlowEditor.svelte`.
 */
export function createFlowGraphActions(deps: FlowGraphActionsDeps) {
  function handleToggleEnabled(enabled: boolean): void {
    const graph = deps.getGraph()
    if (!deps.canEdit() || graph.enabled === enabled) return
    deps.history.commit({ ...deps.getGraphSnapshot(), enabled })
  }

  function handleSetConcurrency(concurrency: ConcurrencyPolicy): void {
    const graph = deps.getGraph()
    const normalized = normalizeConcurrencyPolicy(concurrency)
    const current = normalizeConcurrencyPolicy(graph.concurrency)
    if (!deps.canEdit() || current === normalized) return
    const snapshot = deps.getGraphSnapshot()
    if (normalized === 'single') {
      const { concurrency: _removed, ...rest } = snapshot
      deps.history.commit(rest)
    } else {
      deps.history.commit({ ...snapshot, concurrency: normalized })
    }
  }

  function handleFlipFilterEndPort(
    endNodeId: string,
    targetPort: 'keep' | 'discard',
  ): void {
    if (!deps.canEdit()) return
    const next = flipFilterLoopEndPort(
      deps.getGraph(),
      endNodeId,
      targetPort,
      deps.getValues(),
      deps.getCatalog(),
    )
    if (!deps.history.commit(next)) return
    deps.announce(
      targetPort === 'discard'
        ? 'Filter switched to Discard matching items'
        : 'Filter switched to Keep matching items',
    )
  }

  function handleUpdateNode(
    nodeId: string,
    updater: (node: FlowNode) => FlowNode,
  ): void {
    if (!deps.canEdit()) return
    const next = updateNode(
      deps.getGraph(),
      nodeId,
      updater,
      deps.getValues(),
      deps.getCatalog(),
    )
    deps.history.commit(next)
  }

  function handleAddStep(
    target: {
      parentLoopId?: string
      afterNodeId?: string
      pos?: NodePosition
      ref?: ValueRef
      value?: SlotValue
      connectGate?: boolean
      pluginAlias?: string
      functionName?: string
    },
    kind: AddableNodeKind,
  ): void {
    if (!deps.canEdit()) return
    const graph = deps.getGraph()
    const values = deps.getValues()
    const res = addNode(graph, kind, {
      parentLoopId: target.parentLoopId,
      afterNodeId: target.afterNodeId,
      pos: target.pos,
      values,
      catalog: deps.getCatalog(),
      ...(target.connectGate ? { connectGate: true } : {}),
      ...(target.pluginAlias ? { pluginAlias: target.pluginAlias } : {}),
      ...(target.functionName ? { functionName: target.functionName } : {}),
      ...(kind === 'value_source'
        ? {
            ref: target.ref ?? defaultValueSourceRef(graph, values),
            ...(target.value ? { value: target.value } : {}),
          }
        : {}),
    })
    if (!res) return
    deps.history.commit(res.graph)
    deps.setSelectedNodeId(res.nodeId)
    deps.announce('Block added')
  }

  function handleAddTrigger(): void {
    if (!deps.canEdit()) return
    const res = addNode(deps.getGraph(), 'trigger', {
      values: deps.getValues(),
      catalog: deps.getCatalog(),
    })
    if (!res) return
    deps.history.commit(res.graph)
    deps.setSelectedNodeId(res.nodeId)
    deps.announce('Trigger added')
  }

  function handleAddSharedTrigger(existingTriggerId: string): void {
    if (!deps.canEdit()) return
    const graph = deps.getGraph()
    const existing = graph.nodes[existingTriggerId]
    if (existing?.kind !== 'trigger') return
    const values = deps.getValues()
    const catalog = deps.getCatalog()
    const preferred = snapToFlowGrid({
      x: existing.pos.x,
      y: existing.pos.y + 140,
    })
    const res = addNode(graph, 'trigger', {
      pos: preferred,
      values,
      catalog,
    })
    if (!res) return
    let next = res.graph
    const outgoingWhen = graph.edges.filter(
      (e) => e.kind === 'bool' && e.fromNodeId === existingTriggerId,
    )
    for (const edge of outgoingWhen) {
      next = connectPorts(
        next,
        res.nodeId,
        'out',
        edge.toNodeId,
        edge.toPortId,
        values,
        catalog,
      )
    }
    deps.history.commit(next)
    deps.setSelectedNodeId(res.nodeId)
    deps.announce('Converging trigger added')
  }

  function handleSplitTrigger(triggerNodeId: string): void {
    if (!deps.canEdit()) return
    const graph = deps.getGraph()
    const outgoingWhen = graph.edges.filter(
      (e) => e.kind === 'bool' && e.fromNodeId === triggerNodeId,
    )
    let next = graph
    for (const edge of outgoingWhen) {
      if (upstreamTriggerIds(next, edge.toNodeId).length > 1) {
        next = disconnectEdge(next, edge.id)
      }
    }
    if (!deps.history.commit(next)) return
    deps.announce('Trigger split into its own branch')
  }

  function handleCreateDropNode(
    anchorNodeId: string,
    anchorPortId: string,
    direction: 'out' | 'in',
    step: DroppableStep,
    dropPos: NodePosition,
  ): void {
    if (!deps.canEdit()) return
    const res = createNodeFromWireDrop(
      deps.getGraph(),
      anchorNodeId,
      anchorPortId,
      direction,
      step,
      dropPos,
      deps.getValues(),
      deps.getCatalog(),
    )
    if (!res) return
    deps.history.commit(res.graph)
    deps.setSelectedNodeId(res.nodeId)
    deps.announce(`Created and connected ${step.title}`)
  }

  function handleSpawnValueForPort(
    targetNodeId: string,
    targetPortId: string,
    ref: ValueRef,
    dropPos?: NodePosition,
  ): boolean {
    if (!deps.canEdit()) return false
    const res = spawnValueForPort(
      deps.getGraph(),
      targetNodeId,
      targetPortId,
      ref,
      dropPos,
      deps.getValues(),
      deps.getCatalog(),
    )
    if (!res) return false
    deps.history.commit(res.graph)
    deps.announce('Value block connected')
    return true
  }

  function handleSpawnConstantForPort(
    targetNodeId: string,
    targetPortId: string,
    slotValue: SlotValue,
    recordType?: DslType,
    dropPos?: NodePosition,
  ): boolean {
    if (!deps.canEdit()) return false
    const res = spawnConstantForPort(
      deps.getGraph(),
      targetNodeId,
      targetPortId,
      slotValue,
      {
        dropPos,
        recordType,
        values: deps.getValues(),
        catalog: deps.getCatalog(),
      },
    )
    if (!res) return false
    deps.history.commit(res.graph)
    deps.setSelectedNodeId(res.nodeId)
    deps.announce('Inline value block created and connected')
    return true
  }

  function handleInsertStep(edgeId: string, step: InsertableStep): void {
    if (!deps.canEdit()) return
    const res = insertStepOnEdge(
      deps.getGraph(),
      edgeId,
      step,
      deps.getValues(),
      deps.getCatalog(),
    )
    if (!res) return
    deps.history.commit(res.graph)
    deps.setSelectedNodeId(res.nodeId)
    deps.announce(`Inserted ${step.label}`)
  }

  function handleInsertBridge(
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
    operator: ConditionOperator,
  ): void {
    if (!deps.canEdit()) return
    const res = insertBridgeConditionBetween(
      deps.getGraph(),
      fromNodeId,
      fromPortId,
      toNodeId,
      toPortId,
      operator,
      {
        values: deps.getValues(),
        catalog: deps.getCatalog(),
      },
    )
    if (!res) return
    deps.history.commit(res.graph)
    deps.setSelectedNodeId(res.nodeId)
    deps.announce('Condition bridge inserted')
  }

  function handleConnectPorts(
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ): void {
    if (!deps.canEdit()) return
    const next = connectPorts(
      deps.getGraph(),
      fromNodeId,
      fromPortId,
      toNodeId,
      toPortId,
      deps.getValues(),
      deps.getCatalog(),
    )
    deps.history.commit(next)
  }

  function handleDisconnectEdge(edgeId: string): void {
    if (!deps.canEdit()) return
    const next = disconnectEdge(
      deps.getGraph(),
      edgeId,
      deps.getValues(),
      deps.getCatalog(),
    )
    if (!deps.history.commit(next)) return
    deps.announce('Wire disconnected')
  }

  // DR-0077: rebinding a ValueSourceNode updates its ref in-place — immutable ID,
  // exact pos, and all existing outgoing wires remain intact.
  function handleRebindValueSource(nodeId: string, ref: ValueRef): void {
    if (!deps.canEdit()) return
    deps.history.commit(
      updateNode(
        deps.getGraph(),
        nodeId,
        (n) => (n.kind === 'value_source' ? { ...n, ref } : n),
        deps.getValues(),
        deps.getCatalog(),
      ),
    )
  }

  function handleSetGateOp(nodeId: string, op: LogicGateOp): void {
    if (!deps.canEdit()) return
    deps.history.commit(
      setLogicGateOp(
        deps.getGraph(),
        nodeId,
        op,
        deps.getValues(),
        deps.getCatalog(),
      ),
    )
    deps.announce(`Logic gate switched to ${op.toUpperCase()}`)
  }

  function handleAddConditionToGate(gateNodeId: string): void {
    if (!deps.canEdit()) return
    const graph = deps.getGraph()
    const gate = graph.nodes[gateNodeId]
    if (gate?.kind !== 'logic_gate') return
    const values = deps.getValues()
    const catalog = deps.getCatalog()
    const preferred = snapToFlowGrid({
      x: gate.pos.x - NODE_WIDTH - 80,
      y: gate.pos.y,
    })
    const created = addNode(graph, 'condition', {
      pos: preferred,
      parentLoopId: gate.parentLoopId,
      values,
      catalog,
    })
    if (!created) return
    const occupied = new Set(
      incomingBoolEdges(created.graph, gateNodeId).map((e) => e.toPortId),
    )
    let targetPort = 'in:add'
    if (gate.op === 'not') {
      targetPort = 'in:0'
    } else {
      for (let i = 0; i < Math.max(2, gate.inputCount); i += 1) {
        if (!occupied.has(`in:${i}`)) {
          targetPort = `in:${i}`
          break
        }
      }
    }
    let nextGraph = connectPorts(
      created.graph,
      created.nodeId,
      'out',
      gateNodeId,
      targetPort,
      values,
      catalog,
    )
    // FR-AUTO-267: inherit upstream `When` anchor(s) from sibling conditions on
    // the same root-canvas gate so strict causality stays intact.
    if (!gate.parentLoopId) {
      const siblingCondIds = graph.edges
        .filter((e) => isControlFlowEdge(graph, e) && e.toNodeId === gateNodeId)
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
          nextGraph = connectPorts(
            nextGraph,
            ge.fromNodeId,
            ge.fromPortId,
            created.nodeId,
            'gate',
            values,
            catalog,
          )
        }
      }
    }
    deps.history.commit(nextGraph)
    deps.setSelectedNodeId(created.nodeId)
    deps.announce('Condition added and connected')
  }

  function handleRemoveNode(nodeId: string): void {
    if (!deps.canEdit()) return
    const next = removeNode(
      deps.getGraph(),
      nodeId,
      deps.getValues(),
      deps.getCatalog(),
    )
    if (!deps.history.commit(next)) return
    const selected = deps.getSelectedNodeId()
    if (selected === nodeId || (selected && !deps.getGraph().nodes[selected])) {
      deps.setSelectedNodeId(null)
    }
    deps.announce('Block removed')
  }

  function handleMoveAction(nodeId: string, direction: -1 | 1): void {
    if (!deps.canEdit()) return
    const next = moveActionNode(deps.getGraph(), nodeId, direction)
    if (!deps.history.commit(next)) return
    deps.announce(direction < 0 ? 'Step moved earlier' : 'Step moved later')
  }

  function handleMoveNodeStart(): void {
    deps.history.beginDrag()
  }

  function handleMoveNodePosition(nodeId: string, pos: NodePosition): void {
    if (!deps.canEdit()) return
    const next = setNodePosition(deps.getGraph(), nodeId, pos)
    deps.history.moveDuringDrag(next)
  }

  function handleMoveNodeEnd(nodeId: string): void {
    deps.history.endDrag(nodeId)
  }

  function handleRenamePort(
    nodeId: string,
    portId: string,
    nextName: string,
  ): void {
    if (!deps.canEdit()) return
    if (portId.startsWith('field:')) {
      const rowId = portId.slice('field:'.length)
      deps.history.commit(
        updateNode(
          deps.getGraph(),
          nodeId,
          (node) => {
            if (
              node.kind !== 'transform' ||
              node.config.kind !== 'object_transform'
            ) {
              return node
            }
            return {
              ...node,
              config: {
                ...node.config,
                fields: node.config.fields.map((f) =>
                  f.id === rowId ? { ...f, key: nextName } : f,
                ),
              },
            }
          },
          deps.getValues(),
          deps.getCatalog(),
        ),
      )
      return
    }
    if (portId.startsWith('input:')) {
      const inputId = portId.slice('input:'.length)
      deps.history.commit(
        updateNode(
          deps.getGraph(),
          nodeId,
          (node) => {
            if (node.kind !== 'value_source' || node.value?.kind !== 'template') {
              return node
            }
            return {
              ...node,
              value: {
                ...node.value,
                inputs: (node.value.inputs ?? []).map((inp) =>
                  inp.id === inputId ? { ...inp, key: nextName } : inp,
                ),
              },
            }
          },
          deps.getValues(),
          deps.getCatalog(),
        ),
      )
      return
    }
    if (portId.startsWith('pass:')) {
      const passId = portId.slice('pass:'.length)
      deps.history.commit(
        renameMapPassInput(
          deps.getGraph(),
          nodeId,
          passId,
          nextName,
          deps.getValues(),
          deps.getCatalog(),
        ),
      )
    }
  }

  function handleRenameMapPassInput(
    mapNodeId: string,
    inputId: string,
    nextKey: string,
  ): void {
    if (!deps.canEdit()) return
    deps.history.commit(
      renameMapPassInput(
        deps.getGraph(),
        mapNodeId,
        inputId,
        nextKey,
        deps.getValues(),
        deps.getCatalog(),
      ),
    )
  }

  function handleRemoveMapPassInput(mapNodeId: string, inputId: string): void {
    if (!deps.canEdit()) return
    const next = removeMapPassInput(
      deps.getGraph(),
      mapNodeId,
      inputId,
      deps.getValues(),
      deps.getCatalog(),
    )
    if (!deps.history.commit(next)) return
    const selected = deps.getSelectedNodeId()
    if (selected && !deps.getGraph().nodes[selected]) {
      deps.setSelectedNodeId(null)
    }
    deps.announce('Map input removed')
  }

  function handleTidy(): void {
    if (!deps.canEdit()) return
    deps.stopFollowing()
    deps.history.commit(
      tidyFlowLayout(
        deps.getGraph(),
        deps.getValues(),
        deps.getCatalog(),
        deps.getScopeId?.() ?? null,
      ),
    )
  }

  function handleConvertFormula(): void {
    const graph = deps.getGraph()
    if (!deps.canEdit() || graph.mode !== 'formula') return
    deps.history.commit(convertFormulaToRules(graph))
    deps.setSelectedNodeId(firstRootNodeId(deps.getGraph()))
    deps.announce('Converted formula to triggered flow')
  }

  return {
    handleToggleEnabled,
    handleSetConcurrency,
    handleFlipFilterEndPort,
    handleUpdateNode,
    handleAddStep,
    handleAddTrigger,
    handleAddSharedTrigger,
    handleSplitTrigger,
    handleCreateDropNode,
    handleSpawnValueForPort,
    handleSpawnConstantForPort,
    handleInsertStep,
    handleInsertBridge,
    handleConnectPorts,
    handleDisconnectEdge,
    handleRebindValueSource,
    handleSetGateOp,
    handleAddConditionToGate,
    handleRemoveNode,
    handleMoveAction,
    handleMoveNodeStart,
    handleMoveNodePosition,
    handleMoveNodeEnd,
    handleRenamePort,
    handleRenameMapPassInput,
    handleRemoveMapPassInput,
    handleTidy,
    handleConvertFormula,
  }
}
