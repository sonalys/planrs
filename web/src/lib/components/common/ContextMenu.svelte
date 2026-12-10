<script lang="ts">
  import type { Snippet } from 'svelte'

  interface Props {
    x: number
    y: number
    right?: number
    title?: string
    onclose: () => void
    children: Snippet
  }

  let { x, y, right, title = '', onclose, children }: Props = $props()
</script>

<button
  type="button"
  class="context-menu-backdrop"
  aria-label="Close context menu"
  onclick={onclose}
></button>
<div
  class="context-menu"
  style={right !== undefined ? `right: ${right}px; top: ${y}px` : `left: ${x}px; top: ${y}px`}
  role="menu"
  aria-label={title || 'Item actions'}
  tabindex="-1"
  oncontextmenu={(event) => {
    event.preventDefault()
    event.stopPropagation()
  }}
>
  {#if title}<div class="context-menu-title">{title}</div>{/if}
  {@render children()}
</div>
