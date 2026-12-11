<!--
  @component
  Date/time calculation transform subform (`add_days`, `format`, etc., `FR-AUTO-294`).
  All date and amount inputs are strictly wired from visible canvas blocks.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type DateOp,
    dateOpSpec,
    dateOpsForType,
    type FlowGraph,
    type TransformConfig,
  } from '@/lib/models/automations/flowGraph'
  import WiredPortField from './WiredPortField.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  type DateConfig = Extract<TransformConfig, { kind: 'date_calc' }>

  interface Props {
    nodeId: string
    config: DateConfig
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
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
    catalog,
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

<WiredPortField
  label="Base date / time"
  portLabel="Date"
  wired={wiredBase}
  expectedType={{ type: 'time' }}
  {disabled}
  {onselectnode}
  {ondisconnect}
  onconnect={onrequestvalue ? (anchor) => onrequestvalue('base', anchor) : undefined}
/>

{#if opMeta.takesAmount}
  <WiredPortField
    label="Amount"
    wired={wiredAmount}
    expectedType={{ type: 'integer' }}
    {disabled}
    {onselectnode}
    {ondisconnect}
    onconnect={onrequestvalue ? (anchor) => onrequestvalue('amount', anchor) : undefined}
  />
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
