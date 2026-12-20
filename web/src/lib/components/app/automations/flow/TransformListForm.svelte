<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type AggregateOp,
    aggregateOpSpec,
    aggregateOpsForType,
    compactTypeLabel,
    effectiveTransformSource,
    type FlowGraph,
    fieldTypeOnListOrRecord,
    resolveValueRefType,
    type TransformConfig,
    type TransformNode,
  } from '@/lib/models/automations/flowGraph'
  import WiredPortField from './WiredPortField.svelte'
  import { fieldsOfTransformSource, resolveWiredTransformPort } from './transformFormHelpers'

  type ListConfig = Extract<
    TransformConfig,
    { kind: 'filter_rows' | 'column_aggregate' | 'list_item' }
  >

  interface Props {
    node: TransformNode
    config: ListConfig
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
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
    catalog,
    disabled = false,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const uid = $props.id()
  const wiredSrc = $derived(resolveWiredTransformPort(graph, node.id, 'source', values, catalog))
  const wiredIdx = $derived(resolveWiredTransformPort(graph, node.id, 'index', values, catalog))

  let numericParamDraftError = $state<string | null>(null)
  let lastParamScopeKey = ''

  $effect(() => {
    const scopeKey = `${node.id}:${config.kind}:${config.kind === 'column_aggregate' ? config.op : ''}`
    if (scopeKey !== lastParamScopeKey) {
      lastParamScopeKey = scopeKey
      numericParamDraftError = null
    }
  })

  function numericParamIssue(op: AggregateOp, value: number): string | null {
    if (!Number.isFinite(value) || value < 0) {
      return op === 'percentile'
        ? 'Enter a number from 0 to 100.'
        : 'Enter a whole number 0 or greater.'
    }
    if (op === 'percentile' && value > 100) {
      return 'Enter a number from 0 to 100.'
    }
    if (op === 'take' && !Number.isInteger(value)) {
      return 'Enter a whole number 0 or greater.'
    }
    return null
  }
</script>

{#if config.kind === 'filter_rows'}
  <WiredPortField
    label="List"
    wired={wiredSrc}
    expectedType={{ type: 'list' }}
    {disabled}
    {onselectnode}
    {ondisconnect}
    onconnect={onrequestvalue ? (anchor) => onrequestvalue('source', anchor) : undefined}
  />
  <p class="muted small" style="margin: 0;">
    Legacy inline row filter — replace with a <strong>Filter List</strong> block to filter items
    visually on the canvas.
  </p>
{:else if config.kind === 'column_aggregate'}
  {@const cfg = config}
  {@const effectiveSource = effectiveTransformSource(graph, node)}
  {@const fields = fieldsOfTransformSource(effectiveSource, graph, values, catalog)}
  {@const srcType = effectiveSource
    ? resolveValueRefType(effectiveSource, graph, values, catalog)
    : ({ type: 'any' } as DslType)}
  {@const isUnordered = srcType.type === 'list' && srcType.unordered === true}
  {@const elementType =
    cfg.column || cfg.field
      ? fieldTypeOnListOrRecord(srcType, values, cfg.column, cfg.field)
      : srcType.type === 'list' && srcType.item
        ? srcType.item
        : ({ type: 'any' } as DslType)}
  {@const ops = aggregateOpsForType(elementType, { unordered: isUnordered })}
  {@const activeOp = ops.some((o) => o.id === cfg.op) ? cfg.op : (ops[0]?.id ?? 'count')}
  {@const spec = aggregateOpSpec(activeOp)}

  <WiredPortField
    label="List"
    wired={wiredSrc}
    expectedType={{ type: 'list' }}
    {disabled}
    {onselectnode}
    {ondisconnect}
    onconnect={onrequestvalue ? (anchor) => onrequestvalue('source', anchor) : undefined}
  />

  {#if fields.length > 0}
    <div class="flow-field">
      <label for={`${uid}-tx-agg-col`}>Column / field</label>
      <Select
        id={`${uid}-tx-agg-col`}
        ariaLabel="Column / field"
        {disabled}
        value={cfg.column ? `col:${cfg.column}` : cfg.field ? `fld:${cfg.field}` : ''}
        options={[
          {
            value: '',
            label: isUnordered
              ? 'Whole list (count)'
              : 'Whole list (count / first / last)',
          },
          ...fields.map((f) => ({
            value: f.kind === 'column' ? `col:${f.id}` : `fld:${f.id}`,
            label: `${f.kind === 'column' ? `#${f.name}` : f.name} (${compactTypeLabel(f.type)})`,
          })),
        ]}
        onchange={(v) => {
          if (v.startsWith('col:')) {
            const colId = v.slice(4)
            const nextType = fieldTypeOnListOrRecord(srcType, values, colId, undefined)
            const nextOps = aggregateOpsForType(nextType, { unordered: isUnordered })
            const nextOp = nextOps.some((o) => o.id === cfg.op) ? cfg.op : (nextOps[0]?.id ?? 'count')
            onchange({ ...cfg, column: colId, field: undefined, op: nextOp })
          } else if (v.startsWith('fld:')) {
            const field = v.slice(4)
            const nextType = fieldTypeOnListOrRecord(srcType, values, undefined, field)
            const nextOps = aggregateOpsForType(nextType, { unordered: isUnordered })
            const nextOp = nextOps.some((o) => o.id === cfg.op) ? cfg.op : (nextOps[0]?.id ?? 'count')
            onchange({ ...cfg, column: undefined, field, op: nextOp })
          } else {
            const wholeType =
              srcType.type === 'list' && srcType.item
                ? srcType.item
                : ({ type: 'any' } as DslType)
            const nextOps = aggregateOpsForType(wholeType, { unordered: isUnordered })
            const nextOp = nextOps.some((o) => o.id === cfg.op) ? cfg.op : (nextOps[0]?.id ?? 'count')
            onchange({ ...cfg, column: undefined, field: undefined, op: nextOp })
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
        numericParamDraftError = null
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
        {@const savedParamError =
          cfg.param !== undefined && cfg.param !== ''
            ? numericParamIssue(activeOp, Number(cfg.param))
            : null}
        {@const paramError = numericParamDraftError ?? savedParamError}
        <input
          id={`${uid}-tx-agg-param`}
          type="number"
          min="0"
          max={activeOp === 'percentile' ? 100 : undefined}
          step={activeOp === 'take' ? '1' : 'any'}
          {disabled}
          placeholder={spec.param.placeholder}
          aria-invalid={paramError ? 'true' : undefined}
          aria-describedby={paramError ? `${uid}-tx-agg-param-err` : undefined}
          value={cfg.param ?? ''}
          oninput={(e) => {
            const raw = e.currentTarget.value.trim()
            if (raw === '' && !e.currentTarget.validity?.badInput) {
              numericParamDraftError = null
              onchange({ ...cfg, param: undefined })
              return
            }
            const parsed = raw === '' ? Number.NaN : Number(raw)
            const issue = numericParamIssue(activeOp, parsed)
            if (issue) {
              numericParamDraftError = issue
              return
            }
            numericParamDraftError = null
            onchange({ ...cfg, param: parsed })
          }}
        />
        {#if paramError}
          <p id={`${uid}-tx-agg-param-err`} class="automation-problem" role="alert">
            {paramError}
          </p>
        {/if}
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
  <WiredPortField
    label="List"
    wired={wiredSrc}
    expectedType={{ type: 'list' }}
    {disabled}
    buttonLabel="Connect a list"
    {onselectnode}
    {ondisconnect}
    onconnect={onrequestvalue ? (anchor) => onrequestvalue('source', anchor) : undefined}
  />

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
    <WiredPortField
      label="Index (0 = first)"
      portLabel="Index"
      wired={wiredIdx}
      expectedType={{ type: 'integer' }}
      {disabled}
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue ? (anchor) => onrequestvalue('index', anchor) : undefined}
    />
  {/if}
{/if}
