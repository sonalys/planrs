<!--
  @component
  First-class plugin query transform subform (plugin + query selector, typed
  named parameters, optional record field extraction).
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Icon from '@/lib/components/common/Icon.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { DslType } from '@/lib/models/automations/automations'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    compactTypeLabel,
    type DataPill,
    type FlowGraph,
    flowTypeLabel,
    incomingBoolEdges,
    isTypeCompatible,
    pluginDisplayName,
    type TransformConfig,
  } from '@/lib/models/automations/flowGraph'
  import FlowRefText from './FlowRefText.svelte'
  import SlotValueField, { type FlowExpressionContext } from './SlotValueField.svelte'
  import TransformWiredPortPill from './TransformWiredPortPill.svelte'
  import { edgeEndLabel } from './flowCanvasPresentation'
  import { type QueryPluginOption, resolveWiredTransformPort } from './transformFormHelpers'

  type PluginQueryConfig = Extract<TransformConfig, { kind: 'plugin_query' }>

  interface Props {
    nodeId: string
    config: PluginQueryConfig
    graph: FlowGraph
    values: ExpressionValues
    pills: readonly DataPill[]
    catalog: PluginCatalog | null
    queryPlugins: readonly QueryPluginOption[]
    resolvedOutputType: DslType
    exprContext: FlowExpressionContext
    disabled?: boolean
    onchange: (next: PluginQueryConfig) => void
    ondisconnect?: (edgeId: string) => void
    onselectnode?: (nodeId: string) => void
    onrequestvalue?: (portId: string, anchor?: HTMLElement) => void
  }

  let {
    nodeId,
    config,
    graph,
    values,
    pills,
    catalog,
    queryPlugins,
    resolvedOutputType,
    exprContext,
    disabled = false,
    onchange,
    ondisconnect,
    onselectnode,
    onrequestvalue,
  }: Props = $props()

  const uid = $props.id()
  const activePlugin = $derived(queryPlugins.find((p) => p.id === config.pluginInstallationId))
  const activeFn = $derived(activePlugin?.queries.find((f) => f.name === config.functionName))
  const missingPlugin = $derived(Boolean(config.pluginInstallationId && !activePlugin))
  const queryPluginOptions = $derived.by(() => {
    const nameCounts = new Map<string, number>()
    for (const plugin of queryPlugins) {
      nameCounts.set(plugin.name, (nameCounts.get(plugin.name) ?? 0) + 1)
    }
    return [
      { value: '', label: 'Choose a plugin' },
      ...(missingPlugin
        ? [
            {
              value: config.pluginInstallationId,
              label: `${pluginDisplayName(config.pluginInstallationId, catalog)} (unavailable)`,
            },
          ]
        : []),
      ...queryPlugins.map((plugin) => ({
        value: plugin.id,
        label:
          (nameCounts.get(plugin.name) ?? 0) > 1
            ? `${plugin.name} (${plugin.id.slice(0, 8)})`
            : plugin.name,
      })),
    ]
  })
  const queryNode = $derived(graph.nodes[nodeId])
  const showWhenSection = $derived(
    Boolean(queryNode && !queryNode.parentLoopId && graph.mode !== 'formula'),
  )
  const incomingWhenWires = $derived.by(() => {
    if (!showWhenSection) return []
    return incomingBoolEdges(graph, nodeId)
      .filter((e) => e.toPortId === 'gate')
      .map((edge) => ({
        edgeId: edge.id,
        fromNodeId: edge.fromNodeId,
        label: edgeEndLabel(graph, values, graph.nodes[edge.fromNodeId], catalog),
      }))
  })

  function selectQueryPlugin(installationId: string): void {
    const plugin = queryPlugins.find((p) => p.id === installationId)
    const fn = plugin?.queries[0]
    onchange({
      kind: 'plugin_query',
      pluginInstallationId: installationId,
      functionName: fn?.name ?? '',
      args: (fn?.params ?? []).map(() => ({ kind: 'empty' as const })),
      field: undefined,
    })
  }

  function selectQueryFunction(installationId: string, fnName: string): void {
    const plugin = queryPlugins.find((p) => p.id === installationId)
    const fn = plugin?.queries.find((f) => f.name === fnName)
    onchange({
      kind: 'plugin_query',
      pluginInstallationId: installationId,
      functionName: fnName,
      args: (fn?.params ?? []).map(() => ({ kind: 'empty' as const })),
      field: undefined,
    })
  }
</script>

{#if showWhenSection}
  <div class="flow-field">
    <span class="flow-field-label">When</span>
    {#if incomingWhenWires.length > 0}
      <ul class="flow-wire-list" aria-label="When triggers and conditions">
        {#each incomingWhenWires as wire (wire.edgeId)}
          <li class="flow-wire-item">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(wire.fromNodeId)}
            >
              <FlowRefText text={wire.label} />
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect ${wire.label} from When`}
                title="Disconnect"
                onclick={() => ondisconnect(wire.edgeId)}
              >
                <Icon name="close" size={12} />
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="muted small" style="margin: 0;">
        Wire a scheduled Trigger or upstream step into <strong>When</strong>, and connect <strong>Then</strong> to downstream steps.
      </p>
    {/if}
  </div>
{/if}

{#if queryPlugins.length === 0 && !missingPlugin}
  <p class="muted small" style="margin: 0;">
    No installed plugins expose queries yet. Install a plugin or switch to Expression.
  </p>
{:else}
  <div class="flow-field">
    <label for={`${uid}-pq-plugin`}>Plugin</label>
    <Select
      id={`${uid}-pq-plugin`}
      ariaLabel="Plugin"
      {disabled}
      value={config.pluginInstallationId}
      options={queryPluginOptions}
      onchange={(v) => selectQueryPlugin(v)}
    />
    {#if missingPlugin}
      <p class="muted small" style="margin: 0;">
        This plugin is not installed or is turned off.
      </p>
    {/if}
  </div>

  {#if activePlugin}
    <div class="flow-field">
      <label for={`${uid}-pq-fn`}>Query</label>
      <Select
        id={`${uid}-pq-fn`}
        ariaLabel="Query"
        {disabled}
        value={config.functionName}
        options={activePlugin.queries.map((fn) => ({
          value: fn.name,
          label: fn.about ? `${fn.name} — ${fn.about}` : fn.name,
        }))}
        onchange={(v) => selectQueryFunction(activePlugin.id, v)}
      />
      {#if activeFn?.about}
        <span class="muted small">{activeFn.about}</span>
      {/if}
    </div>
  {/if}

  {#if activeFn}
    {#each activeFn.params as param, paramIdx (param.name)}
      {@const wiredArg = resolveWiredTransformPort(
        graph,
        nodeId,
        `arg:${paramIdx}`,
        values,
        catalog,
      )}
      {#if wiredArg}
        {@const compat = isTypeCompatible(wiredArg.type, param.type)}
        <div class="flow-field">
          <span class="flow-field-label">
            {param.about ? `${param.name} — ${param.about}` : param.name}
          </span>
          <TransformWiredPortPill
            wired={wiredArg}
            portLabel={param.name}
            incompatible={!compat}
            {disabled}
            {onselectnode}
            {ondisconnect}
          />
        </div>
      {:else}
        <SlotValueField
          value={config.args[paramIdx] ?? { kind: 'empty' }}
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
            const args = activeFn.params.map((_, i) => config.args[i] ?? { kind: 'empty' as const })
            args[paramIdx] = slot
            onchange({ ...config, args })
          }}
        />
      {/if}
    {/each}

    {#if activeFn.returns.type === 'record'}
      {@const fieldEntries = Object.entries(activeFn.returns.fields)}
      <div class="flow-field">
        <label for={`${uid}-pq-field`}>Field (optional)</label>
        <Select
          id={`${uid}-pq-field`}
          ariaLabel="Field (optional)"
          {disabled}
          value={config.field ?? ''}
          options={[
            { value: '', label: `Whole record (${compactTypeLabel(activeFn.returns)})` },
            ...fieldEntries.map(([fieldName, fieldType]) => {
              const fieldDoc = activeFn.fields?.[fieldName]
              return {
                value: fieldName,
                label: `${fieldName} (${compactTypeLabel(fieldType)})${fieldDoc ? ` — ${fieldDoc}` : ''}`,
              }
            }),
          ]}
          onchange={(v) =>
            onchange({
              ...config,
              field: v || undefined,
            })}
        />
        {#if config.field && activeFn.fields?.[config.field]}
          <span class="muted small">{activeFn.fields[config.field]}</span>
        {/if}
      </div>
    {/if}

    <span
      class="flow-type-badge"
      style="align-self: flex-start;"
      title={flowTypeLabel(resolvedOutputType)}
    >
      returns {compactTypeLabel(resolvedOutputType)}
    </span>
  {/if}
{/if}
