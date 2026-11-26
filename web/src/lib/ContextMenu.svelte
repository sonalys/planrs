<script lang="ts">
  import type { Snippet } from 'svelte'

  interface Props {
    x: number
    y: number
    title: string
    onclose: () => void
    children: Snippet
  }

  let { x, y, title, onclose, children }: Props = $props()
</script>

<button
  type="button"
  class="context-menu-backdrop"
  aria-label="Close context menu"
  onclick={onclose}
></button>
<div
  class="context-menu"
  style={`left: ${x}px; top: ${y}px`}
  role="menu"
  aria-label={title}
  tabindex="-1"
  oncontextmenu={(event) => {
    event.preventDefault()
    event.stopPropagation()
  }}
>
  <div class="context-menu-title">{title}</div>
  {@render children()}
</div>
