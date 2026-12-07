<!--
  @component
  Right slide-over Node Inspector & Data-Mapping Drawer (DR-0077, FR-AUTO-229,
  FR-AUTO-233, FR-AUTO-234, FR-AUTO-236, FR-AUTO-237). Docked sidebar on desktop
  (>=1024px) and modal-like sheet overlay on narrow viewports (<1024px) with
  Escape dismiss.
  - Omits `DataPillDrawer` (`Available Data`) on `condition`, `trigger`,
    `formula_source`, and `logic_gate` blocks (Conditions wire via canvas Value
    blocks or pull-to-spawn Value picker).
  - Reflects explicit canvas wires across Condition, Transform/Plugin Query,
    Logic Gate, Value Source, and Action forms.
-->
<script lang="ts">
  import { onMount } from 'svelte'
  import type { PluginCatalog } from '@/lib/api/plugins'
  import type { ExpressionLabels, ExpressionRule } from '@/lib/api/wasm'
  import { announceStatus } from '@/lib/app/notices.svelte'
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
    canConnectPorts,
    type DataPill,
    type FlowGraph,
    type FlowNode,
    isSharedTriggerBranch,
    type LogicGateOp,
    MAX_EVENTS,
    MAX_FLOW_NODES,
    type TriggerNode,
    targetExpectedType,
    upstreamTriggerIds,
    type ValueRef,
    valueRefCanonicalKey,
    valueRefLabel,
  } from '@/lib/models/flowGraph'
  import ActionNodeForm from './ActionNodeForm.svelte'
  import ConditionNodeForm from './ConditionNodeForm.svelte'
  import DataPillDrawer from './DataPillDrawer.svelte'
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
    onspawnvalueforport?: (
      targetNodeId: string,
      targetPortId: string,
      ref: ValueRef,
    ) => boolean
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
    canEdit,
    preview,
    onupdate,
    onremove,
    onmoveaction,
    onrebindvalue,
    onsetgateop,
    onconnectports,
    onspawnvalueforport,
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
  let activeInsert = $state<((ref: ValueRef) => void) | null>(null)
  let activeExpected = $state<DslType | null>(null)
  let activeFieldLabel = $state<string | null>(null)
  let lastNodeId = ''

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

  // Reset active slot focus target when switching to another node.
  $effect(() => {
    const id = node?.id ?? ''
    if (id !== lastNodeId) {
      lastNodeId = id
      activeInsert = null
      activeExpected = null
      activeFieldLabel = null
    }
  })

  // Escape closes the narrow-screen overlay drawer.
  $effect(() => {
    if (!node || !narrowViewport) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onclose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  const pills = $derived(node ? availableDataPills(graph, node.id, values, catalog) : [])

  const sharedBranch = $derived.by(() => {
    if (!node) return false
    return node.kind === 'trigger'
      ? triggerBranchMeta.isShared
      : isSharedTriggerBranch(graph, node.id)
  })

  const defaultExpectedType = $derived.by((): DslType | null => {
    if (!node) return null
    if (node.kind === 'set' || node.kind === 'append') {
      return targetExpectedType(node.target, node.kind, values)
    }
    if (node.kind === 'for_each') {
      return { type: 'list', item: { type: 'record', fields: {} } }
    }
    if (node.kind === 'transform') {
      if (node.config.kind === 'filter_rows' || node.config.kind === 'column_aggregate') {
        return { type: 'list' }
      }
      if (node.config.kind === 'math') return { type: 'float' }
      if (node.config.kind === 'date_calc') return { type: 'time' }
      if (node.config.kind === 'string_op') return { type: 'string' }
      if (node.config.kind === 'plugin_query' && catalog) {
        const cfg = node.config
        const plugin = catalog.plugins.find((p) => p.alias === cfg.pluginAlias)
        const fn = plugin?.functions.find(
          (f) => f.name === cfg.functionName && f.kind === 'query',
        )
        return fn?.params[0]?.type ?? null
      }
    }
    if (node.kind === 'call' && catalog) {
      const plugin = catalog.plugins.find((p) => p.alias === node.pluginAlias)
      const fn = plugin?.functions.find((f) => f.name === node.functionName)
      return fn?.params[0]?.type ?? null
    }
    return null
  })

  const effectiveExpectedType = $derived(activeExpected ?? defaultExpectedType)

  // DR-0077: omit Available Data drawer on Condition (plug Value blocks / pull-to-spawn),
  // Trigger, Formula Source, and Logic Gate inspectors.
  const showPillsDrawer = $derived(
    node !== null &&
      node.kind !== 'trigger' &&
      node.kind !== 'formula_source' &&
      node.kind !== 'logic_gate' &&
      node.kind !== 'condition',
  )

  /** Graph-First reachability for Trigger inspector metadata (shared branches, plugin calls, event caps). */
  const triggerBranchMeta = $derived.by(() => {
    if (node?.kind !== 'trigger') {
      return {
        hasPluginCall: false,
        branchEventCount: 0,
        canAddSharedTrigger: false,
        canSplit: false,
        isShared: false,
      }
    }
    // BFS downstream along exec edges from this trigger
    const downstream = new Set<string>()
    const queue = [node.id]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const e of graph.edges) {
        if (e.kind === 'exec' && e.fromNodeId === cur && !downstream.has(e.toNodeId)) {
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
          if (e.kind !== 'exec' && e.toNodeId === cur && !seenData.has(e.fromNodeId)) {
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
    const hasOutgoingExec = graph.edges.some((e) => e.kind === 'exec' && e.fromNodeId === node.id)
    const canAddSharedTrigger =
      occupiedSlots < MAX_EVENTS && Object.keys(graph.nodes).length < MAX_FLOW_NODES
    const canSplit = peerTriggerIds.size > 1 && hasOutgoingExec
    return {
      hasPluginCall,
      branchEventCount,
      canAddSharedTrigger,
      canSplit,
      isShared: peerTriggerIds.size > 1,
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

  function isTopActionNode(n: FlowNode | undefined): boolean {
    return Boolean(
      n &&
        !n.parentLoopId &&
        (n.kind === 'set' || n.kind === 'append' || n.kind === 'for_each' || n.kind === 'call'),
    )
  }

  const moveState = $derived.by(() => {
    if (!canEdit || !node) return { movable: false, canEarlier: false, canLater: false }
    if (node.parentLoopId) {
      const parent = graph.nodes[node.parentLoopId]
      if (parent?.kind !== 'for_each') {
        return { movable: false, canEarlier: false, canLater: false }
      }
      const idx = parent.bodyNodeIds.indexOf(node.id)
      const count = parent.bodyNodeIds.length
      return {
        movable: count > 1 && idx >= 0,
        canEarlier: idx > 0,
        canLater: idx >= 0 && idx < count - 1,
      }
    }
    if (!isTopActionNode(node)) {
      return { movable: false, canEarlier: false, canLater: false }
    }
    const inc = graph.edges.filter((e) => e.kind === 'exec' && e.toNodeId === node.id)
    const out = graph.edges.filter((e) => e.kind === 'exec' && e.fromNodeId === node.id)
    const canEarlier = inc.length === 1 && isTopActionNode(graph.nodes[inc[0].fromNodeId])
    const canLater = out.length === 1 && isTopActionNode(graph.nodes[out[0].toNodeId])
    return {
      movable: canEarlier || canLater,
      canEarlier,
      canLater,
    }
  })

  function handleActivateSlot(
    insert: (ref: ValueRef) => void,
    expected: DslType | null,
    label: string,
  ): void {
    activeInsert = insert
    activeExpected = expected
    activeFieldLabel = label
  }

  /** Wires an existing upstream node or spawns a canvas Value block for a direct single-slot port. */
  function tryWireDirectPort(targetNode: FlowNode, portId: string, pill: DataPill): boolean {
    if (pill.ref.kind === 'transform_output') {
      const check = canConnectPorts(
        graph,
        pill.ref.nodeId,
        'out',
        targetNode.id,
        portId,
        values,
        catalog,
      )
      if (!check.ok) return false
      onconnectports(pill.ref.nodeId, 'out', targetNode.id, portId)
      return true
    }
    if (pill.ref.kind === 'call_result' && !pill.ref.field && pill.sourceNodeId) {
      const check = canConnectPorts(
        graph,
        pill.sourceNodeId,
        'result',
        targetNode.id,
        portId,
        values,
        catalog,
      )
      if (!check.ok) return false
      onconnectports(pill.sourceNodeId, 'result', targetNode.id, portId)
      return true
    }
    // Reuse an existing ValueSourceNode with the exact same ref & scope if present
    const targetKey = valueRefCanonicalKey(pill.ref)
    const targetLoopScope =
      pill.ref.kind === 'item_field' && targetNode.parentLoopId
        ? targetNode.parentLoopId
        : undefined
    const existingVal = Object.values(graph.nodes).find(
      (n) =>
        n.kind === 'value_source' &&
        (n.parentLoopId ?? undefined) === targetLoopScope &&
        valueRefCanonicalKey(n.ref) === targetKey,
    )
    if (existingVal) {
      const check = canConnectPorts(
        graph,
        existingVal.id,
        'out',
        targetNode.id,
        portId,
        values,
        catalog,
      )
      if (check.ok) {
        onconnectports(existingVal.id, 'out', targetNode.id, portId)
        return true
      }
      return false
    }
    if (onspawnvalueforport) {
      return onspawnvalueforport(targetNode.id, portId, pill.ref)
    }
    return false
  }

  /** Inserts a clicked Data Pill into the active field or wires/spawns onto the block's primary port. */
  function handlePillInsert(pill: DataPill): void {
    if (!node || !canEdit) return
    if (node.kind === 'value_source') {
      onrebindvalue(node.id, pill.ref)
      announceStatus(`Rebound value input to ${pill.label}`)
      return
    }
    if (activeInsert) {
      activeInsert(pill.ref)
      announceStatus(`Inserted ${pill.label} into ${activeFieldLabel ?? 'field'}`)
      return
    }
    if (node.kind === 'set' || node.kind === 'append') {
      if (
        node.value.kind !== 'conditional' &&
        node.value.kind !== 'template' &&
        node.value.kind !== 'expr' &&
        tryWireDirectPort(node, 'value', pill)
      ) {
        announceStatus(`Wired ${pill.label} to value`)
        return
      }
      onupdate(node.id, (n) =>
        n.kind === 'set' || n.kind === 'append' ? { ...n, value: { kind: 'ref', ref: pill.ref } } : n,
      )
      announceStatus(`Bound ${pill.label} to value`)
    } else if (node.kind === 'for_each') {
      if (node.list.kind !== 'expr' && tryWireDirectPort(node, 'list', pill)) {
        announceStatus(`Wired ${pill.label} to loop list`)
        return
      }
      onupdate(node.id, (n) =>
        n.kind === 'for_each' ? { ...n, list: { kind: 'ref', ref: pill.ref } } : n,
      )
      announceStatus(`Bound ${pill.label} to loop list`)
    } else if (node.kind === 'transform') {
      const portId =
        node.config.kind === 'filter_rows' || node.config.kind === 'column_aggregate'
          ? 'source'
          : node.config.kind === 'math'
            ? 'left'
            : node.config.kind === 'date_calc'
              ? 'base'
              : node.config.kind === 'string_op'
                ? 'input'
                : node.config.kind === 'plugin_query'
                  ? 'arg:0'
                  : null
      if (portId && tryWireDirectPort(node, portId, pill)) {
        announceStatus(`Wired ${pill.label} to transform`)
        return
      }
      onupdate(node.id, (n) => {
        if (n.kind !== 'transform') return n
        if (n.config.kind === 'filter_rows' || n.config.kind === 'column_aggregate') {
          return { ...n, config: { ...n.config, source: pill.ref } }
        }
        if (n.config.kind === 'math') {
          return { ...n, config: { ...n.config, left: { kind: 'ref', ref: pill.ref } } }
        }
        if (n.config.kind === 'date_calc') {
          return { ...n, config: { ...n.config, base: { kind: 'ref', ref: pill.ref } } }
        }
        if (n.config.kind === 'string_op') {
          return { ...n, config: { ...n.config, input: { kind: 'ref', ref: pill.ref } } }
        }
        if (n.config.kind === 'plugin_query') {
          const nextArgs = [...n.config.args]
          nextArgs[0] = { kind: 'ref', ref: pill.ref }
          return { ...n, config: { ...n.config, args: nextArgs } }
        }
        return n
      })
      announceStatus(`Bound ${pill.label} to transform`)
    } else if (node.kind === 'call') {
      if (tryWireDirectPort(node, 'arg:0', pill)) {
        announceStatus(`Wired ${pill.label} to argument 1`)
        return
      }
      onupdate(node.id, (n) => {
        if (n.kind !== 'call') return n
        const nextArgs = [...n.args]
        nextArgs[0] = { kind: 'ref', ref: pill.ref }
        return { ...n, args: nextArgs }
      })
      announceStatus(`Bound ${pill.label} to argument 1`)
    }
  }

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
        return valueRefLabel(n.ref, values, graph)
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
          <ul style="margin: 0; padding-inline-start: 18px;">
            {#each problems as problem, idx (idx)}
              <li>{problem.message}</li>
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

      {#if showPillsDrawer}
        <DataPillDrawer
          {pills}
          {values}
          expectedType={effectiveExpectedType}
          activeFieldLabel={node.kind === 'value_source' ? 'this value block' : activeFieldLabel}
          disabled={!canEdit}
          oninsert={handlePillInsert}
        />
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
            whenever any of them change (FR-AUTO-195).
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
          {catalog}
          disabled={!canEdit}
          onrebind={(ref) => onrebindvalue(node.id, ref)}
          onconnect={(toNodeId, toPortId) => onconnectports(node.id, 'out', toNodeId, toPortId)}
          ondisconnect={ondisconnectedge}
          {onselectnode}
        />
      {:else if node.kind === 'condition'}
        <ConditionNodeForm
          {node}
          {graph}
          {values}
          {catalog}
          {exprContext}
          disabled={!canEdit}
          onchange={(row) => onupdate(node.id, (n) => (n.kind === 'condition' ? { ...n, row } : n))}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onrequestvalue={onrequestvalue
            ? (portId, anchor) => onrequestvalue(node.id, portId, anchor)
            : undefined}
          onactivate={handleActivateSlot}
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
          onactivate={handleActivateSlot}
        />
      {:else}
        <ActionNodeForm
          {node}
          {graph}
          {values}
          {catalog}
          {exprContext}
          disabled={!canEdit}
          onchange={(next) => onupdate(node.id, () => next)}
          ondisconnect={ondisconnectedge}
          {onselectnode}
          onactivate={handleActivateSlot}
        />
      {/if}
    </div>
  </aside>
{/if}
