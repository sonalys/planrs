<!--
  @component
  Right slide-over Node Inspector (DR-0077, FR-AUTO-229, FR-AUTO-233,
  FR-AUTO-234, FR-AUTO-236, FR-AUTO-237). Docked sidebar on desktop (>=1024px)
  and modal-like sheet overlay on narrow viewports (<1024px) with Escape dismiss.
  - Wire-first inputs: no `Available Data` pill wall; every data input port
    spawns/connects canvas Value blocks via pull-to-spawn wires or its inline
    `Connect a value…` button.
  - Singular-action block forms across Trigger, Value Source, Condition, Logic
    Gate, Transform/Plugin Query, and Action nodes.
-->
<script lang="ts">
  import { onMount } from 'svelte'
  import type { PluginCatalog } from '@/lib/api/plugins'
  import type { ExpressionLabels, ExpressionRule } from '@/lib/api/wasm'
  import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type {
    AutomationProblem,
    DslType,
    SchedulePreview,
    ScheduleTrigger,
  } from '@/lib/models/automations'
  import {
    availableDataPills,
    canMoveActionNode,
    type FlowGraph,
    type FlowNode,
    isSharedTriggerBranch,
    type LogicGateOp,
    MAX_EVENTS,
    MAX_FLOW_NODES,
    type TriggerNode,
    triggerScopeOf,
    upstreamTriggerIds,
    type ValueRef,
    valueSourceDisplayLabel,
  } from '@/lib/models/flowGraph'
  import ActionNodeForm from './ActionNodeForm.svelte'
  import ConditionNodeForm from './ConditionNodeForm.svelte'
  import FlowIcon, { type FlowIconName } from './FlowIcon.svelte'
  import LogicGateNodeForm from './LogicGateNodeForm.svelte'
  import type { FlowExpressionContext } from './SlotValueField.svelte'
  import TransformNodeForm from './TransformNodeForm.svelte'
  import TriggerNodeForm from './TriggerNodeForm.svelte'
  import ValueSourceNodeForm from './ValueSourceNodeForm.svelte'

  interface Props {
    node: FlowNode | null
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
    env: Record<string, DslType>
    labels: ExpressionLabels
    headerRule: ExpressionRule
    bodyRule: ExpressionRule
    problems: readonly AutomationProblem[]
    onhoverproblem?: (problem: AutomationProblem | null) => void
    canEdit: boolean
    preview?: (trigger: ScheduleTrigger) => SchedulePreview
    onupdate: (nodeId: string, updater: (node: FlowNode) => FlowNode) => void
    onremove: (nodeId: string) => void
    onmoveaction: (nodeId: string, direction: -1 | 1) => void
    onrebindvalue: (nodeId: string, ref: ValueRef) => void
    onsetgateop: (nodeId: string, op: LogicGateOp) => void
    onconnectports: (
      fromNodeId: string,
      fromPortId: string,
      toNodeId: string,
      toPortId: string,
    ) => void
    onrequestvalue?: (
      targetNodeId: string,
      targetPortId: string,
      anchor?: HTMLElement,
    ) => void
    ondisconnectedge: (edgeId: string) => void
    onaddconditiontogate: (gateNodeId: string) => void
    onaddsharedtrigger: (triggerNodeId: string) => void
    onsplittrigger: (triggerNodeId: string) => void
    onselectnode: (nodeId: string) => void
    onconvertformula?: () => void
    onclose: () => void
  }

  let {
    node,
    graph,
    values,
    catalog,
    env,
    labels,
    headerRule,
    bodyRule,
    problems,
    onhoverproblem,
    canEdit,
    preview,
    onupdate,
    onremove,
    onmoveaction,
    onrebindvalue,
    onsetgateop,
    onconnectports,
    onrequestvalue,
    ondisconnectedge,
    onaddconditiontogate,
    onaddsharedtrigger,
    onsplittrigger,
    onselectnode,
    onconvertformula,
    onclose,
  }: Props = $props()

  let narrowViewport = $state(false)

  onMount(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(max-width: 1023px)')
    narrowViewport = mq.matches
    const onChange = (event: MediaQueryListEvent) => {
      narrowViewport = event.matches
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  })

  // Escape closes the narrow-screen overlay drawer.
  $effect(() => {
    if (!node || !narrowViewport) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (
        (event.target instanceof HTMLElement && event.target.closest('dialog')) ||
        document.querySelector('dialog[open]')
      ) {
        return
      }
      event.preventDefault()
      onclose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  const pills = $derived(node ? availableDataPills(graph, node.id, values, catalog) : [])

  const sharedBranch = $derived.by(() => {
    if (!node) return false
    if (node.kind === 'trigger') {
      return triggerBranchMeta.isShared && !triggerBranchMeta.sharedSingleValue
    }
    return isSharedTriggerBranch(graph, node.id) && !triggerScopeOf(graph, node.id, values)
  })

  /** Graph-First reachability for Trigger inspector metadata (shared branches, plugin calls, event caps). */
  const triggerBranchMeta = $derived.by(() => {
    if (node?.kind !== 'trigger') {
      return {
        hasPluginCall: false,
        branchEventCount: 0,
        canAddSharedTrigger: false,
        canSplit: false,
        isShared: false,
        sharedSingleValue: false,
      }
    }
    // BFS downstream along `bool` (`When`) edges from this trigger
    const downstream = new Set<string>()
    const queue = [node.id]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const e of graph.edges) {
        if (e.kind === 'bool' && e.fromNodeId === cur && !downstream.has(e.toNodeId)) {
          downstream.add(e.toNodeId)
          queue.push(e.toNodeId)
        }
      }
    }
    const peerTriggerIds = new Set<string>([node.id])
    let hasPluginCall = false
    for (const nid of downstream) {
      const target = graph.nodes[nid]
      if (!target) continue
      for (const tid of upstreamTriggerIds(graph, nid)) {
        peerTriggerIds.add(tid)
      }
      if (
        target.kind === 'call' ||
        (target.kind === 'for_each' &&
          target.bodyNodeIds.some((bid) => graph.nodes[bid]?.kind === 'call'))
      ) {
        hasPluginCall = true
      }
    }
    // Also detect any plugin_query transform feeding downstream actions or their guards
    if (!hasPluginCall && downstream.size > 0) {
      const seenData = new Set<string>()
      const dataQueue = [...downstream]
      while (dataQueue.length > 0) {
        const cur = dataQueue.shift()
        if (cur === undefined || seenData.has(cur)) continue
        seenData.add(cur)
        const n = graph.nodes[cur]
        if (n?.kind === 'transform' && n.config.kind === 'plugin_query') {
          hasPluginCall = true
          break
        }
        for (const e of graph.edges) {
          if (e.toNodeId === cur && !seenData.has(e.fromNodeId)) {
            dataQueue.push(e.fromNodeId)
          }
        }
      }
    }

    let branchEventCount = 0
    let occupiedSlots = 0
    for (const tid of peerTriggerIds) {
      const tn = graph.nodes[tid]
      if (tn?.kind === 'trigger') {
        branchEventCount += tn.events.length
        occupiedSlots += Math.max(1, tn.events.length)
      }
    }
    const hasOutgoingWhen = graph.edges.some((e) => e.kind === 'bool' && e.fromNodeId === node.id)
    const canAddSharedTrigger =
      occupiedSlots < MAX_EVENTS && Object.keys(graph.nodes).length < MAX_FLOW_NODES
    const canSplit = peerTriggerIds.size > 1 && hasOutgoingWhen
    let sharedSingleValue = false
    if (peerTriggerIds.size > 1 && downstream.size > 0) {
      const firstDownstream = [...downstream][0]
      if (firstDownstream) {
        sharedSingleValue = triggerScopeOf(graph, firstDownstream, values) !== null
      }
    }
    return {
      hasPluginCall,
      branchEventCount,
      canAddSharedTrigger,
      canSplit,
      isShared: peerTriggerIds.size > 1,
      sharedSingleValue,
    }
  })

  const canDeleteNode = $derived.by(() => {
    if (!canEdit || !node) return false
    if (node.kind === 'formula_source') return false
    if (node.kind === 'trigger') {
      const rootCount = Object.values(graph.nodes).filter(
        (n) => n.kind === 'trigger' || n.kind === 'formula_source',
      ).length
      return rootCount > 1
    }
    return true
  })

  const loopItemName = $derived.by(() => {
    if (!node?.parentLoopId) return ''
    const parent = graph.nodes[node.parentLoopId]
    return parent?.kind === 'for_each' ? parent.item : ''
  })

  const exprContext = $derived<FlowExpressionContext>({
    env,
    labels,
    rule: bodyRule,
    item: loopItemName,
  })

  const headerContext = $derived<FlowExpressionContext>({
    env,
    labels,
    rule: headerRule,
    item: '',
  })

  const moveState = $derived.by(() => {
    if (!canEdit || !node) return { movable: false, canEarlier: false, canLater: false }
    const canEarlier = canMoveActionNode(graph, node.id, -1)
    const canLater = canMoveActionNode(graph, node.id, 1)
    return {
      movable: canEarlier || canLater,
      canEarlier,
      canLater,
    }
  })

  function iconFor(n: FlowNode): FlowIconName {
    switch (n.kind) {
      case 'trigger':
        return n.events.some((e) => e.kind === 'schedule') ? 'schedule' : 'trigger'
      case 'formula_source':
        return 'formula'
      case 'value_source':
        return 'value'
      case 'condition':
        return 'condition'
      case 'logic_gate':
        return 'gate'
      case 'transform':
        return n.config.kind === 'plugin_query'
          ? 'plugin'
          : n.config.kind === 'date_calc'
            ? 'schedule'
            : n.config.kind === 'string_op'
              ? 'text'
              : 'transform'
      case 'for_each':
        return 'loop'
      case 'set':
        return 'set'
      case 'append':
        return 'append'
      case 'call':
        return 'plugin'
    }
  }

  function titleFor(n: FlowNode): string {
    switch (n.kind) {
      case 'trigger':
        return 'Trigger'
      case 'formula_source':
        return 'Formula Inputs'
      case 'value_source':
        return valueSourceDisplayLabel(n, values, graph)
      case 'condition':
        return 'Condition'
      case 'logic_gate':
        return n.op === 'and'
          ? 'Match All (AND)'
          : n.op === 'or'
            ? 'Match Any (OR)'
            : 'NOT Gate'
      case 'transform':
        if (n.config.kind === 'plugin_query') {
          return (
            n.label?.trim() ||
            (n.config.pluginAlias && n.config.functionName
              ? `${n.config.pluginAlias}.${n.config.functionName}`
              : 'Plugin Query')
          )
        }
        return n.label?.trim() || 'Data Transform'
      case 'for_each':
        return 'For Each Loop'
      case 'set':
        return 'Set Value'
      case 'append':
        return 'Add to List'
      case 'call':
        return 'Plugin Call'
    }
  }
</script>

{#if node}
  {#if narrowViewport}
    <button
      type="button"
      class="flow-inspector-backdrop"
      aria-label="Close inspector"
      onclick={onclose}
    ></button>
  {/if}

  <aside
    class="flow-inspector"
    role={narrowViewport ? 'dialog' : undefined}
    aria-modal={narrowViewport ? 'true' : undefined}
    aria-label={`Inspector: ${titleFor(node)}`}
  >
    <header class="flow-inspector-header">
      <div class="flow-inspector-header-title">
        <FlowIcon name={iconFor(node)} size={16} />
        <h2>{titleFor(node)}</h2>
      </div>
      <div class="flow-node-actions">
        {#if moveState.movable}
          <button
            type="button"
            class="flow-node-action-btn"
            aria-label="Move step earlier"
            title="Move step earlier"
            disabled={!moveState.canEarlier}
            onclick={() => onmoveaction(node.id, -1)}
          >
            <FlowIcon name="arrow-up" size={13} />
          </button>
          <button
            type="button"
            class="flow-node-action-btn"
            aria-label="Move step later"
            title="Move step later"
            disabled={!moveState.canLater}
            onclick={() => onmoveaction(node.id, 1)}
          >
            <FlowIcon name="arrow-down" size={13} />
          </button>
        {/if}
        {#if canDeleteNode}
          <button
            type="button"
            class="flow-node-action-btn danger"
            aria-label={`Delete ${titleFor(node)}`}
            title="Delete block"
            onclick={() => onremove(node.id)}
          >
            <Icon name="trash" size={13} />
          </button>
        {/if}
        <button
          type="button"
          class="flow-node-action-btn"
          aria-label="Close inspector"
          title="Close inspector"
          onclick={onclose}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
    </header>

    <div class="flow-inspector-body">
      {#if problems.length > 0}
        <div class="flow-validation-banner" style="border-radius: var(--radius-md);">
          <strong>
            <Icon name="alert-circle" size={14} />
            <span>{problems.length === 1 ? '1 issue on this step' : `${problems.length} issues on this step`}</span>
          </strong>
          <ul class="flow-validation-list" style="margin: 0;">
            {#each problems as problem, idx (idx)}
              <li>
                <button
                  type="button"
                  class="flow-validation-item-btn"
                  onpointerenter={() => onhoverproblem?.(problem)}
                  onpointerleave={() => onhoverproblem?.(null)}
                  onfocus={() => onhoverproblem?.(problem)}
                  onblur={() => onhoverproblem?.(null)}
                  onclick={() => onhoverproblem?.(problem)}
                >
                  {problem.message}
                </button>
              </li>
            {/each}
          </ul>
        </div>
      {/if}

      {#if sharedBranch}
        <div class="flow-shared-branch-note" role="note">
          <FlowIcon name="info" size={13} />
          <span>
            Shared trigger branch: single-trigger outputs (<code>old</code>, <code>added</code>,
            <code>removed</code>, <code>edited</code>) require an exclusive trigger branch.
          </span>
        </div>
      {/if}

      {#if node.kind === 'trigger'}
        <TriggerNodeForm
          {node}
          {values}
          {headerContext}
          hasPluginCall={triggerBranchMeta.hasPluginCall}
          isSharedBranch={sharedBranch}
          branchEventCount={triggerBranchMeta.branchEventCount}
          canAddSharedTrigger={triggerBranchMeta.canAddSharedTrigger}
          disabled={!canEdit}
          {preview}
          onchange={(next: TriggerNode) => onupdate(node.id, () => next)}
          onaddsharedtrigger={graph.mode === 'rules'
            ? () => onaddsharedtrigger(node.id)
            : undefined}
          onsplittrigger={triggerBranchMeta.canSplit
            ? () => onsplittrigger(node.id)
            : undefined}
        />
      {:else if node.kind === 'formula_source'}
        <div class="flow-inspector-section">
          <span class="flow-inspector-label">Formula Mode</span>
          <p class="muted small" style="margin: 0;">
            A formula watches every value its steps read and recalculates automatically offline
            whenever any of them change.
          </p>
          {#if node.watches.length > 0}
            <ul class="flow-event-chips" aria-label="Auto-watched values">
              {#each node.watches as watched (watched)}
                <li class="flow-event-chip">{watched}</li>
              {/each}
            </ul>
          {/if}
          {#if canEdit && onconvertformula}
            <div>
              <button type="button" class="secondary small" onclick={onconvertformula}>
                Convert to Triggered Flow
              </button>
            </div>
          {/if}
        </div>
      {:else if node.kind === 'value_source'}
        <ValueSourceNodeForm
          {node}
          {graph}
          {values}
          {pills}
          {catalog}
          {exprContext}
          disabled={!canEdit}
          onrebind={(ref) => onrebindvalue(node.id, ref)}
          onchange={(next) => onupdate(node.id, () => next)}
          onconnect={(toNodeId, toPortId) => onconnectports(node.id, 'out', toNodeId, toPortId)}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onrequestvalue={onrequestvalue
            ? (portId, anchor) => onrequestvalue(node.id, portId, anchor)
            : undefined}
        />
      {:else if node.kind === 'condition'}
        <ConditionNodeForm
          {node}
          {graph}
          {values}
          {pills}
          {catalog}
          {exprContext}
          disabled={!canEdit}
          onchange={(row) => onupdate(node.id, (n) => (n.kind === 'condition' ? { ...n, row } : n))}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onrequestvalue={onrequestvalue
            ? (portId, anchor) => onrequestvalue(node.id, portId, anchor)
            : undefined}
        />
      {:else if node.kind === 'logic_gate'}
        <LogicGateNodeForm
          {node}
          {graph}
          {values}
          {catalog}
          disabled={!canEdit}
          onsetop={(op) => onsetgateop(node.id, op)}
          onconnectinput={(fromNodeId, toPortId) =>
            onconnectports(fromNodeId, 'out', node.id, toPortId)}
          ondisconnect={ondisconnectedge}
          onaddcondition={() => onaddconditiontogate(node.id)}
          {onselectnode}
        />
      {:else if node.kind === 'transform'}
        <TransformNodeForm
          {node}
          {graph}
          {values}
          {pills}
          {catalog}
          {exprContext}
          disabled={!canEdit}
          onchange={(next) => onupdate(node.id, () => next)}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onrequestvalue={onrequestvalue
            ? (portId, anchor) => onrequestvalue(node.id, portId, anchor)
            : undefined}
        />
      {:else}
        <ActionNodeForm
          {node}
          {graph}
          {values}
          {pills}
          {catalog}
          {exprContext}
          disabled={!canEdit}
          onchange={(next) => onupdate(node.id, () => next)}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onrequestvalue={onrequestvalue
            ? (portId, anchor) => onrequestvalue(node.id, portId, anchor)
            : undefined}
        />
      {/if}
    </div>
  </aside>
{/if}
