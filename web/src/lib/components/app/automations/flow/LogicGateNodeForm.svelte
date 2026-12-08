<!--
  @component
  Compact `LogicGateNode` (`AND` / `OR` / `NOT`) Inspector form (`FR-AUTO-229`,
  `FR-AUTO-234`, `FR-AUTO-250`): 1-click operator switcher, connected inputs
  list with Disconnect, and "+ Add new condition" action.
-->
<script lang="ts">
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    type FlowGraph,
    incomingBoolEdges,
    type LogicGateNode,
    type LogicGateOp,
    nodeSummary,
  } from '@/lib/models/automations/flowGraph'
  import FlowRefText from './FlowRefText.svelte'

  interface Props {
    node: LogicGateNode
    graph: FlowGraph
    values: ExpressionValues
    disabled?: boolean
    onsetop: (op: LogicGateOp) => void
    ondisconnect: (edgeId: string) => void
    onaddcondition?: () => void
    onselectnode?: (nodeId: string) => void
  }

  let {
    node,
    graph,
    values,
    disabled = false,
    onsetop,
    ondisconnect,
    onaddcondition,
    onselectnode,
  }: Props = $props()

  const incomingEdges = $derived(incomingBoolEdges(graph, node.id))
</script>

<div class="flow-inspector-section">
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

  {#if incomingEdges.length > 0}
    <div class="flow-field">
      <span class="flow-inspector-label">
        Inputs ({incomingEdges.length}{#if node.op === 'not'}/1{/if})
      </span>
      <ul class="flow-wire-list" aria-label="Connected logic gate inputs">
        {#each incomingEdges as edge, idx (edge.id)}
          {@const source = graph.nodes[edge.fromNodeId]}
          <li class="flow-wire-item">
            <button
              type="button"
              class="flow-wire-target-btn"
              onclick={() => onselectnode?.(edge.fromNodeId)}
            >
              <FlowRefText text={source ? nodeSummary(source, values, graph) : edge.fromNodeId} />
            </button>
            {#if !disabled}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect input ${idx + 1}: ${source ? nodeSummary(source, values, graph) : edge.fromNodeId}`}
                title="Disconnect input"
                onclick={() => ondisconnect(edge.id)}
              >
                <Icon name="close" size={13} />
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  {/if}

  {#if !disabled && (node.op !== 'not' || incomingEdges.length === 0) && onaddcondition}
    <div>
      <button type="button" class="secondary small" onclick={onaddcondition}>
        <Icon name="plus" size={12} /> Add new condition
      </button>
    </div>
  {/if}
</div>
