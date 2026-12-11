<!--
  @component
  Text transform category subform (`trim`, `lower`, `upper`, `length`, etc., `FR-AUTO-294`).
  Input text is strictly wired from a visible canvas block.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type FlowGraph,
    type StringOp,
    stringOpsForType,
    type TransformConfig,
  } from '@/lib/models/automations/flowGraph'
  import WiredPortField from './WiredPortField.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  type StringConfig = Extract<TransformConfig, { kind: 'string_op' }>

  interface Props {
    nodeId: string
    config: StringConfig
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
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
    catalog,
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

<WiredPortField
  label="Input text"
  portLabel="Text"
  wired={wiredInput}
  expectedType={{ type: 'string' }}
  {disabled}
  {onselectnode}
  {ondisconnect}
  onconnect={onrequestvalue ? (anchor) => onrequestvalue('input', anchor) : undefined}
/>
