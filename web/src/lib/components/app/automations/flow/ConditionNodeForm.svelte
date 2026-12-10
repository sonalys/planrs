<!--
  @component
  Atomic single-predicate Condition Node Inspector form (DR-0077, FR-AUTO-229,
  FR-AUTO-230, FR-AUTO-236):
  - Shows wired `Input` value pill + Disconnect (supporting both page refs and
    constant/record Value blocks), type-filtered Operator from
    `operatorsForType(leftType)` (including `contains item`, `any item matches`,
    and `every item matches` for lists, tables, and checklists!), and `Compare to`
    or item predicate builder.
  - Exposes 2 canvas outputs: `Match` (true) and `Not match` (false).
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import ExpressionDocumentField from '@/lib/components/app/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/models/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import { compileSlotToXml } from '@/lib/models/automations/flowCompile'
  import {
    type ConditionNode,
    type ConditionOperator,
    type ConditionRow,
    compactTypeLabel,
    createEmptyConditionGroup,
    createEmptyConditionRow,
    type DataPill,
    edgeSourceSlot,
    edgeSourceValueRef,
    effectivePortSlot,
    effectiveTransformSource,
    type FlowGraph,
    type FlowNode,
    fieldTypeOnListOrRecord,
    flowTypeLabel,
    incomingDataEdge,
    isTypeCompatible,
    operatorSpec,
    operatorsForType,
    pluginDisplayName,
    resolvePortOutputType,
    resolveSlotValueType,
    resolveValueRefType,
    slotShortSummary,
    transformDefaultLabel,
    type ValueRef,
    valueSourceDisplayLabel,
  } from '@/lib/models/automations/flowGraph'
  import ConditionGroupForm from './ConditionGroupForm.svelte'
  import FlowRefText from './FlowRefText.svelte'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'

  interface Props {
    node: ConditionNode
    graph: FlowGraph
    values: ExpressionValues
    pills?: readonly DataPill[]
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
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
    pills = [],
    catalog,
    exprContext,
    disabled = false,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const uid = $props.id()
  const names = $derived(valueNames(values))
  const row = $derived(node.row)

  function wiredPort(portId: 'left' | 'right'): {
    edgeId: string
    fromNodeId: string
    label: string
    type: DslType
    ref: ValueRef | null
  } | null {
    const edge = incomingDataEdge(graph, node.id, portId)
    if (!edge) return null
    const fromNode = graph.nodes[edge.fromNodeId]
    if (!fromNode) return null
    const slot = edgeSourceSlot(graph, edge)
    const ref = edgeSourceValueRef(graph, edge)
    const outType =
      resolvePortOutputType(fromNode, edge.fromPortId, graph, values, catalog) ??
      (slot ? resolveSlotValueType(slot, graph, values, catalog) : { type: 'any' as const })
    const label =
      fromNode.kind === 'value_source'
        ? valueSourceDisplayLabel(fromNode, values, graph)
        : fromNode.kind === 'transform'
          ? fromNode.label?.trim() ||
            transformDefaultLabel(fromNode, values, graph, undefined, catalog)
          : fromNode.kind === 'call'
            ? fromNode.as.trim() ||
              `${pluginDisplayName(fromNode.pluginInstallationId, catalog)}.${fromNode.functionName}`
            : slot
              ? slotShortSummary(slot, values, graph)
              : edge.fromNodeId
    return { edgeId: edge.id, fromNodeId: edge.fromNodeId, label, type: outType, ref }
  }

  const leftWired = $derived(wiredPort('left'))
  const rightWired = $derived(wiredPort('right'))

  function itemFieldsForListSource(
    ref: ValueRef | null,
    listType: DslType,
  ): Array<{ kind: 'column' | 'field'; id: string; name: string; type: DslType }> {
    if (ref) {
      let rootRef: ValueRef | null = ref
      const seen = new Set<string>()
      while (rootRef?.kind === 'transform_output' && !seen.has(rootRef.nodeId)) {
        seen.add(rootRef.nodeId)
        const upstream: FlowNode | undefined = graph.nodes[rootRef.nodeId]
        if (upstream?.kind === 'filter_list') {
          const listSlot = effectivePortSlot(
            graph,
            upstream.id,
            'list',
            upstream.list,
          )
          rootRef = listSlot.kind === 'ref' ? listSlot.ref : null
        } else {
          rootRef =
            upstream?.kind === 'transform' && upstream.config.kind === 'filter_rows'
              ? effectiveTransformSource(graph, upstream)
              : null
        }
      }
      if (rootRef?.kind === 'page_value' && rootRef.attrs.block) {
        const cols = values.columns.filter((c) => c.table === rootRef?.attrs.block)
        if (cols.length > 0) {
          return cols.map((c) => ({
            kind: 'column' as const,
            id: c.attrs.id,
            name: c.name,
            type: fieldTypeOnListOrRecord(
              resolveValueRefType(ref, graph, values, catalog),
              values,
              c.attrs.id,
              undefined,
            ),
          }))
        }
      }
    }
    if (listType.type === 'list' && listType.item?.type === 'record') {
      return Object.entries(listType.item.fields).map(([field, type]) => ({
        kind: 'field' as const,
        id: field,
        name: field,
        type,
      }))
    }
    return []
  }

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
      values,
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
  const CONDITION_MODE_OPTIONS: readonly SegmentedOption<'compare' | 'expr'>[] = [
    { value: 'compare', label: 'Builder' },
    { value: 'expr', label: 'Expression' },
  ]
</script>

<div class="flow-inspector-section">
  {#if !disabled}
    <SegmentedControl
      value={row.kind}
      options={CONDITION_MODE_OPTIONS}
      ariaLabel="Condition mode"
      fullWidth
      onchange={(next) => {
        if (next === 'compare' && row.kind === 'expr') onchange(createEmptyConditionRow(0))
        if (next === 'expr' && row.kind === 'compare') {
          onchange({ kind: 'expr', id: row.id, xml: seedConditionRowXml(row) })
        }
      }}
    />
  {/if}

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
    {@const isListPredicate = effectiveOp === 'list_any' || effectiveOp === 'list_all'}

    <div class="flow-field">
      <div class="flow-inspector-section-head">
        <span class="flow-field-label">Input</span>
        {#if !leftWired && leftType.type !== 'any'}
          <span class="flow-type-badge" title={flowTypeLabel(leftType)}>{compactTypeLabel(leftType)}</span>
        {/if}
      </div>

      {#if leftWired}
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(leftWired.fromNodeId)}
          >
            <FlowRefText text={leftWired.label} />
            {#if leftType.type !== 'any'}
              <span class="flow-type-badge" title={flowTypeLabel(leftType)}>
                {compactTypeLabel(leftType)}
              </span>
            {/if}
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${leftWired.label} from Input`}
              title="Disconnect"
              onclick={() => ondisconnect(leftWired.edgeId)}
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
          onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('left', anchor) : undefined}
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
        />
      {:else if !disabled && onrequestvalue}
        <div>
          <button
            type="button"
            class="secondary small"
            onclick={(event) => onrequestvalue('left', event.currentTarget)}
          >
            <Icon name="plus" size={12} /> Connect a value
          </button>
        </div>
      {/if}
    </div>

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
          const needsPred = nextOp === 'list_any' || nextOp === 'list_all'
          onchange({
            ...row,
            operator: nextOp,
            right: nextSpec.takesRight ? row.right : { kind: 'empty' },
            ...(needsPred
              ? {
                  itemName: row.itemName || 'entry',
                  itemPredicate: row.itemPredicate ?? createEmptyConditionGroup(),
                }
              : { itemPredicate: undefined }),
          })
        }}
      />
    </div>

    {#if isListPredicate}
      {@const itemName = row.itemName || 'entry'}
      {@const itemFields = itemFieldsForListSource(leftWired?.ref ?? (row.left.kind === 'ref' ? row.left.ref : null), leftType)}
      <div class="flow-field">
        <label for={`${uid}-cond-item-name`}>Item variable name</label>
        <input
          id={`${uid}-cond-item-name`}
          type="text"
          {disabled}
          value={itemName}
          oninput={(e) =>
            onchange({ ...row, itemName: e.currentTarget.value.trim() || 'entry' })}
        />
      </div>
      <ConditionGroupForm
        group={row.itemPredicate ?? createEmptyConditionGroup()}
        {graph}
        {values}
        {pills}
        rowFields={itemFields}
        {catalog}
        exprContext={{ ...exprContext, item: itemName }}
        {disabled}
        heading={effectiveOp === 'list_any'
          ? 'At least one item matches'
          : 'Every item matches'}
        onchange={(itemPredicate) => onchange({ ...row, itemName, itemPredicate })}
      />
    {:else if spec.takesRight || rightWired}
      {#if rightWired}
        {@const rightCompat = isTypeCompatible(rightWired.type, rightExpected)}
        <div class="flow-field">
          <span class="flow-field-label">Compare to</span>
          <div class="flow-wired-pill-row" class:incompatible={!rightCompat}>
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(rightWired.fromNodeId)}
            >
              <FlowRefText text={rightWired.label} />
              {#if rightWired.type.type !== 'any'}
                <span class="flow-type-badge" title={flowTypeLabel(rightWired.type)}>
                  {compactTypeLabel(rightWired.type)}
                </span>
              {/if}
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect ${rightWired.label} from Compare to`}
                title="Disconnect"
                onclick={() => ondisconnect(rightWired.edgeId)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </div>
        </div>
      {:else if rightExpected?.type === 'record'}
        <div class="flow-field">
          <div class="flow-inspector-section-head">
            <span class="flow-field-label">Compare to</span>
            <span class="flow-type-badge" title={flowTypeLabel(rightExpected)}>
              {compactTypeLabel(rightExpected)}
            </span>
          </div>
          {#if !disabled && onrequestvalue}
            <div>
              <button
                type="button"
                class="secondary small"
                aria-label="Connect a value to Compare to"
                onclick={(event) => onrequestvalue('right', event.currentTarget)}
              >
                <Icon name="plus" size={12} /> Connect or create item
              </button>
            </div>
          {/if}
        </div>
      {:else}
        <SlotValueField
          value={row.right}
          label="Compare to"
          placeholder="Enter a value or connect a block…"
          expectedType={rightExpected}
          {values}
          {graph}
          {exprContext}
          {disabled}
          onchange={(right) => onchange({ ...row, right })}
        />
        {#if !disabled && onrequestvalue}
          <div>
            <button
              type="button"
              class="secondary small"
              aria-label="Connect a value to Compare to"
              onclick={(event) => onrequestvalue('right', event.currentTarget)}
            >
              <Icon name="plus" size={12} /> Connect or create value block
            </button>
          </div>
        {/if}
      {/if}
    {/if}
  {/if}
</div>
