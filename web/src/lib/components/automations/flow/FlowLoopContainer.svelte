<!--
  @component
  For-Each loop container frame on the Visual Automation Flow Canvas (DR-0076).
  Renders a teal dashed sub-lane frame around inner action nodes; nested For-Each
  is prevented by construction in the inner "+ Add action" palette.
-->
<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import { LOOP_PORT_Y } from '@/lib/models/flowLayout'
  import FlowIcon from './FlowIcon.svelte'
  import type { FlowRemoteSelector } from './FlowNodeCard.svelte'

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
    selected: boolean
    focused: boolean
    canEdit: boolean
    errorCount?: number
    innerCount: number
    remoteSelectors?: readonly FlowRemoteSelector[]
    onselect: (id: string) => void
    onfocus?: (id: string) => void
    ondelete?: (id: string) => void
    onaddinner?: (id: string, anchor: HTMLElement) => void
    onpointerdragstart?: (id: string, event: PointerEvent) => void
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
    selected,
    focused,
    canEdit,
    errorCount = 0,
    innerCount,
    remoteSelectors = [],
    onselect,
    onfocus,
    ondelete,
    onaddinner,
    onpointerdragstart,
    onhover,
    onkeydown,
  }: Props = $props()

  const accessibleName = $derived(
    `For each loop: ${title}. ${summary}${readOnlyItems ? '. Loop items are read-only' : ''}${errorCount > 0 ? `. ${errorCount} issues` : ''}${remoteSelectors.length > 0 ? `. Selected by ${remoteSelectors.map((s) => s.name).join(', ')}` : ''}`,
  )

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
  class:has-error={errorCount > 0}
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

  <span class="flow-port flow-port-in" style:--node-accent="var(--flow-cat-loop)" aria-hidden="true"></span>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="flow-loop-header"
    class:draggable={canEdit && Boolean(onpointerdragstart)}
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
      <span class="flow-node-title">{summary || title}</span>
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
      {#if canEdit && ondelete}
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
      {/if}
    </div>
  </div>

  {#if innerCount === 0}
    <div class="flow-loop-body-hint">
      No inner actions yet — add a Set Value or Add to List step.
    </div>
  {/if}

  <span class="flow-port flow-port-out" style:--node-accent="var(--flow-cat-loop)" aria-hidden="true"></span>
</div>
