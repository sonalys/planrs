<!--
  @component
  Compact `LogicGateNode` (`AND` / `OR` / `NOT`) Inspector form (`FR-AUTO-229`,
  `FR-AUTO-234`, `FR-AUTO-250`): 1-click operator switcher, connected inputs
  list with Disconnect, and "+ Add new condition" action.
-->
<script lang="ts">
  import type { PluginCatalog } from '@/lib/api/plugins'
  import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
  import Icon from '@/lib/components/common/Icon.svelte'
  import SegmentedControl, {
    type SegmentedOption,
  } from '@/lib/components/forms/SegmentedControl.svelte'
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
    catalog?: PluginCatalog | null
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
    catalog = null,
    disabled = false,
    onsetop,
    ondisconnect,
    onaddcondition,
    onselectnode,
  }: Props = $props()

  const incomingEdges = $derived(incomingBoolEdges(graph, node.id))
  const LOGIC_OP_OPTIONS: readonly SegmentedOption<LogicGateOp>[] = [
    { value: 'and', label: 'Match All (AND)' },
    { value: 'or', label: 'Match Any (OR)' },
    { value: 'not', label: 'NOT' },
  ]
</script>

<div class="flow-inspector-section">
  <SegmentedControl
    value={node.op}
    options={LOGIC_OP_OPTIONS}
    ariaLabel="Logic gate operator"
    {disabled}
    fullWidth
    onchange={onsetop}
  />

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
              <FlowRefText text={source ? nodeSummary(source, values, graph, catalog) : edge.fromNodeId} />
            </button>
            {#if !disabled}
              <button
                type="button"
                class="flow-node-action-btn danger"
                aria-label={`Disconnect input ${idx + 1}: ${source ? nodeSummary(source, values, graph, catalog) : edge.fromNodeId}`}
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
