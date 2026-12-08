<!--
  @component
  Far-left `ValueSourceNode` Inspector form (DR-0076 v2, FR-AUTO-229, FR-AUTO-233,
  FR-AUTO-234): shows the bound value & resolved type, lets the user rebind it via
  `ValueTreePicker` or the built-in context value selector, inspect/disconnect outgoing
  data wires, and wire it by keyboard to any compatible downstream block port.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import { referenceDisplayAccess } from '@/lib/app/access.svelte'
  import { pageBlock } from '@/lib/app/automationValues.svelte'
  import { pagePropertiesState } from '@/lib/app/pageProperties.svelte'
  import { referencesState } from '@/lib/app/references.svelte'
  import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
  import ValueTreePicker from '@/lib/components/automations/ValueTreePicker.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import { typeLabel } from '@/lib/models/automations'
  import {
    canConnectPorts,
    type DataPill,
    type FlowEdge,
    type FlowGraph,
    nodeSummary,
    resolveValueRefType,
    type ValueRef,
    type ValueSourceNode,
    valueRefLabel,
  } from '@/lib/models/flowGraph'
  import { computeNodePorts } from '@/lib/models/flowLayout'

  interface Props {
    node: ValueSourceNode
    graph: FlowGraph
    values: ExpressionValues
    pills?: readonly DataPill[]
    catalog: PluginCatalog | null
    disabled?: boolean
    onrebind: (ref: ValueRef) => void
    onconnect?: (toNodeId: string, toPortId: string) => void
    ondisconnect?: (edgeId: string) => void
    onselectnode?: (nodeId: string) => void
  }

  let {
    node,
    graph,
    values,
    pills = [],
    catalog,
    disabled = false,
    onrebind,
    onconnect,
    ondisconnect,
    onselectnode,
  }: Props = $props()

  const uid = $props.id()
  let picker = $state<ValueTreePicker | null>(null)
  let connectChoice = $state('')
  let specialChoice = $state('')

  const specialPills = $derived(
    pills.filter((p) => p.group === 'trigger' || p.group === 'loop' || p.group === 'time'),
  )

  const valueLook = $derived({
    documents: pagePropertiesState.propertyDocumentOptions,
    users: pagePropertiesState.propertyUserOptions,
    referenceValues: referencesState.referenceValues,
    referenceAccess: referenceDisplayAccess,
  })

  const valueType = $derived(resolveValueRefType(node.ref, graph, values, catalog))
  const displayLabel = $derived(valueRefLabel(node.ref, values, graph))

  const outgoingEdges = $derived<FlowEdge[]>(
    graph.edges.filter((e) => e.kind === 'data' && e.fromNodeId === node.id),
  )

  const compatibleTargets = $derived.by(() => {
    const targets: Array<{ key: string; nodeId: string; portId: string; label: string }> = []
    for (const candidate of Object.values(graph.nodes)) {
      if (candidate.id === node.id) continue
      const ports = computeNodePorts(candidate, graph, values, catalog).filter(
        (p) => p.side === 'in' && p.kind === 'data',
      )
      for (const port of ports) {
        const check = canConnectPorts(
          graph,
          node.id,
          'out',
          candidate.id,
          port.id,
          values,
          catalog,
        )
        if (!check.ok) continue
        const alreadyWired = outgoingEdges.some(
          (e) => e.toNodeId === candidate.id && e.toPortId === port.id,
        )
        if (alreadyWired) continue
        targets.push({
          key: `${candidate.id}::${port.id}`,
          nodeId: candidate.id,
          portId: port.id,
          label: `${nodeSummary(candidate, values, graph)} → ${port.label}`,
        })
      }
    }
    return targets
  })

  function handleTreePick(key: string): void {
    const found = values.values.find((v) => v.node === 'value' && v.key === key)
    if (!found) return
    onrebind({ kind: 'page_value', attrs: { ...found.attrs } })
  }

  function handleConnectSubmit(): void {
    if (!connectChoice || !onconnect) return
    const hit = compatibleTargets.find((t) => t.key === connectChoice)
    if (!hit) return
    onconnect(hit.nodeId, hit.portId)
    connectChoice = ''
  }
</script>

<div class="flow-inspector-section">
  <div class="flow-inspector-section-head">
    <span class="flow-inspector-label">Value Input</span>
    <span class="flow-type-badge">{typeLabel(valueType)}</span>
  </div>

  <div class="flow-clause-card">
    <div class="flow-clause-head">
      <strong>{displayLabel}</strong>
      {#if !disabled}
        <button
          type="button"
          class="secondary small"
          onclick={() => void picker?.show()}
        >
          Change value…
        </button>
      {/if}
    </div>
    <p class="muted small" style="margin: 0;">
      Browse the page value tree to rebind this block, then wire its output to any compatible input.
    </p>
    {#if !disabled && specialPills.length > 0}
      <div class="flow-field">
        <label for={`${uid}-val-special`}>Or pick a clock / trigger / loop value</label>
        <select
          id={`${uid}-val-special`}
          value={specialChoice}
          onchange={(e) => {
            const hit = specialPills.find((p) => p.id === e.currentTarget.value)
            specialChoice = ''
            if (hit) onrebind(hit.ref)
          }}
        >
          <option value="">Choose a built-in or context value…</option>
          {#each specialPills as pill (pill.id)}
            <option value={pill.id}>{pill.label} ({pill.typeLabel})</option>
          {/each}
        </select>
      </div>
    {/if}
  </div>

  {#if !disabled && values.variables.length > 0}
    <ValueTreePicker
      bind:this={picker}
      variables={values.variables}
      blockOf={pageBlock}
      {valueLook}
      buttonless={true}
      onpick={handleTreePick}
    />
  {/if}

  <div class="flow-inspector-section">
    <span class="flow-inspector-label">Outgoing Wires ({outgoingEdges.length})</span>
    {#if outgoingEdges.length === 0}
      <p class="muted small" style="margin: 0;">
        Not wired yet. Drag from the right port dot on the canvas or pick a target below.
      </p>
    {:else}
      <ul class="flow-wire-list" aria-label="Outgoing data wires">
        {#each outgoingEdges as edge (edge.id)}
          {@const target = graph.nodes[edge.toNodeId]}
          <li class="flow-wire-item">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(edge.toNodeId)}
            >
              <span>{target ? nodeSummary(target, values, graph) : edge.toNodeId}</span>
              <span class="flow-type-badge">{edge.toPortId}</span>
            </button>
            {#if !disabled && ondisconnect}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect wire to ${target ? nodeSummary(target, values, graph) : edge.toNodeId}`}
                title="Disconnect wire"
                onclick={() => ondisconnect(edge.id)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if !disabled && onconnect && compatibleTargets.length > 0}
      <div class="flow-field">
        <label for={`${uid}-val-connect`}>Connect output to</label>
        <div class="flow-field-row">
          <select
            id={`${uid}-val-connect`}
            style="flex: 1 1 auto;"
            bind:value={connectChoice}
          >
            <option value="">Choose a compatible port…</option>
            {#each compatibleTargets as target (target.key)}
              <option value={target.key}>{target.label}</option>
            {/each}
          </select>
          <button
            type="button"
            class="secondary small"
            disabled={!connectChoice}
            onclick={handleConnectSubmit}
          >
            Connect
          </button>
        </div>
      </div>
    {/if}
  </div>
</div>
