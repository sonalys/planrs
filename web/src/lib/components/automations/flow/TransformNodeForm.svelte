<!--
  @component
  Data Transform, Stage 3 Column Op, & First-Class Plugin Query Inspector form
  (DR-0077, DR-0073, FR-AUTO-130–138, FR-AUTO-227, FR-AUTO-230, FR-AUTO-236):
  Filter Rows/Entries, Column Aggregate, Math (including `clamp`), Date/Time,
  Text (`trim`/`lower`/`upper`/`length`), Plugin Query (plugin + query selector,
  typed named params, optional record field extraction), and Expression escape hatch.
  Reflects explicit canvas `data` wires with wired-pill + Disconnect controls.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { authState } from '@/lib/app/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import ExpressionDocumentField from '@/lib/components/automations/ExpressionDocumentField.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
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
    edgeSourceSlot,
    effectiveObjectSourceSlot,
    effectiveTransformSource,
    type FlowGraph,
    type FlowNode,
    fieldTypeOnListOrRecord,
    incomingDataEdge,
    isTypeCompatible,
    type MathOp,
    mathOpSpec,
    mathOpsForType,
    type ObjectTransformField,
    resolvePortOutputType,
    resolveSlotValueType,
    resolveTransformOutputType,
    resolveValueRefType,
    type StringOp,
    slotShortSummary,
    stringOpsForType,
    type TransformConfig,
    type TransformNode,
    transformDefaultLabel,
    type ValueRef,
    valueRefLabel,
    valueSourceDisplayLabel,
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
    ondisconnect?: (edgeId: string) => void
    onselectnode?: (nodeId: string) => void
    onrequestvalue?: (portId: string, anchor?: HTMLElement) => void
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
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const uid = $props.id()
  const names = $derived(valueNames(values))

  const listPills = $derived(pills.filter((p) => p.type.type === 'list' || p.type.type === 'any'))

  const queryPlugins = $derived(
    (catalog?.plugins ?? [])
      .map((p) => ({
        ...p,
        queries: p.functions.filter((f) => f.kind === 'query'),
      }))
      .filter((p) => p.queries.length > 0),
  )

  function setConfig(config: TransformConfig): void {
    onchange({
      ...node,
      category: config.kind === 'plugin_query' ? 'plugin' : 'transform',
      config,
    })
  }

  function wiredPort(portId: string): {
    edgeId: string
    fromNodeId: string
    label: string
    type: DslType
  } | null {
    const edge = incomingDataEdge(graph, node.id, portId)
    if (!edge) return null
    const fromNode = graph.nodes[edge.fromNodeId]
    if (!fromNode) return null
    const slot = edgeSourceSlot(graph, edge)
    const outType =
      resolvePortOutputType(fromNode, edge.fromPortId, graph, values, catalog) ??
      (slot ? resolveSlotValueType(slot, graph, values, catalog) : { type: 'any' as const })
    const label =
      fromNode.kind === 'value_source'
        ? valueSourceDisplayLabel(fromNode, values, graph)
        : fromNode.kind === 'transform'
          ? fromNode.label?.trim() || transformDefaultLabel(fromNode, values, graph)
          : fromNode.kind === 'call'
            ? fromNode.as.trim() || `${fromNode.pluginAlias}.${fromNode.functionName}`
            : slot
              ? slotShortSummary(slot, values, graph)
              : edge.fromNodeId
    return {
      edgeId: edge.id,
      fromNodeId: edge.fromNodeId,
      label,
      type: outType,
    }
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
    } else if (kind === 'list_item') {
      setConfig({
        kind: 'list_item',
        source: null,
        mode: 'first',
        index: { kind: 'literal', valueType: 'integer', value: 0 },
      })
    } else if (kind === 'object_transform') {
      setConfig({
        kind: 'object_transform',
        source: null,
        itemName: 'entry',
        mode: 'object',
        fields: [],
      })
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
    } else if (kind === 'plugin_query') {
      const firstPlugin = queryPlugins[0]
      const firstQuery = firstPlugin?.queries[0]
      setConfig({
        kind: 'plugin_query',
        pluginAlias: firstPlugin?.alias ?? '',
        functionName: firstQuery?.name ?? '',
        args: (firstQuery?.params ?? []).map(() => ({ kind: 'empty' as const })),
      })
    } else {
      setConfig({ kind: 'expr', xml: '' })
    }
  }

  function selectQueryPlugin(alias: string): void {
    const plugin = queryPlugins.find((p) => p.alias === alias)
    const fn = plugin?.queries[0]
    setConfig({
      kind: 'plugin_query',
      pluginAlias: alias,
      functionName: fn?.name ?? '',
      args: (fn?.params ?? []).map(() => ({ kind: 'empty' as const })),
      field: undefined,
    })
  }

  function selectQueryFunction(alias: string, fnName: string): void {
    const plugin = queryPlugins.find((p) => p.alias === alias)
    const fn = plugin?.queries.find((f) => f.name === fnName)
    setConfig({
      kind: 'plugin_query',
      pluginAlias: alias,
      functionName: fnName,
      args: (fn?.params ?? []).map(() => ({ kind: 'empty' as const })),
      field: undefined,
    })
  }

  /** Finds table columns or checklist fields available on a list source ref. */
  function fieldsOfSource(
    source: ValueRef | null,
  ): Array<{ kind: 'column' | 'field'; id: string; name: string; type: DslType }> {
    if (!source) return []
    // Unwrap filter_rows transform (including wired sources) to find underlying table/checklist block.
    let rootRef: ValueRef | null = source
    const seen = new Set<string>()
    while (rootRef?.kind === 'transform_output' && !seen.has(rootRef.nodeId)) {
      seen.add(rootRef.nodeId)
      const upstream: FlowNode | undefined = graph.nodes[rootRef.nodeId]
      rootRef =
        upstream?.kind === 'transform' && upstream.config.kind === 'filter_rows'
          ? effectiveTransformSource(graph, upstream)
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
    if (resolved.type === 'record') {
      return Object.entries(resolved.fields).map(([field, type]) => ({
        kind: 'field' as const,
        id: field,
        name: field,
        type,
      }))
    }
    return []
  }

  function fieldsOfObjectSlot(
    srcType: DslType,
    srcRef: ValueRef | null,
  ): Array<{ kind: 'column' | 'field'; id: string; name: string; type: DslType }> {
    if (srcRef) {
      const fromRef = fieldsOfSource(srcRef)
      if (fromRef.length > 0) return fromRef
    }
    const rec = srcType.type === 'list' ? srcType.item : srcType
    if (rec?.type === 'record') {
      return Object.entries(rec.fields).map(([field, type]) => ({
        kind: 'field' as const,
        id: field,
        name: field,
        type,
      }))
    }
    return []
  }

  function nextObjectFieldId(fields: readonly ObjectTransformField[]): string {
    const taken = new Set(fields.map((f) => f.id))
    let i = fields.length + 1
    while (taken.has(`f${i}`)) i += 1
    return `f${i}`
  }

  function pillValueKey(ref: ValueRef | null): string {
    if (!ref) return ''
    return JSON.stringify(ref)
  }

  const MATH_OPS = mathOpsForType({ type: 'float' })
  const STRING_OPS = stringOpsForType({ type: 'string' })
  const DATE_OPS = dateOpsForType({ type: 'time' })
  const resolvedOutputType = $derived(resolveTransformOutputType(node, graph, values, catalog))
</script>

<div class="flow-inspector-section">
  <div class="flow-inspector-section-head">
    <span class="flow-inspector-label">
      {node.config.kind === 'plugin_query' ? 'Plugin Query' : 'Transform'}
    </span>
    <span class="flow-type-badge">outputs {typeLabel(resolvedOutputType)}</span>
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
      aria-pressed={node.config.kind === 'list_item' ? 'true' : 'false'}
      {disabled}
      onclick={() => switchKind('list_item')}
    >
      List Item
    </button>
    <button
      type="button"
      class="flow-mode-tab"
      aria-pressed={node.config.kind === 'object_transform' ? 'true' : 'false'}
      {disabled}
      onclick={() => switchKind('object_transform')}
    >
      Compose / Unpack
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
    {#if queryPlugins.length > 0 || node.config.kind === 'plugin_query'}
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={node.config.kind === 'plugin_query' ? 'true' : 'false'}
        {disabled}
        onclick={() => switchKind('plugin_query')}
      >
        Plugin
      </button>
    {/if}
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
    {@const wiredSrc = wiredPort('source')}
    {@const filterFields = fieldsOfSource(effectiveTransformSource(graph, node))}
    <div class="flow-field">
      <label for={`${uid}-tx-filter-src`}>Table or list</label>
      {#if wiredSrc}
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredSrc.fromNodeId)}
          >
            <span>{wiredSrc.label}</span>
            <span class="flow-type-badge">{typeLabel(wiredSrc.type)}</span>
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredSrc.label} from List`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredSrc.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      {:else if cfg.source}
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
      {:else}
        <div class="flow-wired-guidance">
          <p class="muted small">
            Plug a table, checklist, or list block into List on the canvas, or drag left from List
            to pick one.
          </p>
          {#if !disabled && onrequestvalue}
            <div>
              <button
                type="button"
                class="secondary small"
                onclick={(event) => onrequestvalue('source', event.currentTarget)}
              >
                <Icon name="plus" size={12} /> Connect a value…
              </button>
            </div>
          {/if}
        </div>
      {/if}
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
      {pills}
      rowFields={filterFields}
      {catalog}
      exprContext={{ ...exprContext, item: cfg.itemName || 'row' }}
      {disabled}
      heading="Keep rows matching"
      onchange={(predicate) => setConfig({ ...cfg, predicate })}
    />
  {:else if node.config.kind === 'column_aggregate'}
    {@const cfg = node.config}
    {@const wiredSrc = wiredPort('source')}
    {@const effectiveSource = effectiveTransformSource(graph, node)}
    {@const fields = fieldsOfSource(effectiveSource)}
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
      <label for={`${uid}-tx-agg-src`}>Table, checklist, or filtered rows</label>
      {#if wiredSrc}
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredSrc.fromNodeId)}
          >
            <span>{wiredSrc.label}</span>
            <span class="flow-type-badge">{typeLabel(wiredSrc.type)}</span>
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredSrc.label} from List`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredSrc.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      {:else if cfg.source}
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
      {:else}
        <div class="flow-wired-guidance">
          <p class="muted small">
            Plug a table, checklist, or list block into List on the canvas, or drag left from List
            to pick one.
          </p>
          {#if !disabled && onrequestvalue}
            <div>
              <button
                type="button"
                class="secondary small"
                onclick={(event) => onrequestvalue('source', event.currentTarget)}
              >
                <Icon name="plus" size={12} /> Connect a value…
              </button>
            </div>
          {/if}
        </div>
      {/if}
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

    {#if effectiveSource}
      <p class="muted small" style="margin: 0;">
        Computes from <code>{valueRefLabel(effectiveSource, values, graph)}</code> and outputs a
        <strong>{typeLabel(node.outputType ?? { type: 'any' })}</strong> wire for downstream blocks.
      </p>
    {/if}
  {:else if node.config.kind === 'math'}
    {@const cfg = node.config}
    {@const opMeta = mathOpSpec(cfg.op)}
    {@const wiredLeft = wiredPort('left')}
    {@const wiredRight = wiredPort('right')}
    {@const wiredMin = wiredPort('min')}
    {@const wiredMax = wiredPort('max')}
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
    {#if wiredLeft}
      <div class="flow-field">
        <span class="flow-field-label">{opMeta.arity === 'binary' ? 'Left number' : 'Number'}</span>
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredLeft.fromNodeId)}
          >
            <span>{wiredLeft.label}</span>
            <span class="flow-type-badge">{typeLabel(wiredLeft.type)}</span>
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredLeft.label} from Left`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredLeft.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      </div>
    {:else}
      <SlotValueField
        value={cfg.left}
        label={opMeta.arity === 'binary' ? 'Left number' : 'Number'}
        expectedType={{ type: 'float' }}
        {values}
        {graph}
        {pills}
        {exprContext}
        {disabled}
        onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('left', anchor) : undefined}
        onchange={(left) => setConfig({ ...cfg, left })}
      />
    {/if}
    {#if opMeta.arity === 'binary'}
      {#if wiredRight}
        <div class="flow-field">
          <span class="flow-field-label">Right number</span>
          <div class="flow-wired-pill-row">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(wiredRight.fromNodeId)}
            >
              <span>{wiredRight.label}</span>
              <span class="flow-type-badge">{typeLabel(wiredRight.type)}</span>
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect ${wiredRight.label} from Right`}
                title="Disconnect"
                onclick={() => ondisconnect(wiredRight.edgeId)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </div>
        </div>
      {:else}
        <SlotValueField
          value={cfg.right ?? { kind: 'empty' }}
          label="Right number"
          expectedType={{ type: 'float' }}
          {values}
          {graph}
          {pills}
          {exprContext}
          {disabled}
          onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('right', anchor) : undefined}
          onchange={(right) => setConfig({ ...cfg, right })}
        />
      {/if}
    {:else if opMeta.arity === 'ternary'}
      {#if wiredMin}
        <div class="flow-field">
          <span class="flow-field-label">Minimum</span>
          <div class="flow-wired-pill-row">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(wiredMin.fromNodeId)}
            >
              <span>{wiredMin.label}</span>
              <span class="flow-type-badge">{typeLabel(wiredMin.type)}</span>
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect ${wiredMin.label} from Min`}
                title="Disconnect"
                onclick={() => ondisconnect(wiredMin.edgeId)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </div>
        </div>
      {:else}
        <SlotValueField
          value={cfg.min ?? { kind: 'literal', valueType: 'integer', value: 0 }}
          label="Minimum"
          expectedType={{ type: 'float' }}
          {values}
          {graph}
          {pills}
          {exprContext}
          {disabled}
          onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('min', anchor) : undefined}
          onchange={(min) => setConfig({ ...cfg, min })}
        />
      {/if}
      {#if wiredMax}
        <div class="flow-field">
          <span class="flow-field-label">Maximum</span>
          <div class="flow-wired-pill-row">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(wiredMax.fromNodeId)}
            >
              <span>{wiredMax.label}</span>
              <span class="flow-type-badge">{typeLabel(wiredMax.type)}</span>
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect ${wiredMax.label} from Max`}
                title="Disconnect"
                onclick={() => ondisconnect(wiredMax.edgeId)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </div>
        </div>
      {:else}
        <SlotValueField
          value={cfg.max ?? { kind: 'literal', valueType: 'integer', value: 100 }}
          label="Maximum"
          expectedType={{ type: 'float' }}
          {values}
          {graph}
          {pills}
          {exprContext}
          {disabled}
          onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('max', anchor) : undefined}
          onchange={(max) => setConfig({ ...cfg, max })}
        />
      {/if}
    {/if}
  {:else if node.config.kind === 'list_item'}
    {@const cfg = node.config}
    {@const wiredSrc = wiredPort('source')}
    {@const wiredIdx = wiredPort('index')}
    <div class="flow-field">
      <span class="flow-field-label">List, table, or checklist</span>
      {#if wiredSrc}
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredSrc.fromNodeId)}
          >
            <span>{wiredSrc.label}</span>
            <span class="flow-type-badge">{typeLabel(wiredSrc.type)}</span>
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredSrc.label} from List`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredSrc.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      {:else}
        <div class="flow-wired-guidance">
          <p class="muted small">
            Connect a list, table, or checklist block into <strong>List</strong> on the left.
          </p>
          {#if !disabled && onrequestvalue}
            <div>
              <button
                type="button"
                class="secondary small"
                onclick={(event) => onrequestvalue('source', event.currentTarget)}
              >
                <Icon name="plus" size={12} /> Connect a list…
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <div class="flow-field">
      <label for={`${uid}-tx-list-item-mode`}>Item to get</label>
      <select
        id={`${uid}-tx-list-item-mode`}
        {disabled}
        value={cfg.mode}
        onchange={(e) => {
          const mode = e.currentTarget.value as 'first' | 'last' | 'index'
          setConfig({ ...cfg, mode })
        }}
      >
        <option value="first">First item (.first())</option>
        <option value="last">Last item (.last())</option>
        <option value="index">Item at index (.nth(index))</option>
      </select>
    </div>

    {#if cfg.mode === 'index'}
      {#if wiredIdx}
        <div class="flow-field">
          <span class="flow-field-label">Index (0 = first)</span>
          <div class="flow-wired-pill-row">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(wiredIdx.fromNodeId)}
            >
              <span>{wiredIdx.label}</span>
              <span class="flow-type-badge">{typeLabel(wiredIdx.type)}</span>
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect ${wiredIdx.label} from Index`}
                title="Disconnect"
                onclick={() => ondisconnect(wiredIdx.edgeId)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </div>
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
          onchange={(index) => setConfig({ ...cfg, index })}
        />
      {/if}
    {/if}
  {:else if node.config.kind === 'object_transform'}
    {@const cfg = node.config}
    {@const wiredSrc = wiredPort('source')}
    {@const srcSlot = effectiveObjectSourceSlot(graph, node)}
    {@const hasSource = srcSlot.kind !== 'empty'}
    {@const srcType = hasSource
      ? resolveSlotValueType(srcSlot, graph, values, catalog)
      : ({ type: 'any' } as DslType)}
    {@const isListInput = hasSource && srcType.type === 'list'}
    {@const srcFields = fieldsOfObjectSlot(
      srcType,
      srcSlot.kind === 'ref' ? srcSlot.ref : null,
    )}

    <div class="flow-field">
      <div class="flow-inspector-section-head">
        <span class="flow-field-label">Input object or list</span>
        {#if isListInput}
          <span class="flow-type-badge">list.map({cfg.itemName || 'entry'})</span>
        {/if}
      </div>
      {#if wiredSrc}
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredSrc.fromNodeId)}
          >
            <span>{wiredSrc.label}</span>
            <span class="flow-type-badge">{typeLabel(wiredSrc.type)}</span>
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredSrc.label} from Input`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredSrc.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      {:else}
        <div class="flow-wired-guidance">
          <p class="muted small">
            Optional for Build object; required for Update or Pick field. Connecting a list
            automatically maps every item with <code>list.map(entry =&gt; …)</code>.
          </p>
          {#if !disabled && onrequestvalue}
            <div>
              <button
                type="button"
                class="secondary small"
                onclick={(event) => onrequestvalue('source', event.currentTarget)}
              >
                <Icon name="plus" size={12} /> Connect input…
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>

    {#if isListInput}
      <div class="flow-field">
        <label for={`${uid}-tx-obj-item`}>Map item variable name</label>
        <input
          id={`${uid}-tx-obj-item`}
          type="text"
          {disabled}
          value={cfg.itemName}
          oninput={(e) => setConfig({ ...cfg, itemName: e.currentTarget.value.trim() || 'entry' })}
        />
      </div>
    {/if}

    <div class="flow-mode-tabs" role="group" aria-label="Compose or unpack mode">
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={cfg.mode === 'object' ? 'true' : 'false'}
        {disabled}
        onclick={() => setConfig({ ...cfg, mode: 'object' })}
      >
        Build object
      </button>
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={cfg.mode === 'list' ? 'true' : 'false'}
        {disabled}
        onclick={() => setConfig({ ...cfg, mode: 'list' })}
      >
        Build list
      </button>
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={cfg.mode === 'merge' ? 'true' : 'false'}
        {disabled}
        onclick={() => setConfig({ ...cfg, mode: 'merge' })}
      >
        Update object
      </button>
      <button
        type="button"
        class="flow-mode-tab"
        aria-pressed={cfg.mode === 'extract' ? 'true' : 'false'}
        {disabled}
        onclick={() => setConfig({ ...cfg, mode: 'extract' })}
      >
        Unpack fields
      </button>
    </div>

    {#if cfg.mode === 'extract'}
      <p class="muted small" style="margin: 0;">
        Every field or column of the connected input automatically appears as its own output dot on
        the right side of this block.
      </p>
      <div class="flow-field">
        <label for={`${uid}-tx-obj-extract`}>Single Result output (optional)</label>
        {#if srcFields.length > 0}
          <select
            id={`${uid}-tx-obj-extract`}
            {disabled}
            value={cfg.extractColumn ? `col:${cfg.extractColumn}` : cfg.extractField ? `fld:${cfg.extractField}` : ''}
            onchange={(e) => {
              const v = e.currentTarget.value
              if (v.startsWith('col:')) {
                setConfig({ ...cfg, extractColumn: v.slice(4), extractField: undefined })
              } else if (v.startsWith('fld:')) {
                setConfig({ ...cfg, extractField: v.slice(4), extractColumn: undefined })
              } else {
                setConfig({ ...cfg, extractField: undefined, extractColumn: undefined })
              }
            }}
          >
            <option value="">Whole input (use field dots on the right)</option>
            {#each srcFields as f (`${f.kind}:${f.id}`)}
              <option value={`${f.kind === 'column' ? 'col' : 'fld'}:${f.id}`}>
                {f.kind === 'column' ? `#${f.name}` : f.name} ({typeLabel(f.type)})
              </option>
            {/each}
          </select>
        {:else}
          <input
            id={`${uid}-tx-obj-extract`}
            type="text"
            {disabled}
            placeholder="Leave empty to unpack all fields"
            value={cfg.extractField ?? ''}
            oninput={(e) =>
              setConfig({ ...cfg, extractField: e.currentTarget.value.trim() || undefined, extractColumn: undefined })}
          />
        {/if}
      </div>
    {:else}
      <div class="flow-inspector-section-head">
        <span class="flow-field-label">
          {cfg.mode === 'list'
            ? 'Output list items'
            : cfg.mode === 'merge'
              ? 'Fields to update / add'
              : 'Output object fields'}
        </span>
        {#if !disabled && cfg.mode !== 'list'}
          <button
            type="button"
            class="secondary small"
            onclick={() =>
              setConfig({
                ...cfg,
                fields: [
                  {
                    id: 'f1',
                    key: 'label',
                    ...(srcFields.some((f) => f.kind === 'field' && f.id === 'label')
                      ? { fromField: 'label', value: { kind: 'empty' as const } }
                      : { value: { kind: 'literal' as const, valueType: 'string' as const, value: '' } }),
                  },
                  {
                    id: 'f2',
                    key: 'checked',
                    value: { kind: 'literal' as const, valueType: 'boolean' as const, value: false },
                  },
                ],
              })}
          >
            Checklist shape
          </button>
        {/if}
      </div>

      {#if cfg.fields.length === 0}
        <p class="muted small" style="margin: 0;">
          Drop any wire onto the top <strong>{cfg.mode === 'list' ? '+ Drop item' : '+ Drop field'}</strong> dot
          on this block to add linked inputs below, or add one manually.
        </p>
      {/if}

      {#each cfg.fields as row, rowIdx (row.id)}
        {@const wiredFieldPort = wiredPort(`field:${row.id}`)}
        {@const sourceSelectVal = row.fromColumn
          ? `col:${row.fromColumn}`
          : row.fromField
            ? `fld:${row.fromField}`
            : ''}
        <div class="flow-object-field-card">
          <div class="flow-object-field-head">
            {#if cfg.mode === 'list'}
              <span class="flow-field-label" style="flex: 1 1 auto;">Item {rowIdx + 1}</span>
            {:else}
              <label for={`${uid}-obj-key-${row.id}`} class="visually-hidden">Output field key</label>
              <input
                id={`${uid}-obj-key-${row.id}`}
                type="text"
                {disabled}
                placeholder="field_name"
                value={row.key}
                aria-label={`Field ${rowIdx + 1} key`}
                oninput={(e) => {
                  const next = cfg.fields.map((f) =>
                    f.id === row.id ? { ...f, key: e.currentTarget.value } : f,
                  )
                  setConfig({ ...cfg, fields: next })
                }}
              />
            {/if}
            {#if !disabled}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={cfg.mode === 'list'
                  ? `Remove item ${rowIdx + 1}`
                  : `Remove field ${row.key || rowIdx + 1}`}
                title={cfg.mode === 'list' ? 'Remove item' : 'Remove field'}
                onclick={() => {
                  const next = cfg.fields.filter((f) => f.id !== row.id)
                  setConfig({ ...cfg, fields: next })
                }}
              >
                <Icon name="trash" size={12} />
              </button>
            {/if}
          </div>

          {#if hasSource && !wiredFieldPort}
            <div class="flow-field">
              <label for={`${uid}-obj-src-${row.id}`}>Value source</label>
              <select
                id={`${uid}-obj-src-${row.id}`}
                {disabled}
                value={sourceSelectVal}
                onchange={(e) => {
                  const v = e.currentTarget.value
                  const next = cfg.fields.map((f) => {
                    if (f.id !== row.id) return f
                    if (v.startsWith('col:')) {
                      return { ...f, fromColumn: v.slice(4), fromField: undefined, value: { kind: 'empty' as const } }
                    }
                    if (v.startsWith('fld:')) {
                      return { ...f, fromField: v.slice(4), fromColumn: undefined, value: { kind: 'empty' as const } }
                    }
                    return { ...f, fromField: undefined, fromColumn: undefined }
                  })
                  setConfig({ ...cfg, fields: next })
                }}
              >
                <option value="">Custom or wired value</option>
                <option value="fld:$self">
                  {isListInput ? `Whole item (${cfg.itemName || 'entry'})` : 'Whole input'}
                </option>
                {#each srcFields as sf (`${sf.kind}:${sf.id}`)}
                  <option value={`${sf.kind === 'column' ? 'col' : 'fld'}:${sf.id}`}>
                    Copy {sf.kind === 'column' ? `#${sf.name}` : sf.name} ({typeLabel(sf.type)})
                  </option>
                {/each}
              </select>
            </div>
          {/if}

          {#if wiredFieldPort}
            <div class="flow-wired-pill-row">
              <button
                type="button"
                class="flow-wire-target-btn"
                onclick={() => onselectnode?.(wiredFieldPort.fromNodeId)}
              >
                <span>{wiredFieldPort.label}</span>
                <span class="flow-type-badge">{typeLabel(wiredFieldPort.type)}</span>
              </button>
              {#if !disabled && ondisconnect}
                <button
                  type="button"
                  class="flow-node-action-btn danger"
                  aria-label={`Disconnect ${wiredFieldPort.label} from ${cfg.mode === 'list' ? `Item ${rowIdx + 1}` : row.key || 'field'}`}
                  title="Disconnect"
                  onclick={() => ondisconnect(wiredFieldPort.edgeId)}
                >
                  <Icon name="close" size={13} />
                </button>
              {/if}
            </div>
          {:else if !row.fromField && !row.fromColumn}
            <SlotValueField
              value={row.value}
              label={cfg.mode === 'list' ? `Item ${rowIdx + 1}` : `Value for ${row.key || 'field'}`}
              expectedType={null}
              {values}
              {graph}
              {pills}
              exprContext={isListInput ? { ...exprContext, item: cfg.itemName || 'entry' } : exprContext}
              {disabled}
              allowTemplate={true}
              onconnectvalue={onrequestvalue
                ? (anchor) => onrequestvalue(`field:${row.id}`, anchor)
                : undefined}
              onchange={(val) => {
                const next = cfg.fields.map((f) => (f.id === row.id ? { ...f, value: val } : f))
                setConfig({ ...cfg, fields: next })
              }}
            />
          {/if}
        </div>
      {/each}

      {#if !disabled}
        <div>
          <button
            type="button"
            class="secondary small"
            onclick={() =>
              setConfig({
                ...cfg,
                fields: [
                  ...cfg.fields,
                  {
                    id: nextObjectFieldId(cfg.fields),
                    key: cfg.mode === 'list' ? '' : `field_${cfg.fields.length + 1}`,
                    value: { kind: 'empty' },
                  },
                ],
              })}
          >
            <Icon name="plus" size={12} /> {cfg.mode === 'list' ? 'Add item' : 'Add field'}
          </button>
        </div>
      {/if}
    {/if}
  {:else if node.config.kind === 'string_op'}
    {@const cfg = node.config}
    {@const wiredInput = wiredPort('input')}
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
    {#if wiredInput}
      <div class="flow-field">
        <span class="flow-field-label">Input text</span>
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredInput.fromNodeId)}
          >
            <span>{wiredInput.label}</span>
            <span class="flow-type-badge">{typeLabel(wiredInput.type)}</span>
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredInput.label} from Text`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredInput.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      </div>
    {:else}
      <SlotValueField
        value={cfg.input}
        label="Input text"
        expectedType={{ type: 'string' }}
        {values}
        {graph}
        {pills}
        {exprContext}
        {disabled}
        onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('input', anchor) : undefined}
        onchange={(input) => setConfig({ ...cfg, input })}
      />
    {/if}
  {:else if node.config.kind === 'date_calc'}
    {@const cfg = node.config}
    {@const opMeta = dateOpSpec(cfg.op)}
    {@const wiredBase = wiredPort('base')}
    {@const wiredAmount = wiredPort('amount')}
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
    {#if wiredBase}
      <div class="flow-field">
        <span class="flow-field-label">Base date / time</span>
        <div class="flow-wired-pill-row">
          <button
            type="button"
            class="flow-wire-target-btn"
            onclick={() => onselectnode?.(wiredBase.fromNodeId)}
          >
            <span>{wiredBase.label}</span>
            <span class="flow-type-badge">{typeLabel(wiredBase.type)}</span>
          </button>
          {#if !disabled && ondisconnect}
            <button
              type="button"
              class="flow-node-action-btn danger"
              aria-label={`Disconnect ${wiredBase.label} from Date`}
              title="Disconnect"
              onclick={() => ondisconnect(wiredBase.edgeId)}
            >
              <Icon name="close" size={13} />
            </button>
          {/if}
        </div>
      </div>
    {:else}
      <SlotValueField
        value={cfg.base}
        label="Base date / time"
        expectedType={{ type: 'time' }}
        {values}
        {graph}
        {pills}
        {exprContext}
        {disabled}
        onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('base', anchor) : undefined}
        onchange={(base) => setConfig({ ...cfg, base })}
      />
    {/if}
    {#if opMeta.takesAmount}
      {#if wiredAmount}
        <div class="flow-field">
          <span class="flow-field-label">Amount</span>
          <div class="flow-wired-pill-row">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(wiredAmount.fromNodeId)}
            >
              <span>{wiredAmount.label}</span>
              <span class="flow-type-badge">{typeLabel(wiredAmount.type)}</span>
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect ${wiredAmount.label} from Amount`}
                title="Disconnect"
                onclick={() => ondisconnect(wiredAmount.edgeId)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </div>
        </div>
      {:else}
        <SlotValueField
          value={cfg.amount ?? { kind: 'literal', valueType: 'integer', value: 1 }}
          label="Amount"
          expectedType={{ type: 'integer' }}
          {values}
          {graph}
          {pills}
          {exprContext}
          {disabled}
          onconnectvalue={onrequestvalue ? (anchor) => onrequestvalue('amount', anchor) : undefined}
          onchange={(amount) => setConfig({ ...cfg, amount })}
        />
      {/if}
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
  {:else if node.config.kind === 'plugin_query'}
    {@const cfg = node.config}
    {@const activePlugin = queryPlugins.find((p) => p.alias === cfg.pluginAlias)}
    {@const activeFn = activePlugin?.queries.find((f) => f.name === cfg.functionName)}
    {#if queryPlugins.length === 0}
      <p class="muted small" style="margin: 0;">
        No installed plugins expose queries yet. Install a plugin or switch to Expression.
      </p>
    {:else}
      <div class="flow-field">
        <label for={`${uid}-pq-plugin`}>Plugin</label>
        <select
          id={`${uid}-pq-plugin`}
          {disabled}
          value={cfg.pluginAlias}
          onchange={(e) => selectQueryPlugin(e.currentTarget.value)}
        >
          <option value="">Choose a plugin…</option>
          {#each queryPlugins as plugin (plugin.alias)}
            <option value={plugin.alias}>{plugin.name} ({plugin.alias})</option>
          {/each}
        </select>
      </div>

      {#if activePlugin}
        <div class="flow-field">
          <label for={`${uid}-pq-fn`}>Query</label>
          <select
            id={`${uid}-pq-fn`}
            {disabled}
            value={cfg.functionName}
            onchange={(e) => selectQueryFunction(activePlugin.alias, e.currentTarget.value)}
          >
            {#each activePlugin.queries as fn (fn.name)}
              <option value={fn.name}>{fn.name}{fn.about ? ` — ${fn.about}` : ''}</option>
            {/each}
          </select>
          {#if activeFn?.about}
            <span class="muted small">{activeFn.about}</span>
          {/if}
        </div>
      {/if}

      {#if activeFn}
        {#each activeFn.params as param, paramIdx (param.name)}
          {@const wiredArg = wiredPort(`arg:${paramIdx}`)}
          {#if wiredArg}
            {@const compat = isTypeCompatible(wiredArg.type, param.type)}
            <div class="flow-field">
              <span class="flow-field-label">
                {param.about ? `${param.name} — ${param.about}` : param.name}
              </span>
              <div class="flow-wired-pill-row" class:incompatible={!compat}>
                <button
                  type="button"
                  class="flow-wire-target-btn"
                  onclick={() => onselectnode?.(wiredArg.fromNodeId)}
                >
                  <span>{wiredArg.label}</span>
                  <span class="flow-type-badge">{typeLabel(wiredArg.type)}</span>
                </button>
                {#if !disabled && ondisconnect}
                  <button
                    type="button"
                    class="flow-node-action-btn danger"
                    aria-label={`Disconnect ${wiredArg.label} from ${param.name}`}
                    title="Disconnect"
                    onclick={() => ondisconnect(wiredArg.edgeId)}
                  >
                    <Icon name="close" size={13} />
                  </button>
                {/if}
              </div>
            </div>
          {:else}
            <SlotValueField
              value={cfg.args[paramIdx] ?? { kind: 'empty' }}
              label={param.about ? `${param.name} — ${param.about}` : param.name}
              expectedType={param.type}
              {values}
              {graph}
              {pills}
              {exprContext}
              {disabled}
              allowTemplate={param.type.type === 'string'}
              onconnectvalue={onrequestvalue
                ? (anchor) => onrequestvalue(`arg:${paramIdx}`, anchor)
                : undefined}
              onchange={(slot) => {
                const args = activeFn.params.map((_, i) => cfg.args[i] ?? { kind: 'empty' as const })
                args[paramIdx] = slot
                setConfig({ ...cfg, args })
              }}
            />
          {/if}
        {/each}

        {#if activeFn.returns.type === 'record'}
          {@const fieldEntries = Object.entries(activeFn.returns.fields)}
          <div class="flow-field">
            <label for={`${uid}-pq-field`}>Field (optional)</label>
            <select
              id={`${uid}-pq-field`}
              {disabled}
              value={cfg.field ?? ''}
              onchange={(e) =>
                setConfig({
                  ...cfg,
                  field: e.currentTarget.value || undefined,
                })}
            >
              <option value="">Whole record ({typeLabel(activeFn.returns)})</option>
              {#each fieldEntries as [fieldName, fieldType] (fieldName)}
                {@const fieldDoc = activeFn.fields?.[fieldName]}
                <option value={fieldName}>
                  {fieldName} ({typeLabel(fieldType)}){fieldDoc ? ` — ${fieldDoc}` : ''}
                </option>
              {/each}
            </select>
            {#if cfg.field && activeFn.fields?.[cfg.field]}
              <span class="muted small">{activeFn.fields[cfg.field]}</span>
            {/if}
          </div>
        {/if}

        <span class="flow-type-badge" style="align-self: flex-start;">
          returns {typeLabel(resolvedOutputType)}
        </span>
      {/if}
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
