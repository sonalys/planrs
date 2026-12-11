<!--
  @component
  Math transform category subform (`add`, `sub`, `mul`, `div`, `clamp`, etc., `FR-AUTO-294`).
  All numeric inputs are strictly wired from visible canvas blocks.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type FlowGraph,
    type MathOp,
    mathOpSpec,
    mathOpsForType,
    type TransformConfig,
  } from '@/lib/models/automations/flowGraph'
  import WiredPortField from './WiredPortField.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  type MathConfig = Extract<TransformConfig, { kind: 'math' }>

  interface Props {
    nodeId: string
    config: MathConfig
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
    disabled?: boolean
    onchange: (next: MathConfig) => void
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
  const MATH_OPS = mathOpsForType({ type: 'float' })

  const opMeta = $derived(mathOpSpec(config.op))
  const wiredLeft = $derived(resolveWiredTransformPort(graph, nodeId, 'left', values, catalog))
  const wiredRight = $derived(resolveWiredTransformPort(graph, nodeId, 'right', values, catalog))
  const wiredMin = $derived(resolveWiredTransformPort(graph, nodeId, 'min', values, catalog))
  const wiredMax = $derived(resolveWiredTransformPort(graph, nodeId, 'max', values, catalog))
</script>

<div class="flow-field">
  <label for={`${uid}-tx-math-op`}>Math operation</label>
  <Select
    id={`${uid}-tx-math-op`}
    ariaLabel="Math operation"
    {disabled}
    value={config.op}
    options={MATH_OPS.map((op) => ({ value: op.id, label: op.label }))}
    onchange={(v) => {
      const op = v as MathOp
      const spec = mathOpSpec(op)
      onchange({
        ...config,
        op,
        ...(spec.arity === 'ternary'
          ? {
              min: config.min ?? { kind: 'empty' },
              max: config.max ?? { kind: 'empty' },
            }
          : {}),
      })
    }}
  />
</div>

<WiredPortField
  label={opMeta.arity === 'binary' ? 'Left number' : 'Number'}
  portLabel="Left"
  wired={wiredLeft}
  expectedType={{ type: 'float' }}
  {disabled}
  {onselectnode}
  {ondisconnect}
  onconnect={onrequestvalue ? (anchor) => onrequestvalue('left', anchor) : undefined}
/>

{#if opMeta.arity === 'binary'}
  <WiredPortField
    label="Right number"
    portLabel="Right"
    wired={wiredRight}
    expectedType={{ type: 'float' }}
    {disabled}
    {onselectnode}
    {ondisconnect}
    onconnect={onrequestvalue ? (anchor) => onrequestvalue('right', anchor) : undefined}
  />
{:else if opMeta.arity === 'ternary'}
  <WiredPortField
    label="Minimum"
    portLabel="Min"
    wired={wiredMin}
    expectedType={{ type: 'float' }}
    {disabled}
    {onselectnode}
    {ondisconnect}
    onconnect={onrequestvalue ? (anchor) => onrequestvalue('min', anchor) : undefined}
  />

  <WiredPortField
    label="Maximum"
    portLabel="Max"
    wired={wiredMax}
    expectedType={{ type: 'float' }}
    {disabled}
    {onselectnode}
    {ondisconnect}
    onconnect={onrequestvalue ? (anchor) => onrequestvalue('max', anchor) : undefined}
  />
{/if}
