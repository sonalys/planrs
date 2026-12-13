<script lang="ts">
  import FloatingMenu, {
    type FloatingCloseReason,
  } from '@/lib/components/common/FloatingMenu.svelte'
  import type { FloatingPlacement } from '@/lib/utils/floatingPanel'

  interface Props {
    initialFocus?: 'first' | 'container' | 'none'
    placement?: FloatingPlacement
    triggerStyle?: string
    onclose?: (reason: FloatingCloseReason) => void
  }

  let {
    initialFocus = 'container',
    placement = 'bottom-start',
    triggerStyle = '',
    onclose,
  }: Props = $props()

  let open = $state(false)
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
      open = !open
    }}
  >
    Open menu
  </button>
  <button type="button">Outside control</button>
  {#if open}
    <FloatingMenu
      anchor={trigger}
      {placement}
      {initialFocus}
      ariaLabel="Demo actions"
      onclose={(reason) => {
        open = false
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
