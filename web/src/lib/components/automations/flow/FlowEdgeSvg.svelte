<!--
  @component
  SVG cubic-bezier wire layer for the Visual Automation Flow Canvas v2 (DR-0076,
  FR-AUTO-229, FR-AUTO-231, FR-AUTO-236).
  Renders distinct color-coded `exec` (indigo), `bool` (amber/green), and `data`
  (typed accent) wires with `markerUnits="userSpaceOnUse"` arrow tips locked
  dead-center onto magnetic port dots, live rubber-band wire during drag-to-connect,
  inline `+` splice buttons on every eligible wire, and inline disconnect buttons.
-->
<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { PortKind } from '@/lib/models/flowGraph'

  export interface FlowEdgeRenderItem {
    id: string
    kind: PortKind
    fromId: string
    fromPortId: string
    toId: string
    toPortId: string
    path: string
    midX: number
    midY: number
    label?: string
    valueTypeName?: string
    /** Whether clicking '+' opens the bidirectional wire-splice palette. */
    insertable?: boolean
    insertAriaLabel?: string
    /** Whether the wire can be interactively disconnected. */
    disconnectable?: boolean
    disconnectAriaLabel?: string
  }

  export interface FlowDraftWire {
    d: string
    kind: PortKind
    valueTypeName?: string
    incompatible?: boolean
    feedback?: { x: number; y: number; text: string }
  }

  interface Props {
    edges: readonly FlowEdgeRenderItem[]
    draftWire?: FlowDraftWire | null
    highlightedNodeId: string | null
    canEdit: boolean
    oninsert?: (edge: FlowEdgeRenderItem, anchor: HTMLElement) => void
    ondisconnect?: (edge: FlowEdgeRenderItem) => void
  }

  let {
    edges,
    draftWire = null,
    highlightedNodeId,
    canEdit,
    oninsert,
    ondisconnect,
  }: Props = $props()
  const uid = $props.id()

  let hoveredEdgeId = $state<string | null>(null)

  function isHighlighted(edge: FlowEdgeRenderItem): boolean {
    if (hoveredEdgeId === edge.id) return true
    if (!highlightedNodeId) return false
    return edge.fromId === highlightedNodeId || edge.toId === highlightedNodeId
  }

  type DataColorBucket =
    | 'text'
    | 'number'
    | 'boolean'
    | 'time'
    | 'list'
    | 'object'
    | 'default'

  const DATA_MARKERS: ReadonlyArray<{ bucket: DataColorBucket; colorVar: string }> = [
    { bucket: 'text', colorVar: '--flow-type-text' },
    { bucket: 'number', colorVar: '--flow-type-number' },
    { bucket: 'boolean', colorVar: '--flow-type-boolean' },
    { bucket: 'time', colorVar: '--flow-type-time' },
    { bucket: 'list', colorVar: '--flow-type-list' },
    { bucket: 'object', colorVar: '--flow-type-object' },
    { bucket: 'default', colorVar: '--flow-type-default' },
  ]

  function dataTypeBucket(typeName?: string): DataColorBucket {
    switch (typeName) {
      case 'string':
      case 'url':
        return 'text'
      case 'integer':
      case 'float':
        return 'number'
      case 'boolean':
        return 'boolean'
      case 'time':
      case 'duration':
        return 'time'
      case 'list':
        return 'list'
      case 'record':
      case 'dict':
      case 'reference':
      case 'user':
      case 'coordinates':
      case 'color':
        return 'object'
      default:
        return 'default'
    }
  }

  function dataColorVar(typeName?: string): string {
    return `var(--flow-type-${dataTypeBucket(typeName)})`
  }

  function markerFor(edge: FlowEdgeRenderItem, active: boolean): string {
    if (edge.kind === 'exec') {
      return `url(#${uid}-${active ? 'arrow-active' : 'arrow'})`
    }
    if (edge.kind === 'bool') {
      return `url(#${uid}-${active ? 'arrow-bool-active' : 'arrow-bool'})`
    }
    return `url(#${uid}-arrow-data-${dataTypeBucket(edge.valueTypeName)})`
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
      id={`${uid}-arrow-bool`}
      viewBox="0 0 16 10"
      refX="15"
      refY="5"
      markerWidth="16"
      markerHeight="10"
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--flow-edge-bool)" />
    </marker>
    <marker
      id={`${uid}-arrow-bool-active`}
      viewBox="0 0 16 10"
      refX="15"
      refY="5"
      markerWidth="16"
      markerHeight="10"
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--flow-edge-bool-active)" />
    </marker>
    {#each DATA_MARKERS as item (item.bucket)}
      <marker
        id={`${uid}-arrow-data-${item.bucket}`}
        viewBox="0 0 16 10"
        refX="15"
        refY="5"
        markerWidth="16"
        markerHeight="10"
        markerUnits="userSpaceOnUse"
        orient="auto"
      >
        <path d="M 1.5 2 L 9 5 L 1.5 8 z" fill={`var(${item.colorVar})`} />
      </marker>
    {/each}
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
        class:flow-edge-exec={edge.kind === 'exec'}
        class:flow-edge-bool={edge.kind === 'bool'}
        class:flow-edge-data={edge.kind === 'data'}
        class:highlighted={active}
        data-edge-id={edge.id}
        data-edge-kind={edge.kind}
        data-from-node={edge.fromId}
        data-from-port={edge.fromPortId}
        data-to-node={edge.toId}
        data-to-port={edge.toPortId}
        data-value-type={edge.valueTypeName ?? ''}
        d={edge.path}
        marker-end={markerFor(edge, active)}
      />
      {#if edge.kind === 'data' && edge.label && active}
        {@const pillW = Math.max(46, edge.label.length * 7 + 16)}
        {@const edgeColor = dataColorVar(edge.valueTypeName)}
        <rect
          class="flow-edge-type-bg"
          style:--edge-data-color={edgeColor}
          x={edge.midX - pillW / 2}
          y={edge.midY - 30}
          width={pillW}
          height="20"
          rx="10"
        />
        <text
          class="flow-edge-type-pill"
          style:--edge-data-color={edgeColor}
          x={edge.midX}
          y={edge.midY - 16}
          text-anchor="middle"
        >
          {edge.label}
        </text>
      {/if}
    </g>
  {/each}

  {#if draftWire}
    <path
      class="flow-edge-path flow-edge-draft"
      class:flow-edge-exec={draftWire.kind === 'exec'}
      class:flow-edge-bool={draftWire.kind === 'bool'}
      class:flow-edge-data={draftWire.kind === 'data'}
      class:incompatible={Boolean(draftWire.incompatible)}
      data-value-type={draftWire.valueTypeName ?? ''}
      d={draftWire.d}
    />
  {/if}
</svg>

{#if draftWire?.feedback}
  <div
    class="flow-wire-feedback"
    role="status"
    style:left={`${draftWire.feedback.x}px`}
    style:top={`${draftWire.feedback.y}px`}
  >
    {draftWire.feedback.text}
  </div>
{/if}

{#if canEdit}
  {#each edges as edge (edge.id)}
    {#if edge.insertable && oninsert}
      <button
        type="button"
        class="flow-edge-insert-btn"
        class:flow-edge-insert-bool={edge.kind === 'bool'}
        class:flow-edge-insert-data={edge.kind === 'data'}
        data-edge-id={edge.id}
        data-edge-kind={edge.kind}
        data-from-node={edge.fromId}
        data-to-node={edge.toId}
        data-to-port={edge.toPortId}
        style:left={`${edge.midX}px`}
        style:top={`${edge.midY}px`}
        aria-label={edge.insertAriaLabel ?? 'Insert step'}
        title={edge.insertAriaLabel ?? 'Insert step'}
        onpointerdown={(event) => event.stopPropagation()}
        onclick={(event) => {
          event.stopPropagation()
          oninsert(edge, event.currentTarget)
        }}
      >
        <Icon name="plus" size={12} />
      </button>
    {/if}
    {#if edge.disconnectable && ondisconnect}
      <button
        type="button"
        class="flow-edge-disconnect-btn"
        class:offset-from-insert={edge.insertable}
        data-disconnect-edge-id={edge.id}
        style:left={`${edge.midX}px`}
        style:top={`${edge.midY}px`}
        aria-label={edge.disconnectAriaLabel ?? 'Disconnect wire'}
        title={edge.disconnectAriaLabel ?? 'Disconnect wire'}
        onpointerdown={(event) => event.stopPropagation()}
        onclick={(event) => {
          event.stopPropagation()
          ondisconnect(edge)
        }}
      >
        <Icon name="close" size={11} />
      </button>
    {/if}
  {/each}
{/if}
