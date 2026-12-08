<!--
  @component
  Date/time calculation transform subform (`add_days`, `format`, etc.).
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type DataPill,
    type DateOp,
    dateOpSpec,
    dateOpsForType,
    type FlowGraph,
    type TransformConfig,
  } from '@/lib/models/automations/flowGraph'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'
  import TransformWiredPortPill from './TransformWiredPortPill.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  type DateConfig = Extract<TransformConfig, { kind: 'date_calc' }>

  interface Props {
    nodeId: string
    config: DateConfig
    graph: FlowGraph
    values: ExpressionValues
    pills: readonly DataPill[]
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    onchange: (next: DateConfig) => void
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

  const uid = $props.id()
  const DATE_OPS = dateOpsForType({ type: 'time' })
  const opMeta = $derived(dateOpSpec(config.op))
  const wiredBase = $derived(resolveWiredTransformPort(graph, nodeId, 'base', values, catalog))
  const wiredAmount = $derived(resolveWiredTransformPort(graph, nodeId, 'amount', values, catalog))
</script>

<div class="flow-field">
  <label for={`${uid}-tx-date-op`}>Date operation</label>
  <Select
    id={`${uid}-tx-date-op`}
    ariaLabel="Date operation"
    {disabled}
    value={config.op}
    options={DATE_OPS.map((op) => ({ value: op.id, label: op.label }))}
    onchange={(v) => onchange({ ...config, op: v as DateOp })}
  />
</div>
{#if wiredBase}
  <div class="flow-field">
    <span class="flow-field-label">Base date / time</span>
    <TransformWiredPortPill
      wired={wiredBase}
      portLabel="Date"
      {disabled}
      {onselectnode}
      {ondisconnect}
    />
  </div>
{:else}
  <SlotValueField
    value={config.base}
    label="Base date / time"
    expectedType={{ type: 'time' }}
    {values}
    {graph}
    {pills}
    {exprContext}
    {disabled}
    onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('base', anchor) : undefined}
    onchange={(base) => onchange({ ...config, base })}
  />
{/if}
{#if opMeta.takesAmount}
  {#if wiredAmount}
    <div class="flow-field">
      <span class="flow-field-label">Amount</span>
      <TransformWiredPortPill
        wired={wiredAmount}
        portLabel="Amount"
        {disabled}
        {onselectnode}
        {ondisconnect}
      />
    </div>
  {:else}
    <SlotValueField
      value={config.amount ?? { kind: 'literal', valueType: 'integer', value: 1 }}
      label="Amount"
      expectedType={{ type: 'integer' }}
      {values}
      {graph}
      {pills}
      {exprContext}
      {disabled}
      onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('amount', anchor) : undefined}
      onchange={(amount) => onchange({ ...config, amount })}
    />
  {/if}
{/if}
{#if config.op === 'format'}
  <div class="flow-field">
    <label for={`${uid}-tx-date-fmt`}>Format layout</label>
    <input
      id={`${uid}-tx-date-fmt`}
      type="text"
      {disabled}
      aria-describedby={`${uid}-tx-date-fmt-hint`}
      placeholder="2006-01-02"
      value={config.format ?? '2006-01-02'}
      oninput={(e) => onchange({ ...config, format: e.currentTarget.value })}
    />
    <span id={`${uid}-tx-date-fmt-hint`} class="muted small">
      Go date layout, e.g. <code>2006-01-02</code> or <code>Jan 2, 2006</code>.
    </span>
  </div>
{/if}
