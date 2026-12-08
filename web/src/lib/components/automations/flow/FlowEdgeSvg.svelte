<!--
  @component
  SVG cubic-bezier wire layer for the Visual Automation Flow Canvas (DR-0076 /
  DR-0077, FR-AUTO-229, FR-AUTO-231, FR-AUTO-234, FR-AUTO-236).
  Renders distinct color-coded `bool` (amber `When`) and `data` (typed accent)
  wires with `markerUnits="userSpaceOnUse"` arrow tips locked dead-center onto
  magnetic port dots, live rubber-band wire during drag-to-connect, and inline
  `+` splice / `×` disconnect controls revealed only when hovering, touching,
  or focusing that wire.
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
    fromX: number
    fromY: number
    toX: number
    toY: number
    path: string
    midX: number
    midY: number
    label?: string
    valueTypeName?: string
    /** Whether this wire is directly involved in an active validation error (turns red). */
    error?: boolean
    /** Whether this wire belongs to the currently hovered/focused specific error. */
    errorFocused?: boolean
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
  let touchedEdgeId = $state<string | null>(null)
  let focusedEdgeId = $state<string | null>(null)
  let leaveTimer: ReturnType<typeof setTimeout> | null = null

  function cancelLeaveTimer(): void {
    if (leaveTimer !== null) {
      clearTimeout(leaveTimer)
      leaveTimer = null
    }
  }

  function setHoveredEdge(edgeId: string): void {
    cancelLeaveTimer()
    hoveredEdgeId = edgeId
  }

  function scheduleHoverClear(edgeId: string): void {
    cancelLeaveTimer()
    leaveTimer = setTimeout(() => {
      leaveTimer = null
      if (hoveredEdgeId === edgeId) hoveredEdgeId = null
    }, 120)
  }

  // Clear stale hover/touch state if edges are removed or a wire drag begins.
  $effect(() => {
    const validIds = new Set(edges.map((e) => e.id))
    if (hoveredEdgeId && !validIds.has(hoveredEdgeId)) hoveredEdgeId = null
    if (touchedEdgeId && !validIds.has(touchedEdgeId)) touchedEdgeId = null
    if (focusedEdgeId && !validIds.has(focusedEdgeId)) focusedEdgeId = null
  })

  $effect(() => {
    if (draftWire) {
      cancelLeaveTimer()
      hoveredEdgeId = null
      touchedEdgeId = null
    }
  })

  // Dismiss touched wire actions when tapping anywhere outside that wire or pressing Escape.
  $effect(() => {
    const activeId = touchedEdgeId
    if (!activeId) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (
        target?.closest(
          `[data-edge-hit-id="${CSS.escape(activeId)}"], [data-edge-actions-id="${CSS.escape(activeId)}"]`,
        )
      ) {
        return
      }
      touchedEdgeId = null
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') touchedEdgeId = null
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  })

  $effect(() => {
    return () => cancelLeaveTimer()
  })

  function hasEdgeControls(edge: FlowEdgeRenderItem): boolean {
    return Boolean(
      canEdit && ((edge.insertable && oninsert) || (edge.disconnectable && ondisconnect)),
    )
  }

  function isActionsVisible(edge: FlowEdgeRenderItem): boolean {
    if (draftWire || !hasEdgeControls(edge)) return false
    return (
      hoveredEdgeId === edge.id ||
      touchedEdgeId === edge.id ||
      focusedEdgeId === edge.id
    )
  }

  function isTypeTooltipVisible(edge: FlowEdgeRenderItem): boolean {
    if (draftWire) return false
    return (
      hoveredEdgeId === edge.id ||
      touchedEdgeId === edge.id ||
      focusedEdgeId === edge.id
    )
  }

  function isHighlighted(edge: FlowEdgeRenderItem): boolean {
    if (
      hoveredEdgeId === edge.id ||
      touchedEdgeId === edge.id ||
      focusedEdgeId === edge.id
    ) {
      return true
    }
    if (!highlightedNodeId) return false
    return edge.fromId === highlightedNodeId || edge.toId === highlightedNodeId
  }

  function handleEdgePointerDown(edge: FlowEdgeRenderItem, event: PointerEvent): void {
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return
    if (!hasEdgeControls(edge)) return
    event.stopPropagation()
    touchedEdgeId = touchedEdgeId === edge.id ? null : edge.id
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
    if (edge.error || edge.errorFocused) {
      return `url(#${uid}-arrow-error)`
    }
    if (edge.kind === 'bool') {
      return `url(#${uid}-${active ? 'arrow-bool-active' : 'arrow-bool'})`
    }
    return `url(#${uid}-arrow-data-${dataTypeBucket(edge.valueTypeName)})`
  }

  function edgeBaseColor(edge: FlowEdgeRenderItem, active: boolean): string {
    if (edge.error || edge.errorFocused) return 'var(--bad)'
    if (edge.kind === 'bool') {
      return active ? 'var(--flow-edge-bool-active)' : 'var(--flow-edge-bool)'
    }
    return dataColorVar(edge.valueTypeName)
  }

  function edgeGradientId(index: number): string {
    return `${uid}-edge-grad-${index}`
  }

  /** Subtle source-to-target luminosity ramp so wire direction reads cleanly into the arrowhead (FR-AUTO-245). */
  function edgeGradientStartColor(edge: FlowEdgeRenderItem, active: boolean): string {
    const base = edgeBaseColor(edge, active)
    const mix = active ? 72 : 64
    return `color-mix(in oklab, ${base} ${mix}%, var(--flow-canvas-bg))`
  }
</script>

<svg class="flow-edges-svg" width="1" height="1" aria-hidden="true">
  <defs>
    <!-- Marker tip (9, 5) lands at (to.x - 6, to.y) — the exact outer edge of the 12px .flow-port-in ring. -->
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
      <path d="M 0.5 1 L 9.5 5 L 0.5 9 z" fill="var(--flow-edge-bool)" />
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
      <path d="M 0.5 1 L 9.5 5 L 0.5 9 z" fill="var(--flow-edge-bool-active)" />
    </marker>
    <marker
      id={`${uid}-arrow-error`}
      viewBox="0 0 16 10"
      refX="15"
      refY="5"
      markerWidth="16"
      markerHeight="10"
      markerUnits="userSpaceOnUse"
      orient="auto"
    >
      <path d="M 0.5 1 L 9.5 5 L 0.5 9 z" fill="var(--bad)" />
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
    {#each edges as edge, idx (edge.id)}
      {@const active = isHighlighted(edge)}
      {@const degenerate = edge.fromX === edge.toX && edge.fromY === edge.toY}
      <linearGradient
        id={edgeGradientId(idx)}
        gradientUnits="userSpaceOnUse"
        x1={edge.fromX}
        y1={edge.fromY}
        x2={degenerate ? edge.toX + 1 : edge.toX}
        y2={edge.toY}
      >
        <stop offset="0%" style:stop-color={edgeGradientStartColor(edge, active)} />
        <stop offset="100%" style:stop-color={edgeBaseColor(edge, active)} />
      </linearGradient>
    {/each}
  </defs>

  {#each edges as edge, idx (edge.id)}
    {@const active = isHighlighted(edge)}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <g
      onpointerenter={(event) => {
        if (event.pointerType !== 'touch') setHoveredEdge(edge.id)
      }}
      onpointerleave={(event) => {
        if (event.pointerType !== 'touch') scheduleHoverClear(edge.id)
      }}
      onpointerdown={(event) => handleEdgePointerDown(edge, event)}
    >
      <path
        class="flow-edge-hit"
        class:interactive={hasEdgeControls(edge)}
        data-edge-hit-id={edge.id}
        d={edge.path}
      />
      <path
        class="flow-edge-path"
        class:flow-edge-bool={edge.kind === 'bool'}
        class:flow-edge-data={edge.kind === 'data'}
        class:highlighted={active}
        class:has-error={Boolean(edge.error)}
        class:error-focused={Boolean(edge.errorFocused)}
        data-edge-id={edge.id}
        data-edge-kind={edge.kind}
        data-from-node={edge.fromId}
        data-from-port={edge.fromPortId}
        data-to-node={edge.toId}
        data-to-port={edge.toPortId}
        data-value-type={edge.valueTypeName ?? ''}
        d={edge.path}
        style:stroke={`url(#${edgeGradientId(idx)})`}
        marker-end={markerFor(edge, active)}
      />
    </g>
  {/each}

  {#if draftWire}
    <path
      class="flow-edge-path flow-edge-draft"
      class:flow-edge-bool={draftWire.kind === 'bool'}
      class:flow-edge-data={draftWire.kind === 'data'}
      class:incompatible={Boolean(draftWire.incompatible)}
      data-value-type={draftWire.valueTypeName ?? ''}
      d={draftWire.d}
    />
  {/if}
</svg>

<!-- Hovered arrow data-shape / branch tooltip rendered above all node cards (z-index 18) -->
{#each edges as edge (edge.id)}
  {#if edge.label && isTypeTooltipVisible(edge) && (edge.kind === 'data' || edge.fromPortId === 'else')}
    {@const edgeColor =
      edge.error || edge.errorFocused
        ? 'var(--bad)'
        : edge.kind === 'data'
          ? dataColorVar(edge.valueTypeName)
          : 'var(--flow-edge-bool)'}
    <div
      class="flow-edge-type-tooltip"
      data-edge-tooltip-id={edge.id}
      style:--edge-data-color={edgeColor}
      style:left={`${edge.midX}px`}
      style:top={`${edge.midY - 22}px`}
      aria-hidden="true"
    >
      {edge.label}
    </div>
  {/if}
{/each}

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
    {@const showInsert = Boolean(edge.insertable && oninsert)}
    {@const showDisconnect = Boolean(edge.disconnectable && ondisconnect)}
    {#if showInsert || showDisconnect}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="flow-edge-actions"
        class:has-insert={showInsert}
        class:visible={isActionsVisible(edge)}
        data-edge-actions-id={edge.id}
        style:left={`${edge.midX}px`}
        style:top={`${edge.midY}px`}
        onpointerenter={(event) => {
          if (event.pointerType !== 'touch') setHoveredEdge(edge.id)
        }}
        onpointerleave={(event) => {
          if (event.pointerType !== 'touch') scheduleHoverClear(edge.id)
        }}
        onfocusin={() => {
          cancelLeaveTimer()
          focusedEdgeId = edge.id
        }}
        onfocusout={(event) => {
          const next = event.relatedTarget as Node | null
          if (!next || !event.currentTarget.contains(next)) {
            if (focusedEdgeId === edge.id) focusedEdgeId = null
          }
        }}
      >
        {#if showInsert && oninsert}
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
            aria-label={edge.insertAriaLabel ?? 'Insert step'}
            title={edge.insertAriaLabel ?? 'Insert step'}
            onpointerdown={(event) => event.stopPropagation()}
            onclick={(event) => {
              event.stopPropagation()
              cancelLeaveTimer()
              hoveredEdgeId = null
              touchedEdgeId = null
              oninsert(edge, event.currentTarget)
            }}
          >
            <Icon name="plus" size={12} />
          </button>
        {/if}
        {#if showDisconnect && ondisconnect}
          <button
            type="button"
            class="flow-edge-disconnect-btn"
            data-disconnect-edge-id={edge.id}
            aria-label={edge.disconnectAriaLabel ?? 'Disconnect wire'}
            title={edge.disconnectAriaLabel ?? 'Disconnect wire'}
            onpointerdown={(event) => event.stopPropagation()}
            onclick={(event) => {
              event.stopPropagation()
              cancelLeaveTimer()
              hoveredEdgeId = null
              touchedEdgeId = null
              ondisconnect(edge)
            }}
          >
            <Icon name="close" size={11} />
          </button>
        {/if}
      </div>
    {/if}
  {/each}
{/if}
