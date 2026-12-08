<!--
  @component
  Math transform category subform (`add`, `sub`, `mul`, `div`, `clamp`, etc.).
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type DataPill,
    type FlowGraph,
    type MathOp,
    mathOpSpec,
    mathOpsForType,
    type TransformConfig,
  } from '@/lib/models/automations/flowGraph'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'
  import TransformWiredPortPill from './TransformWiredPortPill.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  type MathConfig = Extract<TransformConfig, { kind: 'math' }>

  interface Props {
    nodeId: string
    config: MathConfig
    graph: FlowGraph
    values: ExpressionValues
    pills: readonly DataPill[]
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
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
              min: config.min ?? { kind: 'literal', valueType: 'integer', value: 0 },
              max: config.max ?? { kind: 'literal', valueType: 'integer', value: 100 },
            }
          : {}),
      })
    }}
  />
</div>
{#if wiredLeft}
  <div class="flow-field">
    <span class="flow-field-label">{opMeta.arity === 'binary' ? 'Left number' : 'Number'}</span>
    <TransformWiredPortPill
      wired={wiredLeft}
      portLabel="Left"
      {disabled}
      {onselectnode}
      {ondisconnect}
    />
  </div>
{:else}
  <SlotValueField
    value={config.left}
    label={opMeta.arity === 'binary' ? 'Left number' : 'Number'}
    expectedType={{ type: 'float' }}
    {values}
    {graph}
    {pills}
    {exprContext}
    {disabled}
    onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('left', anchor) : undefined}
    onchange={(left) => onchange({ ...config, left })}
  />
{/if}
{#if opMeta.arity === 'binary'}
  {#if wiredRight}
    <div class="flow-field">
      <span class="flow-field-label">Right number</span>
      <TransformWiredPortPill
        wired={wiredRight}
        portLabel="Right"
        {disabled}
        {onselectnode}
        {ondisconnect}
      />
    </div>
  {:else}
    <SlotValueField
      value={config.right ?? { kind: 'empty' }}
      label="Right number"
      expectedType={{ type: 'float' }}
      {values}
      {graph}
      {pills}
      {exprContext}
      {disabled}
      onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('right', anchor) : undefined}
      onchange={(right) => onchange({ ...config, right })}
    />
  {/if}
{:else if opMeta.arity === 'ternary'}
  {#if wiredMin}
    <div class="flow-field">
      <span class="flow-field-label">Minimum</span>
      <TransformWiredPortPill
        wired={wiredMin}
        portLabel="Min"
        {disabled}
        {onselectnode}
        {ondisconnect}
      />
    </div>
  {:else}
    <SlotValueField
      value={config.min ?? { kind: 'literal', valueType: 'integer', value: 0 }}
      label="Minimum"
      expectedType={{ type: 'float' }}
      {values}
      {graph}
      {pills}
      {exprContext}
      {disabled}
      onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('min', anchor) : undefined}
      onchange={(min) => onchange({ ...config, min })}
    />
  {/if}
  {#if wiredMax}
    <div class="flow-field">
      <span class="flow-field-label">Maximum</span>
      <TransformWiredPortPill
        wired={wiredMax}
        portLabel="Max"
        {disabled}
        {onselectnode}
        {ondisconnect}
      />
    </div>
  {:else}
    <SlotValueField
      value={config.max ?? { kind: 'literal', valueType: 'integer', value: 100 }}
      label="Maximum"
      expectedType={{ type: 'float' }}
      {values}
      {graph}
      {pills}
      {exprContext}
      {disabled}
      onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('max', anchor) : undefined}
      onchange={(max) => onchange({ ...config, max })}
    />
  {/if}
{/if}
