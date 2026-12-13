<script lang="ts">
  import FloatingMenu, {
    type FloatingCloseReason,
  } from '@/lib/components/common/FloatingMenu.svelte'
  import type { FloatingPlacement } from '@/lib/utils/floatingPanel'

  interface Props {
    initialFocus?: 'first' | 'container' | 'none'
    placement?: FloatingPlacement
    triggerStyle?: string
    controlled?: boolean
    width?: 'auto' | 'anchor' | 'panel'
    onclose?: (reason: FloatingCloseReason) => void
  }

  let {
    initialFocus = 'container',
    placement = 'bottom-start',
    triggerStyle = '',
    controlled = false,
    width = 'auto',
    onclose,
  }: Props = $props()

  let open = $state(false)
  let contextPoint = $state<{ x: number; y: number } | null>(null)
  let trigger = $state<HTMLButtonElement | null>(null)
</script>

<div>
  <button
    bind:this={trigger}
    type="button"
    style={triggerStyle}
    aria-haspopup="menu"
    aria-expanded={open}
    onclick={() => {
      contextPoint = null
      open = !open
    }}
    oncontextmenu={(event) => {
      event.preventDefault()
      contextPoint = { x: event.clientX, y: event.clientY }
      open = true
    }}
  >
    Open menu
  </button>
  <button type="button">Outside control</button>
  {#if controlled || open}
    <FloatingMenu
      open={controlled ? open : undefined}
      anchor={contextPoint ? null : trigger}
      point={contextPoint}
      {placement}
      {width}
      {initialFocus}
      ariaLabel="Demo actions"
      onclose={(reason) => {
        open = false
        contextPoint = null
        onclose?.(reason)
      }}
    >
      <button type="button" role="menuitem">First action</button>
      <button type="button" role="menuitem">Second action</button>
      <button type="button" role="menuitem" disabled>Disabled action</button>
      <button type="button" role="menuitem">Third action</button>
    </FloatingMenu>
  {/if}
</div>
