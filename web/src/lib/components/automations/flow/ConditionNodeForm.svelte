<!--
  @component
  Condition / Gate Node Inspector form (DR-0076, FR-AUTO-230):
  supports AND / OR combinator, type-filtered operator rows via
  `operatorsForType(leftType)`, typed right-hand inputs via `SlotValueField`,
  and per-row Expression escape hatch.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { authState } from '@/lib/app/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import ExpressionDocumentField from '@/lib/components/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { DslType } from '@/lib/models/automations'
  import { compileSlotToXml } from '@/lib/models/flowCompile'
  import {
    type ConditionGroup,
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
    group: ConditionGroup
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    heading?: string
    onchange: (next: ConditionGroup) => void
    onactivate?: (insert: (ref: ValueRef) => void, expected: DslType | null, label: string) => void
  }

  let {
    group,
    graph,
    values,
    catalog,
    exprContext,
    disabled = false,
    heading = 'Conditions',
    onchange,
    onactivate,
  }: Props = $props()

  const uid = $props.id()
  const names = $derived(valueNames(values))

  function seedConditionRowXml(row: Extract<ConditionRow, { kind: 'compare' }>): string {
    if (row.left.kind === 'empty') return ''
    return compileSlotToXml(
      {
        kind: 'conditional',
        condition: { combinator: 'and', rows: [row] },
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

  function patchRow(index: number, nextRow: ConditionRow): void {
    onchange({
      ...group,
      rows: group.rows.map((r, i) => (i === index ? nextRow : r)),
    })
  }

  function addCompareRow(): void {
    onchange({
      ...group,
      rows: [...group.rows, createEmptyConditionRow(group.rows.length)],
    })
  }

  function addExpressionRow(): void {
    onchange({
      ...group,
      rows: [
        ...group.rows,
        { kind: 'expr', id: `expr-${Date.now()}-${group.rows.length}`, xml: '' },
      ],
    })
  }

  function removeRow(index: number): void {
    onchange({
      ...group,
      rows: group.rows.filter((_, i) => i !== index),
    })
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
    <span class="flow-inspector-label">{heading}</span>
    <div class="flow-mode-tabs" role="group" aria-label="Condition combinator">
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={group.combinator === 'and' ? 'true' : 'false'}
        {disabled}
        onclick={() => onchange({ ...group, combinator: 'and' })}
      >
        Match All (AND)
      </button>
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={group.combinator === 'or' ? 'true' : 'false'}
        {disabled}
        onclick={() => onchange({ ...group, combinator: 'or' })}
      >
        Match Any (OR)
      </button>
    </div>
  </div>

  {#each group.rows as row, index (row.id)}
    <div class="flow-clause-card">
      <div class="flow-clause-head">
        <strong>Condition {index + 1}</strong>
        {#if !disabled}
          <div class="flow-field-row">
            <button
              type="button"
              class="secondary small"
              onclick={() =>
                patchRow(
                  index,
                  row.kind === 'expr'
                    ? createEmptyConditionRow(index)
                    : { kind: 'expr', id: row.id, xml: seedConditionRowXml(row) },
                )}
            >
              {row.kind === 'expr' ? 'Builder' : 'Expression'}
            </button>
            {#if group.rows.length > 1}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Remove condition ${index + 1}`}
                onclick={() => removeRow(index)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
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
          ariaLabel={`Condition ${index + 1} expression`}
          placeholder="#Status == &quot;Done&quot;"
          onchange={(xml) => patchRow(index, { ...row, xml })}
        />
      {:else}
        {@const leftType = resolveSlotValueType(row.left, graph, values, catalog)}
        {@const ops = operatorsForType(leftType)}
        {@const effectiveOp = ops.some((o) => o.id === row.operator) ? row.operator : (ops[0]?.id ?? 'eq')}
        {@const spec = operatorSpec(effectiveOp, leftType)}
        <SlotValueField
          value={row.left}
          label="Left value"
          expectedType={null}
          {values}
          {graph}
          {exprContext}
          {disabled}
          placeholder="Click a Data Pill…"
          onchange={(left) => {
            const nextLeftType = resolveSlotValueType(left, graph, values, catalog)
            const nextOps = operatorsForType(nextLeftType)
            const nextOp = nextOps.some((o) => o.id === row.operator)
              ? row.operator
              : (nextOps[0]?.id ?? 'eq')
            patchRow(index, { ...row, left, operator: nextOp })
          }}
          {onactivate}
        />

        <div class="flow-field">
          <label for={`${uid}-cond-op-${row.id}`}>Operator</label>
          <select
            id={`${uid}-cond-op-${row.id}`}
            {disabled}
            value={effectiveOp}
            onchange={(e) =>
              patchRow(index, { ...row, operator: e.currentTarget.value as ConditionOperator })}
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
            onchange={(right) => patchRow(index, { ...row, right })}
            {onactivate}
          />
        {/if}
      {/if}
    </div>
  {/each}

  {#if !disabled}
    <div class="flow-field-row">
      <button type="button" class="secondary small" onclick={addCompareRow}>
        <Icon name="plus" size={12} /> Add condition
      </button>
      <button type="button" class="secondary small" onclick={addExpressionRow}>
        <Icon name="plus" size={12} /> Add expression
      </button>
    </div>
  {/if}
</div>
