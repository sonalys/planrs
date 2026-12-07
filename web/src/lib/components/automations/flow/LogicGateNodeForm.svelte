<!--
  @component
  Explicit `LogicGateNode` (`AND` / `OR` / `NOT`) Inspector form (DR-0076 v2,
  FR-AUTO-229, FR-AUTO-234): 1-click operator switcher, connected boolean inputs
  list with keyboard Disconnect, keyboard Connect Input selector, and quick
  "+ Add Condition" action.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    canConnectPorts,
    type FlowGraph,
    type LogicGateNode,
    type LogicGateOp,
    nodeSummary,
  } from '@/lib/models/flowGraph'

  interface Props {
    node: LogicGateNode
    graph: FlowGraph
    values: ExpressionValues
    catalog: PluginCatalog | null
    disabled?: boolean
    onsetop: (op: LogicGateOp) => void
    onconnectinput: (fromNodeId: string) => void
    ondisconnect: (edgeId: string) => void
    onaddcondition?: () => void
    onselectnode?: (nodeId: string) => void
  }

  let {
    node,
    graph,
    values,
    catalog,
    disabled = false,
    onsetop,
    onconnectinput,
    ondisconnect,
    onaddcondition,
    onselectnode,
  }: Props = $props()

  const uid = $props.id()
  let addChoice = $state('')

  const incomingEdges = $derived(
    graph.edges.filter((e) => e.kind === 'bool' && e.toNodeId === node.id),
  )

  const targetPortForAdd = $derived(node.op === 'not' ? 'in:0' : 'in:add')

  const availableInputs = $derived.by(() => {
    const lane = graph.lanes[node.laneIndex]
    if (!lane) return []
    const candidates = [...lane.conditionNodeIds, ...lane.logicGateNodeIds]
    return candidates
      .filter((candId) => {
        const check = canConnectPorts(
          graph,
          candId,
          'out',
          node.id,
          targetPortForAdd,
          values,
          catalog,
        )
        return check.ok
      })
      .map((candId) => {
        const n = graph.nodes[candId]
        return {
          id: candId,
          label: n ? nodeSummary(n, values, graph) : candId,
        }
      })
  })

  function handleConnectChoice(): void {
    if (!addChoice) return
    onconnectinput(addChoice)
    addChoice = ''
  }
</script>

<div class="flow-inspector-section">
  <div class="flow-inspector-section-head">
    <span class="flow-inspector-label">Logic Gate</span>
    <span class="flow-type-badge">outputs boolean</span>
  </div>

  <div class="flow-mode-tabs" role="group" aria-label="Logic gate operator">
    <button
      type="button"
      class="flow-mode-tab"
      aria-pressed={node.op === 'and' ? 'true' : 'false'}
      {disabled}
      onclick={() => onsetop('and')}
    >
      Match All (AND)
    </button>
    <button
      type="button"
      class="flow-mode-tab"
      aria-pressed={node.op === 'or' ? 'true' : 'false'}
      {disabled}
      onclick={() => onsetop('or')}
    >
      Match Any (OR)
    </button>
    <button
      type="button"
      class="flow-mode-tab"
      aria-pressed={node.op === 'not' ? 'true' : 'false'}
      {disabled}
      onclick={() => onsetop('not')}
    >
      NOT
    </button>
  </div>

  <p class="muted small" style="margin: 0;">
    {#if node.op === 'and'}
      Passes only when every connected input evaluates to true.
    {:else if node.op === 'or'}
      Passes when at least one connected input evaluates to true.
    {:else}
      Inverts a single connected condition or logic gate result.
    {/if}
  </p>

  <div class="flow-inspector-section">
    <span class="flow-inspector-label">
      Connected Inputs ({node.inputs.length}{#if node.op === 'not'}/1{/if})
    </span>
    {#if node.inputs.length === 0}
      <p class="muted small" style="margin: 0;">
        No boolean inputs connected yet. Drag from a Condition output dot or connect one below.
      </p>
    {:else}
      <ul class="flow-wire-list" aria-label="Connected logic gate inputs">
        {#each node.inputs as inputId, idx (inputId)}
          {@const source = graph.nodes[inputId]}
          {@const edge = incomingEdges.find((e) => e.fromNodeId === inputId)}
          <li class="flow-wire-item">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(inputId)}
            >
              <span class="flow-type-badge">In {idx + 1}</span>
              <span>{source ? nodeSummary(source, values, graph) : inputId}</span>
            </button>
            {#if !disabled && edge?.disconnectable}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect input ${idx + 1}: ${source ? nodeSummary(source, values, graph) : inputId}`}
                title="Disconnect input"
                onclick={() => ondisconnect(edge.id)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if !disabled && (node.op !== 'not' || node.inputs.length === 0)}
      {#if availableInputs.length > 0}
        <div class="flow-field">
          <label for={`${uid}-gate-connect`}>Connect condition or gate</label>
          <div class="flow-field-row">
            <select
              id={`${uid}-gate-connect`}
              style="flex: 1 1 auto;"
              bind:value={addChoice}
            >
              <option value="">Choose a boolean block…</option>
              {#each availableInputs as item (item.id)}
                <option value={item.id}>{item.label}</option>
              {/each}
            </select>
            <button
              type="button"
              class="secondary small"
              disabled={!addChoice}
              onclick={handleConnectChoice}
            >
              Connect
            </button>
          </div>
        </div>
      {/if}

      {#if onaddcondition}
        <div>
          <button type="button" class="secondary small" onclick={onaddcondition}>
            <Icon name="plus" size={12} /> Add new condition
          </button>
        </div>
      {/if}
    {/if}
  </div>
</div>
