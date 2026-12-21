import type { ExpressionValues } from './expressionValues'
import {
  type ConditionExpr,
  flattenConditionExprToXml,
  isValidRhaiIdentifier,
  MAX_CONDITION_EXPR_DEPTH,
  MAX_CONDITION_EXPR_ITEMS,
  MAX_CONDITION_EXPR_NODES,
  normalizeConcurrencyPolicy,
  type PluginCatalog,
  type TraceMeta,
} from './automations'
import {
  type CallNode,
  compareNodeIds,
  type CompiledCallSite,
  type CompiledFunctionNodeMap,
  type CompiledRuleNodeMap,
  type CompiledWriteSite,
  directPureGuardEntries,
  EMPTY_FLOW_EDGES,
  effectiveActionTarget,
  effectivePortSlot,
  effectiveReferenceWriteSlot,
  findLoopEndNode,
  type FlowGraph,
  type FlowNode,
  type FlowProblem,
  getFlowEdgeIndex,
  type GuardInputRef,
  isCausalOperationNode,
  isConditionBearingBoolNode,
  isControlFlowEdge,
  isLoopContainerNode,
  isReferenceWriteGate,
  logicGateInputEntries,
  nodeHasUpstreamTrigger,
  referenceWriteActionKind,
  serializeFlowGraph,
  type SlotValue,
  type TriggerNode,
  type ValueRef,
  valueRefToRuleTarget,
} from './flowCatalog'
import {
  MAX_FUNCTIONS,
  type RuleActionDraft,
  type RuleDraft,
  type RuleFunctionDraft,
  type RulesDraft,
} from './rulesDraft'
import {
  callAliasesInControlScope,
  checkCompiledExprSize,
  compileBoolNodeToConditionExpr,
  compileCausalNodeToXml,
  type CompileCtx,
  compileSlotInner,
  compileSlotToXml,
  compileTriggersToHeaderWithMeta,
  type ConditionBudget,
  escapeXmlText,
  type ExprBudget,
  type LoopTracePlan,
  MAX_EXPR_EXPANSIONS,
  pluginTag,
  traceMetaForNode,
  wrapCodeXml,
} from './flowCompileCodec'

const flowByteEncoder = new TextEncoder()

const MAX_FLOW_JSON_BYTES = 256 * 1024

function isEmptyCondition(cond: ConditionExpr): boolean {
  return typeof cond === 'string' && cond === ''
}

function collectReservedBindingNames(graph: FlowGraph): Set<string> {
  const reserved = new Set<string>()
  for (const node of Object.values(graph.nodes)) {
    if (node.kind === 'call') {
      const alias = node.as.trim()
      if (alias) reserved.add(alias)
    } else if (isLoopContainerNode(node)) {
      const itemName = node.itemName.trim()
      if (itemName) reserved.add(itemName)
    }
  }
  return reserved
}

function letBindingNameForNode(
  nodeId: string,
  boundNodeIds: ReadonlyMap<string, string>,
  reservedNames?: ReadonlySet<string>,
): string {
  const sanitized = nodeId.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '')
  const base = `_${sanitized || 'step'}`.slice(0, 60)
  const used = new Set(boundNodeIds.values())
  if (reservedNames) {
    for (const name of reservedNames) used.add(name)
  }
  if (!used.has(base)) return base
  let suffix = 2
  while (used.has(`${base}_${suffix}`)) suffix += 1
  return `${base}_${suffix}`
}

function compileActionNode(
  node: FlowNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: ReadonlySet<string> = new Set(),
  boundNodeIds?: ReadonlyMap<string, string>,
  compileProblems?: FlowProblem[],
): RuleActionDraft | null {
  if (visited.has(node.id)) return null
  const trace = traceMetaForNode(node, graph, values, catalog)
  const scopeCallAliases = callAliasesInControlScope(graph, node.id)
  const usedLambdaNames =
    scopeCallAliases.size > 0 ? scopeCallAliases : undefined
  switch (node.kind) {
    case 'value_source': {
      if (!isReferenceWriteGate(graph, node, values)) return null
      const kind =
        referenceWriteActionKind(graph, node) ?? node.writeOp ?? 'set'
      if (graph.mode === 'formula' && kind === 'append') return null
      const target = valueRefToRuleTarget(node.ref, kind, values)
      const valueSlot = effectiveReferenceWriteSlot(graph, node)
      return {
        kind,
        target,
        value: compileSlotToXml(
          valueSlot,
          graph,
          catalog,
          values,
          boundNodeIds,
          compileProblems,
          usedLambdaNames,
        ),
        trace,
      }
    }
    case 'set':
    case 'append': {
      const target = effectiveActionTarget(graph, node, values)
      const valueSlot = effectivePortSlot(graph, node.id, 'value', node.value)
      return {
        kind: node.kind,
        target,
        value: compileSlotToXml(
          valueSlot,
          graph,
          catalog,
          values,
          boundNodeIds,
          compileProblems,
          usedLambdaNames,
        ),
        trace,
      }
    }
    case 'call': {
      const call = node as CallNode
      if (call.rawXml !== undefined) {
        return { kind: 'call', value: call.rawXml, as: call.as, trace }
      }
      const id = call.pluginInstallationId.trim()
      const fnName = call.functionName.trim()
      if (!id || !fnName) {
        return { kind: 'call', value: '', as: call.as, trace }
      }
      if (!isValidRhaiIdentifier(fnName)) {
        compileProblems?.push({
          part: 'action',
          index: 0,
          nodeId: call.id,
          live: true,
          incomplete: false,
          message: `Plugin call function "${fnName}" is not a valid identifier`,
        })
        return { kind: 'call', value: '', as: call.as, trace }
      }
      const plugin = catalog?.plugins.find((p) => p.id === id)
      const fn = plugin?.functions.find((f) => f.name === fnName)
      let maxWiredArg = -1
      const callDataIn =
        getFlowEdgeIndex(graph.edges).inDataByNode.get(call.id) ??
        EMPTY_FLOW_EDGES
      for (const e of callDataIn) {
        const m = /^arg:(\d+)$/.exec(e.toPortId)
        if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
      }
      const argCount = fn
        ? fn.params.length
        : Math.max(call.args.length, maxWiredArg + 1)
      const exprBudget: ExprBudget = {
        remaining: MAX_EXPR_EXPANSIONS,
        exceeded: false,
      }
      const ctx: CompileCtx = {
        graph,
        visited: new Set(),
        values,
        catalog,
        exprBudget,
        ...(boundNodeIds ? { boundNodeIds } : {}),
        ...(compileProblems ? { compileProblems } : {}),
        ...(usedLambdaNames ? { usedLambdaNames } : {}),
      }
      const renderedArgs: string[] = []
      for (let i = 0; i < argCount; i += 1) {
        const slot = effectivePortSlot(graph, call.id, `arg:${i}`, call.args[i])
        const compiled = compileSlotInner(slot, ctx)
        if (!compiled || exprBudget.exceeded || exprBudget.failed) {
          return { kind: 'call', value: '', as: call.as, trace }
        }
        renderedArgs.push(compiled)
      }
      const inner = `${pluginTag(id)}.${escapeXmlText(fnName)}(${renderedArgs.join(', ')})`
      if (!checkCompiledExprSize(inner, ctx, call.id)) {
        return { kind: 'call', value: '', as: call.as, trace }
      }
      const xml = wrapCodeXml(inner)
      return { kind: 'call', value: xml, as: call.as, trace }
    }
    case 'notify': {
      const titleSlot = effectivePortSlot(graph, node.id, 'title', node.title)
      const bodySlot = effectivePortSlot(graph, node.id, 'body', node.body)
      const recipientSlot = effectivePortSlot(
        graph,
        node.id,
        'recipient',
        node.recipient,
      )
      const actionLabelSlot = effectivePortSlot(
        graph,
        node.id,
        'action_label',
        node.actionLabel,
      )
      const linkSlot = effectivePortSlot(graph, node.id, 'link', node.link)
      const title = compileSlotToXml(
        titleSlot,
        graph,
        catalog,
        values,
        boundNodeIds,
        compileProblems,
        usedLambdaNames,
      )
      const body =
        bodySlot.kind === 'empty'
          ? ''
          : compileSlotToXml(
              bodySlot,
              graph,
              catalog,
              values,
              boundNodeIds,
              compileProblems,
              usedLambdaNames,
            )
      const recipient =
        recipientSlot.kind === 'empty'
          ? ''
          : compileSlotToXml(
              recipientSlot,
              graph,
              catalog,
              values,
              boundNodeIds,
              compileProblems,
              usedLambdaNames,
            )
      const actionLabel =
        actionLabelSlot.kind === 'empty'
          ? ''
          : compileSlotToXml(
              actionLabelSlot,
              graph,
              catalog,
              values,
              boundNodeIds,
              compileProblems,
              usedLambdaNames,
            )
      const linkExpr =
        linkSlot.kind === 'empty'
          ? ''
          : compileSlotToXml(
              linkSlot,
              graph,
              catalog,
              values,
              boundNodeIds,
              compileProblems,
              usedLambdaNames,
            )
      const linkTarget =
        linkExpr === '' && node.linkTarget?.$ref ? node.linkTarget : null
      return {
        kind: 'notify',
        title,
        ...(body !== '' ? { body } : {}),
        ...(recipient !== '' ? { recipient } : {}),
        ...(actionLabel !== '' ? { action_label: actionLabel } : {}),
        ...(linkExpr !== ''
          ? { link: linkExpr }
          : linkTarget
            ? { link: linkTarget }
            : {}),
        trace,
      }
    }
    default:
      return null
  }
}

function isTopLevelAction(
  graph: FlowGraph,
  node: FlowNode | undefined,
  values?: ExpressionValues,
): boolean {
  if (!node || node.parentLoopId) return false
  return (
    node.kind === 'set' ||
    node.kind === 'append' ||
    node.kind === 'call' ||
    node.kind === 'notify' ||
    isReferenceWriteGate(graph, node, values)
  )
}

function isTopLevelPluginQuery(node: FlowNode | undefined): boolean {
  return Boolean(
    node &&
      !node.parentLoopId &&
      node.kind === 'transform' &&
      node.config.kind === 'plugin_query',
  )
}

function guardRefKey(g: GuardInputRef): string {
  return g.negated ? `!${g.nodeId}` : g.nodeId
}

function collectSlotTransformIds(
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
      collectSlotTransformIds(val, out)
    }
  } else if (slot.kind === 'list') {
    for (const item of slot.items) {
      collectSlotTransformIds(item, out)
    }
  } else if (slot.kind === 'conditional') {
    for (const row of slot.condition.rows) {
      if (row.kind === 'compare') {
        collectSlotTransformIds(row.left, out)
        collectSlotTransformIds(row.right, out)
      }
    }
    collectSlotTransformIds(slot.whenTrue, out)
    collectSlotTransformIds(slot.whenFalse, out)
  }
}

function collectInlineTransformIdsOfNode(node: FlowNode): string[] {
  const out = new Set<string>()
  const addRef = (ref: ValueRef | null | undefined) => {
    if (ref?.kind === 'transform_output') out.add(ref.nodeId)
  }
  switch (node.kind) {
    case 'value_source':
      if (node.value) collectSlotTransformIds(node.value, out)
      else addRef(node.ref)
      break
    case 'condition':
      if (node.row.kind === 'compare') {
        collectSlotTransformIds(node.row.left, out)
        collectSlotTransformIds(node.row.right, out)
      }
      break
    case 'transform': {
      const cfg = node.config
      if (cfg.kind === 'filter_rows') {
        addRef(cfg.source)
        for (const row of cfg.predicate.rows) {
          if (row.kind === 'compare') {
            collectSlotTransformIds(row.left, out)
            collectSlotTransformIds(row.right, out)
          }
        }
      } else if (cfg.kind === 'column_aggregate') {
        addRef(cfg.source)
      } else if (cfg.kind === 'list_item') {
        addRef(cfg.source)
        collectSlotTransformIds(cfg.index, out)
      } else if (cfg.kind === 'object_transform') {
        addRef(cfg.source)
        for (const f of cfg.fields) collectSlotTransformIds(f.value, out)
      } else if (cfg.kind === 'math') {
        collectSlotTransformIds(cfg.left, out)
        collectSlotTransformIds(cfg.right, out)
        collectSlotTransformIds(cfg.min, out)
        collectSlotTransformIds(cfg.max, out)
      } else if (cfg.kind === 'date_calc') {
        collectSlotTransformIds(cfg.base, out)
        collectSlotTransformIds(cfg.amount, out)
      } else if (cfg.kind === 'string_op') {
        collectSlotTransformIds(cfg.input, out)
      } else if (cfg.kind === 'conditional') {
        if (cfg.condition) {
          for (const row of cfg.condition.rows) {
            if (row.kind === 'compare') {
              collectSlotTransformIds(row.left, out)
              collectSlotTransformIds(row.right, out)
            }
          }
        }
        collectSlotTransformIds(cfg.whenTrue, out)
        collectSlotTransformIds(cfg.whenFalse, out)
      } else if (cfg.kind === 'plugin_query') {
        for (const arg of cfg.args) collectSlotTransformIds(arg, out)
      }
      break
    }
    case 'map_list':
    case 'filter_list':
      collectSlotTransformIds(node.list, out)
      break
    case 'loop_end':
      collectSlotTransformIds(node.result, out)
      break
    case 'set':
    case 'append':
      collectSlotTransformIds(node.value, out)
      break
    case 'call':
      for (const arg of node.args) collectSlotTransformIds(arg, out)
      break
    case 'notify':
      collectSlotTransformIds(node.title, out)
      collectSlotTransformIds(node.body, out)
      collectSlotTransformIds(node.recipient, out)
      collectSlotTransformIds(node.actionLabel, out)
      collectSlotTransformIds(node.link, out)
      break
    default:
      break
  }
  return [...out]
}

function collectPluginQueryGateGuards(
  graph: FlowGraph,
  pqId: string,
  customConditionGateIds?: ReadonlySet<string>,
): GuardInputRef[] {
  const out: GuardInputRef[] = []
  const seen = new Set<string>()
  const visitedNodes = new Set<string>([pqId])
  const pushGuard = (g: GuardInputRef): void => {
    const key = guardRefKey(g)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(g)
    }
  }
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  const incomingCtrlEdges = (nodeId: string) =>
    (edgeIndex.inBoolByNode.get(nodeId) ?? EMPTY_FLOW_EDGES).filter(
      (e) =>
        isControlFlowEdge(graph, e) && !(nodeId === pqId && e.toPortId !== 'gate'),
    )
  const domGuardsCache = new Map<string, GuardInputRef[]>()
  const domGuardsVisiting = new Set<string>()
  const domGuardsOf = (nodeId: string): GuardInputRef[] => {
    const cached = domGuardsCache.get(nodeId)
    if (cached) return cached
    if (domGuardsVisiting.has(nodeId)) return []
    const node = graph.nodes[nodeId]
    if (
      !node ||
      node.parentLoopId ||
      node.kind === 'trigger' ||
      node.kind === 'formula_source'
    ) {
      return []
    }
    domGuardsVisiting.add(nodeId)
    const inc = incomingCtrlEdges(nodeId)
    let result: GuardInputRef[] = []
    if (node.kind === 'logic_gate' && node.op === 'not') {
      result = strictOuterGuardsOf(nodeId)
    } else if (inc.length > 0) {
      const perEdge: GuardInputRef[][] = inc.map((edge) => {
        const src = graph.nodes[edge.fromNodeId]
        if (!src || src.parentLoopId) return []
        if (src.kind === 'trigger' || src.kind === 'formula_source') return []
        const base = domGuardsOf(src.id)
        const list = [...base]
        const keys = new Set(list.map(guardRefKey))
        const add = (g: GuardInputRef) => {
          const k = guardRefKey(g)
          if (!keys.has(k)) {
            keys.add(k)
            list.push(g)
          }
        }
        if (src.kind === 'condition') {
          add({ nodeId: src.id, negated: edge.fromPortId === 'else' })
        } else if (src.kind === 'logic_gate') {
          if (src.op === 'not') {
            add({ nodeId: src.id, negated: false })
          } else if (src.op === 'or') {
            const orInc = incomingCtrlEdges(src.id)
            const allCond =
              orInc.length > 0 &&
              orInc.every((oe) => {
                const on = graph.nodes[oe.fromNodeId]
                return on?.kind === 'condition' || on?.kind === 'logic_gate'
              })
            if (
              !nodeHasUpstreamTrigger(graph, src.id) ||
              allCond ||
              customConditionGateIds?.has(src.id)
            ) {
              add({ nodeId: src.id, negated: false })
            }
          }
        }
        return list
      })
      if (node.kind === 'logic_gate' && node.op === 'and') {
        const keys = new Set<string>()
        for (const list of perEdge) {
          for (const g of list) {
            const k = guardRefKey(g)
            if (!keys.has(k)) {
              keys.add(k)
              result.push(g)
            }
          }
        }
      } else {
        const first = perEdge[0] ?? []
        const restKeySets = perEdge
          .slice(1)
          .map((list) => new Set(list.map(guardRefKey)))
        result = first.filter((g) => {
          const k = guardRefKey(g)
          return restKeySets.every((set) => set.has(k))
        })
      }
    }
    domGuardsVisiting.delete(nodeId)
    domGuardsCache.set(nodeId, result)
    return result
  }
  const strictOuterGuardsCache = new Map<string, GuardInputRef[]>()
  const outerGuardsVisiting = new Set<string>()
  const strictOuterGuardsOf = (nodeId: string): GuardInputRef[] => {
    const cached = strictOuterGuardsCache.get(nodeId)
    if (cached) return cached
    if (outerGuardsVisiting.has(nodeId)) return []
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId) return []
    if (node.kind === 'condition') return domGuardsOf(node.id)
    if (node.kind !== 'logic_gate') return domGuardsOf(node.id)
    outerGuardsVisiting.add(nodeId)
    const inc = incomingCtrlEdges(nodeId)
    let res: GuardInputRef[] = []
    if (inc.length > 0) {
      const perEdge = inc.map((e) => {
        const src = graph.nodes[e.fromNodeId]
        if (!src || src.parentLoopId) return []
        if (src.kind === 'trigger' || src.kind === 'formula_source') return []
        if (src.kind === 'condition' || src.kind === 'logic_gate') {
          return strictOuterGuardsOf(src.id)
        }
        return domGuardsOf(src.id)
      })
      const first = perEdge[0] ?? []
      const restKeySets = perEdge
        .slice(1)
        .map((list) => new Set(list.map(guardRefKey)))
      res = first.filter((g) => {
        const k = guardRefKey(g)
        return restKeySets.every((set) => set.has(k))
      })
    }
    outerGuardsVisiting.delete(nodeId)
    strictOuterGuardsCache.set(nodeId, res)
    return res
  }
  const collectGateGuard = (
    gate: Extract<FlowNode, { kind: 'logic_gate' }>,
  ): void => {
    if (gate.op === 'not') {
      for (const g of strictOuterGuardsOf(gate.id)) pushGuard(g)
      pushGuard({ nodeId: gate.id, negated: false })
      return
    }
    if (gate.op === 'or') {
      for (const g of strictOuterGuardsOf(gate.id)) pushGuard(g)
      const gateInputs = logicGateInputEntries(graph, gate.id)
      const allIncomingAreCond =
        gateInputs.length > 0 &&
        incomingCtrlEdges(gate.id).every((e) => {
          const n = graph.nodes[e.fromNodeId]
          return n?.kind === 'condition' || n?.kind === 'logic_gate'
        })
      if (
        !nodeHasUpstreamTrigger(graph, gate.id) ||
        allIncomingAreCond ||
        customConditionGateIds?.has(gate.id)
      ) {
        pushGuard({ nodeId: gate.id, negated: false })
      }
      return
    }
    if (!nodeHasUpstreamTrigger(graph, gate.id)) {
      pushGuard({ nodeId: gate.id, negated: false })
      return
    }
    if (visitedNodes.has(gate.id)) return
    visitedNodes.add(gate.id)
    for (const inp of logicGateInputEntries(graph, gate.id)) {
      const inpNode = graph.nodes[inp.nodeId]
      if (!inpNode) continue
      if (!nodeHasUpstreamTrigger(graph, inp.nodeId)) {
        pushGuard(inp)
      } else if (inpNode.kind === 'condition') {
        if (!visitedNodes.has(inpNode.id)) {
          visitedNodes.add(inpNode.id)
          walkGate(inpNode.id)
        }
        pushGuard(inp)
      } else if (inpNode.kind === 'logic_gate') {
        collectGateGuard(inpNode)
      }
    }
    for (const edge of edgeIndex.inBoolByNode.get(gate.id) ?? EMPTY_FLOW_EDGES) {
      if (!isControlFlowEdge(graph, edge)) {
        continue
      }
      const pred = graph.nodes[edge.fromNodeId]
      if (
        pred &&
        !pred.parentLoopId &&
        (isTopLevelAction(graph, pred) || isCausalOperationNode(pred)) &&
        !visitedNodes.has(pred.id)
      ) {
        visitedNodes.add(pred.id)
        walkGate(pred.id)
      }
    }
  }
  const walkGate = (targetId: string): void => {
    for (const edge of edgeIndex.inBoolByNode.get(targetId) ?? EMPTY_FLOW_EDGES) {
      if (!isControlFlowEdge(graph, edge)) {
        continue
      }
      if (targetId === pqId && edge.toPortId !== 'gate') continue
      const src = graph.nodes[edge.fromNodeId]
      if (!src || src.parentLoopId) continue
      if (src.kind === 'trigger' || src.kind === 'formula_source') continue
      if (src.kind === 'condition') {
        if (!visitedNodes.has(src.id)) {
          visitedNodes.add(src.id)
          walkGate(src.id)
        }
        pushGuard({
          nodeId: src.id,
          negated: edge.fromPortId === 'else',
        })
      } else if (src.kind === 'logic_gate') {
        collectGateGuard(src)
      } else if (
        (isTopLevelAction(graph, src) || isCausalOperationNode(src)) &&
        !visitedNodes.has(src.id)
      ) {
        visitedNodes.add(src.id)
        walkGate(src.id)
      }
    }
  }
  walkGate(pqId)
  return out
}

function collectConsumedPluginQueryGuards(
  graph: FlowGraph,
  nodeId: string,
  customConditionGateIds?: ReadonlySet<string>,
): { guards: GuardInputRef[]; pqIds: string[] } {
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  const visited = new Set<string>([nodeId])
  const queue = [nodeId]
  const pqIds: string[] = []
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    const node = graph.nodes[cur]
    if (!node) continue
    if (cur !== nodeId && isTopLevelPluginQuery(node)) {
      pqIds.push(node.id)
    }
    const enqueue = (id: string) => {
      if (!visited.has(id) && graph.nodes[id]) {
        visited.add(id)
        queue.push(id)
      }
    }
    const incoming =
      node.parentLoopId !== undefined
        ? edgeIndex.inByNode.get(cur)
        : edgeIndex.inDataByNode.get(cur)
    if (incoming) {
      for (const edge of incoming) {
        if (edge.kind === 'data' || edge.kind === 'bool') {
          enqueue(edge.fromNodeId)
        }
      }
    }
    for (const txId of collectInlineTransformIdsOfNode(node)) {
      enqueue(txId)
    }
    if (isLoopContainerNode(node)) {
      const endNode = findLoopEndNode(graph, node.id)
      if (endNode) enqueue(endNode.id)
    }
  }

  const guards: GuardInputRef[] = []
  const seen = new Set<string>()
  for (const pqId of pqIds.sort(compareNodeIds)) {
    for (const g of collectPluginQueryGateGuards(
      graph,
      pqId,
      customConditionGateIds,
    )) {
      const key = guardRefKey(g)
      if (!seen.has(key)) {
        seen.add(key)
        guards.push(g)
      }
    }
  }
  return { guards, pqIds }
}

function expandGuardRootsToEntries(
  graph: FlowGraph,
  roots: readonly GuardInputRef[],
): GuardInputRef[] {
  const out: GuardInputRef[] = []
  const seen = new Set<string>()
  const visited = new Set<string>()
  const emit = (entry: GuardInputRef): void => {
    const key = guardRefKey(entry)
    if (visited.has(key)) return
    visited.add(key)
    const node = graph.nodes[entry.nodeId]
    if (!node) return
    if (!entry.negated && node.kind === 'logic_gate' && node.op === 'and') {
      const inputs = logicGateInputEntries(graph, node.id)
      if (inputs.length > 0) {
        for (const child of inputs) emit(child)
        return
      }
    }
    if (!seen.has(key)) {
      seen.add(key)
      out.push(entry)
    }
  }
  for (const r of roots) emit(r)
  return out
}

function topoSortNodeIds(
  nodeIds: readonly string[],
  graph: FlowGraph,
): string[] {
  if (nodeIds.length <= 1) return [...nodeIds]
  const set = new Set(nodeIds)
  const orderIndex = new Map<string, number>()
  nodeIds.forEach((id, idx) => {
    orderIndex.set(id, idx)
  })

  const inDeg = new Map<string, number>()
  const nextOf = new Map<string, string[]>()
  for (const id of nodeIds) {
    inDeg.set(id, 0)
    nextOf.set(id, [])
  }
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  for (const fromId of nodeIds) {
    const visited = new Set<string>([fromId])
    const queue = [fromId]
    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head]
      const outgoing = edgeIndex.outByNode.get(cur)
      if (!outgoing) continue
      for (const edge of outgoing) {
        if (visited.has(edge.toNodeId)) continue
        visited.add(edge.toNodeId)
        if (set.has(edge.toNodeId)) {
          const list = nextOf.get(fromId)
          if (list && !list.includes(edge.toNodeId)) {
            list.push(edge.toNodeId)
            inDeg.set(edge.toNodeId, (inDeg.get(edge.toNodeId) ?? 0) + 1)
          }
        } else {
          queue.push(edge.toNodeId)
        }
      }
    }
  }

  const ready = nodeIds.filter((id) => (inDeg.get(id) ?? 0) === 0)
  const result: string[] = []
  const emitted = new Set<string>()

  while (ready.length > 0) {
    ready.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0))
    const cur = ready.shift()
    if (cur === undefined || emitted.has(cur)) continue
    emitted.add(cur)
    result.push(cur)
    for (const nxt of nextOf.get(cur) ?? []) {
      const deg = (inDeg.get(nxt) ?? 0) - 1
      inDeg.set(nxt, deg)
      if (deg === 0) ready.push(nxt)
    }
  }
  for (const id of nodeIds) {
    if (!emitted.has(id)) result.push(id)
  }
  return result
}

type IrAction =
  | {
      kind: 'let'
      as: string
      valueXml: string
      nodeId: string
      trace: TraceMeta
      extraActiveIds: string[]
    }
  | {
      kind: 'action'
      action: RuleActionDraft
      nodeId: string
      extraActiveIds: string[]
      writeNodeIds: string[]
      callNodeIds: string[]
    }
  | {
      kind: 'if'
      guardEntries: GuardInputRef[]
      condition: ConditionExpr
      nodeId: string
      trace?: TraceMeta
      whenTrue: IrAction[]
      whenFalse: IrAction[]
      extraActiveIds: string[]
    }
  | {
      kind: 'invoke'
      function: string
      entryNodeId: string
      trace?: TraceMeta
      extraActiveIds?: string[]
    }

interface EntryGroup {
  triggerIds: string[]
  rootTargets: string[]
}

function collectActionWriteAndCallIds(
  graph: FlowGraph,
  node: FlowNode,
  values?: ExpressionValues,
): {
  writeNodeIds: string[]
  callNodeIds: string[]
} {
  const writeNodeIds: string[] = []
  const callNodeIds: string[] = []
  if (
    node.kind === 'set' ||
    node.kind === 'append' ||
    isReferenceWriteGate(graph, node, values)
  ) {
    writeNodeIds.push(node.id)
  } else if (node.kind === 'call') {
    callNodeIds.push(node.id)
  }
  return { writeNodeIds, callNodeIds }
}

function conditionExprMentionsIdent(expr: ConditionExpr, re: RegExp): boolean {
  if (typeof expr === 'string') return re.test(expr)
  if (expr.op === 'leaf') return re.test(expr.expr)
  if (expr.op === 'not') return conditionExprMentionsIdent(expr.item, re)
  return expr.items.some((item) => conditionExprMentionsIdent(item, re))
}

function irMentionsIdent(items: readonly IrAction[], ident: string): boolean {
  const re = new RegExp(`(?<![A-Za-z0-9_.])${ident}(?![A-Za-z0-9_])`)
  const walk = (list: readonly IrAction[]): boolean =>
    list.some((item) => {
      if (item.kind === 'let') return re.test(item.valueXml)
      if (item.kind === 'action') {
        if (
          item.action.kind === 'set' ||
          item.action.kind === 'append' ||
          item.action.kind === 'call' ||
          item.action.kind === 'let'
        ) {
          return re.test(item.action.value)
        }
        if (item.action.kind === 'notify') {
          return (
            re.test(item.action.title) ||
            (item.action.body !== undefined && re.test(item.action.body)) ||
            (item.action.recipient !== undefined &&
              re.test(item.action.recipient)) ||
            (item.action.action_label !== undefined &&
              re.test(item.action.action_label)) ||
            (typeof item.action.link === 'string' &&
              re.test(item.action.link))
          )
        }
        return false
      }
      if (item.kind === 'if') {
        return (
          conditionExprMentionsIdent(item.condition, re) ||
          walk(item.whenTrue) ||
          walk(item.whenFalse)
        )
      }
      return false
    })
  return walk(items)
}

function irContainsInvoke(items: readonly IrAction[]): boolean {
  return items.some(
    (item) =>
      item.kind === 'invoke' ||
      (item.kind === 'if' &&
        (irContainsInvoke(item.whenTrue) || irContainsInvoke(item.whenFalse))),
  )
}

function dedupeLetBindingsInIr(
  items: readonly IrAction[],
  outerBound: ReadonlySet<string> = new Set(),
): IrAction[] {
  const seen = new Set(outerBound)
  const out: IrAction[] = []
  let pendingExtra: string[] = []
  for (const item of items) {
    if (item.kind === 'let') {
      if (seen.has(item.as)) {
        pendingExtra.push(item.nodeId, ...item.extraActiveIds)
        continue
      }
      seen.add(item.as)
      if (pendingExtra.length > 0) {
        out.push({
          ...item,
          extraActiveIds: [
            ...new Set([...item.extraActiveIds, ...pendingExtra]),
          ],
        })
        pendingExtra = []
      } else {
        out.push(item)
      }
      continue
    }
    if (item.kind === 'if') {
      const nextItem: IrAction = {
        ...item,
        whenTrue: dedupeLetBindingsInIr(item.whenTrue, seen),
        whenFalse: dedupeLetBindingsInIr(item.whenFalse, seen),
        ...(pendingExtra.length > 0
          ? {
              extraActiveIds: [
                ...new Set([...item.extraActiveIds, ...pendingExtra]),
              ],
            }
          : {}),
      }
      pendingExtra = []
      out.push(nextItem)
      continue
    }
    if (pendingExtra.length > 0) {
      out.push(...appendExtraActive([item], pendingExtra))
      pendingExtra = []
    } else {
      out.push(item)
    }
  }
  if (pendingExtra.length > 0 && out.length > 0) {
    return appendExtraActive(out, pendingExtra)
  }
  return out
}

function dedupeSiblingIr(
  items: readonly IrAction[],
  dedupedFnNames?: Set<string>,
): IrAction[] {
  const lastInvokeIdx = new Map<string, number>()
  items.forEach((item, idx) => {
    if (item.kind === 'invoke') lastInvokeIdx.set(item.function, idx)
  })
  const mergedExtraByFn = new Map<string, string[]>()
  for (const item of items) {
    if (item.kind === 'invoke' && item.extraActiveIds?.length) {
      const list = mergedExtraByFn.get(item.function) ?? []
      for (const id of item.extraActiveIds) {
        if (!list.includes(id)) list.push(id)
      }
      mergedExtraByFn.set(item.function, list)
    }
  }
  const out: IrAction[] = []
  items.forEach((item, idx) => {
    if (item.kind === 'invoke') {
      if (lastInvokeIdx.get(item.function) !== idx) {
        dedupedFnNames?.add(item.function)
        return
      }
      const extra = mergedExtraByFn.get(item.function)
      out.push(
        extra && extra.length > 0 ? { ...item, extraActiveIds: extra } : item,
      )
      return
    }
    out.push(item)
  })
  return out
}

function appendExtraActive(
  items: IrAction[],
  extraIds: readonly string[],
): IrAction[] {
  if (extraIds.length === 0 || items.length === 0) return items
  const first = items[0]
  if (first.kind === 'let' || first.kind === 'action' || first.kind === 'if') {
    const merged = [...first.extraActiveIds]
    for (const id of extraIds) {
      if (!merged.includes(id)) merged.push(id)
    }
    return [{ ...first, extraActiveIds: merged }, ...items.slice(1)]
  }
  if (first.kind === 'invoke') {
    const merged = [...(first.extraActiveIds ?? [])]
    for (const id of extraIds) {
      if (!merged.includes(id)) merged.push(id)
    }
    return [{ ...first, extraActiveIds: merged }, ...items.slice(1)]
  }
  return items
}

function countInvokesInIr(
  items: readonly IrAction[],
  counts: Map<string, number>,
): void {
  for (const item of items) {
    if (item.kind === 'invoke') {
      counts.set(item.function, (counts.get(item.function) ?? 0) + 1)
    } else if (item.kind === 'if') {
      countInvokesInIr(item.whenTrue, counts)
      countInvokesInIr(item.whenFalse, counts)
    }
  }
}

function stripRedundantGuardsInIr(
  items: readonly IrAction[],
  activeGuardKeys: ReadonlySet<string>,
): IrAction[] {
  const out: IrAction[] = []
  for (const item of items) {
    if (item.kind !== 'if') {
      out.push(item)
      continue
    }
    if (
      item.whenFalse.length === 0 &&
      item.guardEntries.length > 0 &&
      item.guardEntries.every((g) => activeGuardKeys.has(guardRefKey(g)))
    ) {
      const stripped = stripRedundantGuardsInIr(item.whenTrue, activeGuardKeys)
      out.push(
        ...appendExtraActive(stripped, [item.nodeId, ...item.extraActiveIds]),
      )
      continue
    }
    const nextThenGuards = new Set(activeGuardKeys)
    for (const g of item.guardEntries) nextThenGuards.add(guardRefKey(g))
    const nextElseGuards = new Set(activeGuardKeys)
    if (item.guardEntries.length === 1) {
      nextElseGuards.add(
        guardRefKey({
          nodeId: item.guardEntries[0].nodeId,
          negated: !item.guardEntries[0].negated,
        }),
      )
    }
    out.push({
      ...item,
      whenTrue: stripRedundantGuardsInIr(item.whenTrue, nextThenGuards),
      whenFalse: stripRedundantGuardsInIr(item.whenFalse, nextElseGuards),
    })
  }
  return dedupeSiblingIr(out)
}

function inlineFnInIr(
  items: readonly IrAction[],
  targetName: string,
  replacement: readonly IrAction[],
  activeGuardKeys: ReadonlySet<string> = new Set(),
): IrAction[] {
  const out: IrAction[] = []
  for (const item of items) {
    if (item.kind === 'invoke' && item.function === targetName) {
      const cleaned = stripRedundantGuardsInIr(replacement, activeGuardKeys)
      out.push(...appendExtraActive(cleaned, item.extraActiveIds ?? []))
    } else if (item.kind === 'if') {
      const nextThenGuards = new Set(activeGuardKeys)
      for (const g of item.guardEntries) nextThenGuards.add(guardRefKey(g))
      const nextElseGuards = new Set(activeGuardKeys)
      if (item.guardEntries.length === 1) {
        nextElseGuards.add(
          guardRefKey({
            nodeId: item.guardEntries[0].nodeId,
            negated: !item.guardEntries[0].negated,
          }),
        )
      }
      out.push({
        ...item,
        whenTrue: inlineFnInIr(
          item.whenTrue,
          targetName,
          replacement,
          nextThenGuards,
        ),
        whenFalse: inlineFnInIr(
          item.whenFalse,
          targetName,
          replacement,
          nextElseGuards,
        ),
      })
    } else {
      out.push(item)
    }
  }
  return dedupeSiblingIr(out)
}

function renameInvokesInIr(
  items: readonly IrAction[],
  renameMap: ReadonlyMap<string, string>,
): IrAction[] {
  return items.map((item) => {
    if (item.kind === 'invoke') {
      const nextName = renameMap.get(item.function)
      return nextName ? { ...item, function: nextName } : item
    }
    if (item.kind === 'if') {
      return {
        ...item,
        whenTrue: renameInvokesInIr(item.whenTrue, renameMap),
        whenFalse: renameInvokesInIr(item.whenFalse, renameMap),
      }
    }
    return item
  })
}

interface LoweredBlock {
  actions: RuleActionDraft[]
  actionIds: string[]
  extraActiveIds: string[]
  writeSites: CompiledWriteSite[]
  callSites: CompiledCallSite[]
}

function lowerIrActions(
  items: readonly IrAction[],
  fnMapInfo: Readonly<Record<string, CompiledFunctionNodeMap>>,
  ownerFn?: string,
): LoweredBlock {
  const actions: RuleActionDraft[] = []
  const actionIds: string[] = []
  const extraActiveSet = new Set<string>()
  const writeSites: CompiledWriteSite[] = []
  const callSites: CompiledCallSite[] = []

  const addExtra = (id: string): void => {
    if (id) extraActiveSet.add(id)
  }

  const lowerSingle = (
    item: IrAction,
    topActionIndex: number,
  ): RuleActionDraft | null => {
    if (item.kind === 'let') {
      addExtra(item.nodeId)
      for (const id of item.extraActiveIds) addExtra(id)
      return {
        kind: 'let',
        as: item.as,
        value: item.valueXml,
        trace: item.trace,
      }
    }
    if (item.kind === 'action') {
      addExtra(item.nodeId)
      for (const id of item.extraActiveIds) addExtra(id)
      for (const wid of item.writeNodeIds) {
        writeSites.push({
          nodeId: wid,
          actionIndex: topActionIndex,
          ...(ownerFn ? { originFn: ownerFn } : {}),
        })
      }
      for (const cid of item.callNodeIds) {
        callSites.push({ nodeId: cid, actionIndex: topActionIndex })
      }
      return item.action
    }
    if (item.kind === 'invoke') {
      addExtra(item.entryNodeId)
      for (const id of item.extraActiveIds ?? []) addExtra(id)
      const callee = fnMapInfo[item.function]
      if (callee) {
        for (const id of callee.extraActiveIds) addExtra(id)
        for (const ws of callee.writeSites) {
          writeSites.push({
            nodeId: ws.nodeId,
            actionIndex: topActionIndex,
            originFn: ws.originFn ?? item.function,
          })
        }
        for (const cs of callee.callSites) {
          callSites.push({ nodeId: cs.nodeId, actionIndex: topActionIndex })
        }
      }
      return {
        kind: 'invoke',
        function: item.function,
        ...(item.trace ? { trace: item.trace } : {}),
      }
    }
    addExtra(item.nodeId)
    for (const id of item.extraActiveIds) addExtra(id)
    for (const g of item.guardEntries) addExtra(g.nodeId)
    const loweredThen = item.whenTrue
      .map((child) => lowerSingle(child, topActionIndex))
      .filter((a): a is RuleActionDraft => a !== null)
    const loweredElse = item.whenFalse
      .map((child) => lowerSingle(child, topActionIndex))
      .filter((a): a is RuleActionDraft => a !== null)
    if (loweredThen.length === 0 && loweredElse.length === 0) return null
    return {
      kind: 'if',
      condition: item.condition,
      actions: loweredThen,
      ...(loweredElse.length > 0 ? { elseActions: loweredElse } : {}),
      ...(item.trace ? { trace: item.trace } : {}),
    }
  }

  for (const item of items) {
    const idx = actions.length
    const lowered = lowerSingle(item, idx)
    if (!lowered) continue
    actions.push(lowered)
    actionIds.push(item.kind === 'invoke' ? item.entryNodeId : item.nodeId)
  }

  return {
    actions,
    actionIds,
    extraActiveIds: [...extraActiveSet],
    writeSites,
    callSites,
  }
}

function dataCycleNodeIds(graph: FlowGraph): Set<string> {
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
          for (let i = idx; i < stack.length; i += 1) inCycle.add(stack[i])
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

function collectSlotTransformIdList(
  slot: SlotValue | undefined,
  out: string[],
): void {
  if (!slot) return
  if (slot.kind === 'ref') {
    if (slot.ref.kind === 'transform_output') out.push(slot.ref.nodeId)
  } else if (slot.kind === 'template') {
    for (const seg of slot.segments) {
      if (seg.kind === 'ref' && seg.ref.kind === 'transform_output') {
        out.push(seg.ref.nodeId)
      } else if (seg.kind === 'input') {
        collectSlotTransformIdList(slot.resolvedInputs?.[seg.inputId], out)
      }
    }
  } else if (slot.kind === 'record') {
    for (const val of Object.values(slot.fields)) {
      collectSlotTransformIdList(val, out)
    }
  } else if (slot.kind === 'list') {
    for (const item of slot.items) {
      collectSlotTransformIdList(item, out)
    }
  } else if (slot.kind === 'conditional') {
    for (const row of slot.condition.rows) {
      if (row.kind === 'compare') {
        collectSlotTransformIdList(row.left, out)
        collectSlotTransformIdList(row.right, out)
      }
    }
  }
}

function collectDirectDataRefList(
  graph: FlowGraph,
  node: FlowNode,
  values?: ExpressionValues,
): string[] {
  const out: string[] = []
  const wiredPorts = new Set<string>()
  const incomingData =
    getFlowEdgeIndex(graph.edges).inDataByNode.get(node.id) ?? EMPTY_FLOW_EDGES
  for (const edge of incomingData) {
    if (
      (node.kind === 'set' || node.kind === 'append') &&
      edge.toPortId === 'target'
    ) {
      continue
    }
    if (
      node.kind === 'transform' &&
      node.config.kind === 'conditional' &&
      (edge.toPortId === 'then' || edge.toPortId === 'else')
    ) {
      continue
    }
    wiredPorts.add(edge.toPortId)
    out.push(edge.fromNodeId)
  }
  const addRef = (ref: ValueRef | null | undefined): void => {
    if (ref?.kind === 'transform_output') out.push(ref.nodeId)
  }
  switch (node.kind) {
    case 'value_source':
      if (isReferenceWriteGate(graph, node, values)) {
        const writePort =
          referenceWriteActionKind(graph, node) ?? node.writeOp ?? 'set'
        if (!wiredPorts.has(writePort)) {
          collectSlotTransformIdList(node.writeValue, out)
        }
      } else if (node.value) {
        if (node.value.kind === 'template') {
          for (const seg of node.value.segments) {
            if (seg.kind === 'ref' && seg.ref.kind === 'transform_output') {
              out.push(seg.ref.nodeId)
            } else if (
              seg.kind === 'input' &&
              !wiredPorts.has(`input:${seg.inputId}`)
            ) {
              collectSlotTransformIdList(
                node.value.resolvedInputs?.[seg.inputId],
                out,
              )
            }
          }
        } else if (node.value.kind === 'record') {
          for (const [k, v] of Object.entries(node.value.fields)) {
            if (!wiredPorts.has(`field:${k}`)) {
              collectSlotTransformIdList(v, out)
            }
          }
        } else {
          collectSlotTransformIdList(node.value, out)
        }
      } else {
        addRef(node.ref)
      }
      break
    case 'condition':
      if (node.row.kind === 'compare') {
        if (!wiredPorts.has('left')) {
          collectSlotTransformIdList(node.row.left, out)
        }
        if (!wiredPorts.has('right')) {
          collectSlotTransformIdList(node.row.right, out)
        }
      }
      break
    case 'transform': {
      const cfg = node.config
      if (cfg.kind === 'filter_rows') {
        if (!wiredPorts.has('source')) addRef(cfg.source)
      } else if (cfg.kind === 'column_aggregate') {
        if (!wiredPorts.has('source')) addRef(cfg.source)
      } else if (cfg.kind === 'list_item') {
        if (!wiredPorts.has('source')) addRef(cfg.source)
        if (!wiredPorts.has('index')) collectSlotTransformIdList(cfg.index, out)
      } else if (cfg.kind === 'object_transform') {
        if (!wiredPorts.has('source')) addRef(cfg.source)
        for (const f of cfg.fields) {
          if (!wiredPorts.has(`field:${f.id}`)) {
            collectSlotTransformIdList(f.value, out)
          }
        }
      } else if (cfg.kind === 'math') {
        if (!wiredPorts.has('left')) collectSlotTransformIdList(cfg.left, out)
        if (!wiredPorts.has('right')) collectSlotTransformIdList(cfg.right, out)
        if (!wiredPorts.has('min')) collectSlotTransformIdList(cfg.min, out)
        if (!wiredPorts.has('max')) collectSlotTransformIdList(cfg.max, out)
      } else if (cfg.kind === 'date_calc') {
        if (!wiredPorts.has('base')) collectSlotTransformIdList(cfg.base, out)
        if (!wiredPorts.has('amount')) {
          collectSlotTransformIdList(cfg.amount, out)
        }
      } else if (cfg.kind === 'string_op') {
        if (!wiredPorts.has('input')) collectSlotTransformIdList(cfg.input, out)
      } else if (cfg.kind === 'conditional') {
        if (cfg.condition) {
          for (const row of cfg.condition.rows) {
            if (row.kind === 'compare') {
              collectSlotTransformIdList(row.left, out)
              collectSlotTransformIdList(row.right, out)
            }
          }
        }
      } else if (cfg.kind === 'plugin_query') {
        cfg.args.forEach((arg, idx) => {
          if (!wiredPorts.has(`arg:${idx}`)) {
            collectSlotTransformIdList(arg, out)
          }
        })
      }
      break
    }
    case 'map_list':
    case 'filter_list':
      if (!wiredPorts.has('list')) collectSlotTransformIdList(node.list, out)
      break
    case 'set':
    case 'append':
      if (!wiredPorts.has('value')) collectSlotTransformIdList(node.value, out)
      break
    case 'call':
      node.args.forEach((arg, idx) => {
        if (!wiredPorts.has(`arg:${idx}`)) {
          collectSlotTransformIdList(arg, out)
        }
      })
      break
    case 'notify':
      if (!wiredPorts.has('title')) collectSlotTransformIdList(node.title, out)
      if (!wiredPorts.has('body')) collectSlotTransformIdList(node.body, out)
      if (!wiredPorts.has('recipient')) {
        collectSlotTransformIdList(node.recipient, out)
      }
      if (!wiredPorts.has('action_label')) {
        collectSlotTransformIdList(node.actionLabel, out)
      }
      if (!wiredPorts.has('link')) collectSlotTransformIdList(node.link, out)
      break
    default:
      break
  }
  return out
}

function collectUnconditionallyConsumedPqs(
  graph: FlowGraph,
  rootNodeId: string,
  values?: ExpressionValues,
): string[] {
  const visited = new Set<string>([rootNodeId])
  const queue = [rootNodeId]
  const out: string[] = []
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
    const node = graph.nodes[cur]
    if (!node || node.parentLoopId) continue
    if (cur !== rootNodeId && isTopLevelPluginQuery(node)) {
      out.push(node.id)
    }
    for (const refId of collectDirectDataRefList(graph, node, values)) {
      if (!visited.has(refId) && graph.nodes[refId]) {
        visited.add(refId)
        queue.push(refId)
      }
    }
  }
  return out
}

function directControlGateGuards(
  graph: FlowGraph,
  nodeId: string,
): GuardInputRef[] {
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  const out: GuardInputRef[] = []
  const seen = new Set<string>()
  const visited = new Set<string>([nodeId])
  const queue = [nodeId]
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    const incoming = edgeIndex.inBoolByNode.get(cur)
    if (!incoming) continue
    for (const edge of incoming) {
      if (edge.toPortId !== 'gate') {
        continue
      }
      const src = graph.nodes[edge.fromNodeId]
      if (!src || src.parentLoopId) continue
      if (src.kind === 'condition' || src.kind === 'logic_gate') {
        const entry: GuardInputRef = {
          nodeId: edge.fromNodeId,
          negated: src.kind === 'condition' && edge.fromPortId === 'else',
        }
        const key = guardRefKey(entry)
        if (!seen.has(key)) {
          seen.add(key)
          out.push(entry)
        }
      } else if (
        (isCausalOperationNode(src) || isTopLevelAction(graph, src)) &&
        !visited.has(src.id)
      ) {
        visited.add(src.id)
        queue.push(src.id)
      }
    }
  }
  return out
}

const PURE_HOIST_EXPANSION_THRESHOLD = 24

function hoistSharedTransforms(
  graph: FlowGraph,
  rootNodeId: string,
  boundNodeIds: ReadonlyMap<string, string>,
  ctx: CompileCtx,
  cycleNodes: ReadonlySet<string>,
  allowPluginQuery: boolean,
  forceHoistPqIds?: ReadonlySet<string>,
  reservedNames?: ReadonlySet<string>,
  activeGuards?: ReadonlySet<string>,
): { preLets: IrAction[]; bound: Map<string, string> } {
  const nextBound = new Map(boundNodeIds)
  if (cycleNodes.has(rootNodeId)) return { preLets: [], bound: nextBound }
  const directRefsByNode = new Map<string, string[]>()
  const visited = new Set<string>()
  const postOrder: string[] = []

  const walk = (nid: string): void => {
    if (visited.has(nid) || cycleNodes.has(nid)) return
    const n = graph.nodes[nid]
    if (!n || n.parentLoopId) return
    visited.add(nid)
    if (nid !== rootNodeId && nextBound.has(nid)) {
      directRefsByNode.set(nid, [])
      postOrder.push(nid)
      return
    }
    const refs =
      n.kind === 'transform' && n.config.kind === 'conditional'
        ? []
        : collectDirectDataRefList(graph, n, ctx.values).filter((refId) => {
            const refNode = graph.nodes[refId]
            return Boolean(
              refNode && !refNode.parentLoopId && !cycleNodes.has(refId),
            )
          })
    directRefsByNode.set(nid, refs)
    for (const refId of refs) {
      walk(refId)
    }
    postOrder.push(nid)
  }
  walk(rootNodeId)

  const expandedCost = new Map<string, number>()
  const unsatisfiedGateCache = new Map<string, boolean>()
  const ownUnsatisfiedGate = (nid: string): boolean => {
    if (directPureGuardEntries(graph, nid).length > 0) return true
    const gates = directControlGateGuards(graph, nid)
    if (gates.length === 0) return false
    if (!activeGuards) return true
    return gates.some((g) => !activeGuards.has(guardRefKey(g)))
  }
  for (const nid of postOrder) {
    let cost = 1
    let gated = ownUnsatisfiedGate(nid)
    for (const refId of directRefsByNode.get(nid) ?? []) {
      cost = Math.min(1024, cost + (expandedCost.get(refId) ?? 1))
      if (!gated && unsatisfiedGateCache.get(refId)) gated = true
    }
    expandedCost.set(nid, cost)
    unsatisfiedGateCache.set(nid, gated)
  }
  const allowPureHoist =
    (expandedCost.get(rootNodeId) ?? 0) > PURE_HOIST_EXPANSION_THRESHOLD

  const hasUnsatisfiedGate = (nid: string): boolean =>
    unsatisfiedGateCache.get(nid) ?? ownUnsatisfiedGate(nid)

  const isHoistable = (nid: string): boolean => {
    if (nid === rootNodeId || nextBound.has(nid) || cycleNodes.has(nid)) {
      return false
    }
    const n = graph.nodes[nid]
    if (!n || n.parentLoopId) return false
    if (n.kind === 'transform' && n.config.kind === 'plugin_query') {
      return allowPluginQuery && !hasUnsatisfiedGate(nid)
    }
    if (!allowPureHoist) return false
    if (n.kind === 'transform') {
      if (
        n.config.kind === 'object_transform' &&
        n.config.mode === 'extract' &&
        !n.config.extractField &&
        !n.config.extractColumn
      ) {
        return false
      }
      return !hasUnsatisfiedGate(nid)
    }
    if (isLoopContainerNode(n)) {
      return !hasUnsatisfiedGate(nid)
    }
    return false
  }

  const uses = new Map<string, number>([[rootNodeId, 1]])
  const toHoist: string[] = []
  for (let i = postOrder.length - 1; i >= 0; i -= 1) {
    const nid = postOrder[i]
    const count = uses.get(nid) ?? 0
    if (count === 0) continue
    const forcedPq = Boolean(forceHoistPqIds?.has(nid))
    const hoist = isHoistable(nid) && (count >= 2 || forcedPq)
    if (hoist) toHoist.push(nid)
    const weight = hoist ? 1 : Math.min(2, count)
    for (const refId of directRefsByNode.get(nid) ?? []) {
      const prev = uses.get(refId) ?? 0
      uses.set(refId, Math.min(2, prev + weight))
    }
  }
  if (toHoist.length === 0) return { preLets: [], bound: nextBound }

  const ordered = topoSortNodeIds(toHoist.sort(compareNodeIds), graph)
  const preLets: IrAction[] = []
  const hoistScopeAliases = callAliasesInControlScope(graph, rootNodeId)
  const hoistUsedNames =
    hoistScopeAliases.size > 0
      ? new Set<string>([...(ctx.usedLambdaNames ?? []), ...hoistScopeAliases])
      : ctx.usedLambdaNames
  for (const tid of ordered) {
    const node = graph.nodes[tid]
    if (!node || nextBound.has(tid)) continue
    const valueXml = compileCausalNodeToXml(node, {
      ...ctx,
      boundNodeIds: nextBound,
      ...(hoistUsedNames ? { usedLambdaNames: hoistUsedNames } : {}),
    })
    if (valueXml === '') continue
    const as = letBindingNameForNode(tid, nextBound, reservedNames)
    nextBound.set(tid, as)
    preLets.push({
      kind: 'let',
      as,
      valueXml,
      nodeId: tid,
      trace: traceMetaForNode(node, graph, ctx.values, ctx.catalog),
      extraActiveIds: [tid],
    })
  }
  return { preLets, bound: nextBound }
}

function compileRulesModeDag(
  graph: FlowGraph,
  ctx: CompileCtx,
): {
  rules: RuleDraft[]
  functions: RuleFunctionDraft[]
  ruleNodeMap: CompiledRuleNodeMap[]
  functionNodeMap: Record<string, CompiledFunctionNodeMap>
} {
  const cycleNodes = dataCycleNodeIds(graph)
  const reservedNames = collectReservedBindingNames(graph)
  const dedupedFnNames = new Set<string>()
  const triggers = Object.values(graph.nodes)
    .filter((n): n is TriggerNode => n.kind === 'trigger' && !n.parentLoopId)
    .sort((a, b) => compareNodeIds(a.id, b.id))
  const ctrlOut = new Map<
    string,
    Array<{ toNodeId: string; fromPortId: string }>
  >()
  const ctrlIn = new Map<
    string,
    Array<{ fromNodeId: string; fromPortId: string }>
  >()
  for (const edge of graph.edges) {
    if (!isControlFlowEdge(graph, edge)) continue
    const fromN = graph.nodes[edge.fromNodeId]
    const toN = graph.nodes[edge.toNodeId]
    if (!fromN || !toN || fromN.parentLoopId || toN.parentLoopId) continue
    const outList = ctrlOut.get(edge.fromNodeId) ?? []
    if (
      !outList.some(
        (e) => e.toNodeId === edge.toNodeId && e.fromPortId === edge.fromPortId,
      )
    ) {
      outList.push({ toNodeId: edge.toNodeId, fromPortId: edge.fromPortId })
      ctrlOut.set(edge.fromNodeId, outList)
    }
    const inList = ctrlIn.get(edge.toNodeId) ?? []
    if (
      !inList.some(
        (e) =>
          e.fromNodeId === edge.fromNodeId && e.fromPortId === edge.fromPortId,
      )
    ) {
      inList.push({ fromNodeId: edge.fromNodeId, fromPortId: edge.fromPortId })
      ctrlIn.set(edge.toNodeId, inList)
    }
  }
  type PathGuardTree =
    | { kind: 'const'; value: boolean; id: number; size: number }
    | { kind: 'ref'; nodeId: string; negated: boolean; id: number; size: number }
    | { kind: 'not'; item: PathGuardTree; id: number; size: number }
    | { kind: 'and'; items: PathGuardTree[]; id: number; size: number }
    | { kind: 'or'; items: PathGuardTree[]; id: number; size: number }

  const MAX_PATH_GUARD_SIZE = MAX_CONDITION_EXPR_NODES * 4
  const CONST_TRUE: PathGuardTree = { kind: 'const', value: true, id: 1, size: 1 }
  const CONST_FALSE: PathGuardTree = {
    kind: 'const',
    value: false,
    id: 2,
    size: 1,
  }
  let nextTreeId = 3
  const treeIntern = new Map<string, PathGuardTree>()
  const mkRef = (nodeId: string, negated: boolean): PathGuardTree => {
    const sig = negated ? `r:!${nodeId}` : `r:${nodeId}`
    const existing = treeIntern.get(sig)
    if (existing) return existing
    const node: PathGuardTree = {
      kind: 'ref',
      nodeId,
      negated,
      id: nextTreeId++,
      size: 1,
    }
    treeIntern.set(sig, node)
    return node
  }
  const mkNot = (item: PathGuardTree): PathGuardTree => {
    const sig = `~${item.id}`
    const existing = treeIntern.get(sig)
    if (existing) return existing
    const node: PathGuardTree = {
      kind: 'not',
      item,
      id: nextTreeId++,
      size: Math.min(MAX_PATH_GUARD_SIZE + 1, item.size + 1),
    }
    treeIntern.set(sig, node)
    return node
  }
  const mkCompound = (
    kind: 'and' | 'or',
    items: PathGuardTree[],
  ): PathGuardTree => {
    const sig = `${kind === 'and' ? '&' : '|'}${items.map((x) => x.id).join(',')}`
    const existing = treeIntern.get(sig)
    if (existing) return existing
    let totalSize = 1
    for (const x of items) {
      totalSize = Math.min(MAX_PATH_GUARD_SIZE + 1, totalSize + x.size)
    }
    const node: PathGuardTree = {
      kind,
      items,
      id: nextTreeId++,
      size: totalSize,
    }
    treeIntern.set(sig, node)
    return node
  }
  const treeKey = (t: PathGuardTree): number => t.id
  const isComplementTree = (a: PathGuardTree, b: PathGuardTree): boolean => {
    if (a.kind === 'ref' && b.kind === 'ref') {
      return a.nodeId === b.nodeId && a.negated !== b.negated
    }
    if (a.kind === 'not' && a.item.id === b.id) return true
    if (b.kind === 'not' && b.item.id === a.id) return true
    return false
  }
  const simplifyNotTree = (t: PathGuardTree): PathGuardTree => {
    if (t.kind === 'const') return t.value ? CONST_FALSE : CONST_TRUE
    if (t.kind === 'ref') return mkRef(t.nodeId, !t.negated)
    if (t.kind === 'not') return t.item
    return mkNot(t)
  }
  const simplifyAndTrees = (items: readonly PathGuardTree[]): PathGuardTree => {
    const flat: PathGuardTree[] = []
    for (const item of items) {
      if (item.kind === 'const' && !item.value) return CONST_FALSE
      if (
        item.kind === 'and' &&
        item.size <= MAX_PATH_GUARD_SIZE &&
        flat.length + item.items.length <= MAX_PATH_GUARD_SIZE
      ) {
        flat.push(...item.items)
      } else {
        flat.push(item)
      }
    }
    const out: PathGuardTree[] = []
    const seen = new Set<number>()
    for (const item of flat) {
      if (item.kind === 'const') {
        if (!item.value) return CONST_FALSE
        continue
      }
      if (seen.has(item.id)) continue
      if (out.some((prev) => isComplementTree(prev, item))) {
        return CONST_FALSE
      }
      if (
        item.kind === 'or' &&
        item.items.some((sub) => seen.has(sub.id))
      ) {
        continue
      }
      seen.add(item.id)
      out.push(item)
    }
    if (out.length === 0) return CONST_TRUE
    if (out.length === 1) return out[0]
    return mkCompound('and', out)
  }
  const simplifyOrTrees = (items: readonly PathGuardTree[]): PathGuardTree => {
    const flat: PathGuardTree[] = []
    for (const item of items) {
      if (item.kind === 'const' && item.value) return CONST_TRUE
      if (
        item.kind === 'or' &&
        item.size <= MAX_PATH_GUARD_SIZE &&
        flat.length + item.items.length <= MAX_PATH_GUARD_SIZE
      ) {
        flat.push(...item.items)
      } else {
        flat.push(item)
      }
    }
    const out: PathGuardTree[] = []
    const seen = new Set<number>()
    for (const item of flat) {
      if (item.kind === 'const') {
        if (item.value) return CONST_TRUE
        continue
      }
      if (seen.has(item.id)) continue
      if (out.some((prev) => isComplementTree(prev, item))) {
        return CONST_TRUE
      }
      if (
        item.kind === 'and' &&
        item.items.some((sub) => seen.has(sub.id))
      ) {
        continue
      }
      seen.add(item.id)
      out.push(item)
    }
    if (out.length === 0) return CONST_FALSE
    if (out.length === 1) return out[0]
    return mkCompound('or', out)
  }
  const collectTreeRefNodeIds = (
    t: PathGuardTree,
    out: Set<string> = new Set(),
    visitedIds: Set<number> = new Set(),
  ): Set<string> => {
    if (visitedIds.has(t.id)) return out
    visitedIds.add(t.id)
    if (t.kind === 'ref') out.add(t.nodeId)
    else if (t.kind === 'not') collectTreeRefNodeIds(t.item, out, visitedIds)
    else if (t.kind === 'and' || t.kind === 'or') {
      for (const item of t.items) collectTreeRefNodeIds(item, out, visitedIds)
    }
    return out
  }
  const guardRefToTree = (g: GuardInputRef): PathGuardTree => {
    const info = condInfoById.get(g.nodeId)
    if (info?.customCondition) {
      return g.negated
        ? simplifyNotTree(info.customCondition)
        : info.customCondition
    }
    return mkRef(g.nodeId, g.negated)
  }

  interface BarrierAnchor {
    nodeId: string
    portId: string
    key: string
  }
  interface BarrierInfo {
    anchors: BarrierAnchor[]
    anchorSig: string
    subtreeIds: string[]
    consumedInFrom: Array<{ fromNodeId: string; fromPortId: string }>
    prereqGuards: GuardInputRef[]
    customCondition?: PathGuardTree
  }
  const traceBackCausalAnchors = (
    startNodeId: string,
  ): {
    anchors: BarrierAnchor[]
    anchorSig: string
    subtreeIds: string[]
  } => {
    const anchorMap = new Map<string, BarrierAnchor>()
    const subtree = new Set<string>([startNodeId])
    const visitedBack = new Set<string>([startNodeId])
    const queue = [startNodeId]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const e of ctrlIn.get(cur) ?? []) {
        const pred = graph.nodes[e.fromNodeId]
        if (!pred || pred.parentLoopId) continue
        if (isCausalOperationNode(pred)) {
          subtree.add(pred.id)
          if (!visitedBack.has(pred.id)) {
            visitedBack.add(pred.id)
            queue.push(pred.id)
          }
        } else {
          const key = `${e.fromNodeId}:${e.fromPortId}`
          if (!anchorMap.has(key)) {
            anchorMap.set(key, {
              nodeId: e.fromNodeId,
              portId: e.fromPortId,
              key,
            })
          }
        }
      }
    }
    const anchors = [...anchorMap.values()].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    )
    return {
      anchors,
      anchorSig: anchors.map((a) => a.key).join('|'),
      subtreeIds: [...subtree],
    }
  }
  const condInfoById = new Map<string, BarrierInfo>()

  for (const node of Object.values(graph.nodes)) {
    if (node.parentLoopId || node.kind !== 'condition') continue
    const traced = traceBackCausalAnchors(node.id)
    condInfoById.set(node.id, {
      ...traced,
      consumedInFrom: [],
      prereqGuards: [],
    })
  }

  interface AnchorState {
    anchors: BarrierAnchor[]
    anchorSig: string
    prereqGuards: GuardInputRef[]
    subtreeIds: string[]
  }
  const anchorAncestorStates = (
    initialAnchors: BarrierAnchor[],
    initialSig: string,
    initialPrereqs: GuardInputRef[],
    initialSubtree: string[],
  ): AnchorState[] => {
    const states: AnchorState[] = [
      {
        anchors: initialAnchors,
        anchorSig: initialSig,
        prereqGuards: initialPrereqs,
        subtreeIds: initialSubtree,
      },
    ]
    let curAnchors = initialAnchors
    let curPrereqs = initialPrereqs
    let curSubtree = initialSubtree
    const seenSigs = new Set<string>([initialSig])
    while (curAnchors.length === 1) {
      const a = curAnchors[0]
      const aNode = graph.nodes[a.nodeId]
      if (!aNode || aNode.parentLoopId) break
      const parentInfo = condInfoById.get(a.nodeId)
      if (!parentInfo || parentInfo.anchorSig === '') break
      if (parentInfo.customCondition) break
      if (seenSigs.has(parentInfo.anchorSig)) break
      seenSigs.add(parentInfo.anchorSig)
      const liftedGuard: GuardInputRef = {
        nodeId: a.nodeId,
        negated: aNode.kind === 'condition' && a.portId === 'else',
      }
      curPrereqs = [...parentInfo.prereqGuards, liftedGuard, ...curPrereqs]
      curSubtree = [...new Set([...curSubtree, ...parentInfo.subtreeIds])]
      curAnchors = parentInfo.anchors
      states.push({
        anchors: curAnchors,
        anchorSig: parentInfo.anchorSig,
        prereqGuards: curPrereqs,
        subtreeIds: curSubtree,
      })
    }
    return states
  }
  const canReachFromAnchor = (anchor: BarrierAnchor, toId: string): boolean => {
    if (anchor.nodeId === toId) return true
    const seen = new Set<string>([anchor.nodeId])
    const q: string[] = []
    for (const e of ctrlOut.get(anchor.nodeId) ?? []) {
      if (e.fromPortId !== anchor.portId) continue
      if (e.toNodeId === toId) return true
      if (!seen.has(e.toNodeId)) {
        seen.add(e.toNodeId)
        q.push(e.toNodeId)
      }
    }
    while (q.length > 0) {
      const cur = q.shift()
      if (cur === undefined) break
      for (const e of ctrlOut.get(cur) ?? []) {
        if (e.toNodeId === toId) return true
        if (!seen.has(e.toNodeId)) {
          seen.add(e.toNodeId)
          q.push(e.toNodeId)
        }
      }
    }
    return false
  }
  const findCommonAnchor = (
    anchored: ReadonlyArray<{ info: BarrierInfo }>,
  ): {
    anchors: BarrierAnchor[]
    anchorSig: string
    prereqGuards: GuardInputRef[]
    subtreeIds: string[]
  } | null => {
    if (anchored.length === 0) return null
    const chains = anchored.map((r) =>
      anchorAncestorStates(
        r.info.anchors,
        r.info.anchorSig,
        r.info.prereqGuards,
        r.info.subtreeIds,
      ),
    )
    for (const candidate of chains[0]) {
      const picked: AnchorState[] = []
      let allMatch = true
      for (const chain of chains) {
        const found = chain.find((s) => s.anchorSig === candidate.anchorSig)
        if (!found) {
          allMatch = false
          break
        }
        picked.push(found)
      }
      if (!allMatch) continue
      const subtree = new Set<string>()
      const prereqs: GuardInputRef[] = []
      const seenPrereq = new Set<string>()
      for (const st of picked) {
        for (const id of st.subtreeIds) subtree.add(id)
        for (const g of st.prereqGuards) {
          const key = guardRefKey(g)
          if (!seenPrereq.has(key)) {
            seenPrereq.add(key)
            prereqs.push(g)
          }
        }
      }
      return {
        anchors: picked[0].anchors,
        anchorSig: candidate.anchorSig,
        prereqGuards: prereqs,
        subtreeIds: [...subtree],
      }
    }
    return null
  }

  const canReachUnconditionallyFromAnchor = (
    anchor: BarrierAnchor,
    toId: string,
  ): boolean => {
    if (anchor.nodeId === toId) return false
    const seen = new Set<string>([anchor.nodeId])
    const q: string[] = []
    for (const e of ctrlOut.get(anchor.nodeId) ?? []) {
      if (e.fromPortId !== anchor.portId) continue
      if (e.toNodeId === toId) return true
      const nextNode = graph.nodes[e.toNodeId]
      if (
        !seen.has(e.toNodeId) &&
        nextNode &&
        !nextNode.parentLoopId &&
        (isCausalOperationNode(nextNode) ||
          isTopLevelAction(graph, nextNode, ctx.values)) &&
        directPureGuardEntries(graph, nextNode.id).length === 0
      ) {
        seen.add(e.toNodeId)
        q.push(e.toNodeId)
      }
    }
    while (q.length > 0) {
      const cur = q.shift()
      if (cur === undefined) break
      for (const e of ctrlOut.get(cur) ?? []) {
        if (e.toNodeId === toId) return true
        const nextNode = graph.nodes[e.toNodeId]
        if (
          !seen.has(e.toNodeId) &&
          nextNode &&
          !nextNode.parentLoopId &&
          (isCausalOperationNode(nextNode) ||
            isTopLevelAction(graph, nextNode, ctx.values)) &&
          directPureGuardEntries(graph, nextNode.id).length === 0
        ) {
          seen.add(e.toNodeId)
          q.push(e.toNodeId)
        }
      }
    }
    return false
  }
  const anchorDominatesAnchor = (
    anchor: BarrierAnchor,
    target: BarrierAnchor,
  ): boolean => {
    if (anchor.nodeId === target.nodeId) {
      return anchor.portId === target.portId
    }
    if (!canReachUnconditionallyFromAnchor(anchor, target.nodeId)) return false
    const seen = new Set<string>([target.nodeId])
    const q = [target.nodeId]
    while (q.length > 0) {
      const cur = q.shift()
      if (cur === undefined) break
      const incoming = ctrlIn.get(cur) ?? []
      if (incoming.length === 0) return false
      for (const e of incoming) {
        if (e.fromNodeId === anchor.nodeId) {
          if (e.fromPortId !== anchor.portId) return false
          continue
        }
        if (!seen.has(e.fromNodeId)) {
          seen.add(e.fromNodeId)
          q.push(e.fromNodeId)
        }
      }
    }
    return true
  }

  const topLogicGates = Object.values(graph.nodes).filter(
    (n) => !n.parentLoopId && n.kind === 'logic_gate',
  )
  let barrierChanged = true
  while (barrierChanged) {
    barrierChanged = false
    for (const gate of topLogicGates) {
      if (gate.kind !== 'logic_gate' || condInfoById.has(gate.id)) continue
      const incoming = ctrlIn.get(gate.id) ?? []
      if (incoming.length === 0) continue
      if (gate.op === 'not' && incoming.length !== 1) continue

      if (gate.op === 'not') {
        const info = condInfoById.get(incoming[0].fromNodeId)
        if (!info || info.anchorSig === '') continue
        const baseTree =
          info.customCondition !== undefined
            ? incoming[0].fromPortId === 'else'
              ? simplifyNotTree(info.customCondition)
              : info.customCondition
            : undefined
        const notCustom =
          baseTree !== undefined ? simplifyNotTree(baseTree) : undefined
        if (notCustom !== undefined && notCustom.size > MAX_PATH_GUARD_SIZE) {
          continue
        }
        condInfoById.set(gate.id, {
          anchors: info.anchors,
          anchorSig: info.anchorSig,
          subtreeIds: [...new Set([gate.id, ...info.subtreeIds])],
          consumedInFrom: incoming,
          prereqGuards: info.prereqGuards,
          ...(notCustom !== undefined ? { customCondition: notCustom } : {}),
        })
        barrierChanged = true
        continue
      }

      if (gate.op !== 'and') {
        const inputInfos = incoming.map((e) => condInfoById.get(e.fromNodeId))
        if (inputInfos.some((info) => !info)) continue
        const resolvedOr = incoming.map((edge, idx) => ({
          edge,
          info: inputInfos[idx] as BarrierInfo,
        }))
        const allPlainSameSig = (() => {
          if (
            resolvedOr.some(
              (r) =>
                r.info.prereqGuards.length > 0 ||
                r.info.customCondition !== undefined,
            )
          ) {
            return null
          }
          const nonEmptySigs = new Set<string>()
          let sharedAnchors: BarrierAnchor[] = []
          for (const r of resolvedOr) {
            if (r.info.anchorSig !== '') {
              nonEmptySigs.add(r.info.anchorSig)
              if (sharedAnchors.length === 0) sharedAnchors = r.info.anchors
            }
          }
          if (nonEmptySigs.size !== 1) return null
          return { anchors: sharedAnchors, anchorSig: [...nonEmptySigs][0] }
        })()
        if (allPlainSameSig) {
          const subtree = new Set<string>([gate.id])
          for (const r of resolvedOr) {
            for (const id of r.info.subtreeIds) subtree.add(id)
          }
          condInfoById.set(gate.id, {
            anchors: allPlainSameSig.anchors,
            anchorSig: allPlainSameSig.anchorSig,
            subtreeIds: [...subtree],
            consumedInFrom: incoming,
            prereqGuards: [],
          })
          barrierChanged = true
          continue
        }
        const anchoredOr = resolvedOr.filter((r) => r.info.anchorSig !== '')
        if (anchoredOr.length === 0) continue
        const chains = anchoredOr.map((r) =>
          anchorAncestorStates(
            r.info.anchors,
            r.info.anchorSig,
            r.info.prereqGuards,
            r.info.subtreeIds,
          ),
        )
        let matchedCommon: {
          anchors: BarrierAnchor[]
          anchorSig: string
          pickedByAnchored: AnchorState[]
        } | null = null
        for (const candidate of chains[0]) {
          const picked: AnchorState[] = []
          let allMatch = true
          for (const chain of chains) {
            const found = chain.find((s) => s.anchorSig === candidate.anchorSig)
            if (!found) {
              allMatch = false
              break
            }
            picked.push(found)
          }
          if (!allMatch) continue
          const hasLiftedCausal = picked.some((st, idx) => {
            const baseSub = new Set(anchoredOr[idx].info.subtreeIds)
            return st.subtreeIds.some(
              (id) =>
                !baseSub.has(id) && isCausalOperationNode(graph.nodes[id]),
            )
          })
          if (hasLiftedCausal) continue
          matchedCommon = {
            anchors: picked[0].anchors,
            anchorSig: candidate.anchorSig,
            pickedByAnchored: picked,
          }
          break
        }
        if (!matchedCommon) continue
        const hasAnyCausal = matchedCommon.pickedByAnchored.some((st) =>
          st.subtreeIds.some((id) => isCausalOperationNode(graph.nodes[id])),
        )
        if (hasAnyCausal) continue
        const subtree = new Set<string>([gate.id])
        const branchTrees: PathGuardTree[] = []
        let anchoredIdx = 0
        for (const r of resolvedOr) {
          const inputTree: PathGuardTree = r.info.customCondition
            ? r.edge.fromPortId === 'else'
              ? simplifyNotTree(r.info.customCondition)
              : r.info.customCondition
            : mkRef(r.edge.fromNodeId, r.edge.fromPortId === 'else')
          if (r.info.anchorSig !== '') {
            const st = matchedCommon.pickedByAnchored[anchoredIdx]
            anchoredIdx += 1
            for (const id of st.subtreeIds) subtree.add(id)
            branchTrees.push(
              simplifyAndTrees([
                ...st.prereqGuards.map(guardRefToTree),
                inputTree,
              ]),
            )
          } else {
            for (const id of r.info.subtreeIds) subtree.add(id)
            branchTrees.push(
              simplifyAndTrees([
                ...r.info.prereqGuards.map(guardRefToTree),
                inputTree,
              ]),
            )
          }
        }
        const orCustom = simplifyOrTrees(branchTrees)
        if (orCustom.size > MAX_PATH_GUARD_SIZE) continue
        condInfoById.set(gate.id, {
          anchors: matchedCommon.anchors,
          anchorSig: matchedCommon.anchorSig,
          subtreeIds: [...subtree],
          consumedInFrom: incoming,
          prereqGuards: [],
          customCondition: orCustom,
        })
        barrierChanged = true
        continue
      }

      if (logicGateInputEntries(graph, gate.id).length === 0) continue
      let waitingForConditionGate = false
      const resolvedInputs: Array<{
        edge: { fromNodeId: string; fromPortId: string }
        isCondition: boolean
        info: BarrierInfo
      }> = []
      for (const e of incoming) {
        if (isConditionBearingBoolNode(graph, e.fromNodeId)) {
          const info = condInfoById.get(e.fromNodeId)
          if (!info) {
            waitingForConditionGate = true
            break
          }
          resolvedInputs.push({ edge: e, isCondition: true, info })
        } else {
          const srcNode = graph.nodes[e.fromNodeId]
          if (srcNode && !srcNode.parentLoopId && isCausalOperationNode(srcNode)) {
            const traced = traceBackCausalAnchors(srcNode.id)
            resolvedInputs.push({
              edge: e,
              isCondition: false,
              info: {
                ...traced,
                consumedInFrom: [],
                prereqGuards: [],
              },
            })
          } else {
            const anchor: BarrierAnchor = {
              nodeId: e.fromNodeId,
              portId: e.fromPortId,
              key: `${e.fromNodeId}:${e.fromPortId}`,
            }
            resolvedInputs.push({
              edge: e,
              isCondition: false,
              info: {
                anchors: [anchor],
                anchorSig: anchor.key,
                subtreeIds: [],
                consumedInFrom: [],
                prereqGuards: [],
              },
            })
          }
        }
      }
      if (waitingForConditionGate) continue
      const anchoredInputs = resolvedInputs.filter(
        (r) => r.info.anchorSig !== '',
      )
      if (anchoredInputs.length === 0) continue

      const andCustomCondition = (): PathGuardTree | undefined => {
        const condRes = resolvedInputs.filter((r) => r.isCondition)
        if (!condRes.some((r) => r.info.customCondition !== undefined)) {
          return undefined
        }
        return simplifyAndTrees(
          condRes.map((r) =>
            r.info.customCondition !== undefined
              ? r.edge.fromPortId === 'else'
                ? simplifyNotTree(r.info.customCondition)
                : r.info.customCondition
              : mkRef(r.edge.fromNodeId, r.edge.fromPortId === 'else'),
          ),
        )
      }

      const common = findCommonAnchor(anchoredInputs)
      if (common !== null) {
        const subtree = new Set<string>([gate.id, ...common.subtreeIds])
        for (const r of resolvedInputs) {
          if (r.info.anchorSig === '') {
            for (const id of r.info.subtreeIds) subtree.add(id)
          }
        }
        const customCondition = andCustomCondition()
        if (customCondition && customCondition.size > MAX_PATH_GUARD_SIZE) {
          continue
        }
        condInfoById.set(gate.id, {
          anchors: common.anchors,
          anchorSig: common.anchorSig,
          subtreeIds: [...subtree],
          consumedInFrom: incoming,
          prereqGuards: common.prereqGuards,
          ...(customCondition !== undefined ? { customCondition } : {}),
        })
        barrierChanged = true
        continue
      }

      const condInputs = resolvedInputs.filter((r) => r.isCondition)
      const flowInputs = resolvedInputs.filter((r) => !r.isCondition)
      if (condInputs.length > 0 && flowInputs.length > 0) {
        const condCommon = findCommonAnchor(
          condInputs.filter((r) => r.info.anchorSig !== ''),
        )
        if (condCommon !== null && condCommon.anchors.length > 0) {
          const condStates = anchorAncestorStates(
            condCommon.anchors,
            condCommon.anchorSig,
            condCommon.prereqGuards,
            condCommon.subtreeIds,
          )
          const rawStepAnchors: BarrierAnchor[] = flowInputs.map((fi) => ({
            nodeId: fi.edge.fromNodeId,
            portId: fi.edge.fromPortId,
            key: `${fi.edge.fromNodeId}:${fi.edge.fromPortId}`,
          }))
          const stepAnchors = rawStepAnchors
            .filter(
              (a) =>
                !rawStepAnchors.some(
                  (other) =>
                    other.nodeId !== a.nodeId &&
                    canReachFromAnchor(a, other.nodeId),
                ),
            )
            .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

          const downstreamState =
            stepAnchors.length === 1
              ? condStates.find((st) =>
                  flowInputs.every((fi) =>
                    st.anchors.every((ca) =>
                      ca.nodeId === fi.edge.fromNodeId
                        ? ca.portId === fi.edge.fromPortId
                        : canReachFromAnchor(ca, fi.edge.fromNodeId),
                    ),
                  ),
                )
              : undefined
          if (downstreamState !== undefined) {
            const condSubtree = new Set<string>([
              gate.id,
              ...downstreamState.subtreeIds,
            ])
            for (const r of condInputs) {
              if (r.info.anchorSig === '') {
                for (const id of r.info.subtreeIds) condSubtree.add(id)
              }
            }
            const customCondition = andCustomCondition()
            if (customCondition && customCondition.size > MAX_PATH_GUARD_SIZE) {
              continue
            }
            condInfoById.set(gate.id, {
              anchors: stepAnchors,
              anchorSig: stepAnchors[0].key,
              subtreeIds: [...condSubtree],
              consumedInFrom: incoming,
              prereqGuards: downstreamState.prereqGuards,
              ...(customCondition !== undefined ? { customCondition } : {}),
            })
            barrierChanged = true
            continue
          }

          const flowAncestorChains = flowInputs.map((fi) =>
            fi.info.anchorSig === ''
              ? []
              : anchorAncestorStates(
                  fi.info.anchors,
                  fi.info.anchorSig,
                  fi.info.prereqGuards,
                  fi.info.subtreeIds,
                ),
          )
          let matchedUpstream: {
            state: AnchorState
            extraPrereqs: GuardInputRef[]
            extraSubtree: string[]
          } | null = null
          for (const st of condStates) {
            if (st.anchors.length !== 1) continue
            const extraPrereqs: GuardInputRef[] = []
            const extraSubtree: string[] = []
            let allOk = true
            for (let fiIdx = 0; fiIdx < flowInputs.length; fiIdx += 1) {
              const fi = flowInputs[fiIdx]
              const matchedChain = flowAncestorChains[fiIdx].find(
                (fs) => fs.anchorSig === st.anchorSig,
              )
              if (matchedChain) {
                extraPrereqs.push(...matchedChain.prereqGuards)
                extraSubtree.push(...matchedChain.subtreeIds)
                continue
              }
              if (
                fi.info.anchors.length > 0 &&
                fi.info.anchors.every((fa) =>
                  anchorDominatesAnchor(fa, st.anchors[0]),
                )
              ) {
                extraSubtree.push(...fi.info.subtreeIds)
                continue
              }
              allOk = false
              break
            }
            if (allOk) {
              matchedUpstream = { state: st, extraPrereqs, extraSubtree }
              break
            }
          }
          if (matchedUpstream !== null) {
            const condSubtree = new Set<string>([
              gate.id,
              ...matchedUpstream.state.subtreeIds,
              ...matchedUpstream.extraSubtree,
            ])
            for (const r of condInputs) {
              if (r.info.anchorSig === '') {
                for (const id of r.info.subtreeIds) condSubtree.add(id)
              }
            }
            const mergedPrereqs: GuardInputRef[] = []
            const seenPrereq = new Set<string>()
            for (const g of [
              ...matchedUpstream.state.prereqGuards,
              ...matchedUpstream.extraPrereqs,
            ]) {
              const key = guardRefKey(g)
              if (!seenPrereq.has(key)) {
                seenPrereq.add(key)
                mergedPrereqs.push(g)
              }
            }
            const customCondition = andCustomCondition()
            if (customCondition && customCondition.size > MAX_PATH_GUARD_SIZE) {
              continue
            }
            condInfoById.set(gate.id, {
              anchors: matchedUpstream.state.anchors,
              anchorSig: matchedUpstream.state.anchorSig,
              subtreeIds: [...condSubtree],
              consumedInFrom: incoming,
              prereqGuards: mergedPrereqs,
              ...(customCondition !== undefined ? { customCondition } : {}),
            })
            barrierChanged = true
          }
        }
      }
    }
  }
  const remainingGateIds = topoSortNodeIds(
    topLogicGates
      .filter((g) => !condInfoById.has(g.id))
      .map((g) => g.id)
      .sort(compareNodeIds),
    graph,
  )
  if (remainingGateIds.length > 0 && triggers.length > 0) {
    const attrsTargetKeys = (attrs: Readonly<Record<string, string>>): string[] => {
      if (attrs.property) return [`prop:${attrs.doc ?? ''}:${attrs.property}`]
      if (attrs.block) return [`block:${attrs.doc ?? ''}:${attrs.block}`]
      if (attrs.table) {
        return attrs.column
          ? [
              `table:${attrs.doc ?? ''}:${attrs.table}`,
              `table:${attrs.doc ?? ''}:${attrs.table}:${attrs.column}`,
            ]
          : [`table:${attrs.doc ?? ''}:${attrs.table}`]
      }
      if (attrs.doc) return [`doc:${attrs.doc}`]
      return ['*']
    }
    const actionWriteKeys = (nodeId: string): string[] => {
      const n = graph.nodes[nodeId]
      if (!n || n.parentLoopId) return []
      if (n.kind === 'set' || n.kind === 'append') {
        const target = effectiveActionTarget(graph, n, ctx.values)
        if (!target || 'item' in target) return ['*']
        return attrsTargetKeys(target)
      }
      if (n.kind === 'value_source' && isReferenceWriteGate(graph, n, ctx.values)) {
        const kind = referenceWriteActionKind(graph, n) ?? n.writeOp ?? 'set'
        const target = valueRefToRuleTarget(n.ref, kind, ctx.values)
        if (!target || 'item' in target) return ['*']
        return attrsTargetKeys(target)
      }
      if (n.kind === 'call') {
        const pid = n.pluginInstallationId.trim()
        return pid ? [`plugin:${pid}`] : ['*']
      }
      return []
    }
    const collectSlotReadKeys = (
      slot: SlotValue | undefined,
      out: Set<string>,
      dataSeen: Set<string>,
    ): void => {
      if (!slot) return
      if (slot.kind === 'expr') {
        out.add('*')
        return
      }
      if (slot.kind === 'ref') {
        if (slot.ref.kind === 'page_value') {
          for (const k of attrsTargetKeys(slot.ref.attrs)) out.add(k)
        } else if (slot.ref.kind === 'transform_output') {
          collectNodeReadKeys(slot.ref.nodeId, out, dataSeen)
        }
        return
      }
      if (slot.kind === 'template') {
        for (const seg of slot.segments) {
          if (seg.kind === 'ref') {
            collectSlotReadKeys({ kind: 'ref', ref: seg.ref }, out, dataSeen)
          }
        }
        return
      }
      if (slot.kind === 'record') {
        for (const val of Object.values(slot.fields)) {
          collectSlotReadKeys(val, out, dataSeen)
        }
        return
      }
      if (slot.kind === 'list') {
        for (const item of slot.items) {
          collectSlotReadKeys(item, out, dataSeen)
        }
        return
      }
      if (slot.kind === 'conditional') {
        for (const row of slot.condition.rows) {
          if (row.kind === 'compare') {
            collectSlotReadKeys(row.left, out, dataSeen)
            collectSlotReadKeys(row.right, out, dataSeen)
          } else {
            out.add('*')
          }
        }
        collectSlotReadKeys(slot.whenTrue, out, dataSeen)
        collectSlotReadKeys(slot.whenFalse, out, dataSeen)
      }
    }
    const collectNodeReadKeys = (
      nodeId: string,
      out: Set<string>,
      dataSeen: Set<string>,
    ): void => {
      if (dataSeen.has(nodeId)) return
      dataSeen.add(nodeId)
      const n = graph.nodes[nodeId]
      if (!n) return
      if (n.kind === 'value_source') {
        if (n.value) collectSlotReadKeys(n.value, out, dataSeen)
        else collectSlotReadKeys({ kind: 'ref', ref: n.ref }, out, dataSeen)
      } else if (n.kind === 'condition') {
        if (n.row.kind === 'compare') {
          collectSlotReadKeys(n.row.left, out, dataSeen)
          collectSlotReadKeys(n.row.right, out, dataSeen)
        } else {
          out.add('*')
        }
      } else if (n.kind === 'transform') {
        const cfg = n.config
        if (cfg.kind === 'expr') out.add('*')
        if (cfg.kind === 'filter_rows') {
          if (cfg.source) collectSlotReadKeys({ kind: 'ref', ref: cfg.source }, out, dataSeen)
          for (const row of cfg.predicate.rows) {
            if (row.kind === 'compare') {
              collectSlotReadKeys(row.left, out, dataSeen)
              collectSlotReadKeys(row.right, out, dataSeen)
            } else {
              out.add('*')
            }
          }
        } else if (cfg.kind === 'column_aggregate') {
          if (cfg.source) collectSlotReadKeys({ kind: 'ref', ref: cfg.source }, out, dataSeen)
        } else if (cfg.kind === 'list_item') {
          if (cfg.source) collectSlotReadKeys({ kind: 'ref', ref: cfg.source }, out, dataSeen)
          collectSlotReadKeys(cfg.index, out, dataSeen)
        } else if (cfg.kind === 'object_transform') {
          if (cfg.source) collectSlotReadKeys({ kind: 'ref', ref: cfg.source }, out, dataSeen)
          for (const f of cfg.fields) collectSlotReadKeys(f.value, out, dataSeen)
        } else if (cfg.kind === 'math') {
          collectSlotReadKeys(cfg.left, out, dataSeen)
          collectSlotReadKeys(cfg.right, out, dataSeen)
          collectSlotReadKeys(cfg.min, out, dataSeen)
          collectSlotReadKeys(cfg.max, out, dataSeen)
        } else if (cfg.kind === 'date_calc') {
          collectSlotReadKeys(cfg.base, out, dataSeen)
          collectSlotReadKeys(cfg.amount, out, dataSeen)
        } else if (cfg.kind === 'string_op') {
          collectSlotReadKeys(cfg.input, out, dataSeen)
        } else if (cfg.kind === 'conditional') {
          if (cfg.condition) {
            for (const row of cfg.condition.rows) {
              if (row.kind === 'compare') {
                collectSlotReadKeys(row.left, out, dataSeen)
                collectSlotReadKeys(row.right, out, dataSeen)
              } else {
                out.add('*')
              }
            }
          }
          collectSlotReadKeys(cfg.whenTrue, out, dataSeen)
          collectSlotReadKeys(cfg.whenFalse, out, dataSeen)
        } else if (cfg.kind === 'plugin_query') {
          const pid = cfg.pluginInstallationId.trim()
          out.add(pid ? `plugin:${pid}` : '*')
          for (const arg of cfg.args) collectSlotReadKeys(arg, out, dataSeen)
        }
      } else if (n.kind === 'map_list' || n.kind === 'filter_list') {
        collectSlotReadKeys(n.list, out, dataSeen)
      }
      for (const refId of collectDirectDataRefList(graph, n, ctx.values)) {
        collectNodeReadKeys(refId, out, dataSeen)
      }
    }
    const collectDownstreamCtrlAndData = (startId: string): Set<string> => {
      const seen = new Set<string>()
      const q = [startId]
      while (q.length > 0) {
        const cur = q.shift()
        if (cur === undefined) break
        for (const e of ctrlOut.get(cur) ?? []) {
          if (!seen.has(e.toNodeId)) {
            seen.add(e.toNodeId)
            q.push(e.toNodeId)
          }
        }
      }
      return seen
    }
    const slotMentionsNodeOrIdent = (
      slot: SlotValue | undefined,
      nodeIds: ReadonlySet<string>,
      aliasSet: ReadonlySet<string>,
      identRe: RegExp | null,
    ): boolean => {
      if (!slot) return false
      if (slot.kind === 'expr') {
        return Boolean(identRe?.test(slot.xml))
      }
      if (slot.kind === 'ref') {
        return (
          (slot.ref.kind === 'transform_output' &&
            nodeIds.has(slot.ref.nodeId)) ||
          (slot.ref.kind === 'call_result' &&
            aliasSet.has(slot.ref.alias.trim()))
        )
      }
      if (slot.kind === 'template') {
        return slot.segments.some(
          (seg) =>
            (seg.kind === 'ref' &&
              ((seg.ref.kind === 'transform_output' &&
                nodeIds.has(seg.ref.nodeId)) ||
                (seg.ref.kind === 'call_result' &&
                  aliasSet.has(seg.ref.alias.trim())))) ||
            (seg.kind === 'expr' && identRe !== null && identRe.test(seg.xml)),
        )
      }
      if (slot.kind === 'record') {
        return Object.values(slot.fields).some((v) =>
          slotMentionsNodeOrIdent(v, nodeIds, aliasSet, identRe),
        )
      }
      if (slot.kind === 'list') {
        return slot.items.some((v) =>
          slotMentionsNodeOrIdent(v, nodeIds, aliasSet, identRe),
        )
      }
      if (slot.kind === 'conditional') {
        return (
          slot.condition.rows.some((r) =>
            r.kind === 'compare'
              ? slotMentionsNodeOrIdent(r.left, nodeIds, aliasSet, identRe) ||
                slotMentionsNodeOrIdent(r.right, nodeIds, aliasSet, identRe)
              : Boolean(identRe?.test(r.xml)),
          ) ||
          slotMentionsNodeOrIdent(slot.whenTrue, nodeIds, aliasSet, identRe) ||
          slotMentionsNodeOrIdent(slot.whenFalse, nodeIds, aliasSet, identRe)
        )
      }
      return false
    }
    const downstreamUsesBindingsFrom = (
      gateId: string,
      candidateNodeIds: ReadonlySet<string>,
    ): boolean => {
      const bindingNodeIds = new Set<string>()
      const aliases: string[] = []
      for (const nid of candidateNodeIds) {
        const n = graph.nodes[nid]
        if (!n || n.parentLoopId) continue
        if (n.kind === 'call') {
          const alias = n.as.trim()
          if (alias) {
            bindingNodeIds.add(nid)
            aliases.push(alias)
          }
        } else if (isTopLevelPluginQuery(n) || isLoopContainerNode(n)) {
          bindingNodeIds.add(nid)
        }
      }
      if (bindingNodeIds.size === 0) return false
      const aliasSet = new Set(aliases)
      const identRe =
        aliases.length > 0
          ? new RegExp(
              `(?<![A-Za-z0-9_$.])(?:${aliases.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![A-Za-z0-9_])`,
            )
          : null
      const downstream = collectDownstreamCtrlAndData(gateId)
      const dataVisited = new Set<string>()
      const dataQueue = [...downstream]
      while (dataQueue.length > 0) {
        const cur = dataQueue.shift()
        if (cur === undefined || dataVisited.has(cur)) continue
        dataVisited.add(cur)
        if (bindingNodeIds.has(cur)) return true
        const cn = graph.nodes[cur]
        if (!cn) continue
        if (cn.kind === 'set' || cn.kind === 'append') {
          if (
            slotMentionsNodeOrIdent(cn.value, bindingNodeIds, aliasSet, identRe)
          ) {
            return true
          }
        } else if (cn.kind === 'call') {
          if (
            (cn.rawXml !== undefined && Boolean(identRe?.test(cn.rawXml))) ||
            cn.args.some((a) =>
              slotMentionsNodeOrIdent(a, bindingNodeIds, aliasSet, identRe),
            )
          ) {
            return true
          }
        } else if (cn.kind === 'notify') {
          if (
            slotMentionsNodeOrIdent(
              cn.title,
              bindingNodeIds,
              aliasSet,
              identRe,
            ) ||
            slotMentionsNodeOrIdent(
              cn.body,
              bindingNodeIds,
              aliasSet,
              identRe,
            ) ||
            slotMentionsNodeOrIdent(
              cn.recipient,
              bindingNodeIds,
              aliasSet,
              identRe,
            ) ||
            slotMentionsNodeOrIdent(
              cn.actionLabel,
              bindingNodeIds,
              aliasSet,
              identRe,
            ) ||
            slotMentionsNodeOrIdent(cn.link, bindingNodeIds, aliasSet, identRe)
          ) {
            return true
          }
        } else if (cn.kind === 'value_source') {
          if (
            slotMentionsNodeOrIdent(
              cn.value ?? { kind: 'ref', ref: cn.ref },
              bindingNodeIds,
              aliasSet,
              identRe,
            )
          ) {
            return true
          }
        } else if (cn.kind === 'condition') {
          if (
            cn.row.kind === 'compare'
              ? slotMentionsNodeOrIdent(
                  cn.row.left,
                  bindingNodeIds,
                  aliasSet,
                  identRe,
                ) ||
                slotMentionsNodeOrIdent(
                  cn.row.right,
                  bindingNodeIds,
                  aliasSet,
                  identRe,
                )
              : Boolean(identRe?.test(cn.row.xml))
          ) {
            return true
          }
        } else if (cn.kind === 'transform' && cn.config.kind === 'expr') {
          if (identRe?.test(cn.config.xml)) return true
        }
        for (const refId of collectDirectDataRefList(graph, cn, ctx.values)) {
          if (bindingNodeIds.has(refId)) return true
          if (!dataVisited.has(refId)) dataQueue.push(refId)
        }
      }
      return false
    }
    const writesMutateTree = (
      nodeIds: ReadonlySet<string>,
      tree: PathGuardTree,
    ): boolean => {
      const written = new Set<string>()
      for (const nid of nodeIds) {
        for (const k of actionWriteKeys(nid)) written.add(k)
      }
      if (written.size === 0) return false
      const read = new Set<string>()
      const dataSeen = new Set<string>()
      for (const condId of collectTreeRefNodeIds(tree)) {
        collectNodeReadKeys(condId, read, dataSeen)
      }
      if (written.has('*') && read.size > 0) return true
      if (read.has('*') && written.size > 0) return true
      for (const k of written) {
        if (read.has(k)) return true
      }
      return false
    }
    const isSideEffectingActionNode = (nodeId: string): boolean => {
      const n = graph.nodes[nodeId]
      if (!n || n.parentLoopId) return false
      return (
        n.kind === 'set' ||
        n.kind === 'append' ||
        n.kind === 'call' ||
        n.kind === 'notify' ||
        isReferenceWriteGate(graph, n, ctx.values)
      )
    }
    const isValidDomAnchorNode = (nodeId: string): boolean => {
      const n = graph.nodes[nodeId]
      if (!n || n.parentLoopId) return false
      if (n.kind === 'logic_gate') {
        const info = condInfoById.get(nodeId)
        if (!info) return false
        if (n.op === 'not' && !info.customCondition) {
          const inp = info.consumedInFrom[0]
          const inpNode = inp ? graph.nodes[inp.fromNodeId] : undefined
          if (inpNode?.kind !== 'logic_gate') return false
        }
        return true
      }
      return (
        n.kind === 'trigger' ||
        n.kind === 'condition' ||
        isCausalOperationNode(n) ||
        isTopLevelAction(graph, n, ctx.values)
      )
    }
    const makeEvalPort = (
      isAnchorNode: (nodeId: string) => boolean,
      anchorMatches: (nodeId: string, portId: string) => boolean,
      cache: Map<string, PathGuardTree>,
    ) => {
      const visiting = new Set<string>()
      const evalPort = (nodeId: string, portId: string): PathGuardTree => {
        const key = `${nodeId}:${portId}`
        const cached = cache.get(key)
        if (cached) return cached
        if (visiting.has(key)) return CONST_FALSE
        visiting.add(key)
        const node = graph.nodes[nodeId]
        let res: PathGuardTree
        if (!node || node.parentLoopId) {
          res = CONST_FALSE
        } else if (isAnchorNode(nodeId)) {
          res = anchorMatches(nodeId, portId) ? CONST_TRUE : CONST_FALSE
        } else if (node.kind === 'trigger') {
          res = CONST_FALSE
        } else if (node.kind === 'condition') {
          const hasTrig = nodeHasUpstreamTrigger(graph, nodeId)
          const inc = ctrlIn.get(nodeId) ?? []
          const trigInc = hasTrig
            ? inc.filter((e) => nodeHasUpstreamTrigger(graph, e.fromNodeId))
            : []
          const reach = !hasTrig
            ? CONST_TRUE
            : trigInc.length === 0
              ? CONST_FALSE
              : simplifyOrTrees(
                  trigInc.map((e) => evalPort(e.fromNodeId, e.fromPortId)),
                )
          const pure = directPureGuardEntries(graph, nodeId).map((g) =>
            evalPort(g.nodeId, g.negated ? 'else' : 'out'),
          )
          res = simplifyAndTrees([
            reach,
            ...pure,
            mkRef(nodeId, portId === 'else'),
          ])
        } else if (node.kind === 'logic_gate') {
          const inc = ctrlIn.get(nodeId) ?? []
          if (inc.length === 0) {
            if (!nodeHasUpstreamTrigger(graph, nodeId)) {
              const pureInputs = logicGateInputEntries(graph, nodeId)
              if (pureInputs.length > 0) {
                const inTrees = pureInputs.map((g) =>
                  evalPort(g.nodeId, g.negated ? 'else' : 'out'),
                )
                if (node.op === 'and') res = simplifyAndTrees(inTrees)
                else if (node.op === 'or') res = simplifyOrTrees(inTrees)
                else res = simplifyNotTree(inTrees[0])
              } else {
                res = CONST_FALSE
              }
            } else {
              res = CONST_FALSE
            }
          } else {
            const inTrees = inc.map((e) =>
              evalPort(e.fromNodeId, e.fromPortId),
            )
            if (node.op === 'and') res = simplifyAndTrees(inTrees)
            else if (node.op === 'or') res = simplifyOrTrees(inTrees)
            else res = simplifyNotTree(inTrees[0])
          }
        } else {
          const hasTrig = nodeHasUpstreamTrigger(graph, nodeId)
          const inc = ctrlIn.get(nodeId) ?? []
          const trigInc = hasTrig
            ? inc.filter((e) => nodeHasUpstreamTrigger(graph, e.fromNodeId))
            : []
          const reach = !hasTrig
            ? CONST_TRUE
            : trigInc.length === 0
              ? CONST_FALSE
              : simplifyOrTrees(
                  trigInc.map((e) => evalPort(e.fromNodeId, e.fromPortId)),
                )
          const pure = directPureGuardEntries(graph, nodeId).map((g) =>
            evalPort(g.nodeId, g.negated ? 'else' : 'out'),
          )
          res = simplifyAndTrees([reach, ...pure])
        }
        visiting.delete(key)
        cache.set(key, res)
        return res
      }
      return evalPort
    }
    const portCacheByTrigger = new Map<string, Map<string, PathGuardTree>>()
    const getEvalForTrigger = (triggerId: string) => {
      let cache = portCacheByTrigger.get(triggerId)
      if (!cache) {
        cache = new Map<string, PathGuardTree>()
        portCacheByTrigger.set(triggerId, cache)
      }
      return makeEvalPort(
        (nid) => graph.nodes[nid]?.kind === 'trigger',
        (nid) => nid === triggerId,
        cache,
      )
    }
    const computeSubgraphAndDomAnchor = (
      gateId: string,
      gateOp: 'and' | 'or' | 'not',
      reachingTriggerIds: readonly string[],
    ): {
      subNodes: Set<string>
      domAnchor: BarrierAnchor | null
    } => {
      const trigSet = new Set(reachingTriggerIds)
      const fwd = new Set<string>(reachingTriggerIds)
      const fq = [...reachingTriggerIds]
      while (fq.length > 0) {
        const cur = fq.shift()
        if (cur === undefined) break
        for (const e of ctrlOut.get(cur) ?? []) {
          if (!fwd.has(e.toNodeId)) {
            fwd.add(e.toNodeId)
            fq.push(e.toNodeId)
          }
        }
      }
      const bwd = new Set<string>([gateId])
      const bq = [gateId]
      while (bq.length > 0) {
        const cur = bq.shift()
        if (cur === undefined) break
        for (const e of ctrlIn.get(cur) ?? []) {
          if (fwd.has(e.fromNodeId) && !bwd.has(e.fromNodeId)) {
            bwd.add(e.fromNodeId)
            bq.push(e.fromNodeId)
          }
        }
      }
      const subNodes = bwd
      const SUPER = '__super_root__'
      const allWithSuper = new Set<string>([SUPER, ...subNodes])
      const dom = new Map<string, Set<string>>()
      dom.set(SUPER, new Set([SUPER]))
      for (const n of subNodes) dom.set(n, new Set(allWithSuper))
      let changed = true
      while (changed) {
        changed = false
        for (const n of subNodes) {
          const preds: string[] = []
          if (trigSet.has(n)) preds.push(SUPER)
          const nNode = graph.nodes[n]
          for (const e of ctrlIn.get(n) ?? []) {
            if (subNodes.has(e.fromNodeId)) {
              preds.push(e.fromNodeId)
            } else if (
              nNode?.kind === 'logic_gate' &&
              nNode.op === 'or' &&
              !nodeHasUpstreamTrigger(graph, e.fromNodeId)
            ) {
              for (const tid of reachingTriggerIds) preds.push(tid)
            }
          }
          if (preds.length === 0) continue
          const firstPredDom = dom.get(preds[0])
          if (!firstPredDom) continue
          const next = new Set<string>([n])
          for (const cand of firstPredDom) {
            let inAll = true
            for (let i = 1; i < preds.length; i += 1) {
              if (!dom.get(preds[i])?.has(cand)) {
                inAll = false
                break
              }
            }
            if (inAll) next.add(cand)
          }
          const prev = dom.get(n)
          if (!prev || prev.size !== next.size) {
            dom.set(n, next)
            changed = true
          }
        }
      }
      let domTarget = gateId
      if (gateOp === 'not') {
        const visitedNot = new Set<string>([gateId])
        while (true) {
          const curNode = graph.nodes[domTarget]
          if (curNode?.kind !== 'logic_gate' || curNode.op !== 'not') break
          const inc = ctrlIn.get(domTarget) ?? []
          if (inc.length !== 1 || visitedNot.has(inc[0].fromNodeId)) break
          domTarget = inc[0].fromNodeId
          visitedNot.add(domTarget)
        }
      }
      const targetDom = dom.get(domTarget) ?? new Set<string>()
      const candidates = [...targetDom]
        .filter(
          (id) =>
            id !== SUPER &&
            id !== gateId &&
            id !== domTarget &&
            isValidDomAnchorNode(id),
        )
        .sort((a, b) => (dom.get(b)?.size ?? 0) - (dom.get(a)?.size ?? 0))
      for (const cand of candidates) {
        const ports = new Set<string>()
        for (const e of ctrlOut.get(cand) ?? []) {
          if (subNodes.has(e.toNodeId)) ports.add(e.fromPortId)
        }
        if (ports.size === 1) {
          const portId = [...ports][0]
          return {
            subNodes,
            domAnchor: { nodeId: cand, portId, key: `${cand}:${portId}` },
          }
        }
      }
      return { subNodes, domAnchor: null }
    }
    const collectNodesBetween = (
      anchorNodes: ReadonlySet<string>,
      endNodes: readonly string[],
      subNodes: ReadonlySet<string>,
    ): Set<string> => {
      const between = new Set<string>()
      const q = [...endNodes]
      while (q.length > 0) {
        const cur = q.shift()
        if (cur === undefined) break
        if (anchorNodes.has(cur) || between.has(cur)) continue
        between.add(cur)
        for (const e of ctrlIn.get(cur) ?? []) {
          if (
            subNodes.has(e.fromNodeId) &&
            !anchorNodes.has(e.fromNodeId) &&
            !between.has(e.fromNodeId)
          ) {
            q.push(e.fromNodeId)
          }
        }
      }
      return between
    }

    const hasSideExitToDownstream = (
      gateId: string,
      between: ReadonlySet<string>,
      subNodes: ReadonlySet<string>,
    ): boolean => {
      const downstream = collectDownstreamCtrlAndData(gateId)
      if (downstream.size === 0) return false
      const checked = new Set<string>()
      const reachesDownstream = (startId: string): boolean => {
        if (downstream.has(startId)) return true
        if (checked.has(startId)) return false
        checked.add(startId)
        const q = [startId]
        while (q.length > 0) {
          const cur = q.shift()
          if (cur === undefined) break
          for (const e of ctrlOut.get(cur) ?? []) {
            if (downstream.has(e.toNodeId)) return true
            if (!checked.has(e.toNodeId)) {
              checked.add(e.toNodeId)
              q.push(e.toNodeId)
            }
          }
        }
        return false
      }
      for (const bn of between) {
        for (const e of ctrlOut.get(bn) ?? []) {
          if (!subNodes.has(e.toNodeId) && reachesDownstream(e.toNodeId)) {
            return true
          }
        }
      }
      return false
    }
    const hasDuplicatedUnboundPq = (
      anchorNodes: ReadonlySet<string>,
      between: ReadonlySet<string>,
      tree: PathGuardTree,
    ): boolean => {
      if (![...between].some(isSideEffectingActionNode)) return false
      const anchorAncestors = new Set<string>(anchorNodes)
      const q = [...anchorNodes]
      while (q.length > 0) {
        const cur = q.shift()
        if (cur === undefined) break
        for (const e of ctrlIn.get(cur) ?? []) {
          if (!anchorAncestors.has(e.fromNodeId)) {
            anchorAncestors.add(e.fromNodeId)
            q.push(e.fromNodeId)
          }
        }
      }
      for (const condId of collectTreeRefNodeIds(tree)) {
        for (const pqId of collectUnconditionallyConsumedPqs(
          graph,
          condId,
          ctx.values,
        )) {
          if (!anchorAncestors.has(pqId)) return true
        }
        for (const pqId of collectConsumedPluginQueryGuards(graph, condId)
          .pqIds) {
          if (!anchorAncestors.has(pqId)) return true
        }
      }
      return false
    }

    for (const gateId of remainingGateIds) {
      const gate = graph.nodes[gateId]
      if (gate?.kind !== 'logic_gate' || condInfoById.has(gateId)) {
        continue
      }
      const incoming = ctrlIn.get(gateId) ?? []
      if (incoming.length === 0) continue
      if (gate.op === 'not' && incoming.length !== 1) continue
      const reachingTriggers = triggers.filter((t) =>
        canReachFromAnchor(
          { nodeId: t.id, portId: 'out', key: `${t.id}:out` },
          gateId,
        ),
      )
      if (reachingTriggers.length === 0) continue

      const { subNodes, domAnchor } = computeSubgraphAndDomAnchor(
        gateId,
        gate.op,
        reachingTriggers.map((t) => t.id),
      )

      if (domAnchor !== null) {
        const anchorEval = makeEvalPort(
          (nid) => nid === domAnchor.nodeId,
          (nid, pid) => nid === domAnchor.nodeId && pid === domAnchor.portId,
          new Map<string, PathGuardTree>(),
        )
        if (gate.op === 'or') {
          const keys = new Set(
            incoming.map((e) => treeKey(anchorEval(e.fromNodeId, e.fromPortId))),
          )
          if (keys.size <= 1) continue
        }
        const tree = anchorEval(gateId, 'out')
        if (tree.size > MAX_PATH_GUARD_SIZE) continue
        const between = collectNodesBetween(
          new Set([domAnchor.nodeId]),
          incoming.map((e) => e.fromNodeId),
          subNodes,
        )
        const hasEscape = downstreamUsesBindingsFrom(gateId, between)
        const hasMutation = writesMutateTree(between, tree)
        const hasSideExit = hasSideExitToDownstream(gateId, between, subNodes)
        const hasDupPq = hasDuplicatedUnboundPq(
          new Set([domAnchor.nodeId]),
          between,
          tree,
        )
        if (!hasEscape && !hasMutation && !hasSideExit && !hasDupPq) {
          if (tree.kind === 'const' && !tree.value) {
            condInfoById.set(gateId, {
              anchors: [domAnchor],
              anchorSig: domAnchor.key,
              subtreeIds: [gateId],
              consumedInFrom: incoming,
              prereqGuards: [],
              customCondition: CONST_FALSE,
            })
          } else {
            condInfoById.set(gateId, {
              anchors: [domAnchor],
              anchorSig: domAnchor.key,
              subtreeIds: [...new Set([gateId, ...collectTreeRefNodeIds(tree)])],
              consumedInFrom: incoming,
              prereqGuards: [],
              customCondition: tree,
            })
          }
          continue
        }
        if (gate.op === 'and' && !hasSideExit) {
          const anchorSet = new Set([domAnchor.nodeId])
          const branchInfo = incoming.map((e) => {
            const bNodes = collectNodesBetween(
              anchorSet,
              [e.fromNodeId],
              subNodes,
            )
            const hasAction = [...bNodes].some(isSideEffectingActionNode)
            const hasEsc = downstreamUsesBindingsFrom(gateId, bNodes)
            const bTree = anchorEval(e.fromNodeId, e.fromPortId)
            return { edge: e, bNodes, hasAction, hasEsc, bTree }
          })
          const actionBranches = branchInfo.filter(
            (b) => b.hasAction || b.hasEsc,
          )
          if (actionBranches.length === 1) {
            const actBranch = actionBranches[0]
            const otherBranches = branchInfo.filter((b) => b !== actBranch)
            const otherTree = simplifyAndTrees(
              otherBranches.map((b) => b.bTree),
            )
            if (
              otherTree.size <= MAX_PATH_GUARD_SIZE &&
              !writesMutateTree(actBranch.bNodes, otherTree) &&
              isValidDomAnchorNode(actBranch.edge.fromNodeId)
            ) {
              const actAnchor: BarrierAnchor = {
                nodeId: actBranch.edge.fromNodeId,
                portId: actBranch.edge.fromPortId,
                key: `${actBranch.edge.fromNodeId}:${actBranch.edge.fromPortId}`,
              }
              condInfoById.set(gateId, {
                anchors: [actAnchor],
                anchorSig: actAnchor.key,
                subtreeIds: [
                  ...new Set([gateId, ...collectTreeRefNodeIds(otherTree)]),
                ],
                consumedInFrom: incoming,
                prereqGuards: [],
                customCondition: otherTree,
              })
            }
          }
        }
        continue
      }

      if (gate.op === 'or') {
        const hasDistinctInputs = reachingTriggers.some((t) => {
          const ev = getEvalForTrigger(t.id)
          const keys = new Set(
            incoming.map((e) => treeKey(ev(e.fromNodeId, e.fromPortId))),
          )
          return keys.size > 1
        })
        if (!hasDistinctInputs) continue
      }

      const perTrigger = reachingTriggers.map((t) => {
        const ev = getEvalForTrigger(t.id)
        return { t, tree: ev(gateId, 'out') }
      })
      if (perTrigger.some((x) => x.tree.size > MAX_PATH_GUARD_SIZE)) continue
      const nonFalse = perTrigger.filter(
        (x) => !(x.tree.kind === 'const' && !x.tree.value),
      )
      if (nonFalse.length === 0) {
        const anchors: BarrierAnchor[] = reachingTriggers.map((t) => ({
          nodeId: t.id,
          portId: 'out',
          key: `${t.id}:out`,
        }))
        condInfoById.set(gateId, {
          anchors,
          anchorSig: anchors.map((a) => a.key).join('|'),
          subtreeIds: [gateId],
          consumedInFrom: incoming,
          prereqGuards: [],
          customCondition: CONST_FALSE,
        })
        continue
      }
      const distinctTreeKeys = new Set(nonFalse.map((x) => treeKey(x.tree)))
      if (distinctTreeKeys.size !== 1) continue
      const tree = nonFalse[0].tree
      const triggerAnchorSet = new Set(nonFalse.map((x) => x.t.id))
      const between = collectNodesBetween(
        triggerAnchorSet,
        incoming.map((e) => e.fromNodeId),
        subNodes,
      )
      if (
        downstreamUsesBindingsFrom(gateId, between) ||
        writesMutateTree(between, tree) ||
        hasSideExitToDownstream(gateId, between, subNodes) ||
        hasDuplicatedUnboundPq(triggerAnchorSet, between, tree)
      ) {
        continue
      }
      const anchors: BarrierAnchor[] = nonFalse.map((x) => ({
        nodeId: x.t.id,
        portId: 'out',
        key: `${x.t.id}:out`,
      }))
      condInfoById.set(gateId, {
        anchors,
        anchorSig: anchors.map((a) => a.key).join('|'),
        subtreeIds: [...new Set([gateId, ...collectTreeRefNodeIds(tree)])],
        consumedInFrom: incoming,
        prereqGuards: [],
        customCondition: tree,
      })
    }
  }

  const activeBarriers = new Map<string, BarrierInfo>()
  const customConditionGateIds = new Set<string>()
  const consumedEdgeKeys = new Set<string>()
  for (const gate of topLogicGates) {
    if (gate.kind !== 'logic_gate') continue
    const info = condInfoById.get(gate.id)
    if (!info) continue
    if (gate.op === 'not') {
      const inp = info.consumedInFrom[0]
      const inpNode = inp ? graph.nodes[inp.fromNodeId] : undefined
      if (inpNode?.kind !== 'logic_gate' && !info.customCondition) continue
    }
    activeBarriers.set(gate.id, info)
    if (info.customCondition !== undefined) {
      customConditionGateIds.add(gate.id)
    }
    for (const e of info.consumedInFrom) {
      consumedEdgeKeys.add(`${e.fromNodeId}:${e.fromPortId}->${gate.id}`)
    }
  }
  const effectiveCtrlOut = new Map<
    string,
    Array<{ toNodeId: string; fromPortId: string }>
  >()
  for (const [fromId, list] of ctrlOut.entries()) {
    const filtered = list.filter(
      (e) => !consumedEdgeKeys.has(`${fromId}:${e.fromPortId}->${e.toNodeId}`),
    )
    if (filtered.length > 0) effectiveCtrlOut.set(fromId, filtered)
  }
  for (const [gateId, info] of activeBarriers.entries()) {
    if ((effectiveCtrlOut.get(gateId)?.length ?? 0) === 0) continue
    for (const anchor of info.anchors) {
      const list = effectiveCtrlOut.get(anchor.nodeId) ?? []
      if (
        !list.some(
          (e) => e.toNodeId === gateId && e.fromPortId === anchor.portId,
        )
      ) {
        list.push({ toNodeId: gateId, fromPortId: anchor.portId })
        effectiveCtrlOut.set(anchor.nodeId, list)
      }
    }
  }
  const isUnconditionalStep = (node: FlowNode | undefined): boolean =>
    Boolean(
      node &&
        !node.parentLoopId &&
        (isCausalOperationNode(node) ||
          isTopLevelAction(graph, node, ctx.values)) &&
        directPureGuardEntries(graph, node.id).length === 0,
    )
  const origCtrlOut = new Map<
    string,
    Array<{ toNodeId: string; fromPortId: string }>
  >()
  for (const [fromId, list] of effectiveCtrlOut.entries()) {
    origCtrlOut.set(fromId, [...list])
  }
  const isUnconditionalFlowTarget = (node: FlowNode | undefined): boolean =>
    isUnconditionalStep(node) ||
    Boolean(
      node &&
        !node.parentLoopId &&
        node.kind === 'logic_gate' &&
        node.op === 'or' &&
        !activeBarriers.has(node.id),
    )
  const unconditionalReachSnap = (
    startId: string,
    startPortId?: string,
  ): Set<string> => {
    const visited = new Set<string>()
    const queue: string[] = []
    for (const e of origCtrlOut.get(startId) ?? []) {
      if (startPortId !== undefined) {
        if (e.fromPortId !== startPortId) continue
      } else if (e.fromPortId === 'else') {
        continue
      }
      if (visited.has(e.toNodeId)) continue
      const target = graph.nodes[e.toNodeId]
      if (!isUnconditionalFlowTarget(target)) continue
      visited.add(e.toNodeId)
      queue.push(e.toNodeId)
    }
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const e of origCtrlOut.get(cur) ?? []) {
        if (e.fromPortId === 'else') continue
        if (visited.has(e.toNodeId)) continue
        const target = graph.nodes[e.toNodeId]
        if (!isUnconditionalFlowTarget(target)) continue
        visited.add(e.toNodeId)
        queue.push(e.toNodeId)
      }
    }
    return visited
  }
  const effectiveCtrlIn = new Map<
    string,
    Array<{ fromNodeId: string; fromPortId: string }>
  >()
  for (const [fromId, list] of origCtrlOut.entries()) {
    for (const e of list) {
      const inList = effectiveCtrlIn.get(e.toNodeId) ?? []
      inList.push({ fromNodeId: fromId, fromPortId: e.fromPortId })
      effectiveCtrlIn.set(e.toNodeId, inList)
    }
  }
  const pruneEdgeKeys = new Set<string>()
  for (const [toId, inList] of effectiveCtrlIn.entries()) {
    if (inList.length < 2) continue
    const consumedPqs = collectUnconditionallyConsumedPqs(
      graph,
      toId,
      ctx.values,
    )
    for (const u of inList) {
      let dominated = false
      if (
        u.fromPortId !== 'else' &&
        isUnconditionalStep(graph.nodes[u.fromNodeId])
      ) {
        const reach = unconditionalReachSnap(u.fromNodeId, u.fromPortId)
        dominated = inList.some(
          (v) =>
            v.fromNodeId !== u.fromNodeId &&
            v.fromPortId !== 'else' &&
            isUnconditionalStep(graph.nodes[v.fromNodeId]) &&
            reach.has(v.fromNodeId) &&
            !unconditionalReachSnap(v.fromNodeId).has(u.fromNodeId),
        )
      }
      if (!dominated && consumedPqs.length > 0) {
        dominated = consumedPqs.some((pqId) => {
          if (u.fromNodeId === pqId) return false
          const pqUncond = unconditionalReachSnap(pqId)
          if (pqUncond.has(u.fromNodeId)) return false
          const hasUncondV = inList.some(
            (v) =>
              v.fromNodeId !== u.fromNodeId &&
              v.fromPortId !== 'else' &&
              isUnconditionalStep(graph.nodes[v.fromNodeId]) &&
              (v.fromNodeId === pqId || pqUncond.has(v.fromNodeId)),
          )
          if (!hasUncondV) return false
          if (unconditionalReachSnap(u.fromNodeId, u.fromPortId).has(pqId)) {
            return true
          }
          const pqGuards = collectPluginQueryGateGuards(
            graph,
            pqId,
            customConditionGateIds,
          )
          if (pqGuards.length === 0) return false
          const pqGuardKeys = new Set<string>()
          for (const g of pqGuards) pqGuardKeys.add(guardRefKey(g))
          for (const g of expandGuardRootsToEntries(graph, pqGuards)) {
            pqGuardKeys.add(guardRefKey(g))
          }
          const isAllowedStep = (nid: string, pid: string): boolean => {
            const n = graph.nodes[nid]
            if (!n || n.parentLoopId) return false
            if (isUnconditionalStep(n)) return pid !== 'else'
            if (n.kind === 'condition') {
              return pqGuardKeys.has(
                guardRefKey({ nodeId: nid, negated: pid === 'else' }),
              )
            }
            if (n.kind === 'logic_gate') {
              if (pqGuardKeys.has(guardRefKey({ nodeId: nid, negated: false }))) {
                return true
              }
              if (n.op === 'and') {
                const ins = logicGateInputEntries(graph, nid)
                return (
                  ins.length > 0 &&
                  ins.every((g) => pqGuardKeys.has(guardRefKey(g)))
                )
              }
            }
            return false
          }
          const visited = new Set<string>()
          const q: string[] = []
          for (const e of origCtrlOut.get(u.fromNodeId) ?? []) {
            if (e.fromPortId !== u.fromPortId) continue
            if (e.toNodeId === pqId) return true
            if (!visited.has(e.toNodeId)) {
              visited.add(e.toNodeId)
              q.push(e.toNodeId)
            }
          }
          while (q.length > 0) {
            const cur = q.shift()
            if (cur === undefined) break
            for (const e of origCtrlOut.get(cur) ?? []) {
              if (!isAllowedStep(cur, e.fromPortId)) continue
              if (e.toNodeId === pqId) return true
              if (!visited.has(e.toNodeId)) {
                visited.add(e.toNodeId)
                q.push(e.toNodeId)
              }
            }
          }
          return false
        })
      }
      if (dominated) {
        pruneEdgeKeys.add(`${u.fromNodeId}:${u.fromPortId}->${toId}`)
      }
    }
  }
  if (pruneEdgeKeys.size > 0) {
    for (const [fromId, outList] of [...effectiveCtrlOut.entries()]) {
      const filtered = outList.filter(
        (e) => !pruneEdgeKeys.has(`${fromId}:${e.fromPortId}->${e.toNodeId}`),
      )
      if (filtered.length > 0) effectiveCtrlOut.set(fromId, filtered)
      else effectiveCtrlOut.delete(fromId)
    }
  }
  const isSingleInputNotFrom = (gateId: string, condId: string): boolean => {
    const gate = graph.nodes[gateId]
    if (gate?.kind !== 'logic_gate' || gate.op !== 'not') return false
    const incoming = ctrlIn.get(gateId) ?? []
    return incoming.length === 1 && incoming[0].fromNodeId === condId
  }

  const resolveConditionOutgoing = (
    condId: string,
  ): {
    matchTargets: string[]
    elseTargets: string[]
    bypassedNotIds: string[]
  } => {
    const matchTargets: string[] = []
    const elseTargets: string[] = []
    const bypassedNotIds: string[] = []
    const pushUnique = (list: string[], id: string): void => {
      if (!list.includes(id)) list.push(id)
    }
    for (const edge of effectiveCtrlOut.get(condId) ?? []) {
      const isElse = edge.fromPortId === 'else'
      if (isSingleInputNotFrom(edge.toNodeId, condId)) {
        const afterNotList = effectiveCtrlOut.get(edge.toNodeId) ?? []
        if (afterNotList.length > 0) {
          bypassedNotIds.push(edge.toNodeId)
          for (const afterNot of afterNotList) {
            pushUnique(isElse ? matchTargets : elseTargets, afterNot.toNodeId)
          }
        }
      } else {
        pushUnique(isElse ? elseTargets : matchTargets, edge.toNodeId)
      }
    }
    return { matchTargets, elseTargets, bypassedNotIds }
  }

  const flowChildrenOf = (
    nodeId: string,
  ): Array<{ toNodeId: string; branch: string }> => {
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId) return []
    if (node.kind === 'condition') {
      const { matchTargets, elseTargets } = resolveConditionOutgoing(nodeId)
      return [
        ...matchTargets.map((toNodeId) => ({ toNodeId, branch: 'out' })),
        ...elseTargets.map((toNodeId) => ({ toNodeId, branch: 'else' })),
      ]
    }
    if (
      node.kind === 'logic_gate' ||
      isCausalOperationNode(node) ||
      isTopLevelAction(graph, node, ctx.values)
    ) {
      return (effectiveCtrlOut.get(nodeId) ?? []).map((e) => ({
        toNodeId: e.toNodeId,
        branch: e.fromPortId,
      }))
    }
    return []
  }

  const hasActionCache = new Map<string, boolean>()
  const hasReachableAction = (
    nodeId: string,
    visiting: Set<string> = new Set(),
  ): boolean => {
    const cached = hasActionCache.get(nodeId)
    if (cached !== undefined) return cached
    if (visiting.has(nodeId)) return false
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId) return false
    if (isTopLevelAction(graph, node, ctx.values)) {
      hasActionCache.set(nodeId, true)
      return true
    }
    const next = new Set(visiting)
    next.add(nodeId)
    const found = flowChildrenOf(nodeId).some((c) =>
      hasReachableAction(c.toNodeId, next),
    )
    hasActionCache.set(nodeId, found)
    return found
  }
  const entryGroups: EntryGroup[] = []
  const groupByTargetSig = new Map<string, EntryGroup>()
  for (const trigger of triggers) {
    const rawDirect = [
      ...new Set(
        (effectiveCtrlOut.get(trigger.id) ?? []).map((e) => e.toNodeId),
      ),
    ].sort(compareNodeIds)
    if (rawDirect.length === 0) continue
    const prunedDirect = rawDirect.filter((id) => hasReachableAction(id))
    const direct = prunedDirect.length > 0 ? prunedDirect : rawDirect
    const sig = direct.join(',')
    const existing = groupByTargetSig.get(sig)
    if (existing) {
      existing.triggerIds.push(trigger.id)
    } else {
      const group: EntryGroup = {
        triggerIds: [trigger.id],
        rootTargets: direct,
      }
      groupByTargetSig.set(sig, group)
      entryGroups.push(group)
    }
  }
  const reachable = new Set<string>()
  const discoveryOrder: string[] = []
  const entryEdgeCount = new Map<string, number>()
  const countedEdges = new Set<string>()

  const incEdge = (edgeKey: string, toId: string): void => {
    if (countedEdges.has(edgeKey)) return
    countedEdges.add(edgeKey)
    entryEdgeCount.set(toId, (entryEdgeCount.get(toId) ?? 0) + 1)
  }

  const visitReachable = (nodeId: string): void => {
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId || node.kind === 'trigger') return
    if (reachable.has(nodeId)) return
    reachable.add(nodeId)
    discoveryOrder.push(nodeId)
    for (const child of flowChildrenOf(nodeId)) {
      incEdge(`${nodeId}:${child.branch}->${child.toNodeId}`, child.toNodeId)
      visitReachable(child.toNodeId)
    }
  }

  entryGroups.forEach((group, gIdx) => {
    for (const rootId of group.rootTargets) {
      incEdge(`group:${gIdx}->${rootId}`, rootId)
      visitReachable(rootId)
    }
  })
  const incomingScopeSources = new Map<
    string,
    Array<
      | { kind: 'fixed'; scope: string }
      | { kind: 'from_node'; nodeId: string; branch: string }
    >
  >()
  const pushScopeSource = (
    toId: string,
    src:
      | { kind: 'fixed'; scope: string }
      | { kind: 'from_node'; nodeId: string; branch: string },
  ): void => {
    const list = incomingScopeSources.get(toId) ?? []
    list.push(src)
    incomingScopeSources.set(toId, list)
  }
  entryGroups.forEach((group, gIdx) => {
    for (const rootId of group.rootTargets) {
      pushScopeSource(rootId, { kind: 'fixed', scope: `group:${gIdx}` })
    }
  })
  for (const nodeId of discoveryOrder) {
    for (const child of flowChildrenOf(nodeId)) {
      pushScopeSource(child.toNodeId, {
        kind: 'from_node',
        nodeId,
        branch: child.branch,
      })
    }
  }
  const nodeScope = new Map<string, string | null>()
  const childScopeOf = (fromId: string, branch: string): string | null => {
    const node = graph.nodes[fromId]
    if (!node) return null
    if (node.kind === 'condition') return `cond:${fromId}:${branch}`
    if (node.kind === 'logic_gate') {
      if (node.op === 'or' && !activeBarriers.has(fromId)) {
        return nodeScope.get(fromId) ?? null
      }
      return `gate:${fromId}`
    }
    if (directPureGuardEntries(graph, fromId).length > 0) {
      return `pure:${fromId}`
    }
    return nodeScope.get(fromId) ?? null
  }
  for (let pass = 0; pass <= discoveryOrder.length + 1; pass += 1) {
    let changed = false
    for (const id of discoveryOrder) {
      const sources = incomingScopeSources.get(id)
      let nextScope: string | null = null
      if (sources && sources.length > 0) {
        let uniform: string | null = null
        let mismatch = false
        for (const src of sources) {
          const s =
            src.kind === 'fixed'
              ? src.scope
              : childScopeOf(src.nodeId, src.branch)
          if (s === null) {
            mismatch = true
            break
          }
          if (uniform === null) uniform = s
          else if (uniform !== s) {
            mismatch = true
            break
          }
        }
        nextScope = mismatch ? null : uniform
      }
      if (nodeScope.get(id) !== nextScope) {
        nodeScope.set(id, nextScope)
        changed = true
      }
    }
    if (!changed) break
  }
  const inScopeMergeNodes = new Set<string>()
  for (const id of discoveryOrder) {
    if (
      (entryEdgeCount.get(id) ?? 0) > 1 &&
      nodeScope.get(id) !== null &&
      hasReachableAction(id)
    ) {
      inScopeMergeNodes.add(id)
    }
  }
  const candidateEntries = discoveryOrder.filter(
    (id) =>
      (entryEdgeCount.get(id) ?? 0) > 1 &&
      hasReachableAction(id) &&
      !inScopeMergeNodes.has(id),
  )
  const calleeFirstEntries: string[] = []
  const candidateSet = new Set(candidateEntries)
  const topoSeen = new Set<string>()
  const visitTopo = (nodeId: string): void => {
    if (topoSeen.has(nodeId)) return
    topoSeen.add(nodeId)
    for (const child of flowChildrenOf(nodeId)) {
      visitTopo(child.toNodeId)
    }
    if (candidateSet.has(nodeId)) {
      calleeFirstEntries.push(nodeId)
    }
  }
  for (const id of candidateEntries) visitTopo(id)

  const extractedFnByNodeId = new Map<string, string>()
  const emptyExtractedIds = new Set<string>()
  const extractedEntries = [...calleeFirstEntries]
  extractedEntries.forEach((entryId, idx) => {
    extractedFnByNodeId.set(entryId, `branch_${idx + 1}`)
  })
  const compilePathGuardToConditionExpr = (
    tree: PathGuardTree,
    ownerNodeId: string,
    condCtx: CompileCtx,
    budget: ConditionBudget,
    depth = 0,
  ): ConditionExpr | null => {
    if (budget.failed || budget.exceeded) return null
    if (tree.kind === 'const') return null
    if (tree.kind === 'ref') {
      return compileBoolNodeToConditionExpr(
        tree.nodeId,
        condCtx,
        new Set(),
        tree.negated,
        depth,
        budget,
      )
    }
    if (tree.kind === 'not') {
      const inner = compilePathGuardToConditionExpr(
        tree.item,
        ownerNodeId,
        condCtx,
        budget,
        depth + 1,
      )
      if (!inner || isEmptyCondition(inner) || budget.exceeded || budget.failed) {
        return null
      }
      const res: ConditionExpr = {
        op: 'not',
        node_id: ownerNodeId,
        label: 'NOT',
        item: inner,
      }
      return depth >= MAX_CONDITION_EXPR_DEPTH - 1
        ? flattenConditionExprToXml(res) || null
        : res
    }
    const compiledItems: ConditionExpr[] = []
    for (const child of tree.items) {
      const compiled = compilePathGuardToConditionExpr(
        child,
        ownerNodeId,
        condCtx,
        budget,
        depth + 1,
      )
      if (budget.exceeded || budget.failed) return null
      if (compiled !== null && !isEmptyCondition(compiled)) {
        compiledItems.push(compiled)
      }
    }
    if (compiledItems.length === 0) return null
    if (compiledItems.length === 1) return compiledItems[0]
    const label = tree.kind === 'and' ? 'AND' : 'OR'
    const buildGroup = (
      items: ConditionExpr[],
      curDepth: number,
    ): ConditionExpr => {
      if (items.length === 1) return items[0]
      if (items.length <= MAX_CONDITION_EXPR_ITEMS) {
        const res: ConditionExpr = {
          op: tree.kind,
          node_id: ownerNodeId,
          label,
          items,
        }
        return curDepth >= MAX_CONDITION_EXPR_DEPTH - 1
          ? flattenConditionExprToXml(res)
          : res
      }
      const chunks: ConditionExpr[] = []
      for (let i = 0; i < items.length; i += MAX_CONDITION_EXPR_ITEMS) {
        chunks.push(
          buildGroup(
            items.slice(i, i + MAX_CONDITION_EXPR_ITEMS),
            curDepth + 1,
          ),
        )
      }
      return buildGroup(chunks, curDepth)
    }
    const grouped = buildGroup(compiledItems, depth)
    return grouped === '' ? null : grouped
  }

  const wrapPureGuards = (
    pureGuards: readonly GuardInputRef[],
    body: IrAction[],
    anchorNodeId: string,
    extraActive: readonly string[],
    boundNodeIds: ReadonlyMap<string, string>,
  ): IrAction[] => {
    if (body.length === 0) return []
    if (pureGuards.length === 0) return appendExtraActive(body, extraActive)
    const guardScopeAliases = callAliasesInControlScope(graph, anchorNodeId)
    const guardUsedNames =
      guardScopeAliases.size > 0
        ? new Set<string>([
            ...(ctx.usedLambdaNames ?? []),
            ...guardScopeAliases,
          ])
        : ctx.usedLambdaNames
    const guardCtx: CompileCtx = {
      ...ctx,
      boundNodeIds,
      ...(guardUsedNames ? { usedLambdaNames: guardUsedNames } : {}),
    }
    const compiledGuards: Array<{
      guard: GuardInputRef
      condition: ConditionExpr
      trace?: TraceMeta
    }> = []
    const allGuardIds: string[] = []
    for (const guard of pureGuards) {
      allGuardIds.push(guard.nodeId)
      const budget: ConditionBudget = {
        remaining: MAX_CONDITION_EXPR_NODES,
        exceeded: false,
      }
      const customTree = condInfoById.get(guard.nodeId)?.customCondition
      let cond: ConditionExpr | null
      if (customTree !== undefined) {
        const effectiveTree = guard.negated
          ? simplifyNotTree(customTree)
          : customTree
        if (effectiveTree.kind === 'const') {
          if (!effectiveTree.value) return []
          continue
        }
        cond = compilePathGuardToConditionExpr(
          effectiveTree,
          guard.nodeId,
          guardCtx,
          budget,
        )
      } else {
        cond = compileBoolNodeToConditionExpr(
          guard.nodeId,
          guardCtx,
          new Set(),
          guard.negated,
          0,
          budget,
        )
      }
      if (budget.exceeded || budget.failed) return []
      if (cond !== null && !isEmptyCondition(cond)) {
        const gNode = graph.nodes[guard.nodeId]
        compiledGuards.push({
          guard,
          condition: cond,
          ...(gNode
            ? { trace: traceMetaForNode(gNode, graph, ctx.values, ctx.catalog) }
            : {}),
        })
      }
    }
    if (compiledGuards.length === 0) {
      return appendExtraActive(body, [...extraActive, ...allGuardIds])
    }
    let wrapped = body
    for (let i = compiledGuards.length - 1; i >= 0; i -= 1) {
      const { guard, condition, trace } = compiledGuards[i]
      const isOuter = i === 0
      wrapped = [
        {
          kind: 'if',
          guardEntries: [guard],
          condition,
          nodeId: guard.nodeId || anchorNodeId,
          ...(trace ? { trace } : {}),
          whenTrue: wrapped,
          whenFalse: [],
          extraActiveIds: isOuter
            ? [...extraActive, ...allGuardIds]
            : [guard.nodeId],
        },
      ]
    }
    return wrapped
  }

  const mergeDistinctGuards = (
    primary: readonly GuardInputRef[],
    extra: readonly GuardInputRef[],
    activeGuards: ReadonlySet<string>,
  ): GuardInputRef[] => {
    const out: GuardInputRef[] = []
    const seen = new Set<string>(activeGuards)
    for (const g of [...primary, ...extra]) {
      const key = guardRefKey(g)
      if (!seen.has(key)) {
        seen.add(key)
        out.push(g)
      }
    }
    return out
  }

  const addActiveGuards = (
    target: Set<string>,
    guards: readonly GuardInputRef[],
  ): void => {
    for (const g of guards) target.add(guardRefKey(g))
    for (const g of expandGuardRootsToEntries(graph, guards)) {
      target.add(guardRefKey(g))
    }
  }

  const collectSharedDownstreamPqs = (
    candidatePqs: readonly string[],
    startIds: readonly string[],
    pathStack: ReadonlySet<string>,
    boundNodeIds: ReadonlyMap<string, string>,
  ): Set<string> => {
    const out = new Set<string>()
    const candidates = new Set(
      candidatePqs.filter((id) => !boundNodeIds.has(id)),
    )
    if (candidates.size === 0 || startIds.length === 0) return out
    const seen = new Set<string>()
    const q = [...startIds]
    while (q.length > 0 && out.size < candidates.size) {
      const cur = q.shift()
      if (cur === undefined || seen.has(cur) || pathStack.has(cur)) continue
      if (extractedFnByNodeId.has(cur)) continue
      seen.add(cur)
      const cn = graph.nodes[cur]
      if (!cn || cn.parentLoopId) continue
      if (candidates.has(cur)) out.add(cur)
      for (const pqId of collectConsumedPluginQueryGuards(
        graph,
        cur,
        customConditionGateIds,
      ).pqIds) {
        if (candidates.has(pqId)) out.add(pqId)
      }
      for (const child of flowChildrenOf(cur)) {
        if (!seen.has(child.toNodeId)) q.push(child.toNodeId)
      }
    }
    return out
  }

  const isInScopePassThroughOr = (node: FlowNode | undefined): boolean =>
    Boolean(
      node &&
        !node.parentLoopId &&
        node.kind === 'logic_gate' &&
        node.op === 'or' &&
        !activeBarriers.has(node.id),
    )

  const compileTargets = (
    targetIds: readonly string[],
    pathStack: ReadonlySet<string>,
    activeGuards: ReadonlySet<string> = new Set(),
    boundNodeIds: ReadonlyMap<string, string> = new Map(),
    scopeId: string | null = null,
  ): IrAction[] => {
    if (scopeId !== null) {
      const waveSet = new Set<string>()
      const queue: string[] = []
      const directOutside: string[] = []
      let hasInScopeMerge = false
      for (const tid of targetIds) {
        if (
          !pathStack.has(tid) &&
          !extractedFnByNodeId.has(tid) &&
          nodeScope.get(tid) === scopeId
        ) {
          if (!waveSet.has(tid)) {
            waveSet.add(tid)
            queue.push(tid)
            if (inScopeMergeNodes.has(tid)) hasInScopeMerge = true
          }
        } else {
          directOutside.push(tid)
        }
      }
      while (queue.length > 0) {
        const cur = queue.shift()
        if (cur === undefined) break
        const node = graph.nodes[cur]
        if (!isUnconditionalStep(node) && !isInScopePassThroughOr(node)) {
          continue
        }
        for (const e of effectiveCtrlOut.get(cur) ?? []) {
          const nxt = e.toNodeId
          if (
            pathStack.has(nxt) ||
            extractedFnByNodeId.has(nxt) ||
            nodeScope.get(nxt) !== scopeId
          ) {
            continue
          }
          if (!waveSet.has(nxt)) {
            waveSet.add(nxt)
            queue.push(nxt)
            if (inScopeMergeNodes.has(nxt)) hasInScopeMerge = true
          }
        }
      }
      if (hasInScopeMerge) {
        const orderedWave = topoSortNodeIds(
          [...waveSet].sort(compareNodeIds),
          graph,
        )
        const waveBound = new Map(boundNodeIds)
        const wavePath = new Set(pathStack)
        const out: IrAction[] = []
        const pendingPassThroughOrIds: string[] = []
        for (const nid of orderedWave) {
          if (!hasReachableAction(nid)) continue
          wavePath.add(nid)
          const node = graph.nodes[nid]
          if (!node || node.parentLoopId) continue
          if (isUnconditionalStep(node) && isCausalOperationNode(node)) {
            const pqInfo = collectConsumedPluginQueryGuards(
              graph,
              nid,
              customConditionGateIds,
            )
            const ownPure = mergeDistinctGuards([], pqInfo.guards, activeGuards)
            const nextActive = new Set(activeGuards)
            addActiveGuards(nextActive, ownPure)
            const alreadyBound = waveBound.has(nid)
            const hoisted = alreadyBound
              ? { preLets: [] as IrAction[], bound: waveBound }
              : hoistSharedTransforms(
                  graph,
                  nid,
                  waveBound,
                  ctx,
                  cycleNodes,
                  true,
                  undefined,
                  reservedNames,
                  nextActive,
                )
            const stepBound = hoisted.bound
            const valueXml = alreadyBound
              ? ''
              : compileCausalNodeToXml(node, {
                  ...ctx,
                  boundNodeIds: stepBound,
                })
            if (!alreadyBound && valueXml !== '') {
              const letName = letBindingNameForNode(
                nid,
                stepBound,
                reservedNames,
              )
              stepBound.set(nid, letName)
              if (ownPure.length === 0) {
                for (const [k, v] of stepBound.entries()) waveBound.set(k, v)
              }
              const letItem: IrAction = {
                kind: 'let',
                as: letName,
                valueXml,
                nodeId: nid,
                trace: traceMetaForNode(node, graph, ctx.values, ctx.catalog),
                extraActiveIds: [nid, ...pqInfo.pqIds],
              }
              out.push(
                ...wrapPureGuards(
                  ownPure,
                  [...hoisted.preLets, letItem],
                  nid,
                  [nid, ...pqInfo.pqIds],
                  waveBound,
                ),
              )
            }
            const outsideNext = (effectiveCtrlOut.get(nid) ?? [])
              .map((e) => e.toNodeId)
              .filter((toId) => !waveSet.has(toId))
            for (const toId of outsideNext) {
              out.push(
                ...compileFlowNode(toId, true, wavePath, nextActive, waveBound),
              )
            }
          } else if (
            isUnconditionalStep(node) &&
            isTopLevelAction(graph, node, ctx.values)
          ) {
            const pqInfo = collectConsumedPluginQueryGuards(
              graph,
              nid,
              customConditionGateIds,
            )
            const ownPure = mergeDistinctGuards([], pqInfo.guards, activeGuards)
            const nextActive = new Set(activeGuards)
            addActiveGuards(nextActive, ownPure)
            const outsideNext = (effectiveCtrlOut.get(nid) ?? [])
              .map((e) => e.toNodeId)
              .filter((toId) => !waveSet.has(toId))
            const waveRest = orderedWave.slice(orderedWave.indexOf(nid) + 1)
            const sharedPqs = collectSharedDownstreamPqs(
              collectUnconditionallyConsumedPqs(graph, nid, ctx.values),
              [...waveRest, ...outsideNext],
              wavePath,
              waveBound,
            )
            const hoisted = hoistSharedTransforms(
              graph,
              nid,
              waveBound,
              ctx,
              cycleNodes,
              true,
              sharedPqs,
              reservedNames,
              nextActive,
            )
            const compiled = compileActionNode(
              node,
              graph,
              ctx.values,
              ctx.catalog,
              new Set(),
              hoisted.bound,
              ctx.compileProblems,
            )
            if (compiled) {
              if (ownPure.length === 0) {
                for (const [k, v] of hoisted.bound.entries()) {
                  waveBound.set(k, v)
                }
              }
              const { writeNodeIds, callNodeIds } =
                collectActionWriteAndCallIds(graph, node, ctx.values)
              const actionItem: IrAction = {
                kind: 'action',
                action: compiled,
                nodeId: nid,
                extraActiveIds: [nid, ...pqInfo.pqIds],
                writeNodeIds,
                callNodeIds,
              }
              out.push(
                ...wrapPureGuards(
                  ownPure,
                  [...hoisted.preLets, actionItem],
                  nid,
                  [nid, ...pqInfo.pqIds],
                  waveBound,
                ),
              )
            }
            for (const toId of outsideNext) {
              out.push(
                ...compileFlowNode(toId, true, wavePath, nextActive, waveBound),
              )
            }
          } else if (isInScopePassThroughOr(node)) {
            const outsideNext = (effectiveCtrlOut.get(nid) ?? [])
              .map((e) => e.toNodeId)
              .filter((toId) => !waveSet.has(toId))
            let attached = false
            for (const toId of outsideNext) {
              const compiled = compileFlowNode(
                toId,
                true,
                wavePath,
                activeGuards,
                waveBound,
              )
              if (compiled.length > 0 && !attached) {
                out.push(...appendExtraActive(compiled, [nid]))
                attached = true
              } else {
                out.push(...compiled)
              }
            }
            if (!attached) {
              pendingPassThroughOrIds.push(nid)
            }
          } else {
            out.push(
              ...compileFlowNode(nid, false, pathStack, activeGuards, waveBound),
            )
          }
        }
        const orderedOutside = topoSortNodeIds(
          [...new Set(directOutside)].sort(compareNodeIds),
          graph,
        )
        for (const tid of orderedOutside) {
          out.push(
            ...compileFlowNode(tid, true, wavePath, activeGuards, waveBound),
          )
        }
        const deduped = dedupeSiblingIr(out, dedupedFnNames)
        return pendingPassThroughOrIds.length > 0
          ? appendExtraActive(deduped, pendingPassThroughOrIds)
          : deduped
      }
    }
    const ordered = topoSortNodeIds(
      [...new Set(targetIds)].sort(compareNodeIds),
      graph,
    )
    const siblingBound = new Map(boundNodeIds)
    const out: IrAction[] = []
    if (ordered.length >= 2) {
      const pqReachableTargets = new Map<string, Set<string>>()
      const unconditionalPqs = new Set<string>()
      const markPq = (pqId: string, rootTid: string): void => {
        let set = pqReachableTargets.get(pqId)
        if (!set) {
          set = new Set<string>()
          pqReachableTargets.set(pqId, set)
        }
        set.add(rootTid)
      }
      for (const tid of ordered) {
        const rootNode = graph.nodes[tid]
        if (
          rootNode &&
          isUnconditionalStep(rootNode) &&
          mergeDistinctGuards(
            [],
            collectConsumedPluginQueryGuards(graph, tid, customConditionGateIds)
              .guards,
            activeGuards,
          ).length === 0
        ) {
          if (isTopLevelPluginQuery(rootNode)) {
            unconditionalPqs.add(rootNode.id)
          }
          for (const pqId of collectUnconditionallyConsumedPqs(
            graph,
            tid,
            ctx.values,
          )) {
            unconditionalPqs.add(pqId)
          }
        }
        const seen = new Set<string>()
        const q = [tid]
        while (q.length > 0) {
          const cur = q.shift()
          if (cur === undefined || seen.has(cur) || pathStack.has(cur)) continue
          seen.add(cur)
          if (cur !== tid && extractedFnByNodeId.has(cur)) continue
          const cn = graph.nodes[cur]
          if (!cn || cn.parentLoopId) continue
          if (isTopLevelPluginQuery(cn)) markPq(cn.id, tid)
          for (const pqId of collectConsumedPluginQueryGuards(
            graph,
            cur,
            customConditionGateIds,
          ).pqIds) {
            markPq(pqId, tid)
          }
          for (const child of flowChildrenOf(cur)) {
            if (!seen.has(child.toNodeId)) q.push(child.toNodeId)
          }
        }
      }
      const hoistPqIds: string[] = []
      for (const pqId of unconditionalPqs) {
        if (siblingBound.has(pqId) || cycleNodes.has(pqId)) continue
        const consumers = pqReachableTargets.get(pqId)
        if (!consumers || consumers.size < 2) continue
        const pqNode = graph.nodes[pqId]
        if (!pqNode || !isTopLevelPluginQuery(pqNode)) continue
        const pqGuards = mergeDistinctGuards(
          directPureGuardEntries(graph, pqId),
          collectPluginQueryGateGuards(graph, pqId, customConditionGateIds),
          activeGuards,
        )
        if (pqGuards.length > 0) continue
        hoistPqIds.push(pqId)
      }
      for (const pqId of topoSortNodeIds(
        hoistPqIds.sort(compareNodeIds),
        graph,
      )) {
        const pqNode = graph.nodes[pqId]
        if (!pqNode || siblingBound.has(pqId)) continue
        const valueXml = compileCausalNodeToXml(pqNode, {
          ...ctx,
          boundNodeIds: siblingBound,
        })
        if (valueXml === '') continue
        const as = letBindingNameForNode(pqId, siblingBound, reservedNames)
        siblingBound.set(pqId, as)
        out.push({
          kind: 'let',
          as,
          valueXml,
          nodeId: pqId,
          trace: traceMetaForNode(pqNode, graph, ctx.values, ctx.catalog),
          extraActiveIds: [pqId],
        })
      }
    }
    for (const tid of ordered) {
      const compiled = compileFlowNode(
        tid,
        true,
        pathStack,
        activeGuards,
        siblingBound,
      )
      out.push(...compiled)
      for (const item of compiled) {
        if (item.kind === 'let' && !siblingBound.has(item.nodeId)) {
          siblingBound.set(item.nodeId, item.as)
        }
      }
    }
    return dedupeSiblingIr(out, dedupedFnNames)
  }

  const compileFlowNode = (
    nodeId: string,
    allowFnCall: boolean,
    pathStack: ReadonlySet<string>,
    activeGuards: ReadonlySet<string> = new Set(),
    boundNodeIds: ReadonlyMap<string, string> = new Map(),
  ): IrAction[] => {
    if (pathStack.has(nodeId)) return []
    if (allowFnCall && emptyExtractedIds.has(nodeId)) return []
    const fnName = extractedFnByNodeId.get(nodeId)
    if (allowFnCall && fnName) {
      return [
        {
          kind: 'invoke',
          function: fnName,
          entryNodeId: nodeId,
          trace: { node_id: nodeId, kind: 'invoke' },
        },
      ]
    }
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId) return []

    const nextPath = new Set(pathStack)
    nextPath.add(nodeId)

    if (isCausalOperationNode(node)) {
      const pqInfo = collectConsumedPluginQueryGuards(
        graph,
        node.id,
        customConditionGateIds,
      )
      const ownPure = mergeDistinctGuards(
        directPureGuardEntries(graph, node.id),
        pqInfo.guards,
        activeGuards,
      )
      const nextIds = (effectiveCtrlOut.get(node.id) ?? []).map(
        (e) => e.toNodeId,
      )
      if (nextIds.length === 0) return []
      const nextActive = new Set(activeGuards)
      addActiveGuards(nextActive, ownPure)

      const alreadyBound = boundNodeIds.has(node.id)
      const hoisted = alreadyBound
        ? { preLets: [] as IrAction[], bound: new Map(boundNodeIds) }
        : hoistSharedTransforms(
            graph,
            node.id,
            boundNodeIds,
            ctx,
            cycleNodes,
            true,
            undefined,
            reservedNames,
            nextActive,
          )
      const valueXml = alreadyBound
        ? ''
        : compileCausalNodeToXml(node, { ...ctx, boundNodeIds: hoisted.bound })
      if (!alreadyBound && valueXml !== '') {
        const letName = letBindingNameForNode(
          node.id,
          hoisted.bound,
          reservedNames,
        )
        const nextBound = new Map(hoisted.bound)
        nextBound.set(node.id, letName)
        const childScope =
          directPureGuardEntries(graph, node.id).length > 0
            ? `pure:${node.id}`
            : (nodeScope.get(node.id) ?? null)
        const body = compileTargets(
          nextIds,
          nextPath,
          nextActive,
          nextBound,
          childScope,
        )
        if (body.length === 0) return []
        const skipDuplicatePluginQuery =
          isTopLevelPluginQuery(node) &&
          !irMentionsIdent(body, letName) &&
          irContainsInvoke(body)
        const seq: IrAction[] = skipDuplicatePluginQuery
          ? [...hoisted.preLets, ...body]
          : [
              ...hoisted.preLets,
              {
                kind: 'let',
                as: letName,
                valueXml,
                nodeId: node.id,
                trace: traceMetaForNode(node, graph, ctx.values, ctx.catalog),
                extraActiveIds: [node.id, ...pqInfo.pqIds],
              },
              ...body,
            ]
        return wrapPureGuards(
          ownPure,
          seq,
          node.id,
          [node.id, ...pqInfo.pqIds],
          boundNodeIds,
        )
      }

      const childScope =
        directPureGuardEntries(graph, node.id).length > 0
          ? `pure:${node.id}`
          : (nodeScope.get(node.id) ?? null)
      const body = compileTargets(
        nextIds,
        nextPath,
        nextActive,
        boundNodeIds,
        childScope,
      )
      if (body.length === 0) return []
      return wrapPureGuards(
        ownPure,
        body,
        node.id,
        [node.id, ...pqInfo.pqIds],
        boundNodeIds,
      )
    }

    if (node.kind === 'condition') {
      const { matchTargets, elseTargets, bypassedNotIds } =
        resolveConditionOutgoing(node.id)
      const pqInfo = collectConsumedPluginQueryGuards(
        graph,
        node.id,
        customConditionGateIds,
      )
      const ownPure = mergeDistinctGuards(
        directPureGuardEntries(graph, node.id),
        pqInfo.guards,
        activeGuards,
      )
      const baseActive = new Set(activeGuards)
      addActiveGuards(baseActive, ownPure)
      const thenActive = new Set(baseActive)
      thenActive.add(guardRefKey({ nodeId: node.id, negated: false }))
      const elseActive = new Set(baseActive)
      elseActive.add(guardRefKey({ nodeId: node.id, negated: true }))
      const sharedPqs = collectSharedDownstreamPqs(
        collectUnconditionallyConsumedPqs(graph, node.id, ctx.values),
        [...matchTargets, ...elseTargets],
        nextPath,
        boundNodeIds,
      )
      const hoisted = hoistSharedTransforms(
        graph,
        node.id,
        boundNodeIds,
        ctx,
        cycleNodes,
        true,
        sharedPqs,
        reservedNames,
        baseActive,
      )
      const condBound = hoisted.bound
      let thenIr = compileTargets(
        matchTargets,
        nextPath,
        thenActive,
        condBound,
        `cond:${node.id}:out`,
      )
      let elseIr = compileTargets(
        elseTargets,
        nextPath,
        elseActive,
        condBound,
        `cond:${node.id}:else`,
      )
      if (thenIr.length === 0 && elseIr.length === 0) return []

      let factoredTail: IrAction[] = []
      if (thenIr.length > 0 && elseIr.length > 0) {
        const lastThen = thenIr[thenIr.length - 1]
        const lastElse = elseIr[elseIr.length - 1]
        if (
          lastThen.kind === 'invoke' &&
          lastElse.kind === 'invoke' &&
          lastThen.function === lastElse.function
        ) {
          const boundPqIds = new Set(
            [...condBound.keys()].filter((id) =>
              isTopLevelPluginQuery(graph.nodes[id]),
            ),
          )
          const hasEarlierInvoke = (
            list: readonly IrAction[],
            fn: string,
          ): boolean =>
            list.some(
              (item) =>
                (item.kind === 'invoke' && item.function === fn) ||
                (item.kind === 'if' &&
                  (hasEarlierInvoke(item.whenTrue, fn) ||
                    hasEarlierInvoke(item.whenFalse, fn))),
            )
          const subgraphUsesBoundPq = (startId: string): boolean => {
            const seen = new Set<string>()
            const q = [startId]
            while (q.length > 0) {
              const cur = q.shift()
              if (cur === undefined || seen.has(cur) || nextPath.has(cur)) {
                continue
              }
              seen.add(cur)
              if (boundPqIds.has(cur)) return true
              for (const pqId of collectUnconditionallyConsumedPqs(
                graph,
                cur,
                ctx.values,
              )) {
                if (boundPqIds.has(pqId)) return true
              }
              for (const pqId of collectConsumedPluginQueryGuards(
                graph,
                cur,
                customConditionGateIds,
              ).pqIds) {
                if (boundPqIds.has(pqId)) return true
              }
              for (const child of flowChildrenOf(cur)) {
                if (!seen.has(child.toNodeId)) q.push(child.toNodeId)
              }
            }
            return false
          }
          if (
            boundPqIds.size > 0 &&
            !hasEarlierInvoke(thenIr.slice(0, -1), lastThen.function) &&
            !hasEarlierInvoke(elseIr.slice(0, -1), lastElse.function) &&
            subgraphUsesBoundPq(lastThen.entryNodeId)
          ) {
            const preservedTailExtra = [
              ...(lastThen.extraActiveIds ?? []),
              ...(lastElse.extraActiveIds ?? []),
            ]
            thenIr = thenIr.slice(0, -1)
            elseIr = elseIr.slice(0, -1)
            factoredTail = appendExtraActive(
              compileFlowNode(
                lastThen.entryNodeId,
                false,
                nextPath,
                baseActive,
                condBound,
              ),
              preservedTailExtra,
            )
          }
        }
      }

      const condCtx: CompileCtx = { ...ctx, boundNodeIds: condBound }
      const condBudget: ConditionBudget = {
        remaining: MAX_CONDITION_EXPR_NODES,
        exceeded: false,
      }
      const condExpr = compileBoolNodeToConditionExpr(
        node.id,
        condCtx,
        new Set(),
        false,
        0,
        condBudget,
      )
      if (condBudget.exceeded || condBudget.failed) return []
      const condTrace = traceMetaForNode(node, graph, ctx.values, ctx.catalog)
      const extraBase = [node.id, ...bypassedNotIds, ...pqInfo.pqIds]

      let branchIr: IrAction[]
      if (thenIr.length === 0 && elseIr.length === 0) {
        branchIr = appendExtraActive(factoredTail, extraBase)
      } else if (condExpr === null || isEmptyCondition(condExpr)) {
        if (elseIr.length === 0) {
          branchIr = appendExtraActive([...thenIr, ...factoredTail], extraBase)
        } else {
          branchIr = [
            {
              kind: 'if',
              guardEntries: [{ nodeId: node.id, negated: false }],
              condition: '',
              nodeId: node.id,
              trace: condTrace,
              whenTrue: thenIr,
              whenFalse: elseIr,
              extraActiveIds: extraBase,
            },
            ...factoredTail,
          ]
        }
      } else if (thenIr.length === 0 && elseIr.length > 0) {
        if (bypassedNotIds.length > 0) {
          const notId = bypassedNotIds[0]
          branchIr = [
            {
              kind: 'if',
              guardEntries: [{ nodeId: node.id, negated: true }],
              condition: {
                op: 'not',
                node_id: notId,
                label: 'NOT',
                item: condExpr,
              },
              nodeId: notId,
              trace: { node_id: notId, kind: 'logic_gate', label: 'NOT' },
              whenTrue: elseIr,
              whenFalse: [],
              extraActiveIds: extraBase,
            },
            ...factoredTail,
          ]
        } else {
          const negBudget: ConditionBudget = {
            remaining: MAX_CONDITION_EXPR_NODES,
            exceeded: false,
          }
          const negExpr =
            compileBoolNodeToConditionExpr(
              node.id,
              condCtx,
              new Set(),
              true,
              0,
              negBudget,
            ) ?? ''
          if (negBudget.exceeded || negBudget.failed) return []
          branchIr = [
            {
              kind: 'if',
              guardEntries: [{ nodeId: node.id, negated: true }],
              condition: negExpr,
              nodeId: node.id,
              trace: condTrace,
              whenTrue: elseIr,
              whenFalse: [],
              extraActiveIds: extraBase,
            },
            ...factoredTail,
          ]
        }
      } else {
        branchIr = [
          {
            kind: 'if',
            guardEntries: [{ nodeId: node.id, negated: false }],
            condition: condExpr,
            nodeId: node.id,
            trace: condTrace,
            whenTrue: thenIr,
            whenFalse: elseIr,
            extraActiveIds: extraBase,
          },
          ...factoredTail,
        ]
      }
      return wrapPureGuards(
        ownPure,
        [...hoisted.preLets, ...branchIr],
        node.id,
        extraBase,
        boundNodeIds,
      )
    }

    if (node.kind === 'logic_gate') {
      const nextIds = (effectiveCtrlOut.get(node.id) ?? []).map(
        (e) => e.toNodeId,
      )
      const barrier = activeBarriers.get(node.id)
      if (barrier) {
        if (barrier.customCondition?.kind === 'const') {
          if (!barrier.customCondition.value) return []
          const body = compileTargets(
            nextIds,
            nextPath,
            activeGuards,
            boundNodeIds,
            `gate:${node.id}`,
          )
          if (body.length === 0) return []
          return appendExtraActive(body, [
            ...new Set([node.id, ...barrier.subtreeIds]),
          ])
        }
        const pqGuards: GuardInputRef[] = []
        const pqIds: string[] = []
        for (const subId of barrier.subtreeIds) {
          const info = collectConsumedPluginQueryGuards(
            graph,
            subId,
            customConditionGateIds,
          )
          pqGuards.push(...info.guards)
          pqIds.push(...info.pqIds)
        }
        const rawCausalSubIds = topoSortNodeIds(
          barrier.subtreeIds
            .filter((subId) => {
              const subNode = graph.nodes[subId]
              return Boolean(
                subNode &&
                  !subNode.parentLoopId &&
                  isCausalOperationNode(subNode) &&
                  !boundNodeIds.has(subId),
              )
            })
            .sort(compareNodeIds),
          graph,
        )
        const rawLiftedGuards = mergeDistinctGuards(
          barrier.prereqGuards,
          [],
          activeGuards,
        )
        const liftedOrder = topoSortNodeIds(
          [...new Set(rawLiftedGuards.map((g) => g.nodeId))],
          graph,
        )
        const liftedGuards: GuardInputRef[] = []
        for (const gid of liftedOrder) {
          for (const g of rawLiftedGuards) {
            if (g.nodeId === gid) liftedGuards.push(g)
          }
        }
        const reachCache = new Map<string, Set<string>>()
        const dagEdgeIndex = getFlowEdgeIndex(graph.edges)
        const reachableFrom = (startId: string): Set<string> => {
          const cached = reachCache.get(startId)
          if (cached) return cached
          const seen = new Set<string>()
          const q = [startId]
          for (let head = 0; head < q.length; head += 1) {
            const cur = q[head]
            const outgoing = dagEdgeIndex.outByNode.get(cur)
            if (!outgoing) continue
            for (const edge of outgoing) {
              if (!seen.has(edge.toNodeId) && graph.nodes[edge.toNodeId]) {
                seen.add(edge.toNodeId)
                q.push(edge.toNodeId)
              }
            }
          }
          reachCache.set(startId, seen)
          return seen
        }
        const firstTreeItemConsumerIdx = (
          cid: string,
          items: readonly PathGuardTree[],
        ): number => {
          const cidReach = reachableFrom(cid)
          for (let k = 0; k < items.length; k += 1) {
            const refs = collectTreeRefNodeIds(items[k])
            if (refs.has(cid)) return k
            for (const refId of refs) {
              if (cidReach.has(refId)) return k
            }
          }
          return -1
        }
        const isPqUsedDownstream = (cid: string): boolean => {
          const cn = graph.nodes[cid]
          if (!cn || !isTopLevelPluginQuery(cn)) return false
          const seenDown = new Set<string>()
          const downQ = [...nextIds]
          while (downQ.length > 0) {
            const cur = downQ.shift()
            if (cur === undefined || seenDown.has(cur) || nextPath.has(cur)) {
              continue
            }
            seenDown.add(cur)
            if (
              cur === cid ||
              collectUnconditionallyConsumedPqs(
                graph,
                cur,
                ctx.values,
              ).includes(cid) ||
              collectConsumedPluginQueryGuards(
                graph,
                cur,
                customConditionGateIds,
              ).pqIds.includes(cid)
            ) {
              return true
            }
            for (const child of flowChildrenOf(cur)) {
              if (!seenDown.has(child.toNodeId)) downQ.push(child.toNodeId)
            }
          }
          return false
        }
        const isDeferredCausalInShortCircuit = (cid: string): boolean => {
          const cn = graph.nodes[cid]
          if (!cn) return false
          const cidReach = reachableFrom(cid)
          if (liftedGuards.some((g) => cidReach.has(g.nodeId))) return false
          if (isPqUsedDownstream(cid)) return false
          if (barrier.customCondition) {
            if (barrier.customCondition.kind === 'or') {
              return (
                firstTreeItemConsumerIdx(cid, barrier.customCondition.items) > 0
              )
            }
            if (barrier.customCondition.kind === 'not') {
              const inner = barrier.customCondition.item
              if (inner.kind === 'and' || inner.kind === 'or') {
                return firstTreeItemConsumerIdx(cid, inner.items) > 0
              }
            }
            return false
          }
          if (node.op === 'or') {
            const orInputs = logicGateInputEntries(graph, node.id)
            if (orInputs.length < 2) return false
            const firstIdx = orInputs.findIndex(
              (inp) => inp.nodeId === cid || cidReach.has(inp.nodeId),
            )
            return firstIdx > 0
          }
          if (node.op === 'not') {
            const notIn = logicGateInputEntries(graph, node.id)
            if (notIn.length !== 1) return false
            const innerGate = graph.nodes[notIn[0].nodeId]
            if (
              innerGate?.kind !== 'logic_gate' ||
              (innerGate.op !== 'and' && innerGate.op !== 'or')
            ) {
              return false
            }
            const innerInputs = logicGateInputEntries(graph, innerGate.id)
            if (innerInputs.length < 2) return false
            const firstIdx = innerInputs.findIndex(
              (inp) => inp.nodeId === cid || cidReach.has(inp.nodeId),
            )
            return firstIdx > 0
          }
          return false
        }
        const causalSubIds = rawCausalSubIds.filter(
          (cid) => !isDeferredCausalInShortCircuit(cid),
        )
        const slotCausalIds: string[][] = Array.from(
          { length: liftedGuards.length + 1 },
          () => [],
        )
        for (const cid of causalSubIds) {
          let lastGuardIdx = -1
          for (let i = 0; i < liftedGuards.length; i += 1) {
            if (reachableFrom(liftedGuards[i].nodeId).has(cid)) {
              lastGuardIdx = i
            }
          }
          const minSlot = lastGuardIdx + 1
          let firstConsumer = liftedGuards.length
          const cidReach = reachableFrom(cid)
          for (let j = 0; j < liftedGuards.length; j += 1) {
            if (cidReach.has(liftedGuards[j].nodeId)) {
              firstConsumer = j
              break
            }
          }
          const slotIdx = Math.max(minSlot, firstConsumer)
          slotCausalIds[slotIdx].push(cid)
        }

        type BarrierStage =
          | {
              kind: 'guards'
              guards: GuardInputRef[]
              bound: ReadonlyMap<string, string>
            }
          | {
              kind: 'custom'
              tree: PathGuardTree
              guardEntries: GuardInputRef[]
              bound: ReadonlyMap<string, string>
            }
          | {
              kind: 'let'
              action: IrAction
            }
        const curActive = new Set(activeGuards)
        const curBound = new Map(boundNodeIds)
        const stages: BarrierStage[] = []
        const pushGuardsStage = (rawGuards: readonly GuardInputRef[]): void => {
          const next = mergeDistinctGuards(rawGuards, [], curActive)
          if (next.length === 0) return
          stages.push({
            kind: 'guards',
            guards: next,
            bound: new Map(curBound),
          })
          addActiveGuards(curActive, next)
        }
        const pushCausalStage = (causalId: string): void => {
          if (curBound.has(causalId)) return
          const causalNode = graph.nodes[causalId]
          if (!causalNode) return
          const causalPqInfo = collectConsumedPluginQueryGuards(
            graph,
            causalId,
            customConditionGateIds,
          )
          pqIds.push(...causalPqInfo.pqIds)
          const causalGuards: GuardInputRef[] = [
            ...directPureGuardEntries(graph, causalId),
            ...causalPqInfo.guards,
          ]
          if (isTopLevelPluginQuery(causalNode)) {
            causalGuards.push(
              ...collectPluginQueryGateGuards(
                graph,
                causalId,
                customConditionGateIds,
              ),
            )
            pqIds.push(causalId)
          }
          pushGuardsStage(causalGuards)
          const valXml = compileCausalNodeToXml(causalNode, {
            ...ctx,
            boundNodeIds: curBound,
          })
          if (valXml === '') return
          const as = letBindingNameForNode(causalId, curBound, reservedNames)
          curBound.set(causalId, as)
          stages.push({
            kind: 'let',
            action: {
              kind: 'let',
              as,
              valueXml: valXml,
              nodeId: causalId,
              trace: traceMetaForNode(
                causalNode,
                graph,
                ctx.values,
                ctx.catalog,
              ),
              extraActiveIds: [causalId],
            },
          })
        }
        for (let slotIdx = 0; slotIdx < liftedGuards.length; slotIdx += 1) {
          for (const causalId of slotCausalIds[slotIdx]) {
            pushCausalStage(causalId)
          }
          const lg = liftedGuards[slotIdx]
          const lgPq = collectConsumedPluginQueryGuards(
            graph,
            lg.nodeId,
            customConditionGateIds,
          )
          pqIds.push(...lgPq.pqIds)
          pushGuardsStage([
            ...directPureGuardEntries(graph, lg.nodeId),
            ...lgPq.guards,
          ])
          pushGuardsStage([lg])
        }
        const finalCausalIds = slotCausalIds[liftedGuards.length]
        const isFallibleOrExpensiveCausal = (
          cid: string,
          seen: Set<string> = new Set(),
        ): boolean => {
          if (seen.has(cid)) return false
          seen.add(cid)
          const cn = graph.nodes[cid]
          if (!cn) return false
          if (isLoopContainerNode(cn)) return true
          if (cn.kind !== 'transform') return false
          if (
            cn.config.kind === 'object_transform' &&
            cn.config.mode === 'extract' &&
            cn.config.fields.length === 0
          ) {
            return collectDirectDataRefList(graph, cn, ctx.values).some(
              (refId) => {
                const rn = graph.nodes[refId]
                return Boolean(
                  rn &&
                    !curBound.has(refId) &&
                    !finalCausalIds.includes(refId) &&
                    isFallibleOrExpensiveCausal(refId, seen),
                )
              },
            )
          }
          return true
        }
        if (barrier.customCondition) {
          const customAndItems =
            barrier.customCondition.kind === 'and' &&
            barrier.customCondition.items.length >= 2
              ? barrier.customCondition.items
              : null
          const firstCustomAndConsumerIdx = (cid: string): number => {
            if (!customAndItems) return 0
            const idx = firstTreeItemConsumerIdx(cid, customAndItems)
            return idx >= 0 ? idx : customAndItems.length
          }
          const splitCustomAnd =
            customAndItems !== null &&
            (finalCausalIds.some(
              (cid) =>
                firstCustomAndConsumerIdx(cid) > 0 &&
                isFallibleOrExpensiveCausal(cid),
            ) ||
              customAndItems.slice(1).some((item) => {
                for (const refId of collectTreeRefNodeIds(item)) {
                  const probe = hoistSharedTransforms(
                    graph,
                    refId,
                    curBound,
                    ctx,
                    cycleNodes,
                    true,
                    undefined,
                    reservedNames,
                    curActive,
                  )
                  if (probe.preLets.length > 0) return true
                }
                return false
              }))
          if (customAndItems !== null && splitCustomAnd) {
            const buckets: string[][] = Array.from(
              { length: customAndItems.length + 1 },
              () => [],
            )
            for (const cid of finalCausalIds) {
              buckets[firstCustomAndConsumerIdx(cid)].push(cid)
            }
            for (let k = 0; k < customAndItems.length; k += 1) {
              const item = customAndItems[k]
              for (const cid of buckets[k]) {
                if (!isPqUsedDownstream(cid)) {
                  if (
                    item.kind === 'or' &&
                    firstTreeItemConsumerIdx(cid, item.items) > 0
                  ) {
                    continue
                  }
                  if (
                    item.kind === 'not' &&
                    (item.item.kind === 'and' || item.item.kind === 'or') &&
                    firstTreeItemConsumerIdx(cid, item.item.items) > 0
                  ) {
                    continue
                  }
                }
                pushCausalStage(cid)
              }
              const itemRefIds = [...collectTreeRefNodeIds(item)]
              for (const refId of itemRefIds) {
                const refPq = collectConsumedPluginQueryGuards(
                  graph,
                  refId,
                  customConditionGateIds,
                )
                pqIds.push(...refPq.pqIds)
                pushGuardsStage([
                  ...directPureGuardEntries(graph, refId),
                  ...refPq.guards,
                ])
                if (item.kind === 'ref') {
                  const refHoist = hoistSharedTransforms(
                    graph,
                    refId,
                    curBound,
                    ctx,
                    cycleNodes,
                    true,
                    undefined,
                    reservedNames,
                    curActive,
                  )
                  for (const pre of refHoist.preLets) {
                    if (pre.kind === 'let') {
                      curBound.set(pre.nodeId, pre.as)
                      stages.push({ kind: 'let', action: pre })
                    }
                  }
                }
              }
              if (item.kind === 'ref') {
                pushGuardsStage([{ nodeId: item.nodeId, negated: item.negated }])
              } else {
                stages.push({
                  kind: 'custom',
                  tree: item,
                  guardEntries: [],
                  bound: new Map(curBound),
                })
              }
            }
            for (const cid of buckets[customAndItems.length]) {
              pushCausalStage(cid)
            }
            pushGuardsStage(pqGuards)
            curActive.add(guardRefKey({ nodeId: node.id, negated: false }))
          } else {
            for (const causalId of finalCausalIds) {
              pushCausalStage(causalId)
            }
            pushGuardsStage(pqGuards)
            const guardEntries: GuardInputRef[] =
              barrier.customCondition.kind === 'ref'
                ? [
                    {
                      nodeId: barrier.customCondition.nodeId,
                      negated: barrier.customCondition.negated,
                    },
                  ]
                : barrier.customCondition.kind === 'and' &&
                    barrier.customCondition.items.every((i) => i.kind === 'ref')
                  ? barrier.customCondition.items.map((i) => ({
                      nodeId: (
                        i as { kind: 'ref'; nodeId: string; negated: boolean }
                      ).nodeId,
                      negated: (
                        i as { kind: 'ref'; nodeId: string; negated: boolean }
                      ).negated,
                    }))
                  : [{ nodeId: node.id, negated: false }]
            stages.push({
              kind: 'custom',
              tree: barrier.customCondition,
              guardEntries,
              bound: new Map(curBound),
            })
            curActive.add(guardRefKey({ nodeId: node.id, negated: false }))
            if (barrier.customCondition.kind === 'ref') {
              curActive.add(
                guardRefKey({
                  nodeId: barrier.customCondition.nodeId,
                  negated: barrier.customCondition.negated,
                }),
              )
            } else if (barrier.customCondition.kind === 'and') {
              for (const item of barrier.customCondition.items) {
                if (item.kind === 'ref') {
                  curActive.add(
                    guardRefKey({ nodeId: item.nodeId, negated: item.negated }),
                  )
                }
              }
            }
          }
        } else {
          const andInputs =
            node.op === 'and' ? logicGateInputEntries(graph, node.id) : []
          const firstAndConsumerIdx = (cid: string): number => {
            const cidReach = reachableFrom(cid)
            for (let k = 0; k < andInputs.length; k += 1) {
              if (
                andInputs[k].nodeId === cid ||
                cidReach.has(andInputs[k].nodeId)
              ) {
                return k
              }
            }
            return andInputs.length
          }
          const splitAndForShortCircuit =
            andInputs.length >= 2 &&
            (finalCausalIds.some(
              (cid) =>
                firstAndConsumerIdx(cid) > 0 &&
                isFallibleOrExpensiveCausal(cid),
            ) ||
              andInputs.slice(1).some((inp) => {
                const probeHoist = hoistSharedTransforms(
                  graph,
                  inp.nodeId,
                  curBound,
                  ctx,
                  cycleNodes,
                  true,
                  undefined,
                  reservedNames,
                  curActive,
                )
                return probeHoist.preLets.length > 0
              }))
          if (splitAndForShortCircuit) {
            const buckets: string[][] = Array.from(
              { length: andInputs.length + 1 },
              () => [],
            )
            for (const cid of finalCausalIds) {
              buckets[firstAndConsumerIdx(cid)].push(cid)
            }
            for (let k = 0; k < andInputs.length; k += 1) {
              for (const cid of buckets[k]) {
                pushCausalStage(cid)
              }
              const inp = andInputs[k]
              const inpPq = collectConsumedPluginQueryGuards(
                graph,
                inp.nodeId,
                customConditionGateIds,
              )
              pqIds.push(...inpPq.pqIds)
              pushGuardsStage([
                ...directPureGuardEntries(graph, inp.nodeId),
                ...inpPq.guards,
              ])
              const inpHoist = hoistSharedTransforms(
                graph,
                inp.nodeId,
                curBound,
                ctx,
                cycleNodes,
                true,
                undefined,
                reservedNames,
                curActive,
              )
              for (const pre of inpHoist.preLets) {
                if (pre.kind === 'let') {
                  curBound.set(pre.nodeId, pre.as)
                  stages.push({ kind: 'let', action: pre })
                }
              }
              pushGuardsStage([inp])
            }
            for (const cid of buckets[andInputs.length]) {
              pushCausalStage(cid)
            }
            pushGuardsStage(pqGuards)
            curActive.add(guardRefKey({ nodeId: node.id, negated: false }))
          } else {
            for (const causalId of finalCausalIds) {
              pushCausalStage(causalId)
            }
            pushGuardsStage(pqGuards)
            pushGuardsStage([{ nodeId: node.id, negated: false }])
          }
        }

        const body = compileTargets(
          nextIds,
          nextPath,
          curActive,
          curBound,
          `gate:${node.id}`,
        )
        if (body.length === 0) return []
        let wrapped = body
        for (let i = stages.length - 1; i >= 0; i -= 1) {
          const stage = stages[i]
          if (stage.kind === 'let') {
            wrapped = [stage.action, ...wrapped]
          } else if (stage.kind === 'custom') {
            const condBudget: ConditionBudget = {
              remaining: MAX_CONDITION_EXPR_NODES,
              exceeded: false,
            }
            const customScopeAliases = callAliasesInControlScope(graph, node.id)
            const customUsedNames =
              customScopeAliases.size > 0
                ? new Set<string>([
                    ...(ctx.usedLambdaNames ?? []),
                    ...customScopeAliases,
                  ])
                : ctx.usedLambdaNames
            const cond = compilePathGuardToConditionExpr(
              stage.tree,
              node.id,
              {
                ...ctx,
                boundNodeIds: stage.bound,
                ...(customUsedNames ? { usedLambdaNames: customUsedNames } : {}),
              },
              condBudget,
            )
            if (condBudget.exceeded || condBudget.failed) return []
            if (cond !== null && !isEmptyCondition(cond)) {
              wrapped = [
                {
                  kind: 'if',
                  guardEntries: stage.guardEntries,
                  condition: cond,
                  nodeId: node.id,
                  trace: traceMetaForNode(
                    node,
                    graph,
                    ctx.values,
                    ctx.catalog,
                  ),
                  whenTrue: wrapped,
                  whenFalse: [],
                  extraActiveIds: [node.id],
                },
              ]
            }
          } else {
            wrapped = wrapPureGuards(
              stage.guards,
              wrapped,
              node.id,
              [],
              stage.bound,
            )
            if (wrapped.length === 0) return []
          }
        }
        const extra = [...new Set([node.id, ...barrier.subtreeIds, ...pqIds])]
        return appendExtraActive(wrapped, extra)
      }
      if (node.op === 'and') {
        const gateInputs = mergeDistinctGuards(
          logicGateInputEntries(graph, node.id),
          [],
          activeGuards,
        )
        const nextActive = new Set(activeGuards)
        addActiveGuards(nextActive, gateInputs)
        const body = compileTargets(
          nextIds,
          nextPath,
          nextActive,
          boundNodeIds,
          `gate:${node.id}`,
        )
        if (body.length === 0) return []
        return wrapPureGuards(
          gateInputs,
          body,
          node.id,
          [node.id],
          boundNodeIds,
        )
      }
      if (node.op === 'not') {
        const notGuard: GuardInputRef = { nodeId: node.id, negated: false }
        const nextActive = new Set(activeGuards)
        nextActive.add(guardRefKey(notGuard))
        const body = compileTargets(
          nextIds,
          nextPath,
          nextActive,
          boundNodeIds,
          `gate:${node.id}`,
        )
        if (body.length === 0) return []
        return wrapPureGuards(
          [notGuard],
          body,
          node.id,
          [node.id],
          boundNodeIds,
        )
      }
      const body = compileTargets(
        nextIds,
        nextPath,
        activeGuards,
        boundNodeIds,
        `gate:${node.id}`,
      )
      if (body.length === 0) return []
      return appendExtraActive(body, [node.id])
    }

    if (isTopLevelAction(graph, node, ctx.values)) {
      const pqInfo = collectConsumedPluginQueryGuards(
        graph,
        node.id,
        customConditionGateIds,
      )
      const ownPure = mergeDistinctGuards(
        directPureGuardEntries(graph, node.id),
        pqInfo.guards,
        activeGuards,
      )
      const nextActive = new Set(activeGuards)
      addActiveGuards(nextActive, ownPure)
      const nextIds = (effectiveCtrlOut.get(node.id) ?? []).map(
        (e) => e.toNodeId,
      )
      const sharedPqs = collectSharedDownstreamPqs(
        collectUnconditionallyConsumedPqs(graph, node.id, ctx.values),
        nextIds,
        nextPath,
        boundNodeIds,
      )
      const hoisted = hoistSharedTransforms(
        graph,
        node.id,
        boundNodeIds,
        ctx,
        cycleNodes,
        true,
        sharedPqs,
        reservedNames,
        nextActive,
      )
      const actionBound = hoisted.bound
      const compiled = compileActionNode(
        node,
        graph,
        ctx.values,
        ctx.catalog,
        new Set(),
        actionBound,
        ctx.compileProblems,
      )
      const tailScope =
        directPureGuardEntries(graph, node.id).length > 0
          ? `pure:${node.id}`
          : (nodeScope.get(node.id) ?? null)
      const tail = compileTargets(
        nextIds,
        nextPath,
        nextActive,
        actionBound,
        tailScope,
      )
      if (!compiled && tail.length === 0) return []
      const seq: IrAction[] = [...hoisted.preLets]
      if (compiled) {
        const { writeNodeIds, callNodeIds } = collectActionWriteAndCallIds(
          graph,
          node,
          ctx.values,
        )
        seq.push({
          kind: 'action',
          action: compiled,
          nodeId: node.id,
          extraActiveIds: [node.id, ...pqInfo.pqIds],
          writeNodeIds,
          callNodeIds,
        })
      }
      seq.push(...tail)
      return wrapPureGuards(
        ownPure,
        dedupeSiblingIr(seq, dedupedFnNames),
        node.id,
        [node.id, ...pqInfo.pqIds],
        boundNodeIds,
      )
    }

    return []
  }
  const initialCompileProblems = ctx.compileProblems?.length ?? 0
  const emptyExtractedProblems: FlowProblem[] = []
  const fnIrByName = new Map<string, { entryId: string; bodyIr: IrAction[] }>()
  for (const entryId of extractedEntries) {
    const fnName = extractedFnByNodeId.get(entryId)
    if (!fnName) continue
    const beforeProblems = ctx.compileProblems?.length ?? 0
    const bodyIr = compileFlowNode(entryId, false, new Set())
    if (bodyIr.length === 0) {
      extractedFnByNodeId.delete(entryId)
      emptyExtractedIds.add(entryId)
      if (ctx.compileProblems && ctx.compileProblems.length > beforeProblems) {
        emptyExtractedProblems.push(...ctx.compileProblems.slice(beforeProblems))
      }
      continue
    }
    fnIrByName.set(fnName, { entryId, bodyIr })
  }

  let groupIrs = entryGroups.map((group, gIdx) => ({
    group,
    bodyIr: compileTargets(
      group.rootTargets,
      new Set(group.triggerIds),
      new Set(),
      new Map(),
      `group:${gIdx}`,
    ),
  }))

  const pruneAndInlineFns = (inlineDeduped: boolean): boolean => {
    let inlinedAny = true
    let dropped = false
    while (inlinedAny) {
      inlinedAny = false
      const counts = new Map<string, number>()
      for (const g of groupIrs) countInvokesInIr(g.bodyIr, counts)
      for (const fn of fnIrByName.values()) countInvokesInIr(fn.bodyIr, counts)
      for (const [fnName, fn] of [...fnIrByName.entries()]) {
        const count = counts.get(fnName) ?? 0
        if (count === 0) {
          fnIrByName.delete(fnName)
          extractedFnByNodeId.delete(fn.entryId)
          inlinedAny = true
        } else if (count === 1) {
          if (!inlineDeduped && dedupedFnNames.has(fnName)) continue
          const repl = appendExtraActive(fn.bodyIr, [fn.entryId])
          for (const g of groupIrs) {
            g.bodyIr = inlineFnInIr(g.bodyIr, fnName, repl)
          }
          for (const [otherName, otherFn] of fnIrByName.entries()) {
            if (otherName === fnName) continue
            otherFn.bodyIr = inlineFnInIr(otherFn.bodyIr, fnName, repl)
          }
          fnIrByName.delete(fnName)
          extractedFnByNodeId.delete(fn.entryId)
          inlinedAny = true
          if (!dedupedFnNames.has(fnName)) {
            dropped = true
          }
        }
      }
    }
    return dropped
  }
  const droppedAnyFn = pruneAndInlineFns(false)
  if (droppedAnyFn) {
    dedupedFnNames.clear()
    if (ctx.compileProblems) {
      ctx.compileProblems.length = initialCompileProblems
      ctx.compileProblems.push(...emptyExtractedProblems)
    }
    for (const entryId of extractedEntries) {
      const fnName = extractedFnByNodeId.get(entryId)
      if (!fnName || !fnIrByName.has(fnName)) continue
      const recomp = compileFlowNode(entryId, false, new Set())
      if (recomp.length === 0) {
        fnIrByName.delete(fnName)
        extractedFnByNodeId.delete(entryId)
        emptyExtractedIds.add(entryId)
      } else {
        fnIrByName.set(fnName, { entryId, bodyIr: recomp })
      }
    }
    groupIrs = entryGroups.map((group, gIdx) => ({
      group,
      bodyIr: compileTargets(
        group.rootTargets,
        new Set(group.triggerIds),
        new Set(),
        new Map(),
        `group:${gIdx}`,
      ),
    }))
    pruneAndInlineFns(true)
  } else {
    pruneAndInlineFns(true)
  }
  const remainingFnOldNames = extractedEntries
    .map((entryId) => extractedFnByNodeId.get(entryId))
    .filter((name): name is string => Boolean(name && fnIrByName.has(name)))
  if (remainingFnOldNames.length > MAX_FUNCTIONS) {
    const overflowOld = remainingFnOldNames[MAX_FUNCTIONS]
    const overflowEntryId = fnIrByName.get(overflowOld)?.entryId
    ctx.compileProblems?.push({
      part: 'definition',
      ...(overflowEntryId ? { nodeId: overflowEntryId } : {}),
      live: true,
      incomplete: false,
      message: `This flow needs ${remainingFnOldNames.length} shared branches (at most ${MAX_FUNCTIONS} are supported)`,
    })
  }
  const renameMap = new Map<string, string>()
  remainingFnOldNames.forEach((oldName, idx) => {
    renameMap.set(oldName, `branch_${idx + 1}`)
  })

  const functions: RuleFunctionDraft[] = []
  const functionNodeMap: Record<string, CompiledFunctionNodeMap> = {}
  for (const oldName of remainingFnOldNames) {
    const fn = fnIrByName.get(oldName)
    const newName = renameMap.get(oldName)
    if (!fn || !newName) continue
    const renamedBody = dedupeLetBindingsInIr(
      renameInvokesInIr(fn.bodyIr, renameMap),
    )
    const lowered = lowerIrActions(renamedBody, functionNodeMap, newName)
    if (lowered.actions.length === 0) continue
    functions.push({ name: newName, actions: lowered.actions })
    functionNodeMap[newName] = {
      name: newName,
      entryNodeId: fn.entryId,
      actionIds: lowered.actionIds,
      extraActiveIds: [
        fn.entryId,
        ...lowered.extraActiveIds.filter((id) => id !== fn.entryId),
      ],
      writeSites: lowered.writeSites,
      callSites: lowered.callSites,
    }
  }
  const rules: RuleDraft[] = []
  const ruleNodeMap: CompiledRuleNodeMap[] = []
  for (const { group, bodyIr: rawBodyIr } of groupIrs) {
    let bodyIr = dedupeLetBindingsInIr(renameInvokesInIr(rawBodyIr, renameMap))
    if (bodyIr.length === 0) continue
    const liftedConditions: ConditionExpr[] = []
    const liftedConditionIds: string[] = []
    const seenLiftedGuards = new Set<string>()
    const liftedExtraActive: string[] = []
    while (
      bodyIr.length === 1 &&
      bodyIr[0].kind === 'if' &&
      bodyIr[0].whenFalse.length === 0 &&
      !isEmptyCondition(bodyIr[0].condition)
    ) {
      const topIf = bodyIr[0]
      if (topIf.guardEntries.length === 0) {
        liftedConditions.push(topIf.condition)
        liftedConditionIds.push(topIf.nodeId)
      } else {
        const key = topIf.guardEntries.map(guardRefKey).join('&')
        if (!seenLiftedGuards.has(key)) {
          seenLiftedGuards.add(key)
          liftedConditions.push(topIf.condition)
          liftedConditionIds.push(topIf.nodeId)
        }
      }
      liftedExtraActive.push(topIf.nodeId, ...topIf.extraActiveIds)
      bodyIr = topIf.whenTrue
    }

    const lowered = lowerIrActions(bodyIr, functionNodeMap)
    if (lowered.actions.length === 0) continue

    const { xml: on, triggerNodes } = compileTriggersToHeaderWithMeta(
      group.triggerIds,
      ctx,
    )
    const extraActive = [
      ...new Set([...liftedExtraActive, ...lowered.extraActiveIds]),
    ]
    rules.push({
      on,
      if: liftedConditions,
      actions: lowered.actions,
      ...(triggerNodes.length > 0 ? { triggerNodes } : {}),
    })
    ruleNodeMap.push({
      triggerIds: [...group.triggerIds],
      conditionIds: liftedConditionIds,
      actionIds: lowered.actionIds,
      ...(extraActive.length > 0 ? { extraActiveIds: extraActive } : {}),
      writeSites: lowered.writeSites,
      callSites: lowered.callSites,
    })
  }
  if (rules.length === 0) {
    for (const trigger of triggers) {
      const { xml: on, triggerNodes } = compileTriggersToHeaderWithMeta(
        [trigger.id],
        ctx,
      )
      rules.push({
        on,
        if: [],
        actions: [],
        ...(triggerNodes.length > 0 ? { triggerNodes } : {}),
      })
      ruleNodeMap.push({
        triggerIds: [trigger.id],
        conditionIds: [],
        actionIds: [],
        writeSites: [],
        callSites: [],
      })
    }
  }

  return { rules, functions, ruleNodeMap, functionNodeMap }
}

export function compileFlowWithMap(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): {
  draft: RulesDraft
  ruleNodeMap: CompiledRuleNodeMap[]
  functionNodeMap: Record<string, CompiledFunctionNodeMap>
  compileProblems: FlowProblem[]
} {
  let rules: RuleDraft[] = []
  let functions: RuleFunctionDraft[] = []
  let ruleNodeMap: CompiledRuleNodeMap[] = []
  let functionNodeMap: Record<string, CompiledFunctionNodeMap> = {}
  const loopTracePlans = new Map<string, LoopTracePlan>()
  const compileProblems: FlowProblem[] = []
  const ctx: CompileCtx = {
    graph,
    visited: new Set(),
    values,
    catalog,
    loopTracePlans,
    compileProblems,
  }

  if (graph.mode === 'formula') {
    const formulaNodes = Object.values(graph.nodes)
      .filter((n) => n.kind === 'formula_source' && !n.parentLoopId)
      .sort((a, b) => compareNodeIds(a.id, b.id))
    const rootId = formulaNodes[0]?.id

    const reachable: string[] = []
    const causalReachable: string[] = []
    const extraActive: string[] = []
    const formulaEdgeIndex = getFlowEdgeIndex(graph.edges)
    if (rootId) {
      const visited = new Set<string>([rootId])
      const queue = [rootId]
      for (let head = 0; head < queue.length; head += 1) {
        const cur = queue[head]
        const outgoing = formulaEdgeIndex.outBoolByNode.get(cur)
        if (!outgoing) continue
        for (const edge of outgoing) {
          if (!isControlFlowEdge(graph, edge)) {
            continue
          }
          if (visited.has(edge.toNodeId)) continue
          const target = graph.nodes[edge.toNodeId]
          if (!target || target.parentLoopId) continue
          if (
            target.kind === 'set' ||
            isReferenceWriteGate(graph, target, values)
          ) {
            visited.add(target.id)
            reachable.push(target.id)
            queue.push(target.id)
          } else if (isCausalOperationNode(target)) {
            visited.add(target.id)
            causalReachable.push(target.id)
            extraActive.push(target.id)
            queue.push(target.id)
          }
        }
      }
    }
    const activeCausal: string[] = []
    if (reachable.length > 0 && causalReachable.length > 0) {
      const writeSet = new Set(reachable)
      const canReachWrite = (startId: string): boolean => {
        const seen = new Set<string>([startId])
        const q = [startId]
        for (let head = 0; head < q.length; head += 1) {
          const cur = q[head]
          const outgoing = formulaEdgeIndex.outByNode.get(cur)
          if (!outgoing) continue
          for (const edge of outgoing) {
            if (writeSet.has(edge.toNodeId)) return true
            if (!seen.has(edge.toNodeId) && graph.nodes[edge.toNodeId]) {
              seen.add(edge.toNodeId)
              q.push(edge.toNodeId)
            }
          }
        }
        return false
      }
      for (const cid of causalReachable) {
        if (canReachWrite(cid)) activeCausal.push(cid)
      }
    }

    const orderedIds = topoSortNodeIds([...activeCausal, ...reachable], graph)
    const actions: RuleActionDraft[] = []
    const actionIds: string[] = []
    const writeSites: CompiledWriteSite[] = []
    const boundNodeIds = new Map<string, string>()
    const formulaCycles = dataCycleNodeIds(graph)
    const formulaReserved = collectReservedBindingNames(graph)
    for (const aid of orderedIds) {
      const node = graph.nodes[aid]
      if (!node) continue
      const hoisted = hoistSharedTransforms(
        graph,
        aid,
        boundNodeIds,
        ctx,
        formulaCycles,
        false,
        undefined,
        formulaReserved,
      )
      for (const pre of hoisted.preLets) {
        if (pre.kind !== 'let') continue
        boundNodeIds.set(pre.nodeId, pre.as)
        actions.push({
          kind: 'let',
          as: pre.as,
          value: pre.valueXml,
          trace: pre.trace,
        })
        actionIds.push(pre.nodeId)
        extraActive.push(pre.nodeId)
      }
      if (isCausalOperationNode(node)) {
        if (boundNodeIds.has(node.id)) continue
        const valueXml = compileCausalNodeToXml(node, { ...ctx, boundNodeIds })
        if (valueXml === '') continue
        const as = letBindingNameForNode(node.id, boundNodeIds, formulaReserved)
        boundNodeIds.set(node.id, as)
        actions.push({
          kind: 'let',
          as,
          value: valueXml,
          trace: traceMetaForNode(node, graph, values, catalog),
        })
        actionIds.push(aid)
        continue
      }
      const compiled = compileActionNode(
        node,
        graph,
        values,
        catalog,
        new Set(),
        boundNodeIds,
        compileProblems,
      )
      if (compiled) {
        const idx = actions.length
        actions.push(compiled)
        actionIds.push(aid)
        if (
          node.kind === 'set' ||
          node.kind === 'append' ||
          isReferenceWriteGate(graph, node, values)
        ) {
          writeSites.push({ nodeId: aid, actionIndex: idx })
        }
      }
    }
    const rootNode = rootId ? graph.nodes[rootId] : undefined
    const triggerNodes = rootNode
      ? [traceMetaForNode(rootNode, graph, values, catalog)]
      : undefined
    rules.push({
      on: '',
      if: [],
      actions,
      ...(triggerNodes ? { triggerNodes } : {}),
    })
    ruleNodeMap.push({
      triggerIds: rootId ? [rootId] : [],
      conditionIds: [],
      actionIds,
      ...(extraActive.length > 0 ? { extraActiveIds: extraActive } : {}),
      writeSites,
      callSites: [],
    })
  } else {
    const dag = compileRulesModeDag(graph, ctx)
    rules = dag.rules
    functions = dag.functions
    ruleNodeMap = dag.ruleNodeMap
    functionNodeMap = dag.functionNodeMap
  }

  const flow = serializeFlowGraph(graph)
  if (flow && loopTracePlans.size > 0) {
    const attachedIds: string[] = []
    for (const storedNode of flow.nodes) {
      const plan = loopTracePlans.get(storedNode.id)
      if (plan) {
        storedNode.data = { ...storedNode.data, trace_plan: plan }
        attachedIds.push(storedNode.id)
      }
    }
    if (attachedIds.length > 0) {
      const serialized = JSON.stringify(flow)
      const maxTraceBytes = MAX_FLOW_JSON_BYTES - flow.nodes.length * 4
      if (
        serialized.length * 3 > maxTraceBytes &&
        flowByteEncoder.encode(serialized).length > maxTraceBytes
      ) {
        for (const storedNode of flow.nodes) {
          if ('trace_plan' in storedNode.data) {
            const { trace_plan: _, ...rest } = storedNode.data
            storedNode.data = rest
          }
        }
      }
    }
  }
  const concurrency = normalizeConcurrencyPolicy(graph.concurrency)
  return {
    draft: {
      id: graph.id,
      name: graph.name,
      enabled: graph.enabled,
      ...(concurrency !== 'single' ? { concurrency } : {}),
      rules,
      ...(functions.length > 0 ? { functions } : {}),
      ...(flow ? { flow } : {}),
    },
    ruleNodeMap,
    functionNodeMap,
    compileProblems,
  }
}

export function compileFlowToRules(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): RulesDraft {
  return compileFlowWithMap(graph, values, catalog).draft
}
