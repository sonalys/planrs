<!--
  @component
  For-Each loop container frame on the Visual Automation Flow Canvas v2 (DR-0076).
  Renders a teal dashed sub-lane frame around inner action & loop-local value nodes
  with explicit magnetic ports (`exec` at `LOOP_PORT_Y`, optional `gate` "When",
  and `list` "List") positioned at exact `port.offsetY`.
-->
<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import { typeLabel } from '@/lib/models/automations'
  import type { NodePort } from '@/lib/models/flowGraph'
  import { LOOP_HEADER_HEIGHT, LOOP_PORT_Y } from '@/lib/models/flowLayout'
  import FlowIcon from './FlowIcon.svelte'
  import type { FlowPortVisualState, FlowRemoteSelector } from './FlowNodeCard.svelte'
  import FlowRefText from './FlowRefText.svelte'

  interface Props {
    id: string
    title: string
    summary: string
    itemName: string
    readOnlyItems?: boolean
    x: number
    y: number
    width: number
    height: number
    portY?: number
    ports: readonly NodePort[]
    portStates?: Readonly<Record<string, FlowPortVisualState>>
    selected: boolean
    focused: boolean
    canEdit: boolean
    touchDeleteOpen?: boolean
    errorCount?: number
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
    title,
    summary,
    itemName,
    readOnlyItems = false,
    x,
    y,
    width,
    height,
    portY = LOOP_PORT_Y,
    ports,
    portStates = {},
    selected,
    focused,
    canEdit,
    touchDeleteOpen = false,
    errorCount = 0,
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

  const extraLeftPorts = $derived(
    ports.filter((p) => p.side === 'in' && p.id !== 'gate'),
  )

  const accessibleName = $derived(
    `For each loop: ${title}. ${summary}${readOnlyItems ? '. Loop items are read-only' : ''}${errorCount > 0 ? `. ${errorCount} issues` : ''}${remoteSelectors.length > 0 ? `. Selected by ${remoteSelectors.map((s) => s.name).join(', ')}` : ''}`,
  )

  function portAriaLabel(port: NodePort): string {
    const dir = port.side === 'in' ? 'Input port' : 'Output port'
    const typeText = port.valueType ? ` (${typeLabel(port.valueType)})` : ''
    return `${title} ${dir}: ${port.label}${typeText}`
  }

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
  class:selected
  class:touch-delete-open={touchDeleteOpen}
  class:has-error={errorCount > 0 || errorRelated}
  class:error-focused={errorFocused}
  class:remote-selected={remoteSelectors.length > 0}
  data-node-id={id}
  data-category="loop"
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
    {@const state = portStates[`${port.side}:${port.id}`]}
    <button
      type="button"
      class="flow-port"
      class:flow-port-in={port.side === 'in'}
      class:flow-port-out={port.side === 'out'}
      class:flow-port-bool={port.kind === 'bool'}
      class:flow-port-data={port.kind === 'data'}
      class:port-compatible={state === 'compatible'}
      class:port-incompatible={state === 'incompatible'}
      class:port-active={state === 'active'}
      data-port-node-id={id}
      data-port-id={port.id}
      data-port-side={port.side}
      data-port-kind={port.kind}
      data-port-type={port.valueType?.type ?? ''}
      style:--flow-port-y={`${port.offsetY}px`}
      aria-label={portAriaLabel(port)}
      title={port.label}
      tabindex={canEdit ? 0 : -1}
      disabled={!canEdit}
      onpointerdown={(event) => {
        event.stopPropagation()
        if (canEdit && onportpointerdown) onportpointerdown(id, port, event)
      }}
      onclick={(event) => {
        event.stopPropagation()
        if (canEdit && onportclick) onportclick(id, port, event)
      }}
    ></button>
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
        <FlowIcon name="loop" size={12} />
        <span>For Each</span>
      </span>
      <span class="flow-node-title" title={summary || title}>
        <FlowRefText text={summary || title} />
      </span>
      <span class="flow-type-badge">as {itemName || 'item'}</span>
      {#if readOnlyItems}
        <span class="flow-status-badge warning" title="Removed items cannot be modified">
          <Icon name="lock" size={11} />
          <span>Read-only items</span>
        </span>
      {/if}
      {#if errorCount > 0}
        <span class="flow-status-badge error">
          <Icon name="alert-circle" size={11} />
          <span>{errorCount === 1 ? '1 issue' : `${errorCount} issues`}</span>
        </span>
      {/if}
    </div>
    <div class="flow-node-actions">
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
          <span>Add inner step</span>
        </button>
      {/if}
    </div>
  </div>

  {#if innerCount === 0}
    <div class="flow-loop-body-hint">
      No inner actions yet — add a Set Value or Add to List step.
    </div>
  {/if}
</div>
