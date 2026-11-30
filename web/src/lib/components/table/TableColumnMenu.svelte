<script lang="ts" module>
  export type ColumnMenuAction =
    | 'edit'
    | 'insert-left'
    | 'insert-right'
    | 'move-left'
    | 'move-right'
    | 'reset-width'
    | 'reset-all-widths'
    | 'delete'
</script>

<script lang="ts">
  import { onMount, untrack } from 'svelte'

  interface Props {
    /** Selector of the column header that opened the menu. */
    anchor: string
    /** Column name, for the menu's accessible name. */
    name: string
    /**
     * Opened from the keyboard: focus starts on the first action. Otherwise
     * it starts on the menu itself, so the arrows, Escape, and assistive
     * technology all start from inside it however it was opened.
     */
    enter: boolean
    canMoveLeft: boolean
    canMoveRight: boolean
    /** Whether this column has a remembered width to reset. */
    hasWidth: boolean
    /** Whether any column of the table has one. */
    anyWidth: boolean
    /** `restoreFocus` asks for focus to go back to the header. */
    onclose: (restoreFocus: boolean) => void
    /**
     * A chosen action. The owner closes the menu and then performs it, so
     * whatever the action opens or focuses comes after the menu is gone.
     */
    onaction: (action: ColumnMenuAction) => void
  }

  let {
    anchor,
    name,
    enter,
    canMoveLeft,
    canMoveRight,
    hasWidth,
    anyWidth,
    onclose,
    onaction,
  }: Props = $props()

  let menu = $state<HTMLDivElement | null>(null)
  // A menu belongs to one header for as long as it is open. Its handlers can
  // still run while it is being taken down, when the owner's state is gone.
  const headerSelector = untrack(() => anchor)

  function header(): HTMLElement | null {
    return document.querySelector<HTMLElement>(headerSelector)
  }

  function items(): HTMLElement[] {
    return [
      ...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
    ].filter((item) => !item.disabled)
  }

  const MARGIN = 8
  const GAP = 4

  /**
   * Keep the menu under its header, above it when there is no room below,
   * and inside the viewport. It is placed at once, so the first action can
   * take focus as soon as the menu is there.
   */
  function position(node: HTMLElement) {
    const place = () => {
      const anchorRect = header()?.getBoundingClientRect()
      if (!anchorRect) return
      const width = node.offsetWidth
      const height = node.offsetHeight
      const left = Math.max(
        MARGIN,
        Math.min(anchorRect.left, window.innerWidth - width - MARGIN),
      )
      let top = anchorRect.bottom + GAP
      if (top + height > window.innerHeight - MARGIN) {
        top = anchorRect.top - height - GAP
      }
      top = Math.max(MARGIN, Math.min(top, window.innerHeight - height - MARGIN))
      node.style.left = `${left}px`
      node.style.top = `${top}px`
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return {
      destroy() {
        window.removeEventListener('scroll', place, true)
        window.removeEventListener('resize', place)
      },
    }
  }

  onMount(() => {
    if (enter) items()[0]?.focus()
    else menu?.focus({ preventScroll: true })
    // A press anywhere else closes the menu. The header is left to its own
    // click, which closes the menu it opened.
    const onPress = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (menu?.contains(target) || header()?.contains(target)) return
      onclose(false)
    }
    document.addEventListener('pointerdown', onPress, true)
    return () => document.removeEventListener('pointerdown', onPress, true)
  })

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onclose(true)
      return
    }
    if (event.key === 'Tab') {
      // The menu is not next to its header in the page, so Tab continues
      // from the header, as if the menu had never held focus.
      header()?.focus()
      onclose(false)
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const all = items()
    if (all.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const current = all.indexOf(document.activeElement as HTMLElement)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? all.length - 1
          : current === -1
            ? event.key === 'ArrowUp'
              ? all.length - 1
              : 0
            : (current + (event.key === 'ArrowUp' ? -1 : 1) + all.length) %
              all.length
    all[next]?.focus({ preventScroll: true })
  }

  function handleFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget
    if (!(next instanceof Node)) return
    if (menu?.contains(next) || header()?.contains(next)) return
    onclose(false)
  }

  /** The item under the pointer is the focused one, so there is one highlight. */
  function handlePointerMove(event: PointerEvent): void {
    if (event.pointerType !== 'mouse') return
    const item = (event.target as Element | null)?.closest<HTMLButtonElement>(
      '[role="menuitem"]',
    )
    if (item && !item.disabled && document.activeElement !== item) {
      item.focus({ preventScroll: true })
    }
  }
</script>

<div
  bind:this={menu}
  id="table-column-menu"
  class="context-menu table-column-menu"
  role="menu"
  aria-label={`Column ${name}`}
  tabindex="-1"
  use:position
  onkeydown={handleKeydown}
  onfocusout={handleFocusOut}
  onpointermove={handlePointerMove}
>
  <button type="button" role="menuitem" onclick={() => onaction('edit')}>
    Edit name and type…
  </button>
  <hr />
  <button
    type="button"
    role="menuitem"
    onclick={() => onaction('insert-left')}
  >
    Insert column left
  </button>
  <button
    type="button"
    role="menuitem"
    onclick={() => onaction('insert-right')}
  >
    Insert column right
  </button>
  <hr />
  <button
    type="button"
    role="menuitem"
    disabled={!canMoveLeft}
    aria-keyshortcuts="Alt+ArrowLeft"
    onclick={() => onaction('move-left')}
  >
    Move left
    <span class="hint" aria-hidden="true">Alt ←</span>
  </button>
  <button
    type="button"
    role="menuitem"
    disabled={!canMoveRight}
    aria-keyshortcuts="Alt+ArrowRight"
    onclick={() => onaction('move-right')}
  >
    Move right
    <span class="hint" aria-hidden="true">Alt →</span>
  </button>
  {#if hasWidth || anyWidth}
    <hr />
    {#if hasWidth}
      <button
        type="button"
        role="menuitem"
        onclick={() => onaction('reset-width')}
      >
        Reset width
      </button>
    {/if}
    {#if anyWidth}
      <button
        type="button"
        role="menuitem"
        onclick={() => onaction('reset-all-widths')}
      >
        Reset all widths
      </button>
    {/if}
  {/if}
  <hr />
  <button
    type="button"
    role="menuitem"
    class="danger"
    onclick={() => onaction('delete')}
  >
    Delete column
  </button>
</div>
