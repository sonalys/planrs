<!--
  @component
  Action Node Inspector forms for `set`, `append`, and `call`
  (DR-0077, DR-0087, FR-AUTO-229, FR-AUTO-230, FR-AUTO-238, FR-AUTO-264, FR-AUTO-294):
  - All inputs are strictly wired from visible canvas blocks (no hidden inline
    values or expressions).
  - Configured Plugin Calls lock their plugin & command in the sidebar (create
    a new Plugin Call card from the palette to call a different command).
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import SchemaBlock, { prettySchemaLines } from '@/lib/components/common/SchemaBlock.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import {
    type AppendNode,
    type CallNode,
    effectiveActionTarget,
    type FlowGraph,
    flowTypeLabel,
    isTypeCompatible,
    pluginDisplayName,
    type SetNode,
    targetExpectedType,
  } from '@/lib/models/automations/flowGraph'
  import WiredPortField from './WiredPortField.svelte'
  import { resolveWiredTransformPort } from './transformFormHelpers'

  type ActionFlowNode = SetNode | AppendNode | CallNode

  interface Props {
    node: ActionFlowNode
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
    disabled?: boolean
    onchange: (next: ActionFlowNode) => void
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

  const commandPlugins = $derived(
    (catalog?.plugins ?? [])
      .map((p) => ({
        ...p,
        commands: p.functions.filter((f) => f.kind === 'command'),
      }))
      .filter((p) => p.commands.length > 0),
  )

  const commandPluginNameCounts = $derived.by(() => {
    const counts = new Map<string, number>()
    for (const plugin of commandPlugins) {
      counts.set(plugin.name, (counts.get(plugin.name) ?? 0) + 1)
    }
    return counts
  })

  function selectPlugin(callNode: CallNode, installationId: string): void {
    const plugin = commandPlugins.find((p) => p.id === installationId)
    // Auto-select only when the plugin exposes a single command; otherwise keep
    // functionName empty so authors can choose among all commands before locking in.
    const fn =
      plugin && plugin.commands.length === 1 ? plugin.commands[0] : undefined
    onchange({
      ...callNode,
      pluginInstallationId: installationId,
      functionName: fn?.name ?? '',
      args: (fn?.params ?? []).map(() => ({ kind: 'empty' as const })),
      rawXml: undefined,
    })
  }

  function selectPluginFunction(callNode: CallNode, fnName: string): void {
    const plugin = commandPlugins.find((p) => p.id === callNode.pluginInstallationId)
    const fn = plugin?.commands.find((f) => f.name === fnName)
    onchange({
      ...callNode,
      functionName: fnName,
      args: (fn?.params ?? []).map(() => ({ kind: 'empty' as const })),
      rawXml: undefined,
    })
  }
</script>

{#if node.kind === 'set'}
  {@const effTarget = effectiveActionTarget(graph, node, values)}
  {@const expected = targetExpectedType(effTarget, 'set', values)}
  {@const wiredTarget = resolveWiredTransformPort(graph, node.id, 'target', values, catalog)}
  {@const wiredValue = resolveWiredTransformPort(graph, node.id, 'value', values, catalog)}
  <div class="flow-inspector-section">
    <WiredPortField
      label="Target"
      wired={wiredTarget}
      expectedType={expected}
      {disabled}
      buttonLabel="Connect target"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue ? (anchor) => onrequestvalue('target', anchor) : undefined}
    />

    <WiredPortField
      label="Value"
      wired={wiredValue}
      expectedType={expected}
      incompatible={Boolean(
        wiredValue &&
          wiredValue.type.type !== 'nothing' &&
          !isTypeCompatible(wiredValue.type, expected),
      )}
      {disabled}
      buttonLabel="Connect or create value"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue ? (anchor) => onrequestvalue('value', anchor) : undefined}
    />
  </div>
{:else if node.kind === 'append'}
  {@const effTarget = effectiveActionTarget(graph, node, values)}
  {@const expected = targetExpectedType(effTarget, 'append', values)}
  {@const wiredTarget = resolveWiredTransformPort(graph, node.id, 'target', values, catalog)}
  {@const wiredValue = resolveWiredTransformPort(graph, node.id, 'value', values, catalog)}
  <div class="flow-inspector-section">
    <WiredPortField
      label="List"
      wired={wiredTarget}
      expectedType={expected ? { type: 'list', item: expected } : { type: 'list' }}
      {disabled}
      buttonLabel="Connect list or checklist"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue ? (anchor) => onrequestvalue('target', anchor) : undefined}
    />

    <WiredPortField
      label="Item"
      wired={wiredValue}
      expectedType={expected}
      incompatible={Boolean(wiredValue && !isTypeCompatible(wiredValue.type, expected))}
      {disabled}
      buttonLabel="Connect or create item"
      {onselectnode}
      {ondisconnect}
      onconnect={onrequestvalue ? (anchor) => onrequestvalue('value', anchor) : undefined}
    />
  </div>
{:else}
  {@const activePlugin = commandPlugins.find((p) => p.id === node.pluginInstallationId)}
  {@const activeFn = activePlugin?.commands.find((f) => f.name === node.functionName)}
  {@const missingPlugin = Boolean(node.pluginInstallationId && !activePlugin)}
  {@const isConfiguredCall = Boolean(node.pluginInstallationId && node.functionName)}
  {@const returnSchemaLines =
    activeFn && activeFn.returns.type === 'record'
      ? prettySchemaLines(activeFn.returns, activeFn.fields)
      : []}
  <div class="flow-inspector-section">
    {#if node.rawXml !== undefined}
      <p class="muted small" style="margin: 0;">
        Legacy call expression — replace this block with a Plugin Call block from the toolbar.
      </p>
    {:else if isConfiguredCall}
      <div class="flow-field">
        <span class="flow-field-label">Plugin command</span>
        <div class="flow-wired-pill-row">
          <span class="flow-ref-summary">
            {activePlugin
              ? `${activePlugin.name}.${node.functionName}`
              : `${pluginDisplayName(node.pluginInstallationId, catalog)}.${node.functionName} (unavailable)`}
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
    {:else if commandPlugins.length === 0}
      <p class="muted small" style="margin: 0;">
        No installed plugins offer commands yet.
      </p>
    {:else}
      <div class="flow-field">
        <label for={`${uid}-call-plugin`}>Plugin</label>
        <Select
          id={`${uid}-call-plugin`}
          ariaLabel="Plugin"
          {disabled}
          value={node.pluginInstallationId}
          options={[
            { value: '', label: 'Choose a plugin' },
            ...commandPlugins.map((plugin) => ({
              value: plugin.id,
              label:
                (commandPluginNameCounts.get(plugin.name) ?? 0) > 1
                  ? `${plugin.name} (${plugin.id.slice(0, 8)})`
                  : plugin.name,
            })),
          ]}
          onchange={(v) => selectPlugin(node, v)}
        />
      </div>

      {#if activePlugin}
        <div class="flow-field">
          <label for={`${uid}-call-fn`}>Command</label>
          <Select
            id={`${uid}-call-fn`}
            ariaLabel="Command"
            {disabled}
            value={node.functionName}
            options={[
              ...(activePlugin.commands.length > 1
                ? [{ value: '', label: 'Choose a command' }]
                : []),
              ...activePlugin.commands.map((fn) => ({
                value: fn.name,
                label: fn.about ? `${fn.name} — ${fn.about}` : fn.name,
              })),
            ]}
            onchange={(v) => selectPluginFunction(node, v)}
          />
          {#if activeFn?.about}
            <span class="muted small">{activeFn.about}</span>
          {/if}
        </div>
      {/if}
    {/if}

    {#if activeFn && node.rawXml === undefined}
      {#each activeFn.params as param, idx (param.name)}
        {@const wiredArg = resolveWiredTransformPort(graph, node.id, `arg:${idx}`, values, catalog)}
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
          onconnect={onrequestvalue ? (anchor) => onrequestvalue(`arg:${idx}`, anchor) : undefined}
        />
      {/each}

      {#if returnSchemaLines.length > 0}
        <div class="flow-field">
          <span class="flow-field-label">Result output</span>
          <SchemaBlock lines={returnSchemaLines} ariaLabel="Command result schema" />
        </div>
      {/if}
    {/if}

    <div class="flow-field">
      <label for={`${uid}-call-as`}>Save result as (optional)</label>
      <input
        id={`${uid}-call-as`}
        type="text"
        maxlength="64"
        autocomplete="off"
        spellcheck="false"
        placeholder="e.g. posted"
        {disabled}
        value={node.as}
        oninput={(e) => onchange({ ...node, as: e.currentTarget.value })}
      />
      {#if activeFn && activeFn.returns.type !== 'nothing'}
        <span class="muted small">
          Returns {flowTypeLabel(activeFn.returns)} — later steps can wire this result by name.
        </span>
      {/if}
    </div>
  </div>
{/if}
