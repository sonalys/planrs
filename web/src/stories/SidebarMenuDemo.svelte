<script lang="ts">
  import ContextMenu from '../lib/components/common/ContextMenu.svelte'
  import SidebarMenuButton from '../lib/components/navigation/SidebarMenuButton.svelte'

  export interface SidebarMenuItem {
    label: string
    danger?: boolean
  }

  interface Props {
    items?: SidebarMenuItem[]
    title?: string
    forceTouch?: boolean
    onselect?: (label: string) => void
    onopen?: (event: MouseEvent) => void
    onrowclick?: () => void
  }

  let {
    items = [
      { label: 'Change icon' },
      { label: 'Rename page' },
      { label: 'Move to trash', danger: true },
    ],
    title = 'Roadmap',
    forceTouch = true,
    onselect = () => {},
    onopen,
    onrowclick = () => {},
  }: Props = $props()

  let menu = $state<{ x: number; y: number } | null>(null)

  function openMenu(event: MouseEvent): void {
    onopen?.(event)
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    menu = {
      x: Math.max(8, Math.min(rect.left, window.innerWidth - 228)),
      y: Math.min(rect.bottom + 4, window.innerHeight - 180),
    }
  }

  function choose(item: SidebarMenuItem): void {
    menu = null
    onselect(item.label)
  }
</script>

<div class="sidebar-menu-demo" class:force-touch={forceTouch}>
  <div class="page-row" data-testid="sidebar-row">
    <button
      type="button"
      class="page-list-item"
      onclick={onrowclick}
    >
      <span class="page-list-title">📄 {title}</span>
    </button>
    <SidebarMenuButton
      label={`Page menu for ${title}`}
      title="Page menu"
      onopen={openMenu}
    />
  </div>
</div>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} onclose={() => (menu = null)}>
    {#each items as item (item.label)}
      <button
        type="button"
        role="menuitem"
        class:danger={item.danger}
        onclick={() => choose(item)}
      >
        {item.label}
      </button>
    {/each}
  </ContextMenu>
{/if}

<style>
  .sidebar-menu-demo {
    width: 260px;
    padding: 8px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg);
  }

  /* The real sidebar shows this button at touch/mobile widths. Pin it on so
     the story demonstrates the touch affordance at any viewport size. */
  .sidebar-menu-demo.force-touch :global(.page-list-menu) {
    display: grid;
  }
</style>
