<script lang="ts">
  import { onDestroy, onMount, type Snippet } from 'svelte'

  interface PositionCleanup {
    destroy(): void
  }

  interface Props {
    ariaLabel: string
    position: (node: HTMLElement) => PositionCleanup | undefined
    onclose: (reason?: 'escape' | 'blur') => void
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
  let lastFocused: HTMLElement | null = null
  let closeTimer: ReturnType<typeof setTimeout> | null = null

  onMount(() => {
    if (!focusPanel) return
    const frame = requestAnimationFrame(() => {
      if (!panel) return
      const active = document.activeElement
      if (active instanceof Node && panel.contains(active)) return
      panel.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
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

  function handleFocusIn(event: FocusEvent): void {
    const target = event.target
    if (target instanceof HTMLElement) lastFocused = target
  }

  function handleFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null
    if (next && event.currentTarget instanceof Node) {
      if (event.currentTarget.contains(next)) return
      if (keepsFocus(next)) return
      onclose('blur')
      return
    }
    // A control inside the panel can be replaced while the panel stays open,
    // for example when a search picker swaps its input for a trigger. Wait a
    // tick so that transition is not mistaken for the user leaving the panel.
    const current = event.currentTarget as Node
    if (closeTimer !== null) clearTimeout(closeTimer)
    closeTimer = setTimeout(() => {
      closeTimer = null
      const active = document.activeElement
      if (active instanceof Node && current.contains(active)) return
      if (lastFocused && !lastFocused.isConnected) {
        // The focused control was replaced inside the panel; forget it so a
        // later outside click still closes the panel.
        lastFocused = null
        return
      }
      onclose('blur')
    }, 0)
  }

  onDestroy(() => {
    if (closeTimer !== null) clearTimeout(closeTimer)
  })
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
  onfocusin={handleFocusIn}
  onfocusout={handleFocusOut}
  onkeydown={(event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onclose('escape')
    }
  }}
>
  {@render children()}
</div>
