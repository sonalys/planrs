<!--
  @component
  Text transform category subform (`trim`, `lower`, `upper`, `length`, etc.).
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type DataPill,
    type FlowGraph,
    type StringOp,
    stringOpsForType,
    type TransformConfig,
  } from '@/lib/models/automations/flowGraph'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'
  import TransformWiredPortPill from './TransformWiredPortPill.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  type StringConfig = Extract<TransformConfig, { kind: 'string_op' }>

  interface Props {
    nodeId: string
    config: StringConfig
    graph: FlowGraph
    values: ExpressionValues
    pills: readonly DataPill[]
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    onchange: (next: StringConfig) => void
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
  const STRING_OPS = stringOpsForType({ type: 'string' })
  const wiredInput = $derived(resolveWiredTransformPort(graph, nodeId, 'input', values, catalog))
</script>

<div class="flow-field">
  <label for={`${uid}-tx-str-op`}>Text operation</label>
  <Select
    id={`${uid}-tx-str-op`}
    ariaLabel="Text operation"
    {disabled}
    value={config.op}
    options={STRING_OPS.map((op) => ({ value: op.id, label: `${op.label} — ${op.about}` }))}
    onchange={(v) => onchange({ ...config, op: v as StringOp })}
  />
</div>
{#if wiredInput}
  <div class="flow-field">
    <span class="flow-field-label">Input text</span>
    <TransformWiredPortPill
      wired={wiredInput}
      portLabel="Text"
      {disabled}
      {onselectnode}
      {ondisconnect}
    />
  </div>
{:else}
  <SlotValueField
    value={config.input}
    label="Input text"
    expectedType={{ type: 'string' }}
    {values}
    {graph}
    {pills}
    {exprContext}
    {disabled}
    onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('input', anchor) : undefined}
    onchange={(input) => onchange({ ...config, input })}
  />
{/if}
