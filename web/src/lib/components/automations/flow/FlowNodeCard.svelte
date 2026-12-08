<!--
  @component
  Postman Flows-style multi-port node card chrome for the Visual Automation Flow
  Canvas v2 (DR-0076, FR-AUTO-229, FR-AUTO-231, FR-AUTO-234):
  - Shared exact pixel geometry (`NODE_HEADER_HEIGHT`, `GATE_HEADER_HEIGHT`,
    `PORT_ROW_HEIGHT`, `NODE_PAD_BOTTOM`) so every magnetic port dot sits at
    exact `port.offsetY` with 0px drift from SVG wires.
  - Supports compact far-left `ValueSourceNode` cards (`variant="value"`),
    compact `LogicGateNode` cards (`variant="gate"`), and standard multi-port cards.
  - Interactive magnetic ports (`.flow-port-in` / `.flow-port-out`) with drag-to-connect
    and keyboard click-to-connect states (`compatible` / `incompatible` / `active`).
-->
<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import { type DslType, typeLabel } from '@/lib/models/automations'
  import type { NodePort } from '@/lib/models/flowGraph'
  import {
    GATE_HEADER_HEIGHT,
    NODE_HEADER_HEIGHT,
    NODE_PAD_BOTTOM,
    NODE_PORT_Y,
    PORT_ROW_HEIGHT,
  } from '@/lib/models/flowLayout'
  import FlowIcon, { type FlowIconName } from './FlowIcon.svelte'

  export interface FlowRemoteSelector {
    clientId: number
    name: string
    color: string
    avatar?: string
  }

  export type FlowCardCategory =
    | 'trigger'
    | 'formula'
    | 'value_source'
    | 'condition'
    | 'logic_gate'
    | 'transform'
    | 'loop'
    | 'action'
    | 'plugin'

  export type FlowPortVisualState = 'compatible' | 'incompatible' | 'active'

  interface Props {
    id: string
    category: FlowCardCategory
    variant?: 'standard' | 'value' | 'gate'
    icon: FlowIconName
    kindLabel: string
    title: string
    summary: string
    outputTypeLabel?: string | null
    valueTypeName?: string | null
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
    deletable?: boolean
    touchDeleteOpen?: boolean
    errorCount?: number
    errorRelated?: boolean
    errorFocused?: boolean
    warningText?: string | null
    collisionText?: string | null
    remoteSelectors?: readonly FlowRemoteSelector[]
    onselect: (id: string) => void
    onfocus?: (id: string) => void
    ondelete?: (id: string) => void
    ontouchdeleteopen?: (id: string) => void
    onrenameport?: (nodeId: string, portId: string, name: string) => void
    onpointerdragstart?: (id: string, event: PointerEvent) => void
    onportpointerdown?: (nodeId: string, port: NodePort, event: PointerEvent) => void
    onportclick?: (nodeId: string, port: NodePort, event: MouseEvent) => void
    onhover?: (id: string | null) => void
    onkeydown?: (id: string, event: KeyboardEvent) => void
  }

  let {
    id,
    category,
    variant = 'standard',
    icon,
    kindLabel,
    title,
    summary,
    outputTypeLabel = null,
    valueTypeName = null,
    x,
    y,
    width,
    height,
    portY = NODE_PORT_Y,
    ports,
    portStates = {},
    selected,
    focused,
    canEdit,
    deletable = true,
    touchDeleteOpen = false,
    errorCount = 0,
    errorRelated = false,
    errorFocused = false,
    warningText = null,
    collisionText = null,
    remoteSelectors = [],
    onselect,
    onfocus,
    ondelete,
    ontouchdeleteopen,
    onrenameport,
    onpointerdragstart,
    onportpointerdown,
    onportclick,
    onhover,
    onkeydown,
  }: Props = $props()

  const inPorts = $derived(ports.filter((p) => p.side === 'in'))
  const outPorts = $derived(ports.filter((p) => p.side === 'out'))
  const rowCount = $derived(Math.max(1, inPorts.length, outPorts.length))

  const accessibleName = $derived.by(() => {
    const parts = [`${kindLabel}: ${title}`]
    if (summary && summary !== title) parts.push(summary)
    if (outputTypeLabel) parts.push(`type ${outputTypeLabel}`)
    if (errorCount > 0) parts.push(errorCount === 1 ? '1 error' : `${errorCount} errors`)
    if (collisionText) parts.push(collisionText)
    else if (warningText) parts.push(warningText)
    if (remoteSelectors.length > 0) {
      parts.push(`Selected by ${remoteSelectors.map((s) => s.name).join(', ')}`)
    }
    return parts.join('. ')
  })

  function portStateKey(port: NodePort): string {
    return `${port.side}:${port.id}`
  }

  /** Compact inline type chip for port rows so long record schemas never crowd labels (full type stays in title/aria-label). */
  function compactPortTypeLabel(t: DslType): string {
    if (t.type === 'record') return 'object'
    if (t.type === 'list' && t.item?.type === 'record') return '[]object'
    return typeLabel(t)
  }

  function portAriaLabel(port: NodePort): string {
    const dir = port.side === 'in' ? 'Input port' : 'Output port'
    const typeText = port.valueType ? ` (${typeLabel(port.valueType)})` : ''
    return `${title} ${dir}: ${port.label}${typeText}`
  }

  function portTitle(port: NodePort): string {
    const typeText = port.valueType ? ` (${typeLabel(port.valueType)})` : ''
    const hint =
      port.side === 'out'
        ? ' — drag or click to connect'
        : port.kind === 'data'
          ? ' — drop, click, or drag left to connect a value'
          : ' — drop or click to connect here'
    return `${port.label}${typeText}${canEdit ? hint : ''}`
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

  function handleCardPointerDown(event: PointerEvent): void {
    if (!canEdit || !deletable || !ondelete) return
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

  function handleCardPointerMove(event: PointerEvent): void {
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

  function handleCardPointerEnd(event: PointerEvent): void {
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
  class="flow-node flow-node-card"
  class:flow-node-value={variant === 'value'}
  class:flow-node-gate={variant === 'gate'}
  class:selected
  class:touch-delete-open={touchDeleteOpen}
  class:has-error={errorCount > 0 || errorRelated}
  class:error-focused={errorFocused}
  class:collision={Boolean(collisionText)}
  class:remote-selected={remoteSelectors.length > 0}
  data-node-id={id}
  data-category={category}
  data-value-type={valueTypeName ?? undefined}
  role="gridcell"
  tabindex={focused ? 0 : -1}
  aria-selected={selected ? 'true' : 'false'}
  aria-label={accessibleName}
  style:left={`${x}px`}
  style:top={`${y}px`}
  style:width={`${width}px`}
  style:height={`${height}px`}
  style:--flow-port-y={`${portY}px`}
  onpointerdown={handleCardPointerDown}
  onpointermove={handleCardPointerMove}
  onpointerup={handleCardPointerEnd}
  onpointercancel={handleCardPointerEnd}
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

  {#if canEdit && deletable && ondelete}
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

  <!-- Explicit magnetic input & output port dots positioned at exact port.offsetY -->
  {#each ports as port (`${port.side}:${port.id}`)}
    {@const state = portStates[portStateKey(port)]}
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
      title={portTitle(port)}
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

  {#if variant === 'value'}
    <!-- Compact far-left typed Value Source block (`VALUE_NODE_WIDTH × VALUE_NODE_HEIGHT`) -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-node-header flow-value-card-inner"
      class:draggable={canEdit && Boolean(onpointerdragstart)}
      onpointerdown={(event) => {
        if ((event.target as HTMLElement).closest('button')) return
        if (canEdit && onpointerdragstart) onpointerdragstart(id, event)
      }}
    >
      <span class="flow-node-icon flow-value-icon">
        <FlowIcon name={icon} size={14} />
      </span>
      <span class="flow-node-title-wrap">
        <span class="flow-node-kind-row">
          <span class="flow-node-kind">{kindLabel}</span>
          {#if outputTypeLabel}
            <span class="flow-type-badge" title={`Type: ${outputTypeLabel}`}>
              {outputTypeLabel}
            </span>
          {/if}
          {#if errorCount > 0}
            <span class="flow-status-badge error">
              <Icon name="alert-circle" size={10} />
              <span>{errorCount === 1 ? '1 issue' : `${errorCount} issues`}</span>
            </span>
          {/if}
        </span>
        <span class="flow-node-title" title={summary || title}>{summary || title}</span>
      </span>
    </div>
  {:else if variant === 'gate'}
    <!-- Compact AND / OR / NOT Logic Gate card (`GATE_NODE_WIDTH × dynamic height`) -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-node-header flow-gate-header"
      class:draggable={canEdit && Boolean(onpointerdragstart)}
      style:height={`calc(${GATE_HEADER_HEIGHT}px - var(--flow-border-top, 1px))`}
      onpointerdown={(event) => {
        if ((event.target as HTMLElement).closest('button')) return
        if (canEdit && onpointerdragstart) onpointerdragstart(id, event)
      }}
    >
      <span class="flow-gate-badge">{kindLabel}</span>
      <span class="flow-gate-title" title={title}>{title}</span>
      {#if errorCount > 0}
        <span class="flow-status-badge error" title={errorCount === 1 ? '1 issue' : `${errorCount} issues`}>
          <Icon name="alert-circle" size={10} />
          <span>{errorCount}</span>
        </span>
      {/if}
    </div>

    <div
      class="flow-node-ports"
      style:padding-bottom={`${NODE_PAD_BOTTOM}px`}
    >
      {#each inPorts as inPort, idx (inPort.id)}
        <div class="flow-port-row" style:height={`${PORT_ROW_HEIGHT}px`}>
          <span class="flow-port-label flow-port-label-in" class:is-add={inPort.id === 'in:add'}>
            {inPort.id === 'in:add' ? '+ Add' : inPort.label}
          </span>
          {#if idx === Math.floor(inPorts.length / 2) && outPorts[0]}
            <span class="flow-port-label flow-port-label-out">
              {outPorts[0].label}
            </span>
          {/if}
        </div>
      {/each}
    </div>
  {:else}
    <!-- Standard Postman Flows multi-port card (`NODE_HEADER_HEIGHT` + `N × PORT_ROW_HEIGHT` + `NODE_PAD_BOTTOM`) -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="flow-node-header"
      class:draggable={canEdit && Boolean(onpointerdragstart)}
      style:height={`calc(${NODE_HEADER_HEIGHT}px - var(--flow-border-top, 1px))`}
      onpointerdown={(event) => {
        if ((event.target as HTMLElement).closest('button')) return
        if (canEdit && onpointerdragstart) onpointerdragstart(id, event)
      }}
    >
      <span class="flow-node-icon">
        <FlowIcon name={icon} size={15} />
      </span>
      <span class="flow-node-title-wrap">
        <span class="flow-node-kind-row">
          <span class="flow-node-kind">{kindLabel}</span>
          {#if outputTypeLabel}
            <span
              class="flow-type-badge"
              title={category === 'trigger'
                ? `Schedule: ${outputTypeLabel}`
                : `Output type: ${outputTypeLabel}`}
            >
              {outputTypeLabel}
            </span>
          {/if}
          {#if errorCount > 0}
            <span class="flow-status-badge error">
              <Icon name="alert-circle" size={10} />
              <span>{errorCount === 1 ? '1 issue' : `${errorCount} issues`}</span>
            </span>
          {:else if collisionText}
            <span class="flow-status-badge warning" title={collisionText}>
              <Icon name="alert-triangle" size={10} />
              <span>Conflict</span>
            </span>
          {:else if warningText}
            <span class="flow-status-badge warning" title={warningText}>
              <Icon name="alert-triangle" size={10} />
              <span>{warningText}</span>
            </span>
          {/if}
        </span>
        <span class="flow-node-title" title={summary || title}>
          {summary || title}
        </span>
      </span>
    </div>

    <div
      class="flow-node-ports"
      style:padding-bottom={`${NODE_PAD_BOTTOM}px`}
    >
      {#each Array.from({ length: rowCount }, (_, i) => i) as idx (idx)}
        {@const leftPort = inPorts[idx]}
        {@const rightPort = outPorts[idx]}
        <div class="flow-port-row" style:height={`${PORT_ROW_HEIGHT}px`}>
          {#if leftPort}
            {#if leftPort.editable && canEdit && onrenameport}
              <span class="flow-port-label flow-port-label-in" data-port-kind={leftPort.kind}>
                <input
                  type="text"
                  class="flow-port-name-input"
                  value={leftPort.label}
                  placeholder="field_name"
                  aria-label={`Field name for ${leftPort.label || 'field'}`}
                  onpointerdown={(event) => event.stopPropagation()}
                  onclick={(event) => event.stopPropagation()}
                  onkeydown={(event) => {
                    event.stopPropagation()
                    if (event.key === 'Enter' || event.key === 'Escape') {
                      event.currentTarget.blur()
                    }
                  }}
                  oninput={(event) =>
                    onrenameport(id, leftPort.id, event.currentTarget.value)}
                />
                {#if leftPort.kind === 'data' && leftPort.valueType && leftPort.valueType.type !== 'any'}
                  <span class="flow-port-type" title={typeLabel(leftPort.valueType)}>{compactPortTypeLabel(leftPort.valueType)}</span>
                {/if}
              </span>
            {:else}
              <span
                class="flow-port-label flow-port-label-in"
                class:is-add={leftPort.id === 'field:__add__'}
                data-port-kind={leftPort.kind}
              >
                <span>{leftPort.label}</span>
                {#if leftPort.kind === 'data' && leftPort.valueType && leftPort.valueType.type !== 'any'}
                  <span class="flow-port-type" title={typeLabel(leftPort.valueType)}>{compactPortTypeLabel(leftPort.valueType)}</span>
                {/if}
              </span>
            {/if}
          {:else}
            <span></span>
          {/if}
          {#if rightPort}
            <span class="flow-port-label flow-port-label-out" data-port-kind={rightPort.kind}>
              {#if rightPort.kind === 'data' && rightPort.valueType && rightPort.valueType.type !== 'any'}
                <span class="flow-port-type" title={typeLabel(rightPort.valueType)}>{compactPortTypeLabel(rightPort.valueType)}</span>
              {/if}
              <span>{rightPort.label}</span>
            </span>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</div>
