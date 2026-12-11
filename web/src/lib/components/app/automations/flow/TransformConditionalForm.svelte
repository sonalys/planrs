<!--
  @component
  Pure `If / Else` (`conditional`) transform category subform (`FR-AUTO-263`, `FR-AUTO-294`):
  - `When` / `Condition`, `Then`, and `Else` are strictly wired from visible
    canvas blocks (no hidden inline conditions or literal inputs).
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    effectivePortSlot,
    type FlowGraph,
    isTypeCompatible,
    resolveSlotValueType,
    type TransformConfig,
  } from '@/lib/models/automations/flowGraph'
  import FlowRefText from './FlowRefText.svelte'
  import WiredPortField from './WiredPortField.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  type ConditionalConfig = Extract<TransformConfig, { kind: 'conditional' }>

  interface Props {
    nodeId: string
    config: ConditionalConfig
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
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
    catalog,
    disabled = false,
    onchange: _onchange,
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
</script>

<div class="flow-field">
  <div class="flow-inspector-section-head">
    <span class="flow-field-label">{predicateLabel}</span>
    <span class="flow-type-badge">bool</span>
  </div>
  {#if wiredWhenEdge && wiredWhenLabel}
    <div class="flow-wired-pill-row">
      <button
        type="button"
        class="flow-wire-target-btn"
        onclick={() => onselectnode?.(wiredWhenEdge.fromNodeId)}
      >
        <FlowRefText text={wiredWhenLabel} />
        <span class="flow-type-badge">bool</span>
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
  {:else}
    <p class="muted small" style="margin: 0;">
      Wire a Condition or Logic Gate into the <strong>{predicateLabel}</strong> port on the canvas.
    </p>
  {/if}
</div>

<WiredPortField
  label="Then"
  wired={wiredThen}
  expectedType={expectedThenType}
  incompatible={Boolean(wiredThen && !branchesCompatible)}
  {disabled}
  {onselectnode}
  {ondisconnect}
  onconnect={onrequestvalue ? (anchor) => onrequestvalue('then', anchor) : undefined}
/>

<WiredPortField
  label="Else"
  wired={wiredElse}
  expectedType={expectedElseType}
  incompatible={Boolean(wiredElse && !branchesCompatible)}
  {disabled}
  {onselectnode}
  {ondisconnect}
  onconnect={onrequestvalue ? (anchor) => onrequestvalue('else', anchor) : undefined}
/>
