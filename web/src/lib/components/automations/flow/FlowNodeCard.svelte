<!--
  @component
  Unified node card chrome for the Visual Automation Flow Canvas (DR-0076):
  color + icon + shape-coded category indicator, live summary preview, typed
  input/output port rings, live WASM validation badges, drag-to-reposition header,
  and keyboard roving-tabindex focusability.
-->
<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import { NODE_PORT_Y } from '@/lib/models/flowLayout'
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
    | 'condition'
    | 'transform'
    | 'loop'
    | 'action'
    | 'plugin'

  interface Props {
    id: string
    category: FlowCardCategory
    icon: FlowIconName
    kindLabel: string
    title: string
    summary: string
    outputTypeLabel?: string | null
    x: number
    y: number
    width: number
    height: number
    portY?: number
    selected: boolean
    focused: boolean
    canEdit: boolean
    deletable?: boolean
    hasInPort?: boolean
    hasOutPort?: boolean
    dataPortOut?: boolean
    errorCount?: number
    warningText?: string | null
    collisionText?: string | null
    remoteSelectors?: readonly FlowRemoteSelector[]
    onselect: (id: string) => void
    onfocus?: (id: string) => void
    ondelete?: (id: string) => void
    onpointerdragstart?: (id: string, event: PointerEvent) => void
    onhover?: (id: string | null) => void
    onkeydown?: (id: string, event: KeyboardEvent) => void
  }

  let {
    id,
    category,
    icon,
    kindLabel,
    title,
    summary,
    outputTypeLabel = null,
    x,
    y,
    width,
    height,
    portY = NODE_PORT_Y,
    selected,
    focused,
    canEdit,
    deletable = true,
    hasInPort = true,
    hasOutPort = true,
    dataPortOut = false,
    errorCount = 0,
    warningText = null,
    collisionText = null,
    remoteSelectors = [],
    onselect,
    onfocus,
    ondelete,
    onpointerdragstart,
    onhover,
    onkeydown,
  }: Props = $props()

  const accessibleName = $derived.by(() => {
    const parts = [`${kindLabel}: ${title}`]
    if (summary) parts.push(summary)
    if (errorCount > 0) parts.push(errorCount === 1 ? '1 error' : `${errorCount} errors`)
    if (collisionText) parts.push(collisionText)
    else if (warningText) parts.push(warningText)
    if (remoteSelectors.length > 0) {
      parts.push(`Selected by ${remoteSelectors.map((s) => s.name).join(', ')}`)
    }
    return parts.join('. ')
  })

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
  class="flow-node"
  class:selected
  class:has-error={errorCount > 0}
  class:collision={Boolean(collisionText)}
  class:remote-selected={remoteSelectors.length > 0}
  data-node-id={id}
  data-category={category}
  role="gridcell"
  tabindex={focused ? 0 : -1}
  aria-selected={selected ? 'true' : 'false'}
  aria-label={accessibleName}
  style:left={`${x}px`}
  style:top={`${y}px`}
  style:width={`${width}px`}
  style:min-height={`${height}px`}
  style:--flow-port-y={`${portY}px`}
  onclick={(event) => {
    event.stopPropagation()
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

  {#if hasInPort}
    <span class="flow-port flow-port-in" aria-hidden="true"></span>
  {/if}

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="flow-node-header"
    class:draggable={canEdit && Boolean(onpointerdragstart)}
    onpointerdown={(event) => {
      if ((event.target as HTMLElement).closest('button')) return
      if (canEdit && onpointerdragstart) {
        onpointerdragstart(id, event)
      }
    }}
  >
    <span class="flow-node-icon">
      <FlowIcon name={icon} size={15} />
    </span>
    <span class="flow-node-title-wrap">
      <span class="flow-node-kind">{kindLabel}</span>
      <span class="flow-node-title">{title}</span>
    </span>
    {#if canEdit && deletable && ondelete}
      <span class="flow-node-actions">
        <button
          type="button"
          class="flow-node-action-btn danger"
          aria-label={`Remove ${title}`}
          title={`Remove ${title}`}
          onclick={(event) => {
            event.stopPropagation()
            ondelete(id)
          }}
        >
          <Icon name="trash" size={13} />
        </button>
      </span>
    {/if}
  </div>

  <div class="flow-node-body">
    <p class="flow-node-summary">{summary || 'Click to configure'}</p>
    <div class="flow-node-meta">
      {#if outputTypeLabel}
        <span class="flow-type-badge" title={`Output type: ${outputTypeLabel}`}>
          {outputTypeLabel}
        </span>
      {/if}
      {#if errorCount > 0}
        <span class="flow-status-badge error">
          <Icon name="alert-circle" size={11} />
          <span>{errorCount === 1 ? '1 issue' : `${errorCount} issues`}</span>
        </span>
      {:else if collisionText}
        <span class="flow-status-badge warning" title={collisionText}>
          <Icon name="alert-triangle" size={11} />
          <span>Target conflict</span>
        </span>
      {:else if warningText}
        <span class="flow-status-badge warning" title={warningText}>
          <Icon name="alert-triangle" size={11} />
          <span>{warningText}</span>
        </span>
      {/if}
    </div>
  </div>

  {#if hasOutPort}
    <span
      class="flow-port flow-port-out"
      class:flow-port-data={dataPortOut}
      aria-hidden="true"
    ></span>
  {/if}
</div>
