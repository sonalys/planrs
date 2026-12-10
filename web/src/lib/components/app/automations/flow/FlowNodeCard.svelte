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
  import {
    formatTraceDuration,
    type TraceStepStatus,
  } from '@/lib/models/automations/automations'
  import { compactTypeLabel, flowTypeLabel, type NodePort } from '@/lib/models/automations/flowGraph'
  import {
    GATE_HEADER_HEIGHT,
    MAP_SUMMARY_HEIGHT,
    NODE_HEADER_HEIGHT,
    NODE_PAD_BOTTOM,
    NODE_PORT_Y,
    PORT_ROW_HEIGHT,
  } from '@/lib/models/automations/flowLayout'
  import FlowIcon, { type FlowIconName } from './FlowIcon.svelte'
  import FlowPort from './FlowPort.svelte'
  import FlowRefText from './FlowRefText.svelte'
  import type {
    FlowCardCategory,
    FlowPortVisualState,
    FlowRemoteSelector,
  } from './flowCardTypes'

  interface Props {
    id: string
    category: FlowCardCategory
    variant?: 'standard' | 'value' | 'gate'
    anchor?: 'start' | 'end' | 'input' | null
    isMapList?: boolean
    mapSummary?: string | null
    canOpenMap?: boolean
    openMapDisabledHint?: string | null
    heroTransitionName?: string | null
    icon: FlowIconName
    kindLabel: string
    title: string
    summary: string
    outputTypeLabel?: string | null
    outputTypeTitle?: string | null
    valueTypeName?: string | null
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
    deletable?: boolean
    touchDeleteOpen?: boolean
    errorCount?: number
    errorSummary?: string | null
    errorRelated?: boolean
    errorFocused?: boolean
    warningText?: string | null
    collisionText?: string | null
    remoteSelectors?: readonly FlowRemoteSelector[]
    remoteEditingInside?: readonly FlowRemoteSelector[]
    traceActive?: boolean
    traceVisited?: boolean
    traceStatus?: TraceStepStatus | null
    traceDurationUs?: number | null
    traceFocused?: boolean
    onselect: (id: string) => void
    /** Opens and focuses the node's Inspector controls via keyboard (`Enter` / `F2`; `FR-AUTO-270`). */
    onedit?: (id: string) => void
    onopenmap?: (id: string) => void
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
    anchor = null,
    isMapList = false,
    mapSummary = null,
    canOpenMap = true,
    openMapDisabledHint = null,
    heroTransitionName = null,
    icon,
    kindLabel,
    title,
    summary,
    outputTypeLabel = null,
    outputTypeTitle = null,
    valueTypeName = null,
    x,
    y,
    width,
    height,
    portY = NODE_PORT_Y,
    ports,
    portStates = {},
    errorPorts = {},
    selected,
    focused,
    canEdit,
    deletable = true,
    touchDeleteOpen = false,
    errorCount = 0,
    errorSummary = null,
    errorRelated = false,
    errorFocused = false,
    warningText = null,
    collisionText = null,
    remoteSelectors = [],
    remoteEditingInside = [],
    traceActive = false,
    traceVisited = false,
    traceStatus = null,
    traceDurationUs = null,
    traceFocused = false,
    onselect,
    onedit,
    onopenmap,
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
    if (remoteEditingInside.length > 0) {
      parts.push(
        `Editing inside: ${remoteEditingInside.map((s) => s.name).join(', ')}`,
      )
    }
    if (isMapList && !canOpenMap && openMapDisabledHint) {
      parts.push(openMapDisabledHint)
    }
    if (traceActive) {
      if (traceStatus === 'error') parts.push('Trace failed')
      else if (traceStatus === 'skipped') parts.push('Trace skipped')
      else if (traceVisited) parts.push('Visited in trace')
      if (traceDurationUs !== null) {
        parts.push(`Duration ${formatTraceDuration(traceDurationUs)}`)
      }
    }
    return parts.join('. ')
  })

  function activateOpenMap(): void {
    if (!isMapList || !canOpenMap) return
    onopenmap?.(id)
  }

  function portStateKey(port: NodePort): string {
    return `${port.side}:${port.id}`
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
      if (isMapList && canOpenMap) {
        activateOpenMap()
      } else if (onedit) {
        onedit(id)
      } else {
        onselect(id)
      }
      return
    }
    if (event.key === 'F2') {
      event.preventDefault()
      if (onedit) onedit(id)
      else onselect(id)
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
  class:flow-node-anchor={Boolean(anchor)}
  class:flow-node-map-card={isMapList}
  class:selected
  class:touch-delete-open={touchDeleteOpen}
  class:has-error={errorCount > 0 || errorRelated}
  class:error-focused={errorFocused}
  class:collision={Boolean(collisionText)}
  class:remote-selected={remoteSelectors.length > 0}
  class:trace-visited={traceActive && traceVisited}
  class:trace-dimmed={traceActive && !traceVisited}
  class:trace-ok={traceActive && traceStatus === 'ok'}
  class:trace-error={traceActive && traceStatus === 'error'}
  class:trace-skipped={traceActive && traceStatus === 'skipped'}
  class:trace-focused={traceActive && traceFocused}
  data-node-id={id}
  data-category={category}
  data-anchor={anchor ?? undefined}
  data-value-type={valueTypeName ?? undefined}
  data-trace-status={traceActive
    ? (traceStatus ?? (traceVisited ? 'visited' : 'unvisited'))
    : undefined}
  role="gridcell"
  tabindex={focused ? 0 : -1}
  aria-selected={selected ? 'true' : 'false'}
  aria-label={accessibleName}
  style:left={`${x}px`}
  style:top={`${y}px`}
  style:width={`${width}px`}
  style:height={`${height}px`}
  style:--flow-port-y={`${portY}px`}
  style:view-transition-name={heroTransitionName ?? undefined}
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
  ondblclick={(event) => {
    if (!isMapList) return
    if ((event.target as HTMLElement | null)?.closest('.flow-port, button, input')) return
    event.stopPropagation()
    activateOpenMap()
  }}
  onfocus={() => onfocus?.(id)}
  onmouseenter={() => onhover?.(id)}
  onmouseleave={() => onhover?.(null)}
  onkeydown={handleKeyDown}
  onkeyup={handleKeyUp}
>
  {#if traceActive && (traceDurationUs !== null || traceStatus !== null)}
    <span
      class="flow-trace-badge"
      data-status={traceStatus ?? 'ok'}
      aria-hidden="true"
    >
      {#if traceStatus === 'error'}
        <Icon name="alert-circle" size={10} />
      {:else if traceStatus === 'skipped'}
        <Icon name="clock" size={10} />
      {:else}
        <Icon name="check" size={10} />
      {/if}
      <span>
        {traceDurationUs !== null
          ? formatTraceDuration(traceDurationUs)
          : traceStatus === 'error'
            ? 'Error'
            : traceStatus === 'skipped'
              ? 'Skipped'
              : 'Ran'}
      </span>
    </span>
  {/if}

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
      <div class="flow-node-floating-trail">
        <button
          type="button"
          class="flow-node-floating-delete"
          aria-label={`Remove ${title}`}
          title={`Remove ${title}`}
          tabindex={focused || selected ? 0 : -1}
          onpointerdown={(event) => event.stopPropagation()}
          onclick={(event) => {
            event.stopPropagation()
            ondelete(id)
          }}
        >
          <Icon name="trash" size={13} />
        </button>
      </div>
    </div>
  {/if}

  <!-- Explicit magnetic input & output port dots positioned at exact port.offsetY -->
  {#each ports as port (`${port.side}:${port.id}`)}
    {@const portKey = portStateKey(port)}
    {@const portState = portStates[portKey]}
    <FlowPort
      nodeId={id}
      nodeTitle={title}
      {port}
      state={portState}
      hasError={Boolean(errorPorts[portKey])}
      errorText={errorPorts[portKey] ?? null}
      {canEdit}
      tabbable={focused ||
        selected ||
        portState === 'compatible' ||
        portState === 'active'}
      onpointerdown={onportpointerdown}
      onclick={onportclick}
    />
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
            <span class="flow-type-badge" title={`Type: ${outputTypeTitle || outputTypeLabel}`}>
              {outputTypeLabel}
            </span>
          {/if}
          {#if errorCount > 0}
            <span
              class="flow-status-badge error"
              title={errorSummary || (errorCount === 1 ? '1 issue' : `${errorCount} issues`)}
            >
              <Icon name="alert-circle" size={10} />
              <span>{errorCount === 1 ? '1 issue' : `${errorCount} issues`}</span>
            </span>
          {/if}
        </span>
        <span class="flow-node-title" title={summary || title}>
          <FlowRefText text={summary || title} />
        </span>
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
        <span
          class="flow-status-badge error"
          title={errorSummary || (errorCount === 1 ? '1 issue' : `${errorCount} issues`)}
        >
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
                ? `Schedule: ${outputTypeTitle || outputTypeLabel}`
                : `Output type: ${outputTypeTitle || outputTypeLabel}`}
            >
              {outputTypeLabel}
            </span>
          {/if}
          {#if errorCount > 0}
            <span
              class="flow-status-badge error"
              title={errorSummary || (errorCount === 1 ? '1 issue' : `${errorCount} issues`)}
            >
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
          <FlowRefText text={summary || title} />
        </span>
      </span>
      {#if isMapList}
        <span class="flow-map-open-wrap">
          <button
            type="button"
            class="flow-map-open-btn"
            aria-label={`Open ${title} canvas`}
            tabindex={focused || selected ? 0 : -1}
            aria-disabled={!canOpenMap ? 'true' : undefined}
            aria-describedby={!canOpenMap && openMapDisabledHint
              ? `${id}-map-hint`
              : undefined}
            title={!canOpenMap && openMapDisabledHint
              ? undefined
              : `Open ${title} canvas`}
            onpointerdown={(event) => event.stopPropagation()}
            onclick={(event) => {
              event.stopPropagation()
              activateOpenMap()
            }}
          >
            <Icon name="expand" size={13} />
          </button>
          {#if !canOpenMap && openMapDisabledHint}
            <span
              role="tooltip"
              id={`${id}-map-hint`}
              class="flow-map-open-tooltip"
            >
              {openMapDisabledHint}
            </span>
          {/if}
        </span>
      {/if}
    </div>

    <div
      class="flow-node-ports"
      class:flow-node-ports-fixed={isMapList}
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
                  autocomplete="off"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck={false}
                  placeholder={leftPort.id.startsWith('input:') || leftPort.id.startsWith('pass:')
                    ? 'input_name'
                    : 'field_name'}
                  aria-label={leftPort.id.startsWith('input:') || leftPort.id.startsWith('pass:')
                    ? `Input name for ${leftPort.label || 'input'}`
                    : `Field name for ${leftPort.label || 'field'}`}
                  onpointerdown={(event) => event.stopPropagation()}
                  onclick={(event) => event.stopPropagation()}
                  onkeydown={(event) => {
                    event.stopPropagation()
                    if (event.isComposing || event.keyCode === 229) return
                    if (event.key === 'Enter' || event.key === 'Escape') {
                      event.currentTarget.blur()
                    }
                  }}
                  oninput={(event) =>
                    onrenameport(id, leftPort.id, event.currentTarget.value)}
                />
                {#if !rightPort && leftPort.kind === 'data' && leftPort.valueType && leftPort.valueType.type !== 'any'}
                  <span class="flow-port-type" title={flowTypeLabel(leftPort.valueType)}>{compactTypeLabel(leftPort.valueType)}</span>
                {/if}
              </span>
            {:else}
              <span
                class="flow-port-label flow-port-label-in"
                class:is-add={leftPort.id === 'field:__add__' ||
                  leftPort.id === 'input:__add__' ||
                  leftPort.id === 'pass:__add__'}
                data-port-kind={leftPort.kind}
              >
                <span>{leftPort.label}</span>
                {#if leftPort.kind === 'data' && leftPort.valueType && leftPort.valueType.type !== 'any'}
                  <span class="flow-port-type" title={flowTypeLabel(leftPort.valueType)}>{compactTypeLabel(leftPort.valueType)}</span>
                {/if}
              </span>
            {/if}
          {:else}
            <span></span>
          {/if}
          {#if rightPort}
            <span
              class="flow-port-label flow-port-label-out"
              class:solo={!leftPort}
              data-port-kind={rightPort.kind}
            >
              {#if rightPort.kind === 'data' && rightPort.valueType && rightPort.valueType.type !== 'any'}
                <span class="flow-port-type" title={flowTypeLabel(rightPort.valueType)}>{compactTypeLabel(rightPort.valueType)}</span>
              {/if}
              <span>{rightPort.label}</span>
            </span>
          {/if}
        </div>
      {/each}
    </div>

    {#if isMapList}
      <div
        class="flow-map-card-footer"
        style:min-height={`${MAP_SUMMARY_HEIGHT - 1}px`}
      >
        <span
          class="flow-map-card-summary"
          title={mapSummary ?? undefined}
        >
          {mapSummary || 'Each item'}
        </span>

        {#if remoteEditingInside.length > 0}
          <span
            class="flow-map-inside-avatars"
            title={`Editing inside: ${remoteEditingInside.map((s) => s.name).join(', ')}`}
            aria-label={`Editing inside: ${remoteEditingInside.map((s) => s.name).join(', ')}`}
          >
            {#each remoteEditingInside.slice(0, 3) as editor (editor.clientId)}
              <span
                class="flow-map-inside-avatar"
                data-map-inside-editor={editor.name}
                style:border-color={editor.color}
              >
                <MemberAvatar name={editor.name} avatarUrl={editor.avatar} />
              </span>
            {/each}
          </span>
        {/if}
      </div>
    {/if}
  {/if}
</div>
