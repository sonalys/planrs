<!--
  @component
  Atomic single-predicate Condition Node Inspector form (DR-0077, FR-AUTO-229,
  FR-AUTO-230, FR-AUTO-236): shows the wired `Input` value pill + Disconnect
  when connected (or calm guidance + keyboard-accessible `Connect a value…`
  button when unconnected — no redundant Available Data drawer), strictly
  type-filtered Operator from `operatorsForType(leftType)`, and `Compare to`
  (wired pill + Disconnect if `right` port is wired, else literal `SlotValueField`),
  with a per-block Expression escape hatch.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { authState } from '@/lib/app/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import ExpressionDocumentField from '@/lib/components/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { type DslType, typeLabel } from '@/lib/models/automations'
  import { compileSlotToXml } from '@/lib/models/flowCompile'
  import {
    type ConditionNode,
    type ConditionOperator,
    type ConditionRow,
    createEmptyConditionRow,
    edgeSourceValueRef,
    effectivePortSlot,
    type FlowGraph,
    incomingDataEdge,
    isTypeCompatible,
    operatorSpec,
    operatorsForType,
    resolveSlotValueType,
    resolveValueRefType,
    type ValueRef,
    valueRefLabel,
  } from '@/lib/models/flowGraph'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'

  interface Props {
    node: ConditionNode
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    onchange: (next: ConditionRow) => void
    ondisconnect?: (edgeId: string) => void
    onselectnode?: (nodeId: string) => void
    onrequestvalue?: (portId: 'left' | 'right', anchor?: HTMLElement) => void
    onactivate?: (insert: (ref: ValueRef) => void, expected: DslType | null, label: string) => void
  }

  let {
    node,
    graph,
    values,
    catalog,
    exprContext,
    disabled = false,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
    onactivate,
  }: Props = $props()

  const uid = $props.id()
  const names = $derived(valueNames(values))
  const row = $derived(node.row)

  const leftEdge = $derived(incomingDataEdge(graph, node.id, 'left'))
  const rightEdge = $derived(incomingDataEdge(graph, node.id, 'right'))
  const leftWiredRef = $derived(leftEdge ? edgeSourceValueRef(graph, leftEdge) : null)
  const rightWiredRef = $derived(rightEdge ? edgeSourceValueRef(graph, rightEdge) : null)

  function seedConditionRowXml(compareRow: Extract<ConditionRow, { kind: 'compare' }>): string {
    const leftSlot = effectivePortSlot(graph, node.id, 'left', compareRow.left)
    const rightSlot = effectivePortSlot(graph, node.id, 'right', compareRow.right)
    if (leftSlot.kind === 'empty') return ''
    return compileSlotToXml(
      {
        kind: 'conditional',
        condition: {
          combinator: 'and',
          rows: [{ ...compareRow, left: leftSlot, right: rightSlot }],
        },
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
    {@const leftSlot = effectivePortSlot(graph, node.id, 'left', row.left)}
    {@const leftType = resolveSlotValueType(leftSlot, graph, values, catalog)}
    {@const ops = operatorsForType(leftType)}
    {@const effectiveOp = ops.some((o) => o.id === row.operator) ? row.operator : (ops[0]?.id ?? 'eq')}
    {@const spec = operatorSpec(effectiveOp, leftType)}
    {@const rightExpected = rightExpectedType(leftType, effectiveOp)}

    <div class="flow-field">
      <div class="flow-inspector-section-head">
        <span class="flow-field-label">Input</span>
        {#if leftType.type !== 'any'}
          <span class="flow-type-badge">{typeLabel(leftType)}</span>
        {/if}
      </div>

      {#if leftEdge && leftWiredRef}
        {@const leftLabel = valueRefLabel(leftWiredRef, values, graph)}
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(leftEdge.fromNodeId)}
          >
            <span>{leftLabel}</span>
            {#if leftType.type !== 'any'}
              <span class="flow-type-badge">{typeLabel(leftType)}</span>
            {/if}
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${leftLabel} from Input`}
              title="Disconnect"
              onclick={() => ondisconnect(leftEdge.id)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      {:else if row.left.kind !== 'empty'}
        <SlotValueField
          value={row.left}
          label="Input value"
          expectedType={null}
          {values}
          {graph}
          {exprContext}
          {disabled}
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
      {:else}
        <div class="flow-wired-guidance">
          <p class="muted small">
            Plug a Value block into Input on the canvas, or drag left from Input to pick one.
          </p>
          {#if !disabled && onrequestvalue}
            <div>
              <button
                type="button"
                class="secondary small"
                onclick={(event) => onrequestvalue('left', event.currentTarget)}
              >
                <Icon name="plus" size={12} /> Connect a value…
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <div class="flow-field">
      <label for={`${uid}-cond-op`}>Operator</label>
      <select
        id={`${uid}-cond-op`}
        {disabled}
        value={effectiveOp}
        onchange={(e) => {
          const nextOp = e.currentTarget.value as ConditionOperator
          const nextSpec = operatorSpec(nextOp, leftType)
          if (!nextSpec.takesRight && rightEdge && ondisconnect) {
            ondisconnect(rightEdge.id)
          }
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

    {#if spec.takesRight || rightEdge}
      {#if rightEdge && rightWiredRef}
        {@const rightType = resolveValueRefType(rightWiredRef, graph, values, catalog)}
        {@const rightLabel = valueRefLabel(rightWiredRef, values, graph)}
        {@const rightCompat = isTypeCompatible(rightType, rightExpected)}
        <div class="flow-field">
          <span class="flow-field-label">Compare to</span>
          <div class="flow-wired-pill-row" class:incompatible={!rightCompat}>
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(rightEdge.fromNodeId)}
            >
              <span>{rightLabel}</span>
              {#if rightType.type !== 'any'}
                <span class="flow-type-badge">{typeLabel(rightType)}</span>
              {/if}
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect ${rightLabel} from Compare to`}
                title="Disconnect"
                onclick={() => ondisconnect(rightEdge.id)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </div>
        </div>
      {:else}
        <SlotValueField
          value={row.right}
          label="Compare to"
          placeholder="Enter a value or connect one below…"
          expectedType={rightExpected}
          {values}
          {graph}
          {exprContext}
          {disabled}
          onchange={(right) => onchange({ ...row, right })}
          {onactivate}
        />
        {#if !disabled && onrequestvalue}
          <div>
            <button
              type="button"
              class="secondary small"
              aria-label="Connect a value to Compare to"
              onclick={(event) => onrequestvalue('right', event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Connect a value…
            </button>
          </div>
        {/if}
      {/if}
    {/if}

    <p class="muted small" style="margin: 0;">
      Outputs <strong>boolean</strong>. Combine multiple conditions with an
      <strong>AND</strong>, <strong>OR</strong>, or <strong>NOT</strong> Logic Gate block.
    </p>
  {/if}
</div>
