/**
 * DAG-native yellow-line traversal and shared-branch helper-function compiler
 * (`DR-0078`, `DR-0077`, `FR-AUTO-231`, `FR-AUTO-232`, `FR-AUTO-236`,
 * `FR-AUTO-237`): compiles `FlowGraph` into shape-2 `RulesDraft` + node map.
 */

import type { ExpressionValues } from './expressionValues'
import type { PluginCatalog } from './automations'
import {
  type CallNode,
  compareNodeIds,
  type CompiledCallSite,
  type CompiledFunctionNodeMap,
  type CompiledRuleNodeMap,
  type CompiledWriteSite,
  directPureGuardEntries,
  effectiveActionTarget,
  effectivePortSlot,
  findLoopEndNode,
  findLoopStartNode,
  type FlowGraph,
  type FlowNode,
  type ForEachNode,
  type GuardInputRef,
  logicGateInputEntries,
  nodeHasUpstreamTrigger,
  serializeFlowGraph,
  type SlotValue,
  type TriggerEvent,
  type TriggerNode,
  type ValueRef,
} from './flowCatalog'
import {
  MAX_FUNCTIONS,
  type RuleActionDraft,
  type RuleDraft,
  type RuleFunctionDraft,
  type RulesDraft,
} from './rulesDraft'
import {
  compileBoolNodeInner,
  type CompileCtx,
  compileHeaderToXml,
  compileSlotInner,
  compileSlotToXml,
  escapeXmlText,
  wrapCodeXml,
} from './flowCompileCodec'

/**
 * Resolves the compiled inner action order of a `ForEachNode` (`FR-AUTO-253`):
 * follows the `bool` execution chain starting from `loop_start:run`, excludes
 * anchored `loop_start`/`loop_end` nodes, and falls back to remaining inner
 * action nodes in `bodyNodeIds` order.
 */
function orderedForEachActionIds(
  loop: ForEachNode,
  graph: FlowGraph,
): string[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  const isInnerAction = (n: FlowNode | undefined): boolean =>
    Boolean(
      n &&
        n.parentLoopId === loop.id &&
        (n.kind === 'set' || n.kind === 'append' || n.kind === 'call'),
    )

  const startNode = findLoopStartNode(graph, loop.id)
  if (startNode) {
    const queue: string[] = []
    const visitedWalk = new Set<string>([startNode.id])
    for (const edge of graph.edges) {
      if (
        edge.kind === 'bool' &&
        edge.fromNodeId === startNode.id &&
        edge.fromPortId === 'run' &&
        !visitedWalk.has(edge.toNodeId)
      ) {
        visitedWalk.add(edge.toNodeId)
        queue.push(edge.toNodeId)
      }
    }
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      const cn = graph.nodes[cur]
      if (!cn || cn.parentLoopId !== loop.id) continue
      if (cn.kind === 'loop_start' || cn.kind === 'loop_end') continue
      if (isInnerAction(cn) && !seen.has(cn.id)) {
        seen.add(cn.id)
        ordered.push(cn.id)
      }
      for (const edge of graph.edges) {
        if (
          edge.kind === 'bool' &&
          edge.fromNodeId === cur &&
          !visitedWalk.has(edge.toNodeId)
        ) {
          visitedWalk.add(edge.toNodeId)
          queue.push(edge.toNodeId)
        }
      }
    }
  }

  for (const bid of loop.bodyNodeIds) {
    if (bid === loop.id || seen.has(bid)) continue
    const bn = graph.nodes[bid]
    if (isInnerAction(bn)) {
      seen.add(bid)
      ordered.push(bid)
    }
  }
  return ordered
}

function compileActionNode(
  node: FlowNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: ReadonlySet<string> = new Set(),
): RuleActionDraft | null {
  if (visited.has(node.id)) return null
  switch (node.kind) {
    case 'set':
    case 'append': {
      const target = effectiveActionTarget(graph, node, values)
      const valueSlot = effectivePortSlot(graph, node.id, 'value', node.value)
      return {
        kind: node.kind,
        target,
        value: compileSlotToXml(valueSlot, graph, catalog, values),
      }
    }
    case 'for_each': {
      const loop = node as ForEachNode
      const nextVisited = new Set(visited)
      nextVisited.add(loop.id)
      const listSlot = effectivePortSlot(graph, loop.id, 'list', loop.list)
      const actions = orderedForEachActionIds(loop, graph)
        .filter((bid) => !nextVisited.has(bid))
        .map((bid) => graph.nodes[bid])
        .filter((n): n is FlowNode => Boolean(n))
        .map((n) => compileActionNode(n, graph, values, catalog, nextVisited))
        .filter((a): a is RuleActionDraft => a !== null)
      return {
        kind: 'for_each',
        list: compileSlotToXml(listSlot, graph, catalog, values),
        item: loop.item || 'item',
        actions,
      }
    }
    case 'call': {
      const call = node as CallNode
      if (call.rawXml !== undefined) {
        return { kind: 'call', value: call.rawXml, as: call.as }
      }
      if (!call.pluginAlias || !call.functionName) {
        return { kind: 'call', value: '', as: call.as }
      }
      const plugin = catalog?.plugins.find((p) => p.alias === call.pluginAlias)
      const fn = plugin?.functions.find((f) => f.name === call.functionName)
      let maxWiredArg = -1
      for (const e of graph.edges) {
        if (e.kind !== 'data' || e.toNodeId !== call.id) continue
        const m = /^arg:(\d+)$/.exec(e.toPortId)
        if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
      }
      const argCount = fn
        ? fn.params.length
        : Math.max(call.args.length, maxWiredArg + 1)
      const ctx: CompileCtx = { graph, visited: new Set(), values, catalog }
      const renderedArgs: string[] = []
      for (let i = 0; i < argCount; i += 1) {
        const slot = effectivePortSlot(graph, call.id, `arg:${i}`, call.args[i])
        const compiled = compileSlotInner(slot, ctx)
        if (!compiled) {
          return { kind: 'call', value: '', as: call.as }
        }
        renderedArgs.push(compiled)
      }
      const xml = wrapCodeXml(
        `${escapeXmlText(call.pluginAlias)}.${escapeXmlText(call.functionName)}(${renderedArgs.join(', ')})`,
      )
      return { kind: 'call', value: xml, as: call.as }
    }
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// DAG-native yellow-line traversal & shared-branch function compiler (DR-0078)
// ---------------------------------------------------------------------------

function isTopLevelAction(node: FlowNode | undefined): boolean {
  if (!node || node.parentLoopId) return false
  return (
    node.kind === 'set' ||
    node.kind === 'append' ||
    node.kind === 'for_each' ||
    node.kind === 'call'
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
      } else if (cfg.kind === 'plugin_query') {
        for (const arg of cfg.args) collectSlotTransformIds(arg, out)
      }
      break
    }
    case 'for_each':
    case 'map_list':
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
    default:
      break
  }
  return [...out]
}

/**
 * Collects all boolean guard entries wired into a `plugin_query` node's `When`
 * (`gate`) port (including upstream conditions along a trigger-bearing chain)
 * in upstream-first execution order (`FR-AUTO-257`).
 */
function collectPluginQueryGateGuards(
  graph: FlowGraph,
  pqId: string,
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
  const walkGate = (targetId: string): void => {
    for (const edge of graph.edges) {
      if (edge.kind !== 'bool' || edge.toNodeId !== targetId) continue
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
        if (src.op === 'not') {
          pushGuard({ nodeId: src.id, negated: false })
        } else if (src.op === 'and') {
          if (!nodeHasUpstreamTrigger(graph, src.id)) {
            pushGuard({ nodeId: src.id, negated: false })
          } else if (!visitedNodes.has(src.id)) {
            visitedNodes.add(src.id)
            for (const inp of logicGateInputEntries(graph, src.id)) {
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
                walkGate(inpNode.id)
              }
            }
          }
        } else if (src.op === 'or' && !nodeHasUpstreamTrigger(graph, src.id)) {
          pushGuard({ nodeId: src.id, negated: false })
        }
      } else if (isTopLevelAction(src) && !visitedNodes.has(src.id)) {
        visitedNodes.add(src.id)
        walkGate(src.id)
      }
    }
  }
  walkGate(pqId)
  return out
}

/**
 * Collects all `When` (`gate`) guards from any top-level `plugin_query` nodes
 * transitively consumed by `nodeId` so guarded plugin queries never execute
 * when their `When` condition is false (`FR-AUTO-257`).
 */
function collectConsumedPluginQueryGuards(
  graph: FlowGraph,
  nodeId: string,
): { guards: GuardInputRef[]; pqIds: string[] } {
  const visited = new Set<string>([nodeId])
  const queue = [nodeId]
  const pqIds: string[] = []
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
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
    for (const edge of graph.edges) {
      if (edge.kind === 'data' && edge.toNodeId === cur) {
        enqueue(edge.fromNodeId)
      }
    }
    for (const txId of collectInlineTransformIdsOfNode(node)) {
      enqueue(txId)
    }
    if (node.kind === 'for_each') {
      for (const bid of node.bodyNodeIds) enqueue(bid)
    } else if (node.kind === 'map_list') {
      const endNode = findLoopEndNode(graph, node.id)
      if (endNode) enqueue(endNode.id)
    }
  }

  const guards: GuardInputRef[] = []
  const seen = new Set<string>()
  for (const pqId of pqIds.sort(compareNodeIds)) {
    for (const g of collectPluginQueryGateGuards(graph, pqId)) {
      const key = guardRefKey(g)
      if (!seen.has(key)) {
        seen.add(key)
        guards.push(g)
      }
    }
  }
  return { guards, pqIds }
}

/**
 * Expands top-level guard roots into ordered shape-2 `rule.if` entries by
 * flattening positive top-level `AND` gates that have >= 1 wired input.
 */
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

  // Record ordering constraint `a -> b` when node `a` reaches node `b` along `bool`
  // or `data` edges (e.g. `A1.then -> A2.gate` or `Call.result -> Set.value`).
  for (const fromId of nodeIds) {
    const visited = new Set<string>([fromId])
    const queue = [fromId]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const edge of graph.edges) {
        if (edge.fromNodeId !== cur) continue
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
      conditionXml: string
      nodeId: string
      whenTrue: IrAction[]
      whenFalse: IrAction[]
      extraActiveIds: string[]
    }
  | {
      kind: 'invoke'
      function: string
      entryNodeId: string
    }

interface EntryGroup {
  triggerIds: string[]
  rootTargets: string[]
}

function collectActionWriteAndCallIds(
  node: FlowNode,
  graph: FlowGraph,
): { writeNodeIds: string[]; callNodeIds: string[] } {
  const writeNodeIds: string[] = []
  const callNodeIds: string[] = []
  if (node.kind === 'set' || node.kind === 'append') {
    writeNodeIds.push(node.id)
  } else if (node.kind === 'call') {
    callNodeIds.push(node.id)
  } else if (node.kind === 'for_each') {
    for (const bid of orderedForEachActionIds(node, graph)) {
      const bn = graph.nodes[bid]
      if (!bn) continue
      if (bn.kind === 'set' || bn.kind === 'append') writeNodeIds.push(bn.id)
      else if (bn.kind === 'call') callNodeIds.push(bn.id)
    }
  }
  return { writeNodeIds, callNodeIds }
}

function compileGuardEntriesToXmlList(
  entries: readonly GuardInputRef[],
  ctx: CompileCtx,
): { conditions: string[]; conditionIds: string[] } {
  const conditions: string[] = []
  const conditionIds: string[] = []
  for (const entry of entries) {
    const node = ctx.graph.nodes[entry.nodeId]
    if (!node) continue
    const xml =
      !entry.negated && node.kind === 'condition' && node.row.kind === 'expr'
        ? node.row.xml
        : wrapCodeXml(
            compileBoolNodeInner(
              entry.nodeId,
              ctx,
              null,
              new Set(),
              entry.negated,
            ),
          )
    if (xml !== '') {
      conditions.push(xml)
      conditionIds.push(entry.nodeId)
    }
  }
  return { conditions, conditionIds }
}

function compileGuardEntriesAsSingleXml(
  entries: readonly GuardInputRef[],
  ctx: CompileCtx,
): string {
  if (entries.length === 0) return ''
  if (entries.length === 1) {
    const entry = entries[0]
    const node = ctx.graph.nodes[entry.nodeId]
    if (!node) return ''
    return !entry.negated &&
      node.kind === 'condition' &&
      node.row.kind === 'expr'
      ? node.row.xml
      : wrapCodeXml(
          compileBoolNodeInner(
            entry.nodeId,
            ctx,
            null,
            new Set(),
            entry.negated,
          ),
        )
  }
  const parts: string[] = []
  for (const entry of entries) {
    const inner = compileBoolNodeInner(
      entry.nodeId,
      ctx,
      'and',
      new Set(),
      entry.negated,
    )
    if (inner !== '') parts.push(inner)
  }
  return parts.length > 0 ? wrapCodeXml(parts.join(' &amp;&amp; ')) : ''
}

function dedupeSiblingIr(items: readonly IrAction[]): IrAction[] {
  const out: IrAction[] = []
  const seenInvokes = new Set<string>()
  for (const item of items) {
    if (item.kind === 'invoke') {
      if (seenInvokes.has(item.function)) continue
      seenInvokes.add(item.function)
    }
    out.push(item)
  }
  return out
}

function appendExtraActive(
  items: IrAction[],
  extraIds: readonly string[],
): IrAction[] {
  if (extraIds.length === 0 || items.length === 0) return items
  const first = items[0]
  if (first.kind === 'action' || first.kind === 'if') {
    const merged = [...first.extraActiveIds]
    for (const id of extraIds) {
      if (!merged.includes(id)) merged.push(id)
    }
    return [{ ...first, extraActiveIds: merged }, ...items.slice(1)]
  }
  return items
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
      return { kind: 'invoke', function: item.function }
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
      condition: item.conditionXml,
      actions: loweredThen,
      ...(loweredElse.length > 0 ? { elseActions: loweredElse } : {}),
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

function compileRulesModeDag(
  graph: FlowGraph,
  ctx: CompileCtx,
): {
  rules: RuleDraft[]
  functions: RuleFunctionDraft[]
  ruleNodeMap: CompiledRuleNodeMap[]
  functionNodeMap: Record<string, CompiledFunctionNodeMap>
} {
  const triggers = Object.values(graph.nodes)
    .filter((n): n is TriggerNode => n.kind === 'trigger' && !n.parentLoopId)
    .sort((a, b) => compareNodeIds(a.id, b.id))

  // Top-level yellow (`bool`) adjacency preserving `fromPortId` (`out`, `else`, `then`)
  const boolOut = new Map<
    string,
    Array<{ toNodeId: string; fromPortId: string }>
  >()
  const boolIn = new Map<
    string,
    Array<{ fromNodeId: string; fromPortId: string }>
  >()
  for (const edge of graph.edges) {
    if (edge.kind !== 'bool') continue
    const fromN = graph.nodes[edge.fromNodeId]
    const toN = graph.nodes[edge.toNodeId]
    if (!fromN || !toN || fromN.parentLoopId || toN.parentLoopId) continue
    const outList = boolOut.get(edge.fromNodeId) ?? []
    if (
      !outList.some(
        (e) => e.toNodeId === edge.toNodeId && e.fromPortId === edge.fromPortId,
      )
    ) {
      outList.push({ toNodeId: edge.toNodeId, fromPortId: edge.fromPortId })
      boolOut.set(edge.fromNodeId, outList)
    }
    const inList = boolIn.get(edge.toNodeId) ?? []
    if (
      !inList.some(
        (e) =>
          e.fromNodeId === edge.fromNodeId && e.fromPortId === edge.fromPortId,
      )
    ) {
      inList.push({ fromNodeId: edge.fromNodeId, fromPortId: edge.fromPortId })
      boolIn.set(edge.toNodeId, inList)
    }
  }

  // Detect single-input `NOT` gates directly after a `ConditionNode` so `Cond -> NOT -> X`
  // compiles directly into `Cond`'s `Not match` (`else`) branch (and `Cond.else -> NOT -> X` into `Match`).
  const isSingleInputNotFrom = (gateId: string, condId: string): boolean => {
    const gate = graph.nodes[gateId]
    if (gate?.kind !== 'logic_gate' || gate.op !== 'not') return false
    const incoming = boolIn.get(gateId) ?? []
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
    for (const edge of boolOut.get(condId) ?? []) {
      const isElse = edge.fromPortId === 'else'
      if (isSingleInputNotFrom(edge.toNodeId, condId)) {
        bypassedNotIds.push(edge.toNodeId)
        for (const afterNot of boolOut.get(edge.toNodeId) ?? []) {
          pushUnique(isElse ? matchTargets : elseTargets, afterNot.toNodeId)
        }
      } else {
        pushUnique(isElse ? elseTargets : matchTargets, edge.toNodeId)
      }
    }
    return { matchTargets, elseTargets, bypassedNotIds }
  }

  /**
   * Resolves downstream top-level control-flow targets driven by a `When`-wired
   * `plugin_query`'s data outputs when those targets do not already carry their
   * own `bool` upstream trigger (`FR-AUTO-257`).
   */
  const findPluginQueryFlowTargets = (pqId: string): string[] => {
    const targets: string[] = []
    const seenTargets = new Set<string>()
    const visited = new Set<string>([pqId])
    const queue = [pqId]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const edge of graph.edges) {
        if (edge.kind !== 'data' || edge.fromNodeId !== cur) continue
        const toNode = graph.nodes[edge.toNodeId]
        if (!toNode) continue
        const topTarget = toNode.parentLoopId
          ? graph.nodes[toNode.parentLoopId]
          : toNode
        if (!topTarget || topTarget.parentLoopId) continue
        if (
          topTarget.kind === 'condition' ||
          topTarget.kind === 'logic_gate' ||
          isTopLevelAction(topTarget)
        ) {
          if (
            !nodeHasUpstreamTrigger(graph, topTarget.id) &&
            !seenTargets.has(topTarget.id)
          ) {
            seenTargets.add(topTarget.id)
            targets.push(topTarget.id)
          }
          continue
        }
        const nextId =
          topTarget.kind === 'map_list' ? topTarget.id : toNode.id
        if (!visited.has(nextId)) {
          visited.add(nextId)
          queue.push(nextId)
        }
      }
    }
    return targets.sort(compareNodeIds)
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
    if (isTopLevelPluginQuery(node)) {
      return findPluginQueryFlowTargets(nodeId).map((toNodeId) => ({
        toNodeId,
        branch: 'out',
      }))
    }
    if (node.kind === 'logic_gate' || isTopLevelAction(node)) {
      return (boolOut.get(nodeId) ?? []).map((e) => ({
        toNodeId: e.toNodeId,
        branch: e.fromPortId,
      }))
    }
    return []
  }

  // Step 1: Group triggers with identical non-empty direct target sets into one `on` entry point.
  // Two triggers sharing 100% of their outgoing roots (e.g. `T1 -> OR -> Set`, `T2 -> OR -> Set`)
  // emit one `on T1, T2 { ... }` block; triggers with any distinct branches keep separate `on` blocks
  // and share converged downstream branches via non-recursive `fn branch_N()` helpers.
  const entryGroups: EntryGroup[] = []
  const groupByTargetSig = new Map<string, EntryGroup>()
  for (const trigger of triggers) {
    const rawDirect = [
      ...new Set((boolOut.get(trigger.id) ?? []).map((e) => e.toNodeId)),
    ].sort(compareNodeIds)
    if (rawDirect.length === 0) continue
    // Drop `plugin_query` roots that have no independent flow targets when sibling roots exist,
    // so `Trigger -> PQ.gate` + `Trigger -> Set.gate` keeps Trigger grouping identical.
    const prunedDirect = rawDirect.filter(
      (id) =>
        !isTopLevelPluginQuery(graph.nodes[id]) ||
        findPluginQueryFlowTargets(id).length > 0,
    )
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

  // Step 2: Reachability, `hasReachableAction`, and control-flow incoming branch count (`entryEdgeCount`).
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
    if (isTopLevelAction(node)) {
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

  // Step 3: Identify convergence nodes (`entryEdgeCount > 1` with reachable actions) to extract as
  // non-recursive helper functions (`fn branch_1()`, ...), ordered callee-first topologically.
  const candidateEntries = discoveryOrder.filter(
    (id) => (entryEdgeCount.get(id) ?? 0) > 1 && hasReachableAction(id),
  )

  // Post-order DFS over reachable nodes to order extracted functions callee-first.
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
  const extractedEntries = calleeFirstEntries.slice(0, MAX_FUNCTIONS)
  extractedEntries.forEach((entryId, idx) => {
    extractedFnByNodeId.set(entryId, `branch_${idx + 1}`)
  })

  // Step 4: Recursive yellow-line DAG compiler into structured `IrAction[]`.
  const wrapPureGuards = (
    pureGuards: readonly GuardInputRef[],
    body: IrAction[],
    anchorNodeId: string,
    extraActive: readonly string[],
  ): IrAction[] => {
    if (body.length === 0) return []
    if (pureGuards.length === 0) return appendExtraActive(body, extraActive)
    const expanded = expandGuardRootsToEntries(graph, pureGuards)
    const conditionXml = compileGuardEntriesAsSingleXml(expanded, ctx)
    const guardIds = expanded.map((g) => g.nodeId)
    if (conditionXml === '') {
      return appendExtraActive(body, [...extraActive, ...guardIds])
    }
    return [
      {
        kind: 'if',
        guardEntries: expanded,
        conditionXml,
        nodeId: expanded[0]?.nodeId ?? anchorNodeId,
        whenTrue: body,
        whenFalse: [],
        extraActiveIds: [...extraActive, ...guardIds],
      },
    ]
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

  const compileTargets = (
    targetIds: readonly string[],
    pathStack: ReadonlySet<string>,
    activeGuards: ReadonlySet<string> = new Set(),
  ): IrAction[] => {
    const ordered = topoSortNodeIds(
      [...new Set(targetIds)].sort(compareNodeIds),
      graph,
    )
    const out: IrAction[] = []
    for (const tid of ordered) {
      out.push(...compileFlowNode(tid, true, pathStack, activeGuards))
    }
    return dedupeSiblingIr(out)
  }

  const compileFlowNode = (
    nodeId: string,
    allowFnCall: boolean,
    pathStack: ReadonlySet<string>,
    activeGuards: ReadonlySet<string> = new Set(),
  ): IrAction[] => {
    if (pathStack.has(nodeId)) return []
    const fnName = extractedFnByNodeId.get(nodeId)
    if (allowFnCall && fnName) {
      return [{ kind: 'invoke', function: fnName, entryNodeId: nodeId }]
    }
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId) return []

    const nextPath = new Set(pathStack)
    nextPath.add(nodeId)

    if (isTopLevelPluginQuery(node)) {
      const ownPure = mergeDistinctGuards(
        directPureGuardEntries(graph, node.id),
        [],
        activeGuards,
      )
      const targets = findPluginQueryFlowTargets(node.id)
      if (targets.length === 0) return []
      const nextActive = new Set(activeGuards)
      for (const g of expandGuardRootsToEntries(graph, ownPure)) {
        nextActive.add(guardRefKey(g))
      }
      const body = compileTargets(targets, nextPath, nextActive)
      return wrapPureGuards(ownPure, body, node.id, [node.id])
    }

    if (node.kind === 'condition') {
      const { matchTargets, elseTargets, bypassedNotIds } =
        resolveConditionOutgoing(node.id)
      const pqInfo = collectConsumedPluginQueryGuards(graph, node.id)
      const ownPure = mergeDistinctGuards(
        directPureGuardEntries(graph, node.id),
        pqInfo.guards,
        activeGuards,
      )
      const baseActive = new Set(activeGuards)
      for (const g of expandGuardRootsToEntries(graph, ownPure)) {
        baseActive.add(guardRefKey(g))
      }
      const thenActive = new Set(baseActive)
      thenActive.add(guardRefKey({ nodeId: node.id, negated: false }))
      const elseActive = new Set(baseActive)
      elseActive.add(guardRefKey({ nodeId: node.id, negated: true }))
      const thenIr = compileTargets(matchTargets, nextPath, thenActive)
      const elseIr = compileTargets(elseTargets, nextPath, elseActive)
      if (thenIr.length === 0 && elseIr.length === 0) return []

      const condXml =
        node.row.kind === 'expr'
          ? node.row.xml
          : wrapCodeXml(
              compileBoolNodeInner(node.id, ctx, null, new Set(), false),
            )
      const extraBase = [node.id, ...bypassedNotIds, ...pqInfo.pqIds]

      let branchIr: IrAction[]
      if (condXml === '') {
        if (elseIr.length === 0) {
          branchIr = appendExtraActive(thenIr, extraBase)
        } else {
          branchIr = [
            {
              kind: 'if',
              guardEntries: [{ nodeId: node.id, negated: false }],
              conditionXml: '',
              nodeId: node.id,
              whenTrue: thenIr,
              whenFalse: elseIr,
              extraActiveIds: extraBase,
            },
          ]
        }
      } else if (thenIr.length === 0 && elseIr.length > 0) {
        const negXml = wrapCodeXml(
          compileBoolNodeInner(node.id, ctx, null, new Set(), true),
        )
        branchIr = [
          {
            kind: 'if',
            guardEntries: [{ nodeId: node.id, negated: true }],
            conditionXml: negXml,
            nodeId: node.id,
            whenTrue: elseIr,
            whenFalse: [],
            extraActiveIds: extraBase,
          },
        ]
      } else {
        branchIr = [
          {
            kind: 'if',
            guardEntries: [{ nodeId: node.id, negated: false }],
            conditionXml: condXml,
            nodeId: node.id,
            whenTrue: thenIr,
            whenFalse: elseIr,
            extraActiveIds: extraBase,
          },
        ]
      }
      return wrapPureGuards(ownPure, branchIr, node.id, extraBase)
    }

    if (node.kind === 'logic_gate') {
      const nextIds = (boolOut.get(node.id) ?? []).map((e) => e.toNodeId)
      if (node.op === 'and') {
        const pureInputs = mergeDistinctGuards(
          logicGateInputEntries(graph, node.id).filter(
            (entry) => !nodeHasUpstreamTrigger(graph, entry.nodeId),
          ),
          [],
          activeGuards,
        )
        const nextActive = new Set(activeGuards)
        for (const g of expandGuardRootsToEntries(graph, pureInputs)) {
          nextActive.add(guardRefKey(g))
        }
        const body = compileTargets(nextIds, nextPath, nextActive)
        if (body.length === 0) return []
        return wrapPureGuards(pureInputs, body, node.id, [node.id])
      }
      const body = compileTargets(nextIds, nextPath, activeGuards)
      if (body.length === 0) return []
      return appendExtraActive(body, [node.id])
    }

    if (isTopLevelAction(node)) {
      const pqInfo = collectConsumedPluginQueryGuards(graph, node.id)
      const ownPure = mergeDistinctGuards(
        directPureGuardEntries(graph, node.id),
        pqInfo.guards,
        activeGuards,
      )
      const nextActive = new Set(activeGuards)
      for (const g of expandGuardRootsToEntries(graph, ownPure)) {
        nextActive.add(guardRefKey(g))
      }
      const compiled = compileActionNode(node, graph, ctx.values, ctx.catalog)
      const nextIds = (boolOut.get(node.id) ?? []).map((e) => e.toNodeId)
      const tail = compileTargets(nextIds, nextPath, nextActive)
      const seq: IrAction[] = []
      if (compiled) {
        const { writeNodeIds, callNodeIds } = collectActionWriteAndCallIds(
          node,
          graph,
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
      return wrapPureGuards(ownPure, dedupeSiblingIr(seq), node.id, [
        node.id,
        ...pqInfo.pqIds,
      ])
    }

    return []
  }

  // Step 5: Emit helper functions in callee-first topological order.
  const functions: RuleFunctionDraft[] = []
  const functionNodeMap: Record<string, CompiledFunctionNodeMap> = {}
  for (const entryId of extractedEntries) {
    const fnName = extractedFnByNodeId.get(entryId)
    if (!fnName) continue
    const bodyIr = compileFlowNode(entryId, false, new Set())
    const lowered = lowerIrActions(bodyIr, functionNodeMap, fnName)
    if (lowered.actions.length === 0) {
      extractedFnByNodeId.delete(entryId)
      continue
    }
    functions.push({ name: fnName, actions: lowered.actions })
    functionNodeMap[fnName] = {
      name: fnName,
      entryNodeId: entryId,
      actionIds: lowered.actionIds,
      extraActiveIds: [
        entryId,
        ...lowered.extraActiveIds.filter((id) => id !== entryId),
      ],
      writeSites: lowered.writeSites,
      callSites: lowered.callSites,
    }
  }

  // Step 6: Emit one `RuleDraft` (`on … { … }`) per Trigger EntryGroup.
  const rules: RuleDraft[] = []
  const ruleNodeMap: CompiledRuleNodeMap[] = []
  for (const group of entryGroups) {
    let bodyIr = compileTargets(group.rootTargets, new Set(group.triggerIds))
    if (bodyIr.length === 0) continue

    // Lift an unambiguous outermost single-branch guard (`if C { ... }` with no `else`)
    // into `rule.if` so simple 1-path rules preserve shape-2 `rule.if` and identical Rhai.
    const liftedGuards: GuardInputRef[] = []
    const liftedExtraActive: string[] = []
    while (
      bodyIr.length === 1 &&
      bodyIr[0].kind === 'if' &&
      bodyIr[0].whenFalse.length === 0 &&
      bodyIr[0].conditionXml !== '' &&
      bodyIr[0].guardEntries.length > 0
    ) {
      const topIf = bodyIr[0]
      liftedGuards.push(...topIf.guardEntries)
      liftedExtraActive.push(topIf.nodeId, ...topIf.extraActiveIds)
      bodyIr = topIf.whenTrue
    }

    const { conditions, conditionIds } = compileGuardEntriesToXmlList(
      liftedGuards,
      ctx,
    )
    const lowered = lowerIrActions(bodyIr, functionNodeMap)
    if (lowered.actions.length === 0) continue

    const allEvents: TriggerEvent[] = []
    for (const tid of group.triggerIds) {
      const tn = graph.nodes[tid]
      if (tn?.kind === 'trigger') allEvents.push(...tn.events)
    }
    const on = compileHeaderToXml(allEvents)
    const extraActive = [
      ...new Set([...liftedExtraActive, ...lowered.extraActiveIds]),
    ]
    rules.push({ on, if: conditions, actions: lowered.actions })
    ruleNodeMap.push({
      triggerIds: [...group.triggerIds],
      conditionIds,
      actionIds: lowered.actionIds,
      ...(extraActive.length > 0 ? { extraActiveIds: extraActive } : {}),
      writeSites: lowered.writeSites,
      callSites: lowered.callSites,
    })
  }

  // When NO trigger is connected to any action yet, emit empty-action trigger
  // rules so Rust WASM validates cron/headers and reports missing actions live.
  if (rules.length === 0) {
    for (const trigger of triggers) {
      rules.push({
        on: compileHeaderToXml(trigger.events),
        if: [],
        actions: [],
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

/**
 * Compiles a Graph-First `FlowGraph` one-way into canonical shape-2 `RulesDraft`
 * (including optional acyclic `functions[]` and persisted `flow: serializeFlowGraph(graph)`)
 * PLUS `ruleNodeMap` and `functionNodeMap` for routing Rust WASM diagnostics back to exact
 * canvas nodes (DR-0077, DR-0078, FR-AUTO-240–FR-AUTO-243).
 */
export function compileFlowWithMap(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): {
  draft: RulesDraft
  ruleNodeMap: CompiledRuleNodeMap[]
  functionNodeMap: Record<string, CompiledFunctionNodeMap>
} {
  let rules: RuleDraft[] = []
  let functions: RuleFunctionDraft[] = []
  let ruleNodeMap: CompiledRuleNodeMap[] = []
  let functionNodeMap: Record<string, CompiledFunctionNodeMap> = {}
  const ctx: CompileCtx = { graph, visited: new Set(), values, catalog }

  if (graph.mode === 'formula') {
    const formulaNodes = Object.values(graph.nodes)
      .filter((n) => n.kind === 'formula_source' && !n.parentLoopId)
      .sort((a, b) => compareNodeIds(a.id, b.id))
    const rootId = formulaNodes[0]?.id

    const reachable: string[] = []
    if (rootId) {
      const visited = new Set<string>([rootId])
      const queue = [rootId]
      while (queue.length > 0) {
        const cur = queue.shift()
        if (cur === undefined) break
        for (const edge of graph.edges) {
          if (edge.kind !== 'bool' || edge.fromNodeId !== cur) continue
          if (visited.has(edge.toNodeId)) continue
          const target = graph.nodes[edge.toNodeId]
          if (!target || target.parentLoopId) continue
          if (target.kind === 'set') {
            visited.add(target.id)
            reachable.push(target.id)
            queue.push(target.id)
          }
        }
      }
    }

    const orderedIds = topoSortNodeIds(reachable, graph)
    const actions: RuleActionDraft[] = []
    const actionIds: string[] = []
    const writeSites: CompiledWriteSite[] = []
    for (const aid of orderedIds) {
      const node = graph.nodes[aid]
      if (!node) continue
      const compiled = compileActionNode(node, graph, values, catalog)
      if (compiled) {
        const idx = actions.length
        actions.push(compiled)
        actionIds.push(aid)
        if (node.kind === 'set' || node.kind === 'append') {
          writeSites.push({ nodeId: aid, actionIndex: idx })
        }
      }
    }
    rules.push({ on: '', if: [], actions })
    ruleNodeMap.push({
      triggerIds: rootId ? [rootId] : [],
      conditionIds: [],
      actionIds,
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
  return {
    draft: {
      id: graph.id,
      name: graph.name,
      enabled: graph.enabled,
      rules,
      ...(functions.length > 0 ? { functions } : {}),
      ...(flow ? { flow } : {}),
    },
    ruleNodeMap,
    functionNodeMap,
  }
}

/**
 * Compiles a Graph-First `FlowGraph` one-way into a canonical shape-2
 * `RulesDraft` ready for live Rust WASM analysis (`analyzeAutomation`) and
 * CRDT persistence (`automationFromRulesDraft` with `flow` attached).
 */
export function compileFlowToRules(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): RulesDraft {
  return compileFlowWithMap(graph, values, catalog).draft
}
