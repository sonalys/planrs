<script lang="ts">
  import { tick } from 'svelte'
  import Icon from './Icon.svelte'

  interface Props {
    focusKey?: string
    viewLinkKey?: string
    showViewLink?: boolean
    canWrite?: boolean
    onViewLink?: () => void
    onCopyLink?: () => void
    onRemove?: () => void
  }

  let {
    focusKey = '',
    viewLinkKey = '',
    showViewLink = false,
    canWrite = false,
    onViewLink,
    onCopyLink,
    onRemove,
  }: Props = $props()

  let open = $state(false)
  let root = $state<HTMLDivElement | null>(null)
  let trigger = $state<HTMLButtonElement | null>(null)
  let menu = $state<HTMLDivElement | null>(null)

  function close(restoreFocus = false): void {
    open = false
    if (restoreFocus) trigger?.focus()
  }

  async function toggle(): Promise<void> {
    if (open) {
      close(true)
      return
    }
    open = true
    await tick()
    menu?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }

  function run(action: (() => void) | undefined): void {
    close()
    action?.()
  }

  function handleWindowPointerDown(event: PointerEvent): void {
    if (!open) return
    const target = event.target
    if (target instanceof Node && root?.contains(target)) return
    close()
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (!open || event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    close(true)
  }
</script>

<svelte:window
  onpointerdown={handleWindowPointerDown}
  onkeydown={handleWindowKeydown}
/>

<div class="page-block-actions" class:open bind:this={root}>
  <button
    bind:this={trigger}
    type="button"
    class="page-block-actions-trigger"
    data-view-link={viewLinkKey || undefined}
    title="Section actions"
    aria-label="Section actions"
    aria-haspopup="menu"
    aria-expanded={open}
    onclick={() => void toggle()}
  >
    <svg
      viewBox="0 0 12 20"
      width="12"
      height="20"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="6" cy="3.5" r="1.2" />
      <circle cx="6" cy="10" r="1.2" />
      <circle cx="6" cy="16.5" r="1.2" />
    </svg>
  </button>
  {#if open}
    <div
      bind:this={menu}
      class="page-block-actions-menu"
      role="menu"
      aria-label="Section actions"
    >
      {#if showViewLink && canWrite}
        <button
          type="button"
          role="menuitem"
          title="Change linked source"
          aria-label="Change linked source"
          onclick={() => run(onViewLink)}
        >
          <Icon name="clip" />
        </button>
      {/if}
      {#if focusKey}
        <button
          type="button"
          role="menuitem"
          title="Copy link to this section"
          aria-label="Copy link to this section"
          onclick={() => run(onCopyLink)}
        >
          <Icon name="copy" />
        </button>
      {/if}
      {#if canWrite}
        <button
          type="button"
          role="menuitem"
          class="page-block-remove"
          title="Delete section"
          aria-label="Delete section"
          onclick={() => run(onRemove)}
        >
          <Icon name="trash" />
        </button>
      {/if}
    </div>
  {/if}
</div>
