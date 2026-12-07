<!--
  @component
  Atomic single-predicate Condition Node Inspector form (DR-0076 v2, FR-AUTO-229,
  FR-AUTO-230, FR-AUTO-236): edits one `ConditionRow` (input slot + strictly
  type-filtered operator from `operatorsForType(leftType)` + typed right-hand
  comparison slot), with a per-block Expression escape hatch. Combining multiple
  conditions uses explicit `AND` / `OR` / `NOT` Logic Gate blocks on the canvas.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { authState } from '@/lib/app/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import ExpressionDocumentField from '@/lib/components/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/components/automations/expressionValues'
  import type { DslType } from '@/lib/models/automations'
  import { compileSlotToXml } from '@/lib/models/flowCompile'
  import {
    type ConditionOperator,
    type ConditionRow,
    createEmptyConditionRow,
    type FlowGraph,
    operatorSpec,
    operatorsForType,
    resolveSlotValueType,
    type ValueRef,
  } from '@/lib/models/flowGraph'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'

  interface Props {
    row: ConditionRow
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    onchange: (next: ConditionRow) => void
    onactivate?: (insert: (ref: ValueRef) => void, expected: DslType | null, label: string) => void
  }

  let {
    row,
    graph,
    values,
    catalog,
    exprContext,
    disabled = false,
    onchange,
    onactivate,
  }: Props = $props()

  const uid = $props.id()
  const names = $derived(valueNames(values))

  function seedConditionRowXml(compareRow: Extract<ConditionRow, { kind: 'compare' }>): string {
    if (compareRow.left.kind === 'empty') return ''
    return compileSlotToXml(
      {
        kind: 'conditional',
        condition: { combinator: 'and', rows: [compareRow] },
        whenTrue: { kind: 'literal', valueType: 'boolean', value: true },
        whenFalse: { kind: 'literal', valueType: 'boolean', value: false },
      },
      graph,
      exprContext.laneIndex,
    ).replace(
      /^<expression v="1">if (.+) \{ true \} else \{ false \}<\/expression>$/,
      '<expression v="1">$1</expression>',
    )
  }

  function rightExpectedType(leftType: DslType, op: ConditionOperator): DslType | null {
    const spec = operatorSpec(op, leftType)
    if (!spec.takesRight) return null
    if (spec.rightKind === 'text') return { type: 'string' }
    if (spec.rightKind === 'item' && leftType.type === 'list') return leftType.item ?? null
    return leftType.type === 'any' ? null : leftType
  }
</script>

<div class="flow-inspector-section">
  <div class="flow-inspector-section-head">
    <span class="flow-inspector-label">Condition</span>
    {#if !disabled}
      <div class="flow-mode-tabs" role="group" aria-label="Condition mode">
        <button
          type="button"
          class="flow-mode-tab"
          aria-pressed={row.kind === 'compare' ? 'true' : 'false'}
          onclick={() => {
            if (row.kind === 'expr') onchange(createEmptyConditionRow(0))
          }}
        >
          Builder
        </button>
        <button
          type="button"
          class="flow-mode-tab"
          aria-pressed={row.kind === 'expr' ? 'true' : 'false'}
          onclick={() => {
            if (row.kind === 'compare') {
              onchange({ kind: 'expr', id: row.id, xml: seedConditionRowXml(row) })
            }
          }}
        >
          Expression
        </button>
      </div>
    {/if}
  </div>

  {#if row.kind === 'expr'}
    <ExpressionDocumentField
      value={row.xml}
      env={exprContext.env}
      expected={{ type: 'boolean' }}
      item={exprContext.item}
      labels={exprContext.labels}
      rule={exprContext.rule}
      {values}
      {names}
      users={pagePropertiesState.propertyUserOptions}
      currentUser={authState.currentUserSummary}
      {disabled}
      ariaLabel="Condition expression"
      placeholder="#Status == &quot;Done&quot;"
      onchange={(xml) => onchange({ ...row, xml })}
    />
  {:else}
    {@const leftType = resolveSlotValueType(row.left, graph, values, catalog)}
    {@const ops = operatorsForType(leftType)}
    {@const effectiveOp = ops.some((o) => o.id === row.operator) ? row.operator : (ops[0]?.id ?? 'eq')}
    {@const spec = operatorSpec(effectiveOp, leftType)}
    <SlotValueField
      value={row.left}
      label="Input value"
      expectedType={null}
      {values}
      {graph}
      {exprContext}
      {disabled}
      placeholder="Click a Data Pill or wire from a Value block…"
      onchange={(left) => {
        const nextLeftType = resolveSlotValueType(left, graph, values, catalog)
        const nextOps = operatorsForType(nextLeftType)
        const nextOp = nextOps.some((o) => o.id === row.operator)
          ? row.operator
          : (nextOps[0]?.id ?? 'eq')
        const nextSpec = operatorSpec(nextOp, nextLeftType)
        onchange({
          ...row,
          left,
          operator: nextOp,
          right: nextSpec.takesRight ? row.right : { kind: 'empty' },
        })
      }}
      {onactivate}
    />

    <div class="flow-field">
      <label for={`${uid}-cond-op`}>Operator</label>
      <select
        id={`${uid}-cond-op`}
        {disabled}
        value={effectiveOp}
        onchange={(e) => {
          const nextOp = e.currentTarget.value as ConditionOperator
          const nextSpec = operatorSpec(nextOp, leftType)
          onchange({
            ...row,
            operator: nextOp,
            right: nextSpec.takesRight ? row.right : { kind: 'empty' },
          })
        }}
      >
        {#each ops as op (op.id)}
          <option value={op.id}>{op.label}</option>
        {/each}
      </select>
    </div>

    {#if spec.takesRight}
      <SlotValueField
        value={row.right}
        label="Compare to"
        expectedType={rightExpectedType(leftType, effectiveOp)}
        {values}
        {graph}
        {exprContext}
        {disabled}
        onchange={(right) => onchange({ ...row, right })}
        {onactivate}
      />
    {/if}

    <p class="muted small" style="margin: 0;">
      Outputs <strong>boolean</strong>. Combine multiple conditions with an
      <strong>AND</strong>, <strong>OR</strong>, or <strong>NOT</strong> Logic Gate block.
    </p>
  {/if}
</div>
