<!--
  @component
  SVG cubic-bezier wire layer for the Visual Automation Flow Canvas (DR-0076).
  Renders solid arrowed execution wires (with hover/focus inline `+` insert
  buttons) and tinted dashed data-flow wires (with type pill on hover/focus).
-->
<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'

  export interface FlowEdgeRenderItem {
    id: string
    kind: 'execution' | 'data'
    fromId: string
    toId: string
    path: string
    midX: number
    midY: number
    label?: string
    /** Whether an inline '+' insert button is offered on this execution edge. */
    insertable?: boolean
    insertAriaLabel?: string
  }

  interface Props {
    edges: readonly FlowEdgeRenderItem[]
    highlightedNodeId: string | null
    canEdit: boolean
    oninsert?: (edge: FlowEdgeRenderItem, anchor: HTMLElement) => void
  }

  let { edges, highlightedNodeId, canEdit, oninsert }: Props = $props()
  const uid = $props.id()

  let hoveredEdgeId = $state<string | null>(null)

  function isHighlighted(edge: FlowEdgeRenderItem): boolean {
    if (hoveredEdgeId === edge.id) return true
    if (!highlightedNodeId) return false
    return edge.fromId === highlightedNodeId || edge.toId === highlightedNodeId
  }
</script>

<svg class="flow-edges-svg" width="1" height="1" aria-hidden="true">
  <defs>
    <!-- Marker tip (9, 5) lands at (to.x - 6, to.y) — the exact outer edge of the 12px .flow-port-in ring. -->
    <marker
      id={`${uid}-arrow`}
      viewBox="0 0 16 10"
      refX="15"
      refY="5"
      markerWidth="16"
      markerHeight="10"
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--flow-edge-exec)" />
    </marker>
    <marker
      id={`${uid}-arrow-active`}
      viewBox="0 0 16 10"
      refX="15"
      refY="5"
      markerWidth="16"
      markerHeight="10"
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--flow-edge-exec-active)" />
    </marker>
    <marker
      id={`${uid}-arrow-data`}
      viewBox="0 0 14 10"
      refX="14"
      refY="5"
      markerWidth="14"
      markerHeight="10"
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <circle cx="5" cy="5" r="2.75" fill="var(--flow-edge-data)" />
    </marker>
  </defs>

  {#each edges as edge (edge.id)}
    {@const active = isHighlighted(edge)}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <g
      onmouseenter={() => (hoveredEdgeId = edge.id)}
      onmouseleave={() => {
        if (hoveredEdgeId === edge.id) hoveredEdgeId = null
      }}
    >
      <path class="flow-edge-hit" d={edge.path} />
      <path
        class="flow-edge-path"
        class:flow-edge-exec={edge.kind === 'execution'}
        class:flow-edge-data={edge.kind === 'data'}
        class:highlighted={active}
        d={edge.path}
        marker-end={edge.kind === 'execution'
          ? `url(#${uid}-${active ? 'arrow-active' : 'arrow'})`
          : `url(#${uid}-arrow-data)`}
      />
      {#if edge.kind === 'data' && edge.label && active}
        {@const width = Math.max(46, edge.label.length * 7 + 16)}
        <rect
          class="flow-edge-type-bg"
          x={edge.midX - width / 2}
          y={edge.midY - 11}
          {width}
          height="22"
          rx="11"
        />
        <text
          class="flow-edge-type-pill"
          x={edge.midX}
          y={edge.midY + 4}
          text-anchor="middle"
        >
          {edge.label}
        </text>
      {/if}
    </g>
  {/each}
</svg>

{#if canEdit && oninsert}
  {#each edges as edge (edge.id)}
    {#if edge.kind === 'execution' && edge.insertable}
      <button
        type="button"
        class="flow-edge-insert-btn"
        style:left={`${edge.midX}px`}
        style:top={`${edge.midY}px`}
        aria-label={edge.insertAriaLabel ?? 'Insert step'}
        title="Insert step"
        onpointerdown={(event) => event.stopPropagation()}
        onclick={(event) => {
          event.stopPropagation()
          oninsert(edge, event.currentTarget)
        }}
      >
        <Icon name="plus" size={12} />
      </button>
    {/if}
  {/each}
{/if}
