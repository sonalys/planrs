<script lang="ts">
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import type { RowMenuAction } from "@/lib/table/tableEditors";

  interface Props {
    anchor: HTMLElement | null;
    point: { x: number; y: number } | null;
    label: string;
    enter: boolean;
    canMoveUp: boolean;
    canMoveDown: boolean;
    onclose: (restoreFocus: boolean) => void;
    onaction: (action: RowMenuAction) => void;
  }

  let {
    anchor,
    point,
    label,
    enter,
    canMoveUp,
    canMoveDown,
    onclose,
    onaction,
  }: Props = $props();
</script>

<FloatingMenu
  id="table-row-menu"
  class="table-row-menu"
  {anchor}
  point={anchor ? null : point}
  placement={anchor ? "right-start" : "bottom-start"}
  gap={4}
  margin={8}
  mode="menu"
  initialFocus={enter ? "first" : "container"}
  restoreFocus="escape"
  blockContextMenu
  ariaLabel={`Row ${label}`}
  onclose={(reason) => onclose(reason === "escape")}
>
  <button
    type="button"
    role="menuitem"
    onclick={() => onaction("insert-above")}
  >
    Insert row above
  </button>
  <button
    type="button"
    role="menuitem"
    onclick={() => onaction("insert-below")}
  >
    Insert row below
  </button>
  <hr aria-hidden="true" />
  <button
    type="button"
    role="menuitem"
    disabled={!canMoveUp}
    aria-keyshortcuts="Alt+ArrowUp"
    onclick={() => onaction("move-up")}
  >
    Move up
    <span class="hint" aria-hidden="true">Alt ↑</span>
  </button>
  <button
    type="button"
    role="menuitem"
    disabled={!canMoveDown}
    aria-keyshortcuts="Alt+ArrowDown"
    onclick={() => onaction("move-down")}
  >
    Move down
    <span class="hint" aria-hidden="true">Alt ↓</span>
  </button>
  <hr aria-hidden="true" />
  <button
    type="button"
    role="menuitem"
    class="danger"
    onclick={() => onaction("delete")}
  >
    Delete row
  </button>
</FloatingMenu>
