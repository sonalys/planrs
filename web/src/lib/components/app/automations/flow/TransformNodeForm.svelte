<!--
  @component
  Data Transform, Stage 3 Column Op, Pure If / Else, & First-Class Plugin Query
  Inspector form (DR-0077, DR-0073, DR-0087, FR-AUTO-130–138, FR-AUTO-227,
  FR-AUTO-230, FR-AUTO-236, FR-AUTO-263, FR-AUTO-294):
  Dispatches to focused per-category subforms with fixed card types (create a
  new block from the toolbar to switch transform kinds).
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    compactTypeLabel,
    type FlowGraph,
    resolveTransformOutputType,
    type TransformConfig,
    type TransformNode,
    transformDefaultLabel,
  } from '@/lib/models/automations/flowGraph'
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
    catalog: PluginCatalog | null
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
    catalog,
    disabled = false,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const uid = $props.id()
  const queryPlugins = $derived(listQueryPlugins(catalog))
  const resolvedOutputType = $derived(resolveTransformOutputType(node, graph, values, catalog))

  function setConfig(config: TransformConfig): void {
    onchange({
      ...node,
      category: config.kind === 'plugin_query' ? 'plugin' : 'transform',
      config,
    })
  }
</script>

<div class="flow-inspector-section">
  <div class="flow-inspector-section-head">
    <span class="flow-inspector-label">Output type</span>
    <span class="flow-type-badge">
      {compactTypeLabel(resolvedOutputType)}
    </span>
  </div>

  {#if node.config.kind === 'filter_rows' || node.config.kind === 'column_aggregate' || node.config.kind === 'list_item'}
    <TransformListForm
      {node}
      config={node.config}
      {graph}
      {values}
      {catalog}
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
      {catalog}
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
      {catalog}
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
      {catalog}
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
      {catalog}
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
      {catalog}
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
      {catalog}
      {queryPlugins}
      {disabled}
      onchange={setConfig}
      {ondisconnect}
      {onselectnode}
      {onrequestvalue}
    />
  {:else}
    <p class="muted small" style="margin: 0;">
      Legacy expression transform — replace this block with visible transform blocks.
    </p>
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
          placeholder={transformDefaultLabel(node, values, graph, undefined, catalog)}
          value={node.label ?? ''}
          oninput={(e) => onchange({ ...node, label: e.currentTarget.value || undefined })}
        />
      </div>
      {#if node.config.kind === 'object_transform'}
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
