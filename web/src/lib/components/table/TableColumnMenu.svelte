<script lang="ts">
  import { untrack } from 'svelte'
  import FloatingMenu from '@/lib/components/common/FloatingMenu.svelte'
  import type { ColumnMenuAction } from '@/lib/table/tableEditors'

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

  // A menu belongs to one header for as long as it is open. Its handlers can
  // still run while it is being taken down, when the owner's state is gone.
  const headerSelector = untrack(() => anchor)
</script>

<FloatingMenu
  id="table-column-menu"
  class="table-column-menu"
  anchorSelector={headerSelector}
  placement="bottom-start"
  gap={4}
  margin={8}
  mode="menu"
  initialFocus={enter ? 'first' : 'container'}
  restoreFocus="escape"
  ariaLabel={`Column ${name}`}
  onclose={(reason) => onclose(reason === 'escape')}
>
  <button type="button" role="menuitem" onclick={() => onaction('edit')}>
    Edit name and type…
  </button>
  <hr aria-hidden="true" />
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
  <hr aria-hidden="true" />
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
    <hr aria-hidden="true" />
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
  <hr aria-hidden="true" />
  <button
    type="button"
    role="menuitem"
    class="danger"
    onclick={() => onaction('delete')}
  >
    Delete column
  </button>
</FloatingMenu>
