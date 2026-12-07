<!--
  @component
  Right slide-over Node Inspector & Data-Mapping Drawer (DR-0076 v2, FR-AUTO-229,
  FR-AUTO-233, FR-AUTO-234, FR-AUTO-236). Docked sidebar on desktop (>=1024px)
  and modal-like sheet overlay on narrow viewports (<1024px) with Escape dismiss.
  Synchronizes `DataPillDrawer` with Value Source, Trigger, atomic Condition,
  Logic Gate (AND/OR/NOT), Transform (including string_op & clamp), and Action forms.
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
    type DataPill,
    type FlowGraph,
    type FlowNode,
    isSharedTriggerBranch,
    type LogicGateOp,
    MAX_EVENTS,
    operatorSpec,
    operatorsForType,
    targetExpectedType,
    type ValueRef,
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
    ondisconnectedge: (edgeId: string) => void
    onaddconditiontobranch: (laneIndex: number, gateNodeId?: string) => void
    onaddsharedtrigger: (laneIndex: number) => void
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
    ondisconnectedge,
    onaddconditiontobranch,
    onaddsharedtrigger,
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

  const sharedBranch = $derived(node ? isSharedTriggerBranch(graph, node.id) : false)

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
    }
    if (node.kind === 'call' && catalog) {
      const plugin = catalog.plugins.find((p) => p.alias === node.pluginAlias)
      const fn = plugin?.functions.find((f) => f.name === node.functionName)
      return fn?.params[0]?.type ?? null
    }
    return null
  })

  const effectiveExpectedType = $derived(activeExpected ?? defaultExpectedType)

  const showPillsDrawer = $derived(
    node !== null &&
      node.kind !== 'trigger' &&
      node.kind !== 'formula_source' &&
      node.kind !== 'logic_gate',
  )

  const lane = $derived(node ? graph.lanes[node.laneIndex] : null)

  const branchEventCount = $derived.by(() => {
    if (!lane) return 0
    return lane.triggerNodeIds.reduce((sum, tid) => {
      const t = graph.nodes[tid]
      return sum + (t?.kind === 'trigger' ? t.events.length : 0)
    }, 0)
  })

  const canAddSharedTrigger = $derived.by(() => {
    if (!lane) return false
    const occupied = lane.triggerNodeIds.reduce((sum, tid) => {
      const t = graph.nodes[tid]
      return sum + (t?.kind === 'trigger' ? Math.max(1, t.events.length) : 0)
    }, 0)
    return occupied < MAX_EVENTS
  })

  const canDeleteNode = $derived.by(() => {
    if (!canEdit || !node) return false
    if (node.kind === 'formula_source') return false
    if (node.kind === 'trigger') {
      return graph.lanes.length > 1 || (lane?.triggerNodeIds.length ?? 0) > 1
    }
    return true
  })

  const triggerSplitEdgeId = $derived.by(() => {
    if (node?.kind !== 'trigger' || !sharedBranch) return null
    const edge = graph.edges.find(
      (e) => e.kind === 'exec' && e.fromNodeId === node.id && e.disconnectable,
    )
    return edge?.id ?? null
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
    laneIndex: node?.laneIndex ?? 0,
  })

  const headerContext = $derived<FlowExpressionContext>({
    env,
    labels,
    rule: headerRule,
    item: '',
    laneIndex: node?.laneIndex ?? 0,
  })

  const isActionMovable = $derived(
    node !== null &&
      (node.kind === 'set' ||
        node.kind === 'append' ||
        node.kind === 'for_each' ||
        node.kind === 'call'),
  )

  const siblingCount = $derived.by(() => {
    if (!node || !isActionMovable) return 0
    if (node.parentLoopId) {
      const parent = graph.nodes[node.parentLoopId]
      return parent?.kind === 'for_each' ? parent.bodyNodeIds.length : 0
    }
    return lane?.actionNodeIds.length ?? 0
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

  /** Inserts a clicked Data Pill into the active field (or the node's primary slot by default). */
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
    // Sensible default slot when user clicks a Data Pill before focusing a specific input.
    if (node.kind === 'set' || node.kind === 'append') {
      onupdate(node.id, (n) =>
        n.kind === 'set' || n.kind === 'append' ? { ...n, value: { kind: 'ref', ref: pill.ref } } : n,
      )
      announceStatus(`Bound ${pill.label} to value`)
    } else if (node.kind === 'for_each') {
      onupdate(node.id, (n) =>
        n.kind === 'for_each' ? { ...n, list: { kind: 'ref', ref: pill.ref } } : n,
      )
      announceStatus(`Bound ${pill.label} to loop list`)
    } else if (node.kind === 'condition') {
      onupdate(node.id, (n) => {
        if (n.kind !== 'condition' || n.row.kind !== 'compare') return n
        const row = n.row
        const nextOps = operatorsForType(pill.type)
        const nextOp = nextOps.some((o) => o.id === row.operator)
          ? row.operator
          : (nextOps[0]?.id ?? 'eq')
        const nextSpec = operatorSpec(nextOp, pill.type)
        return {
          ...n,
          row: {
            ...row,
            left: { kind: 'ref', ref: pill.ref },
            operator: nextOp,
            right: nextSpec.takesRight ? row.right : { kind: 'empty' },
          },
        }
      })
      announceStatus(`Bound ${pill.label} to condition`)
    } else if (node.kind === 'transform') {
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
        return n
      })
      announceStatus(`Bound ${pill.label} to transform`)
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
        return n.config.kind === 'date_calc'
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
        {#if canEdit && isActionMovable && siblingCount > 1}
          <button
            type="button"
            class="flow-node-action-btn"
            aria-label="Move step earlier"
            title="Move step earlier"
            disabled={node.orderIndex === 0}
            onclick={() => onmoveaction(node.id, -1)}
          >
            <FlowIcon name="arrow-up" size={13} />
          </button>
          <button
            type="button"
            class="flow-node-action-btn"
            aria-label="Move step later"
            title="Move step later"
            disabled={node.orderIndex >= siblingCount - 1}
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
          hasPluginCall={lane?.hasPluginCall ?? false}
          isSharedBranch={sharedBranch}
          {branchEventCount}
          {canAddSharedTrigger}
          disabled={!canEdit}
          {preview}
          onchange={(next) => onupdate(node.id, () => next)}
          onaddsharedtrigger={graph.mode === 'rules'
            ? () => onaddsharedtrigger(node.laneIndex)
            : undefined}
          onsplittrigger={triggerSplitEdgeId
            ? () => ondisconnectedge(triggerSplitEdgeId)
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
          row={node.row}
          {graph}
          {values}
          {catalog}
          {exprContext}
          disabled={!canEdit}
          onchange={(row) => onupdate(node.id, (n) => (n.kind === 'condition' ? { ...n, row } : n))}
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
          onconnectinput={(fromNodeId) =>
            onconnectports(fromNodeId, 'out', node.id, node.op === 'not' ? 'in:0' : 'in:add')}
          ondisconnect={ondisconnectedge}
          onaddcondition={() => onaddconditiontobranch(node.laneIndex, node.id)}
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
          onactivate={handleActivateSlot}
        />
      {/if}
    </div>
  </aside>
{/if}
