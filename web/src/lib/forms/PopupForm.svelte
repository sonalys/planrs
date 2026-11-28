<script lang="ts">
  import { onMount, type Snippet } from 'svelte'

  interface PositionCleanup {
    destroy(): void
  }

  interface Props {
    ariaLabel: string
    position: (node: HTMLElement) => PositionCleanup | undefined
    onclose: () => void
    keepFocus?: string[]
    unpublished?: boolean
    class?: string
    focusPanel?: boolean
    children: Snippet
  }

  let {
    ariaLabel,
    position,
    onclose,
    keepFocus = [],
    unpublished = false,
    class: className = '',
    focusPanel = false,
    children,
  }: Props = $props()

  let panel = $state<HTMLDivElement | null>(null)

  onMount(() => {
    if (!focusPanel) return
    requestAnimationFrame(() => panel?.focus())
  })

  function float(node: HTMLElement): PositionCleanup {
    const cleanup = position(node)
    return {
      destroy() {
        cleanup?.destroy()
      },
    }
  }

  function keepsFocus(next: Node): boolean {
    if (!(next instanceof HTMLElement)) return false
    return keepFocus.some(
      (selector) => next.matches(selector) || next.closest(selector) !== null,
    )
  }

  function handleFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null
    if (next && event.currentTarget instanceof Node) {
      if (event.currentTarget.contains(next)) return
      if (keepsFocus(next)) return
    }
    onclose()
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  bind:this={panel}
  class={`popup-form floating ${className}`}
  class:unpublished
  data-unpublished={unpublished}
  role="group"
  aria-label={ariaLabel}
  tabindex="-1"
  use:float
  onfocusout={handleFocusOut}
  onkeydown={(event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onclose()
    }
  }}
>
  {@render children()}
</div>
