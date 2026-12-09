<!--
  @component
  Data Transform, Stage 3 Column Op, Pure If / Else, & First-Class Plugin Query
  Inspector form (DR-0077, DR-0073, DR-0087, FR-AUTO-130–138, FR-AUTO-227,
  FR-AUTO-230, FR-AUTO-236, FR-AUTO-263):
  Dispatches to focused per-category subforms (`TransformListForm`,
  `TransformObjectForm`, `TransformMathForm`, `TransformTextForm`,
  `TransformDateForm`, `TransformConditionalForm`, `TransformPluginForm`) plus
  the Expression escape hatch.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { authState } from '@/lib/app/core/auth.svelte'
  import { pagePropertiesState } from '@/lib/app/page/pageProperties.svelte'
  import ExpressionDocumentField from '@/lib/components/app/automations/ExpressionDocumentField.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import { type ExpressionValues, valueNames } from '@/lib/models/automations/expressionValues'
  import {
    compactTypeLabel,
    createEmptyConditionGroup,
    type DataPill,
    type FlowGraph,
    flowTypeLabel,
    resolveTransformOutputType,
    type TransformConfig,
    type TransformNode,
    transformDefaultLabel,
  } from '@/lib/models/automations/flowGraph'
  import type { FlowExpressionContext } from './SlotValueField.svelte'
  import TransformConditionalForm from './TransformConditionalForm.svelte'
  import TransformDateForm from './TransformDateForm.svelte'
  import TransformListForm from './TransformListForm.svelte'
  import TransformMathForm from './TransformMathForm.svelte'
  import TransformObjectForm from './TransformObjectForm.svelte'
  import TransformPluginForm from './TransformPluginForm.svelte'
  import TransformTextForm from './TransformTextForm.svelte'
  import { listQueryPlugins } from './transformFormHelpers'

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
  const queryPlugins = $derived(listQueryPlugins(catalog))
  const resolvedOutputType = $derived(resolveTransformOutputType(node, graph, values, catalog))

  function setConfig(config: TransformConfig): void {
    onchange({
      ...node,
      category: config.kind === 'plugin_query' ? 'plugin' : 'transform',
      config,
    })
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
    } else if (kind === 'conditional') {
      setConfig({
        kind: 'conditional',
        whenTrue: { kind: 'empty' },
        whenFalse: { kind: 'empty' },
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

  const transformKindOptions = $derived([
    { value: 'filter_rows', label: 'Filter list' },
    { value: 'column_aggregate', label: 'Aggregate' },
    { value: 'list_item', label: 'List item' },
    { value: 'object_transform', label: 'Compose / unpack' },
    { value: 'math', label: 'Math' },
    { value: 'date_calc', label: 'Date' },
    { value: 'string_op', label: 'Text' },
    { value: 'conditional', label: 'If / Else' },
    ...(queryPlugins.length > 0 || node.config.kind === 'plugin_query'
      ? [{ value: 'plugin_query', label: 'Plugin query' }]
      : []),
    { value: 'expr', label: 'Expression' },
  ])
</script>

<div class="flow-inspector-section">
  <div class="flow-field">
    <div class="flow-inspector-section-head">
      <label for={`${uid}-tx-kind`}>Kind</label>
      <span class="flow-type-badge" title={flowTypeLabel(resolvedOutputType)}>
        {compactTypeLabel(resolvedOutputType)}
      </span>
    </div>
    <Select
      id={`${uid}-tx-kind`}
      ariaLabel="Kind"
      {disabled}
      value={node.config.kind}
      options={transformKindOptions}
      onchange={(v) => switchKind(v as TransformConfig['kind'])}
    />
  </div>

  {#if node.config.kind === 'filter_rows' || node.config.kind === 'column_aggregate' || node.config.kind === 'list_item'}
    <TransformListForm
      {node}
      config={node.config}
      {graph}
      {values}
      {pills}
      {listPills}
      {catalog}
      {exprContext}
      {disabled}
      onchange={setConfig}
      {ondisconnect}
      {onselectnode}
      {onrequestvalue}
    />
  {:else if node.config.kind === 'object_transform'}
    <TransformObjectForm
      {node}
      config={node.config}
      {graph}
      {values}
      {pills}
      {catalog}
      {exprContext}
      {disabled}
      onchange={setConfig}
      {ondisconnect}
      {onselectnode}
      {onrequestvalue}
    />
  {:else if node.config.kind === 'math'}
    <TransformMathForm
      nodeId={node.id}
      config={node.config}
      {graph}
      {values}
      {pills}
      {catalog}
      {exprContext}
      {disabled}
      onchange={setConfig}
      {ondisconnect}
      {onselectnode}
      {onrequestvalue}
    />
  {:else if node.config.kind === 'string_op'}
    <TransformTextForm
      nodeId={node.id}
      config={node.config}
      {graph}
      {values}
      {pills}
      {catalog}
      {exprContext}
      {disabled}
      onchange={setConfig}
      {ondisconnect}
      {onselectnode}
      {onrequestvalue}
    />
  {:else if node.config.kind === 'date_calc'}
    <TransformDateForm
      nodeId={node.id}
      config={node.config}
      {graph}
      {values}
      {pills}
      {catalog}
      {exprContext}
      {disabled}
      onchange={setConfig}
      {ondisconnect}
      {onselectnode}
      {onrequestvalue}
    />
  {:else if node.config.kind === 'conditional'}
    <TransformConditionalForm
      nodeId={node.id}
      config={node.config}
      {graph}
      {values}
      {pills}
      {catalog}
      {exprContext}
      {disabled}
      onchange={setConfig}
      {ondisconnect}
      {onselectnode}
      {onrequestvalue}
    />
  {:else if node.config.kind === 'plugin_query'}
    <TransformPluginForm
      nodeId={node.id}
      config={node.config}
      {graph}
      {values}
      {pills}
      {catalog}
      {queryPlugins}
      {resolvedOutputType}
      {exprContext}
      {disabled}
      onchange={setConfig}
      {ondisconnect}
      {onselectnode}
      {onrequestvalue}
    />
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

  <details class="flow-advanced">
    <summary>Advanced</summary>
    <div class="flow-advanced-body">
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
      {#if node.config.kind === 'filter_rows'}
        {@const filterCfg = node.config}
        <div class="flow-field">
          <label for={`${uid}-tx-filter-item`}>Row variable name</label>
          <input
            id={`${uid}-tx-filter-item`}
            type="text"
            {disabled}
            value={filterCfg.itemName}
            oninput={(e) => setConfig({ ...filterCfg, itemName: e.currentTarget.value || 'row' })}
          />
        </div>
      {:else if node.config.kind === 'object_transform'}
        {@const objCfg = node.config}
        <div class="flow-field">
          <label for={`${uid}-tx-obj-item`}>Map item variable name</label>
          <input
            id={`${uid}-tx-obj-item`}
            type="text"
            {disabled}
            value={objCfg.itemName}
            oninput={(e) =>
              setConfig({ ...objCfg, itemName: e.currentTarget.value.trim() || 'entry' })}
          />
        </div>
      {/if}
    </div>
  </details>
</div>
