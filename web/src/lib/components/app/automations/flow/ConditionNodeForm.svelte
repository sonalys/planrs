<!--
  @component
  Atomic single-predicate Condition Node Inspector form (DR-0077, FR-AUTO-229,
  FR-AUTO-230, FR-AUTO-236, FR-AUTO-294):
  - Wire-only `Input` and `Compare to` ports (no hidden inline values or
    expressions — every operand is a visible block on the canvas).
  - Type-filtered Operator from `operatorsForType(leftType)`.
  - Exposes 2 canvas outputs: `Match` (true) and `Not match` (false).
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type ConditionNode,
    type ConditionOperator,
    type ConditionRow,
    effectivePortSlot,
    type FlowGraph,
    isTypeCompatible,
    operatorSpec,
    operatorsForType,
    resolveSlotValueType,
  } from '@/lib/models/automations/flowGraph'
  import WiredPortField from './WiredPortField.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  interface Props {
    node: ConditionNode
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
    disabled?: boolean
    onchange: (next: ConditionRow) => void
    ondisconnect?: (edgeId: string) => void
    onselectnode?: (nodeId: string) => void
    onrequestvalue?: (portId: 'left' | 'right', anchor?: HTMLElement) => void
  }

  let {
    node,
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
  const row = $derived(node.row)

  const leftWired = $derived(resolveWiredTransformPort(graph, node.id, 'left', values, catalog))
  const rightWired = $derived(resolveWiredTransformPort(graph, node.id, 'right', values, catalog))

  function rightExpectedType(leftType: DslType, op: ConditionOperator): DslType | null {
    const spec = operatorSpec(op, leftType)
    if (!spec.takesRight) return null
    if (spec.rightKind === 'text') return { type: 'string' }
    if (spec.rightKind === 'item' && leftType.type === 'list') return leftType.item ?? null
    return leftType.type === 'any' ? null : leftType
  }
</script>

<div class="flow-inspector-section">
  {#if row.kind === 'expr'}
    <p class="muted small" style="margin: 0;">
      Legacy condition expression — replace this block with a wired Condition block.
    </p>
  {:else}
    {@const leftSlot = effectivePortSlot(graph, node.id, 'left', row.left)}
    {@const leftType = resolveSlotValueType(leftSlot, graph, values, catalog)}
    {@const ops = operatorsForType(leftType)}
    {@const effectiveOp = ops.some((o) => o.id === row.operator) ? row.operator : (ops[0]?.id ?? 'eq')}
    {@const spec = operatorSpec(effectiveOp, leftType)}
    {@const rightExpected = rightExpectedType(leftType, effectiveOp)}

    <WiredPortField
      label="Input"
      wired={leftWired}
      {disabled}
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue ? (anchor) => onrequestvalue('left', anchor) : undefined}
    />

    <div class="flow-field">
      <label for={`${uid}-cond-op`}>Operator</label>
      <Select
        id={`${uid}-cond-op`}
        ariaLabel="Operator"
        {disabled}
        value={effectiveOp}
        options={ops.map((op) => ({ value: op.id, label: op.label }))}
        onchange={(v) => {
          const nextOp = v as ConditionOperator
          const nextSpec = operatorSpec(nextOp, leftType)
          if (!nextSpec.takesRight && rightWired && ondisconnect) {
            ondisconnect(rightWired.edgeId)
          }
          onchange({
            ...row,
            operator: nextOp,
            right: nextSpec.takesRight ? row.right : { kind: 'empty' },
            itemPredicate: undefined,
          })
        }}
      />
    </div>

    {#if spec.takesRight || rightWired}
      <WiredPortField
        label="Compare to"
        wired={rightWired}
        expectedType={rightExpected}
        incompatible={Boolean(rightWired && !isTypeCompatible(rightWired.type, rightExpected))}
        {disabled}
        buttonLabel={rightExpected?.type === 'record'
          ? 'Connect or create item'
          : 'Connect a value'}
        {onselectnode}
        {ondisconnect}
        onconnect={onrequestvalue ? (anchor) => onrequestvalue('right', anchor) : undefined}
      />
    {/if}
  {/if}
</div>
