<!--
  @component
  List transform category subform (`filter_rows`, `column_aggregate`, `list_item`).
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type AggregateOp,
    aggregateOpSpec,
    aggregateOpsForType,
    compactTypeLabel,
    type DataPill,
    effectiveTransformSource,
    type FlowGraph,
    fieldTypeOnListOrRecord,
    resolveValueRefType,
    type TransformConfig,
    type TransformNode,
  } from '@/lib/models/automations/flowGraph'
  import ConditionGroupForm from './ConditionGroupForm.svelte'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'
  import TransformWiredPortPill from './TransformWiredPortPill.svelte'
  import {
    fieldsOfTransformSource,
    pillValueKey,
    resolveWiredTransformPort,
  } from './transformFormHelpers'

  type ListConfig = Extract<
    TransformConfig,
    { kind: 'filter_rows' | 'column_aggregate' | 'list_item' }
  >

  interface Props {
    node: TransformNode
    config: ListConfig
    graph: FlowGraph
    values: ExpressionValues
    pills: readonly DataPill[]
    listPills: readonly DataPill[]
    catalog: PluginCatalog | null
    exprContext: FlowExpressionContext
    disabled?: boolean
    onchange: (next: ListConfig) => void
    ondisconnect?: (edgeId: string) => void
    onselectnode?: (nodeId: string) => void
    onrequestvalue?: (portId: string, anchor?: HTMLElement) => void
  }

  let {
    node,
    config,
    graph,
    values,
    pills,
    listPills,
    catalog,
    exprContext,
    disabled = false,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const uid = $props.id()
  const wiredSrc = $derived(resolveWiredTransformPort(graph, node.id, 'source', values, catalog))
  const wiredIdx = $derived(resolveWiredTransformPort(graph, node.id, 'index', values, catalog))
  const uniqueListPills = $derived.by(() => {
    const seen = new Set<string>()
    const out: DataPill[] = []
    for (const pill of listPills) {
      const key = JSON.stringify(pill.ref)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(pill)
    }
    return out
  })
</script>

{#if config.kind === 'filter_rows'}
  {@const cfg = config}
  {@const filterFields = fieldsOfTransformSource(
    effectiveTransformSource(graph, node),
    graph,
    values,
    catalog,
  )}
  <div class="flow-field">
    <label for={`${uid}-tx-filter-src`}>List</label>
    {#if wiredSrc}
      <TransformWiredPortPill
        wired={wiredSrc}
        portLabel="List"
        {disabled}
        {onselectnode}
        {ondisconnect}
      />
    {:else if cfg.source}
      <Select
        id={`${uid}-tx-filter-src`}
        ariaLabel="List"
        {disabled}
        value={pillValueKey(cfg.source)}
        options={[
          { value: '', label: 'Pick a table, checklist, or list' },
          ...uniqueListPills.map((pill) => ({
            value: JSON.stringify(pill.ref),
            label: `${pill.label} (${compactTypeLabel(pill.type)})`,
          })),
        ]}
        onchange={(v) => {
          const picked = listPills.find((p) => JSON.stringify(p.ref) === v)
          onchange({ ...cfg, source: picked?.ref ?? null })
        }}
      />
    {:else if !disabled && onrequestvalue}
      <div>
        <button
          type="button"
          class="secondary small"
          onclick={(event) => onrequestvalue('source', event.currentTarget)}
        >
          <Icon name="plus" size={12} /> Connect a value
        </button>
      </div>
    {/if}
  </div>

  <ConditionGroupForm
    group={cfg.predicate}
    {graph}
    {values}
    {pills}
    rowFields={filterFields}
    {catalog}
    exprContext={{ ...exprContext, item: cfg.itemName || 'row' }}
    {disabled}
    heading="Keep rows matching"
    onchange={(predicate) => onchange({ ...cfg, predicate })}
  />
{:else if config.kind === 'column_aggregate'}
  {@const cfg = config}
  {@const effectiveSource = effectiveTransformSource(graph, node)}
  {@const fields = fieldsOfTransformSource(effectiveSource, graph, values, catalog)}
  {@const srcType = effectiveSource
    ? resolveValueRefType(effectiveSource, graph, values, catalog)
    : ({ type: 'any' } as DslType)}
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
    <label for={`${uid}-tx-agg-src`}>List</label>
    {#if wiredSrc}
      <TransformWiredPortPill
        wired={wiredSrc}
        portLabel="List"
        {disabled}
        {onselectnode}
        {ondisconnect}
      />
    {:else if cfg.source}
      <Select
        id={`${uid}-tx-agg-src`}
        ariaLabel="List"
        {disabled}
        value={pillValueKey(cfg.source)}
        options={[
          { value: '', label: 'Pick source list or table' },
          ...uniqueListPills.map((pill) => ({
            value: JSON.stringify(pill.ref),
            label: `${pill.label} (${compactTypeLabel(pill.type)})`,
          })),
        ]}
        onchange={(v) => {
          const picked = listPills.find((p) => JSON.stringify(p.ref) === v)
          onchange({
            ...cfg,
            source: picked?.ref ?? null,
            column: undefined,
            field: undefined,
          })
        }}
      />
    {:else if !disabled && onrequestvalue}
      <div>
        <button
          type="button"
          class="secondary small"
          onclick={(event) => onrequestvalue('source', event.currentTarget)}
        >
          <Icon name="plus" size={12} /> Connect a value
        </button>
      </div>
    {/if}
  </div>

  {#if fields.length > 0}
    <div class="flow-field">
      <label for={`${uid}-tx-agg-col`}>Column / field</label>
      <Select
        id={`${uid}-tx-agg-col`}
        ariaLabel="Column / field"
        {disabled}
        value={cfg.column ? `col:${cfg.column}` : cfg.field ? `fld:${cfg.field}` : ''}
        options={[
          { value: '', label: 'Whole list (count / first / last)' },
          ...fields.map((f) => ({
            value: f.kind === 'column' ? `col:${f.id}` : `fld:${f.id}`,
            label: `${f.kind === 'column' ? `#${f.name}` : f.name} (${compactTypeLabel(f.type)})`,
          })),
        ]}
        onchange={(v) => {
          if (v.startsWith('col:')) {
            const colId = v.slice(4)
            const nextType = fieldTypeOnListOrRecord(srcType, values, colId, undefined)
            const nextOps = aggregateOpsForType(nextType)
            const nextOp = nextOps.some((o) => o.id === cfg.op) ? cfg.op : (nextOps[0]?.id ?? 'count')
            onchange({ ...cfg, column: colId, field: undefined, op: nextOp })
          } else if (v.startsWith('fld:')) {
            const field = v.slice(4)
            const nextType = fieldTypeOnListOrRecord(srcType, values, undefined, field)
            const nextOps = aggregateOpsForType(nextType)
            const nextOp = nextOps.some((o) => o.id === cfg.op) ? cfg.op : (nextOps[0]?.id ?? 'count')
            onchange({ ...cfg, column: undefined, field, op: nextOp })
          } else {
            onchange({ ...cfg, column: undefined, field: undefined })
          }
        }}
      />
    </div>
  {/if}

  <div class="flow-field">
    <label for={`${uid}-tx-agg-op`}>Operation</label>
    <Select
      id={`${uid}-tx-agg-op`}
      ariaLabel="Operation"
      {disabled}
      value={activeOp}
      options={ops.map((op) => ({ value: op.id, label: `${op.label} — ${op.about}` }))}
      onchange={(v) => {
        const op = v as AggregateOp
        const opInfo = aggregateOpSpec(op)
        onchange({
          ...cfg,
          op,
          param: opInfo.param ? opInfo.param.defaultValue : undefined,
        })
      }}
    />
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
          oninput={(e) => onchange({ ...cfg, param: Number(e.currentTarget.value) })}
        />
      {:else}
        <input
          id={`${uid}-tx-agg-param`}
          type="text"
          {disabled}
          placeholder={spec.param.placeholder}
          value={String(cfg.param ?? spec.param.defaultValue)}
          oninput={(e) => onchange({ ...cfg, param: e.currentTarget.value })}
        />
      {/if}
    </div>
  {/if}
{:else}
  {@const cfg = config}
  <div class="flow-field">
    <span class="flow-field-label">List</span>
    {#if wiredSrc}
      <TransformWiredPortPill
        wired={wiredSrc}
        portLabel="List"
        {disabled}
        {onselectnode}
        {ondisconnect}
      />
    {:else if !disabled && onrequestvalue}
      <div>
        <button
          type="button"
          class="secondary small"
          onclick={(event) => onrequestvalue('source', event.currentTarget)}
        >
          <Icon name="plus" size={12} /> Connect a list
        </button>
      </div>
    {/if}
  </div>

  <div class="flow-field">
    <label for={`${uid}-tx-list-item-mode`}>Item to get</label>
    <Select
      id={`${uid}-tx-list-item-mode`}
      ariaLabel="Item to get"
      {disabled}
      value={cfg.mode}
      options={[
        { value: 'first', label: 'First item (.first())' },
        { value: 'last', label: 'Last item (.last())' },
        { value: 'index', label: 'Item at index (.nth(index))' },
      ]}
      onchange={(v) => {
        const mode = v as 'first' | 'last' | 'index'
        onchange({ ...cfg, mode })
      }}
    />
  </div>

  {#if cfg.mode === 'index'}
    {#if wiredIdx}
      <div class="flow-field">
        <span class="flow-field-label">Index (0 = first)</span>
        <TransformWiredPortPill
          wired={wiredIdx}
          portLabel="Index"
          {disabled}
          {onselectnode}
          {ondisconnect}
        />
      </div>
    {:else}
      <SlotValueField
        value={cfg.index}
        label="Index (0 = first)"
        expectedType={{ type: 'integer' }}
        {values}
        {graph}
        {pills}
        {exprContext}
        {disabled}
        onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('index', anchor) : undefined}
        onchange={(index) => onchange({ ...cfg, index })}
      />
    {/if}
  {/if}
{/if}
