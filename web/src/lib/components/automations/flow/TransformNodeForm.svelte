<!--
  @component
  Data Transform & Stage 3 Column Op Node Inspector form (DR-0076 v2, FR-AUTO-227,
  FR-AUTO-230, FR-AUTO-236): Filter Rows/Entries, Column Aggregate, Math (including
  `clamp`), Date/Time, Text (`trim`/`lower`/`upper`/`length`), and Expression escape hatch.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { authState } from '@/lib/app/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import ExpressionDocumentField from '@/lib/components/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/components/automations/expressionValues'
  import { type DslType, typeLabel } from '@/lib/models/automations'
  import {
    type AggregateOp,
    aggregateOpSpec,
    aggregateOpsForType,
    createEmptyConditionGroup,
    type DataPill,
    type DateOp,
    dateOpSpec,
    dateOpsForType,
    type FlowGraph,
    type FlowNode,
    fieldTypeOnListOrRecord,
    type MathOp,
    mathOpSpec,
    mathOpsForType,
    resolveValueRefType,
    type StringOp,
    stringOpsForType,
    type TransformConfig,
    type TransformNode,
    transformDefaultLabel,
    type ValueRef,
    valueRefLabel,
  } from '@/lib/models/flowGraph'
  import ConditionGroupForm from './ConditionGroupForm.svelte'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'

  interface Props {
    node: TransformNode
    graph: FlowGraph
    values: ExpressionValues
    pills: readonly DataPill[]
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    onchange: (next: TransformNode) => void
    onactivate?: (insert: (ref: ValueRef) => void, expected: DslType | null, label: string) => void
  }

  let {
    node,
    graph,
    values,
    pills,
    catalog,
    exprContext,
    disabled = false,
    onchange,
    onactivate,
  }: Props = $props()

  const uid = $props.id()
  const names = $derived(valueNames(values))

  const listPills = $derived(pills.filter((p) => p.type.type === 'list' || p.type.type === 'any'))

  function setConfig(config: TransformConfig): void {
    onchange({ ...node, config })
  }

  function switchKind(kind: TransformConfig['kind']): void {
    if (disabled || node.config.kind === kind) return
    if (kind === 'filter_rows') {
      setConfig({
        kind: 'filter_rows',
        source: null,
        itemName: 'row',
        predicate: createEmptyConditionGroup(),
      })
    } else if (kind === 'column_aggregate') {
      setConfig({ kind: 'column_aggregate', source: null, op: 'sum' })
    } else if (kind === 'math') {
      setConfig({
        kind: 'math',
        op: 'add',
        left: { kind: 'empty' },
        right: { kind: 'empty' },
      })
    } else if (kind === 'date_calc') {
      setConfig({
        kind: 'date_calc',
        op: 'add_days',
        base: { kind: 'ref', ref: { kind: 'clock', which: 'today' } },
        amount: { kind: 'literal', valueType: 'integer', value: 1 },
      })
    } else if (kind === 'string_op') {
      setConfig({
        kind: 'string_op',
        op: 'trim',
        input: { kind: 'empty' },
      })
    } else {
      setConfig({ kind: 'expr', xml: '' })
    }
  }

  /** Finds table columns or checklist fields available on a list source ref. */
  function fieldsOfSource(
    source: ValueRef | null,
  ): Array<{ kind: 'column' | 'field'; id: string; name: string; type: DslType }> {
    if (!source) return []
    // Unwrap filter_rows transform to find underlying table/checklist block.
    let rootRef: ValueRef | null = source
    const seen = new Set<string>()
    while (rootRef?.kind === 'transform_output' && !seen.has(rootRef.nodeId)) {
      seen.add(rootRef.nodeId)
      const upstream: FlowNode | undefined = graph.nodes[rootRef.nodeId]
      rootRef =
        upstream?.kind === 'transform' && upstream.config.kind === 'filter_rows'
          ? upstream.config.source
          : null
    }
    if (rootRef?.kind === 'page_value' && rootRef.attrs.block) {
      const block = rootRef.attrs.block
      const cols = values.columns.filter((c) => c.table === block)
      if (cols.length > 0) {
        return cols.map((c) => ({
          kind: 'column' as const,
          id: c.attrs.id,
          name: c.name,
          type: fieldTypeOnListOrRecord(
            resolveValueRefType(source, graph, values, catalog),
            values,
            c.attrs.id,
            undefined,
          ),
        }))
      }
      const listType = resolveValueRefType(source, graph, values, catalog)
      if (listType.type === 'list' && listType.item?.type === 'record') {
        return Object.entries(listType.item.fields).map(([field, type]) => ({
          kind: 'field' as const,
          id: field,
          name: field,
          type,
        }))
      }
    }
    const resolved = resolveValueRefType(source, graph, values, catalog)
    if (resolved.type === 'list' && resolved.item?.type === 'record') {
      return Object.entries(resolved.item.fields).map(([field, type]) => ({
        kind: 'field' as const,
        id: field,
        name: field,
        type,
      }))
    }
    return []
  }

  function pillValueKey(ref: ValueRef | null): string {
    if (!ref) return ''
    return JSON.stringify(ref)
  }

  const MATH_OPS = mathOpsForType({ type: 'float' })
  const STRING_OPS = stringOpsForType({ type: 'string' })
  const DATE_OPS = dateOpsForType({ type: 'time' })
</script>

<div class="flow-inspector-section">
  <div class="flow-inspector-section-head">
    <span class="flow-inspector-label">Transform</span>
    <span class="flow-type-badge">outputs {typeLabel(node.outputType)}</span>
  </div>

  <div class="flow-field">
    <label for={`${uid}-tx-label`}>Output name</label>
    <input
      id={`${uid}-tx-label`}
      type="text"
      {disabled}
      placeholder={transformDefaultLabel(node, values, graph)}
      value={node.label ?? ''}
      oninput={(e) => onchange({ ...node, label: e.currentTarget.value || undefined })}
    />
  </div>

  <div class="flow-mode-tabs" role="group" aria-label="Transform kind">
    <button
      type="button"
      class="flow-mode-tab"
      aria-pressed={node.config.kind === 'filter_rows' ? 'true' : 'false'}
      {disabled}
      onclick={() => switchKind('filter_rows')}
    >
      Filter
    </button>
    <button
      type="button"
      class="flow-mode-tab"
      aria-pressed={node.config.kind === 'column_aggregate' ? 'true' : 'false'}
      {disabled}
      onclick={() => switchKind('column_aggregate')}
    >
      Aggregate
    </button>
    <button
      type="button"
      class="flow-mode-tab"
      aria-pressed={node.config.kind === 'math' ? 'true' : 'false'}
      {disabled}
      onclick={() => switchKind('math')}
    >
      Math
    </button>
    <button
      type="button"
      class="flow-mode-tab"
      aria-pressed={node.config.kind === 'date_calc' ? 'true' : 'false'}
      {disabled}
      onclick={() => switchKind('date_calc')}
    >
      Date
    </button>
    <button
      type="button"
      class="flow-mode-tab"
      aria-pressed={node.config.kind === 'string_op' ? 'true' : 'false'}
      {disabled}
      onclick={() => switchKind('string_op')}
    >
      Text
    </button>
    <button
      type="button"
      class="flow-mode-tab"
      aria-pressed={node.config.kind === 'expr' ? 'true' : 'false'}
      {disabled}
      onclick={() => switchKind('expr')}
    >
      Expression
    </button>
  </div>

  {#if node.config.kind === 'filter_rows'}
    {@const cfg = node.config}
    <div class="flow-field">
      <label for={`${uid}-tx-filter-src`}>Table or list</label>
      <select
        id={`${uid}-tx-filter-src`}
        {disabled}
        value={pillValueKey(cfg.source)}
        onchange={(e) => {
          const picked = listPills.find((p) => JSON.stringify(p.ref) === e.currentTarget.value)
          setConfig({ ...cfg, source: picked?.ref ?? null })
        }}
      >
        <option value="">Pick a table, checklist, or list…</option>
        {#each listPills as pill (pill.id)}
          <option value={JSON.stringify(pill.ref)}>{pill.label} ({pill.typeLabel})</option>
        {/each}
      </select>
    </div>

    <div class="flow-field">
      <label for={`${uid}-tx-filter-item`}>Row variable name</label>
      <input
        id={`${uid}-tx-filter-item`}
        type="text"
        {disabled}
        value={cfg.itemName}
        oninput={(e) => setConfig({ ...cfg, itemName: e.currentTarget.value || 'row' })}
      />
    </div>

    <ConditionGroupForm
      group={cfg.predicate}
      {graph}
      {values}
      {catalog}
      exprContext={{ ...exprContext, item: cfg.itemName || 'row' }}
      {disabled}
      heading="Keep rows matching"
      onchange={(predicate) => setConfig({ ...cfg, predicate })}
      {onactivate}
    />
  {:else if node.config.kind === 'column_aggregate'}
    {@const cfg = node.config}
    {@const fields = fieldsOfSource(cfg.source)}
    {@const srcType = cfg.source ? resolveValueRefType(cfg.source, graph, values, catalog) : ({ type: 'any' } as DslType)}
    {@const elementType =
      cfg.column || cfg.field
        ? fieldTypeOnListOrRecord(srcType, values, cfg.column, cfg.field)
        : srcType.type === 'list' && srcType.item
          ? srcType.item
          : ({ type: 'any' } as DslType)}
    {@const ops = aggregateOpsForType(elementType)}
    {@const activeOp = ops.some((o) => o.id === cfg.op) ? cfg.op : (ops[0]?.id ?? 'count')}
    {@const spec = aggregateOpSpec(activeOp)}

    <div class="flow-field">
      <label for={`${uid}-tx-agg-src`}>Table, checklist, or filtered rows</label>
      <select
        id={`${uid}-tx-agg-src`}
        {disabled}
        value={pillValueKey(cfg.source)}
        onchange={(e) => {
          const picked = listPills.find((p) => JSON.stringify(p.ref) === e.currentTarget.value)
          setConfig({
            ...cfg,
            source: picked?.ref ?? null,
            column: undefined,
            field: undefined,
          })
        }}
      >
        <option value="">Pick source list or table…</option>
        {#each listPills as pill (pill.id)}
          <option value={JSON.stringify(pill.ref)}>{pill.label} ({pill.typeLabel})</option>
        {/each}
      </select>
    </div>

    {#if fields.length > 0}
      <div class="flow-field">
        <label for={`${uid}-tx-agg-col`}>Column / field</label>
        <select
          id={`${uid}-tx-agg-col`}
          {disabled}
          value={cfg.column ? `col:${cfg.column}` : cfg.field ? `fld:${cfg.field}` : ''}
          onchange={(e) => {
            const v = e.currentTarget.value
            if (v.startsWith('col:')) {
              const colId = v.slice(4)
              const nextType = fieldTypeOnListOrRecord(srcType, values, colId, undefined)
              const nextOps = aggregateOpsForType(nextType)
              const nextOp = nextOps.some((o) => o.id === cfg.op) ? cfg.op : (nextOps[0]?.id ?? 'count')
              setConfig({ ...cfg, column: colId, field: undefined, op: nextOp })
            } else if (v.startsWith('fld:')) {
              const field = v.slice(4)
              const nextType = fieldTypeOnListOrRecord(srcType, values, undefined, field)
              const nextOps = aggregateOpsForType(nextType)
              const nextOp = nextOps.some((o) => o.id === cfg.op) ? cfg.op : (nextOps[0]?.id ?? 'count')
              setConfig({ ...cfg, column: undefined, field, op: nextOp })
            } else {
              setConfig({ ...cfg, column: undefined, field: undefined })
            }
          }}
        >
          <option value="">Whole list (count / first / last)</option>
          {#each fields as f (f.id)}
            <option value={f.kind === 'column' ? `col:${f.id}` : `fld:${f.id}`}>
              {f.kind === 'column' ? `#${f.name}` : f.name} ({typeLabel(f.type)})
            </option>
          {/each}
        </select>
      </div>
    {/if}

    <div class="flow-field">
      <label for={`${uid}-tx-agg-op`}>Operation</label>
      <select
        id={`${uid}-tx-agg-op`}
        {disabled}
        value={activeOp}
        onchange={(e) => {
          const op = e.currentTarget.value as AggregateOp
          const opInfo = aggregateOpSpec(op)
          setConfig({
            ...cfg,
            op,
            param: opInfo.param ? opInfo.param.defaultValue : undefined,
          })
        }}
      >
        {#each ops as op (op.id)}
          <option value={op.id}>{op.label} — {op.about}</option>
        {/each}
      </select>
    </div>

    {#if spec.param}
      <div class="flow-field">
        <label for={`${uid}-tx-agg-param`}>{spec.param.name}</label>
        {#if spec.param.kind === 'number'}
          <input
            id={`${uid}-tx-agg-param`}
            type="number"
            {disabled}
            placeholder={spec.param.placeholder}
            value={cfg.param ?? spec.param.defaultValue}
            oninput={(e) => setConfig({ ...cfg, param: Number(e.currentTarget.value) })}
          />
        {:else}
          <input
            id={`${uid}-tx-agg-param`}
            type="text"
            {disabled}
            placeholder={spec.param.placeholder}
            value={String(cfg.param ?? spec.param.defaultValue)}
            oninput={(e) => setConfig({ ...cfg, param: e.currentTarget.value })}
          />
        {/if}
      </div>
    {/if}

    {#if cfg.source}
      <p class="muted small" style="margin: 0;">
        Compiles inline from <code>{valueRefLabel(cfg.source, values, graph)}</code> and exposes a
        <strong>{typeLabel(node.outputType)}</strong> Data Pill to downstream steps.
      </p>
    {/if}
  {:else if node.config.kind === 'math'}
    {@const cfg = node.config}
    {@const opMeta = mathOpSpec(cfg.op)}
    <div class="flow-field">
      <label for={`${uid}-tx-math-op`}>Math operation</label>
      <select
        id={`${uid}-tx-math-op`}
        {disabled}
        value={cfg.op}
        onchange={(e) => {
          const op = e.currentTarget.value as MathOp
          const spec = mathOpSpec(op)
          setConfig({
            ...cfg,
            op,
            ...(spec.arity === 'ternary'
              ? {
                  min: cfg.min ?? { kind: 'literal', valueType: 'integer', value: 0 },
                  max: cfg.max ?? { kind: 'literal', valueType: 'integer', value: 100 },
                }
              : {}),
          })
        }}
      >
        {#each MATH_OPS as op (op.id)}
          <option value={op.id}>{op.label}</option>
        {/each}
      </select>
    </div>
    <SlotValueField
      value={cfg.left}
      label={opMeta.arity === 'binary' ? 'Left number' : 'Number'}
      expectedType={{ type: 'float' }}
      {values}
      {graph}
      {exprContext}
      {disabled}
      onchange={(left) => setConfig({ ...cfg, left })}
      {onactivate}
    />
    {#if opMeta.arity === 'binary'}
      <SlotValueField
        value={cfg.right ?? { kind: 'empty' }}
        label="Right number"
        expectedType={{ type: 'float' }}
        {values}
        {graph}
        {exprContext}
        {disabled}
        onchange={(right) => setConfig({ ...cfg, right })}
        {onactivate}
      />
    {:else if opMeta.arity === 'ternary'}
      <SlotValueField
        value={cfg.min ?? { kind: 'literal', valueType: 'integer', value: 0 }}
        label="Minimum"
        expectedType={{ type: 'float' }}
        {values}
        {graph}
        {exprContext}
        {disabled}
        onchange={(min) => setConfig({ ...cfg, min })}
        {onactivate}
      />
      <SlotValueField
        value={cfg.max ?? { kind: 'literal', valueType: 'integer', value: 100 }}
        label="Maximum"
        expectedType={{ type: 'float' }}
        {values}
        {graph}
        {exprContext}
        {disabled}
        onchange={(max) => setConfig({ ...cfg, max })}
        {onactivate}
      />
    {/if}
  {:else if node.config.kind === 'string_op'}
    {@const cfg = node.config}
    <div class="flow-field">
      <label for={`${uid}-tx-str-op`}>Text operation</label>
      <select
        id={`${uid}-tx-str-op`}
        {disabled}
        value={cfg.op}
        onchange={(e) => setConfig({ ...cfg, op: e.currentTarget.value as StringOp })}
      >
        {#each STRING_OPS as op (op.id)}
          <option value={op.id}>{op.label} — {op.about}</option>
        {/each}
      </select>
    </div>
    <SlotValueField
      value={cfg.input}
      label="Input text"
      expectedType={{ type: 'string' }}
      {values}
      {graph}
      {exprContext}
      {disabled}
      onchange={(input) => setConfig({ ...cfg, input })}
      {onactivate}
    />
  {:else if node.config.kind === 'date_calc'}
    {@const cfg = node.config}
    {@const opMeta = dateOpSpec(cfg.op)}
    <div class="flow-field">
      <label for={`${uid}-tx-date-op`}>Date operation</label>
      <select
        id={`${uid}-tx-date-op`}
        {disabled}
        value={cfg.op}
        onchange={(e) => setConfig({ ...cfg, op: e.currentTarget.value as DateOp })}
      >
        {#each DATE_OPS as op (op.id)}
          <option value={op.id}>{op.label}</option>
        {/each}
      </select>
    </div>
    <SlotValueField
      value={cfg.base}
      label="Base date / time"
      expectedType={{ type: 'time' }}
      {values}
      {graph}
      {exprContext}
      {disabled}
      onchange={(base) => setConfig({ ...cfg, base })}
      {onactivate}
    />
    {#if opMeta.takesAmount}
      <SlotValueField
        value={cfg.amount ?? { kind: 'literal', valueType: 'integer', value: 1 }}
        label="Amount"
        expectedType={{ type: 'integer' }}
        {values}
        {graph}
        {exprContext}
        {disabled}
        onchange={(amount) => setConfig({ ...cfg, amount })}
        {onactivate}
      />
    {/if}
    {#if cfg.op === 'format'}
      <div class="flow-field">
        <label for={`${uid}-tx-date-fmt`}>Format layout</label>
        <input
          id={`${uid}-tx-date-fmt`}
          type="text"
          {disabled}
          aria-describedby={`${uid}-tx-date-fmt-hint`}
          placeholder="2006-01-02"
          value={cfg.format ?? '2006-01-02'}
          oninput={(e) => setConfig({ ...cfg, format: e.currentTarget.value })}
        />
        <span id={`${uid}-tx-date-fmt-hint`} class="muted small">
          Go date layout, e.g. <code>2006-01-02</code> or <code>Jan 2, 2006</code>.
        </span>
      </div>
    {/if}
  {:else}
    {@const cfg = node.config}
    <div class="flow-field">
      <span class="flow-field-label">Expression</span>
      <ExpressionDocumentField
        value={cfg.xml}
        env={exprContext.env}
        expected={null}
        item={exprContext.item}
        labels={exprContext.labels}
        rule={exprContext.rule}
        {values}
        {names}
        users={pagePropertiesState.propertyUserOptions}
        currentUser={authState.currentUserSummary}
        {disabled}
        ariaLabel="Transform expression"
        onchange={(xml) => setConfig({ kind: 'expr', xml })}
      />
    </div>
  {/if}
</div>
