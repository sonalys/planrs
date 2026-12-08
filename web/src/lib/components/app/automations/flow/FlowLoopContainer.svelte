<!--
  @component
  Loop & Map container frame on the Visual Automation Flow Canvas v2 (DR-0076,
  FR-AUTO-253, FR-AUTO-254).
  Renders:
  - `for_each`: teal dashed container with `When` (`gate`), `List` (`list`), and
    `Then` (`then`) ports around anchored `Loop Start` -> inner actions -> `Loop End`.
  - `map_list`: purple transform dashed container with `List` (`list`) and
    `Result` (`out`) ports around anchored `Map Start` -> inner transforms -> `Map End`.
  CRITICAL CSS INVARIANT: keeps `z-index: auto` so inner cards and SVG wires
  always layer cleanly above the container backdrop while outer ports sit at `z: 6`.
-->
<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import type { NodePort } from '@/lib/models/automations/flowGraph'
  import { LOOP_HEADER_HEIGHT, LOOP_PORT_Y } from '@/lib/models/automations/flowLayout'
  import FlowIcon from './FlowIcon.svelte'
  import type { FlowPortVisualState, FlowRemoteSelector } from './FlowNodeCard.svelte'
  import FlowPort from './FlowPort.svelte'
  import FlowRefText from './FlowRefText.svelte'

  interface Props {
    id: string
    kind?: 'for_each' | 'map_list'
    title: string
    summary: string
    itemName: string
    readOnlyItems?: boolean
    outputTypeLabel?: string | null
    outputTypeTitle?: string | null
    hasAnchors?: boolean
    x: number
    y: number
    width: number
    height: number
    portY?: number
    ports: readonly NodePort[]
    portStates?: Readonly<Record<string, FlowPortVisualState>>
    errorPorts?: Readonly<Record<string, string>>
    selected: boolean
    focused: boolean
    canEdit: boolean
    touchDeleteOpen?: boolean
    errorCount?: number
    errorSummary?: string | null
    errorRelated?: boolean
    errorFocused?: boolean
    innerCount: number
    remoteSelectors?: readonly FlowRemoteSelector[]
    onselect: (id: string) => void
    onfocus?: (id: string) => void
    ondelete?: (id: string) => void
    ontouchdeleteopen?: (id: string) => void
    onaddinner?: (id: string, anchor: HTMLElement) => void
    onpointerdragstart?: (id: string, event: PointerEvent) => void
    onportpointerdown?: (nodeId: string, port: NodePort, event: PointerEvent) => void
    onportclick?: (nodeId: string, port: NodePort, event: MouseEvent) => void
    onhover?: (id: string | null) => void
    onkeydown?: (id: string, event: KeyboardEvent) => void
  }

  let {
    id,
    kind = 'for_each',
    title,
    summary,
    itemName,
    readOnlyItems = false,
    outputTypeLabel = null,
    outputTypeTitle = null,
    hasAnchors = false,
    x,
    y,
    width,
    height,
    portY = LOOP_PORT_Y,
    ports,
    portStates = {},
    errorPorts = {},
    selected,
    focused,
    canEdit,
    touchDeleteOpen = false,
    errorCount = 0,
    errorSummary = null,
    errorRelated = false,
    errorFocused = false,
    innerCount,
    remoteSelectors = [],
    onselect,
    onfocus,
    ondelete,
    ontouchdeleteopen,
    onaddinner,
    onpointerdragstart,
    onportpointerdown,
    onportclick,
    onhover,
    onkeydown,
  }: Props = $props()

  const isMap = $derived(kind === 'map_list')
  // Only draw body-area tags for left-edge ports positioned below the header bar (e.g. For Each `List`).
  const extraLeftPorts = $derived(
    ports.filter((p) => p.side === 'in' && p.offsetY > LOOP_HEADER_HEIGHT),
  )

  const accessibleName = $derived.by(() => {
    const prefix = isMap ? 'Map list' : 'For each loop'
    const parts = [`${prefix}: ${title}`]
    if (summary && summary !== title) parts.push(summary)
    if (isMap && outputTypeLabel) parts.push(`Output ${outputTypeLabel}`)
    if (!isMap && readOnlyItems) parts.push('Loop items are read-only')
    if (errorCount > 0) parts.push(`${errorCount} issues`)
    if (remoteSelectors.length > 0) {
      parts.push(`Selected by ${remoteSelectors.map((s) => s.name).join(', ')}`)
    }
    return parts.join('. ')
  })

  const TOUCH_HOLD_MS = 450
  let touchHoldTimer: ReturnType<typeof setTimeout> | null = null
  let touchHoldStart: { pointerId: number; x: number; y: number } | null = null
  let suppressNextClick = false

  function cancelTouchHold(): void {
    if (touchHoldTimer !== null) {
      clearTimeout(touchHoldTimer)
      touchHoldTimer = null
    }
    touchHoldStart = null
  }

  $effect(() => () => cancelTouchHold())

  function handleContainerPointerDown(event: PointerEvent): void {
    if (!canEdit || !ondelete) return
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return
    const target = event.target as HTMLElement | null
    if (target?.closest('.flow-port, button, input, .flow-node-floating-actions')) return
    cancelTouchHold()
    touchHoldStart = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    }
    touchHoldTimer = setTimeout(() => {
      touchHoldTimer = null
      touchHoldStart = null
      suppressNextClick = true
      ontouchdeleteopen?.(id)
    }, TOUCH_HOLD_MS)
  }

  function handleContainerPointerMove(event: PointerEvent): void {
    if (!touchHoldStart || event.pointerId !== touchHoldStart.pointerId) return
    if (
      Math.hypot(
        event.clientX - touchHoldStart.x,
        event.clientY - touchHoldStart.y,
      ) > 8
    ) {
      cancelTouchHold()
    }
  }

  function handleContainerPointerEnd(event: PointerEvent): void {
    if (touchHoldStart && event.pointerId === touchHoldStart.pointerId) {
      cancelTouchHold()
    }
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter') {
      event.preventDefault()
      onselect(id)
      return
    }
    if (event.key === ' ') {
      event.preventDefault()
      return
    }
    onkeydown?.(id, event)
  }

  function handleKeyUp(event: KeyboardEvent): void {
    if (event.target !== event.currentTarget) return
    if (event.key === ' ') {
      event.preventDefault()
      onselect(id)
    }
  }
</script>

<div
  class="flow-loop-container"
  class:flow-map-container={isMap}
  class:selected
  class:touch-delete-open={touchDeleteOpen}
  class:has-error={errorCount > 0 || errorRelated}
  class:error-focused={errorFocused}
  class:remote-selected={remoteSelectors.length > 0}
  data-node-id={id}
  data-category={isMap ? 'transform' : 'loop'}
  data-container-kind={kind}
  role="gridcell"
  tabindex={focused ? 0 : -1}
  aria-selected={selected ? 'true' : 'false'}
  aria-label={accessibleName}
  style:left={`${x}px`}
  style:top={`${y}px`}
  style:width={`${width}px`}
  style:height={`${height}px`}
  style:--flow-port-y={`${portY}px`}
  onpointerdown={handleContainerPointerDown}
  onpointermove={handleContainerPointerMove}
  onpointerup={handleContainerPointerEnd}
  onpointercancel={handleContainerPointerEnd}
  oncontextmenu={(event) => {
    if (suppressNextClick || touchDeleteOpen) {
      event.preventDefault()
    }
  }}
  onclick={(event) => {
    event.stopPropagation()
    if (suppressNextClick) {
      suppressNextClick = false
      return
    }
    onselect(id)
  }}
  onfocus={() => onfocus?.(id)}
  onmouseenter={() => onhover?.(id)}
  onmouseleave={() => onhover?.(null)}
  onkeydown={handleKeyDown}
  onkeyup={handleKeyUp}
>
  {#if remoteSelectors.length > 0}
    {#each remoteSelectors as selector, ring (selector.clientId)}
      <span
        class="flow-remote-ring"
        aria-hidden="true"
        style:--person={selector.color}
        style:--ring={ring}
      ></span>
    {/each}
    <div class="flow-remote-selectors" aria-hidden="true">
      {#each remoteSelectors as selector (selector.clientId)}
        <span
          class="flow-remote-selector-chip"
          data-flow-remote-selection={selector.name}
          style:background={selector.color}
        >
          <span class="flow-remote-pointer-avatar">
            <MemberAvatar name={selector.name} avatarUrl={selector.avatar} />
          </span>
          <span>{selector.name}</span>
        </span>
      {/each}
    </div>
  {/if}

  {#if canEdit && ondelete}
    <div class="flow-node-floating-actions">
      <button
        type="button"
        class="flow-node-floating-delete"
        aria-label={`Remove ${title}`}
        title={`Remove ${title}`}
        onpointerdown={(event) => event.stopPropagation()}
        onclick={(event) => {
          event.stopPropagation()
          ondelete(id)
        }}
      >
        <Icon name="trash" size={13} />
      </button>
    </div>
  {/if}

  {#each ports as port (`${port.side}:${port.id}`)}
    {@const portKey = `${port.side}:${port.id}`}
    <FlowPort
      nodeId={id}
      nodeTitle={title}
      {port}
      state={portStates[portKey]}
      hasError={Boolean(errorPorts[portKey])}
      errorText={errorPorts[portKey] ?? null}
      {canEdit}
      onpointerdown={onportpointerdown}
      onclick={onportclick}
    />
  {/each}

  <!-- Subtle left-edge labels for loop `When` / `List` input ports -->
  {#each extraLeftPorts as port (port.id)}
    <span
      class="flow-loop-port-tag"
      style:top={`calc(${port.offsetY}px - var(--flow-border-top, 2px))`}
      aria-hidden="true"
    >
      {port.label}
    </span>
  {/each}

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="flow-loop-header"
    class:draggable={canEdit && Boolean(onpointerdragstart)}
    style:height={`calc(${LOOP_HEADER_HEIGHT}px - var(--flow-border-top, 2px))`}
    onpointerdown={(event) => {
      if ((event.target as HTMLElement).closest('button')) return
      if (canEdit && onpointerdragstart) onpointerdragstart(id, event)
    }}
  >
    <div class="flow-loop-header-left">
      <span class="flow-loop-badge">
        <FlowIcon name={isMap ? 'transform' : 'loop'} size={12} />
        <span>{isMap ? 'Map List' : 'For Each'}</span>
      </span>
      <span class="flow-node-title" title={summary || title}>
        <FlowRefText text={summary || title} />
      </span>
      <span class="flow-type-badge">as {itemName || 'item'}</span>
      {#if !isMap && readOnlyItems}
        <span class="flow-status-badge warning" title="Removed items cannot be modified">
          <Icon name="lock" size={11} />
          <span>Read-only items</span>
        </span>
      {/if}
      {#if errorCount > 0}
        <span
          class="flow-status-badge error"
          title={errorSummary || (errorCount === 1 ? '1 issue' : `${errorCount} issues`)}
        >
          <Icon name="alert-circle" size={11} />
          <span>{errorCount === 1 ? '1 issue' : `${errorCount} issues`}</span>
        </span>
      {/if}
    </div>
    <div class="flow-node-actions">
      {#if isMap && outputTypeLabel}
        <span
          class="flow-type-badge flow-map-result-badge"
          title={`Result: ${outputTypeTitle || outputTypeLabel}`}
        >
          Result: {outputTypeLabel}
        </span>
      {/if}
      {#if canEdit && onaddinner}
        <button
          type="button"
          class="flow-tool-btn"
          aria-label={`Add step inside ${title}`}
          onclick={(event) => {
            event.stopPropagation()
            onaddinner(id, event.currentTarget)
          }}
        >
          <Icon name="plus" size={12} />
          <span>Add step</span>
        </button>
      {/if}
    </div>
  </div>

  {#if innerCount === 0 && !hasAnchors}
    <div class="flow-loop-body-hint">
      No inner actions yet — add a Set Value or Add to List step.
    </div>
  {/if}
</div>
