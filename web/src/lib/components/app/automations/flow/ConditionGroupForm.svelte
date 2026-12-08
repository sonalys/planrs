<!--
  @component
  Multi-clause `ConditionGroup` form (DR-0076, FR-AUTO-230): used for embedded
  `Filter Rows` predicates and `If / Else` conditional value slots.
  Standalone canvas Condition blocks use the atomic `ConditionNodeForm.svelte`.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import ExpressionDocumentField from '@/lib/components/app/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/models/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import { compileSlotToXml } from '@/lib/models/automations/flowCompile'
  import {
    type ConditionGroup,
    type ConditionOperator,
    type ConditionRow,
    compactTypeLabel,
    createEmptyConditionRow,
    type DataPill,
    type FlowGraph,
    operatorSpec,
    operatorsForType,
    resolveSlotValueType,
    type SlotValue,
  } from '@/lib/models/automations/flowGraph'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'

  export interface RowFieldOption {
    kind: 'column' | 'field'
    id: string
    name: string
    type: DslType
  }

  interface Props {
    group: ConditionGroup
    graph: FlowGraph
    values: ExpressionValues
    pills?: readonly DataPill[]
    rowFields?: readonly RowFieldOption[]
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    heading?: string
    onchange: (next: ConditionGroup) => void
  }

  let {
    group,
    graph,
    values,
    pills = [],
    rowFields = [],
    catalog,
    exprContext,
    disabled = false,
    heading = 'Conditions',
    onchange,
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
      catalog,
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
        {#if rowFields.length > 0}
          {@const selectedRowFieldKey =
            row.left.kind === 'ref' && row.left.ref.kind === 'item_field'
              ? row.left.ref.column
                ? `col:${row.left.ref.column}`
                : row.left.ref.field
                  ? `fld:${row.left.ref.field}`
                  : ''
              : ''}
          <div class="flow-field">
            <label for={`${uid}-row-field-${row.id}`}>Row field</label>
            <Select
              id={`${uid}-row-field-${row.id}`}
              ariaLabel="Row field"
              {disabled}
              value={selectedRowFieldKey}
              options={[
                { value: '', label: 'Choose a field' },
                ...rowFields.map((f) => ({
                  value: f.kind === 'column' ? `col:${f.id}` : `fld:${f.id}`,
                  label: `${exprContext.item || 'row'}.${f.kind === 'column' ? `#${f.name}` : f.name} (${compactTypeLabel(f.type)})`,
                })),
              ]}
              onchange={(v) => {
                const hit = rowFields.find((f) =>
                  v.startsWith('col:')
                    ? f.kind === 'column' && f.id === v.slice(4)
                    : v.startsWith('fld:')
                      ? f.kind === 'field' && f.id === v.slice(4)
                      : false,
                )
                const left: SlotValue = hit
                  ? {
                      kind: 'ref',
                      ref: {
                        kind: 'item_field',
                        item: exprContext.item || 'row',
                        ...(hit.kind === 'column' ? { column: hit.id } : { field: hit.id }),
                      },
                    }
                  : { kind: 'empty' }
                const nextLeftType = resolveSlotValueType(left, graph, values, catalog)
                const nextOps = operatorsForType(nextLeftType)
                const nextOp = nextOps.some((o) => o.id === row.operator)
                  ? row.operator
                  : (nextOps[0]?.id ?? 'eq')
                patchRow(index, { ...row, left, operator: nextOp })
              }}
            />
          </div>
        {:else}
          <SlotValueField
            value={row.left}
            label="Left value"
            expectedType={null}
            {values}
            {graph}
            {pills}
            {exprContext}
            {disabled}
            placeholder="Enter value or expression…"
            onchange={(left) => {
              const nextLeftType = resolveSlotValueType(left, graph, values, catalog)
              const nextOps = operatorsForType(nextLeftType)
              const nextOp = nextOps.some((o) => o.id === row.operator)
                ? row.operator
                : (nextOps[0]?.id ?? 'eq')
              patchRow(index, { ...row, left, operator: nextOp })
            }}
          />
        {/if}

        <div class="flow-field">
          <label for={`${uid}-cond-op-${row.id}`}>Operator</label>
          <Select
            id={`${uid}-cond-op-${row.id}`}
            ariaLabel="Operator"
            {disabled}
            value={effectiveOp}
            options={ops.map((op) => ({ value: op.id, label: op.label }))}
            onchange={(v) => patchRow(index, { ...row, operator: v as ConditionOperator })}
          />
        </div>

        {#if spec.takesRight}
          <SlotValueField
            value={row.right}
            label="Compare to"
            expectedType={rightExpectedType(leftType, effectiveOp)}
            {values}
            {graph}
            {pills}
            {exprContext}
            {disabled}
            onchange={(right) => patchRow(index, { ...row, right })}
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
