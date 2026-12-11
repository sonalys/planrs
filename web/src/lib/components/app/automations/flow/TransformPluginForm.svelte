<!--
  @component
  First-class plugin query transform subform (`FR-AUTO-292`, `FR-AUTO-294`):
  - Configured plugin queries display plugin + query statically (create a new
    block to call a different query).
  - Parameters are strictly wired from visible canvas blocks (`WiredPortField`).
  - Record outputs display their schema with the shared `SchemaBlock` formatter
    and decompose via `Unpack Fields` blocks.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import Icon from '@/lib/components/common/Icon.svelte'
  import SchemaBlock, { prettySchemaLines } from '@/lib/components/common/SchemaBlock.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type FlowGraph,
    incomingBoolEdges,
    isTypeCompatible,
    pluginDisplayName,
    type TransformConfig,
  } from '@/lib/models/automations/flowGraph'
  import FlowRefText from './FlowRefText.svelte'
  import WiredPortField from './WiredPortField.svelte'
  import { edgeEndLabel } from './flowCanvasPresentation'
  import { type QueryPluginOption, resolveWiredTransformPort } from './transformFormHelpers'

  type PluginQueryConfig = Extract<TransformConfig, { kind: 'plugin_query' }>

  interface Props {
    nodeId: string
    config: PluginQueryConfig
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
    queryPlugins: readonly QueryPluginOption[]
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
    catalog,
    queryPlugins,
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
  const isConfiguredQuery = $derived(Boolean(config.pluginInstallationId && config.functionName))
  const queryPluginOptions = $derived.by(() => {
    const nameCounts = new Map<string, number>()
    for (const plugin of queryPlugins) {
      nameCounts.set(plugin.name, (nameCounts.get(plugin.name) ?? 0) + 1)
    }
    return [
      { value: '', label: 'Choose a plugin' },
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
  const returnSchemaLines = $derived(
    activeFn && activeFn.returns.type === 'record'
      ? prettySchemaLines(activeFn.returns, activeFn.fields)
      : [],
  )

  function selectQueryPlugin(installationId: string): void {
    const plugin = queryPlugins.find((p) => p.id === installationId)
    // Auto-select only when the plugin exposes a single query; otherwise keep
    // functionName empty so authors can choose among all queries before locking in.
    const fn =
      plugin && plugin.queries.length === 1 ? plugin.queries[0] : undefined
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

{#if isConfiguredQuery}
  <div class="flow-field">
    <span class="flow-field-label">Plugin query</span>
    <div class="flow-wired-pill-row">
      <span class="flow-ref-summary">
        {activePlugin
          ? `${activePlugin.name}.${config.functionName}`
          : `${pluginDisplayName(config.pluginInstallationId, catalog)}.${config.functionName} (unavailable)`}
      </span>
    </div>
    {#if missingPlugin}
      <p class="muted small" style="margin: 0;">
        This plugin is not installed or is turned off.
      </p>
    {:else if activeFn?.about}
      <span class="muted small">{activeFn.about}</span>
    {/if}
  </div>
{:else if queryPlugins.length === 0}
  <p class="muted small" style="margin: 0;">
    No installed plugins expose queries yet.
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
  </div>

  {#if activePlugin}
    <div class="flow-field">
      <label for={`${uid}-pq-fn`}>Query</label>
      <Select
        id={`${uid}-pq-fn`}
        ariaLabel="Query"
        {disabled}
        value={config.functionName}
        options={[
          ...(activePlugin.queries.length > 1
            ? [{ value: '', label: 'Choose a query' }]
            : []),
          ...activePlugin.queries.map((fn) => ({
            value: fn.name,
            label: fn.about ? `${fn.name} — ${fn.about}` : fn.name,
          })),
        ]}
        onchange={(v) => selectQueryFunction(activePlugin.id, v)}
      />
      {#if activeFn?.about}
        <span class="muted small">{activeFn.about}</span>
      {/if}
    </div>
  {/if}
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
    <WiredPortField
      label={param.name}
      description={param.about}
      portLabel={param.name}
      wired={wiredArg}
      expectedType={param.type}
      incompatible={Boolean(wiredArg && !isTypeCompatible(wiredArg.type, param.type))}
      {disabled}
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue ? (anchor) => onrequestvalue(`arg:${paramIdx}`, anchor) : undefined}
    />
  {/each}

  {#if returnSchemaLines.length > 0}
    <div class="flow-field">
      <span class="flow-field-label">Result output</span>
      <SchemaBlock lines={returnSchemaLines} ariaLabel="Query result schema" />
      <p class="muted small" style="margin: 0;">
        Wire this output into an <strong>Unpack Fields</strong> block to access individual fields.
      </p>
    </div>
  {/if}
{/if}
