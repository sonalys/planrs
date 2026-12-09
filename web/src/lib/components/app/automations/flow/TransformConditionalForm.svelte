<!--
  @component
  Pure `If / Else` (`conditional`) transform category subform (`FR-AUTO-263`, DR-0087):
  - `When` accepts a wired boolean expression (from Condition / Logic Gate) or an
    optional inline `ConditionGroupForm` fallback when unwired.
  - `Then` and `Else` accept wired values or inline `SlotValueField` entries of
    compatible type `T`, outputting `T`.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    compactTypeLabel,
    createEmptyConditionGroup,
    type DataPill,
    effectivePortSlot,
    type FlowGraph,
    flowTypeLabel,
    isTypeCompatible,
    resolveSlotValueType,
    type TransformConfig,
  } from '@/lib/models/automations/flowGraph'
  import ConditionGroupForm from './ConditionGroupForm.svelte'
  import FlowRefText from './FlowRefText.svelte'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'
  import TransformWiredPortPill from './TransformWiredPortPill.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  type ConditionalConfig = Extract<TransformConfig, { kind: 'conditional' }>

  interface Props {
    nodeId: string
    config: ConditionalConfig
    graph: FlowGraph
    values: ExpressionValues
    pills: readonly DataPill[]
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    onchange: (next: ConditionalConfig) => void
    ondisconnect?: (edgeId: string) => void
    onselectnode?: (nodeId: string) => void
    onrequestvalue?: (portId: string, anchor?: HTMLElement) => void
  }

  let {
    nodeId,
    config,
    graph,
    values,
    pills,
    catalog,
    exprContext,
    disabled = false,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const wiredWhenEdge = $derived(
    graph.edges.find(
      (e) => e.kind === 'bool' && e.toNodeId === nodeId && e.toPortId === 'when',
    ) ?? null,
  )
  const predicateLabel = $derived(
    graph.nodes[nodeId]?.parentLoopId ? 'When' : 'Condition',
  )

  const wiredWhenLabel = $derived.by(() => {
    if (!wiredWhenEdge) return null
    const src = graph.nodes[wiredWhenEdge.fromNodeId]
    if (!src) return wiredWhenEdge.fromNodeId
    if (src.kind === 'condition') return 'Condition'
    if (src.kind === 'logic_gate') {
      return src.op === 'and'
        ? 'Match All (AND)'
        : src.op === 'or'
          ? 'Match Any (OR)'
          : 'NOT Gate'
    }
    if (src.kind === 'trigger') return 'Trigger'
    return src.id
  })

  const wiredThen = $derived(
    resolveWiredTransformPort(graph, nodeId, 'then', values, catalog),
  )
  const wiredElse = $derived(
    resolveWiredTransformPort(graph, nodeId, 'else', values, catalog),
  )

  const thenType = $derived<DslType>(
    wiredThen
      ? wiredThen.type
      : resolveSlotValueType(
          effectivePortSlot(graph, nodeId, 'then', config.whenTrue),
          graph,
          values,
          catalog,
        ),
  )
  const elseType = $derived<DslType>(
    wiredElse
      ? wiredElse.type
      : resolveSlotValueType(
          effectivePortSlot(graph, nodeId, 'else', config.whenFalse),
          graph,
          values,
          catalog,
        ),
  )

  const expectedThenType = $derived<DslType | null>(
    elseType.type !== 'any' && elseType.type !== 'nothing' ? elseType : null,
  )
  const expectedElseType = $derived<DslType | null>(
    thenType.type !== 'any' && thenType.type !== 'nothing' ? thenType : null,
  )

  const branchesCompatible = $derived(
    thenType.type === 'any' ||
      elseType.type === 'any' ||
      thenType.type === 'nothing' ||
      elseType.type === 'nothing' ||
      isTypeCompatible(thenType, elseType) ||
      isTypeCompatible(elseType, thenType),
  )

  const hasInlineCondition = $derived(
    Boolean(config.condition && config.condition.rows.length > 0),
  )
</script>

<div class="flow-field">
  <div class="flow-inspector-section-head">
    <span class="flow-field-label">{predicateLabel}</span>
    <span class="flow-type-badge" title="boolean">bool</span>
  </div>
  {#if wiredWhenEdge && wiredWhenLabel}
    <div class="flow-wired-pill-row">
      <button
        type="button"
        class="flow-wire-target-btn"
        onclick={() => onselectnode?.(wiredWhenEdge.fromNodeId)}
      >
        <FlowRefText text={wiredWhenLabel} />
        <span class="flow-type-badge" title="boolean">bool</span>
      </button>
      {#if !disabled && ondisconnect}
        <button
          type="button"
          class="flow-node-action-btn danger"
          aria-label={`Disconnect ${wiredWhenLabel} from ${predicateLabel}`}
          title="Disconnect"
          onclick={() => ondisconnect(wiredWhenEdge.id)}
        >
          <Icon name="close" size={13} />
        </button>
      {/if}
    </div>
  {:else if hasInlineCondition && config.condition}
    <ConditionGroupForm
      group={config.condition}
      {graph}
      {values}
      {pills}
      {catalog}
      {exprContext}
      {disabled}
      heading="Condition"
      onchange={(condition) => onchange({ ...config, condition })}
    />
    {#if !disabled}
      <div>
        <button
          type="button"
          class="secondary small"
          onclick={() => onchange({ ...config, condition: undefined })}
        >
          Clear inline condition
        </button>
      </div>
    {/if}
  {:else}
    <p class="muted small" style="margin: 0;">
      Wire a Condition or Logic Gate into the <strong>{predicateLabel}</strong> port on the canvas,
      or add an inline condition below.
    </p>
    {#if !disabled}
      <div>
        <button
          type="button"
          class="secondary small"
          onclick={() =>
            onchange({ ...config, condition: createEmptyConditionGroup() })}
        >
          <Icon name="plus" size={12} /> Add inline condition
        </button>
      </div>
    {/if}
  {/if}
</div>

<div class="flow-field">
  <div class="flow-inspector-section-head">
    <span class="flow-field-label">Then</span>
    {#if !wiredThen && expectedThenType}
      <span class="flow-type-badge" title={flowTypeLabel(expectedThenType)}>
        {compactTypeLabel(expectedThenType)}
      </span>
    {/if}
  </div>
  {#if wiredThen}
    <TransformWiredPortPill
      wired={wiredThen}
      portLabel="Then"
      incompatible={!branchesCompatible}
      {disabled}
      {onselectnode}
      {ondisconnect}
    />
  {:else}
    <SlotValueField
      value={config.whenTrue}
      label="Then value"
      expectedType={expectedThenType}
      {values}
      {graph}
      {pills}
      {exprContext}
      {disabled}
      allowTemplate={!expectedThenType || expectedThenType.type === 'string'}
      allowClear={true}
      onconnectvalue={onrequestvalue
        ? (anchor) => onrequestvalue('then', anchor)
        : undefined}
      onchange={(whenTrue) => onchange({ ...config, whenTrue })}
    />
  {/if}
</div>

<div class="flow-field">
  <div class="flow-inspector-section-head">
    <span class="flow-field-label">Else</span>
    {#if !wiredElse && expectedElseType}
      <span class="flow-type-badge" title={flowTypeLabel(expectedElseType)}>
        {compactTypeLabel(expectedElseType)}
      </span>
    {/if}
  </div>
  {#if wiredElse}
    <TransformWiredPortPill
      wired={wiredElse}
      portLabel="Else"
      incompatible={!branchesCompatible}
      {disabled}
      {onselectnode}
      {ondisconnect}
    />
  {:else}
    <SlotValueField
      value={config.whenFalse}
      label="Else value"
      expectedType={expectedElseType}
      {values}
      {graph}
      {pills}
      {exprContext}
      {disabled}
      allowTemplate={!expectedElseType || expectedElseType.type === 'string'}
      allowClear={true}
      onconnectvalue={onrequestvalue
        ? (anchor) => onrequestvalue('else', anchor)
        : undefined}
      onchange={(whenFalse) => onchange({ ...config, whenFalse })}
    />
  {/if}
</div>
