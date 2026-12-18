<script lang="ts">
  import { untrack } from "svelte";
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
  import type { ColumnMenuAction } from "@/lib/table/tableEditors";

  interface Props {
    anchor: string;

    name: string;

    enter: boolean;
    canMoveLeft: boolean;
    canMoveRight: boolean;

    canWrap?: boolean;
    wrapText?: boolean;

    hasWidth: boolean;

    anyWidth: boolean;

    onclose: (restoreFocus: boolean) => void;

    onaction: (action: ColumnMenuAction) => void;
  }

  let {
    anchor,
    name,
    enter,
    canMoveLeft,
    canMoveRight,
    canWrap = false,
    wrapText = true,
    hasWidth,
    anyWidth,
    onclose,
    onaction,
  }: Props = $props();
  const headerSelector = untrack(() => anchor);
</script>

<FloatingMenu
  id="table-column-menu"
  class="table-column-menu"
  anchorSelector={headerSelector}
  placement="bottom-start"
  gap={4}
  margin={8}
  mode="menu"
  initialFocus={enter ? "first" : "container"}
  restoreFocus="escape"
  ariaLabel={`Column ${name}`}
  onclose={(reason) => onclose(reason === "escape")}
>
  <button type="button" role="menuitem" onclick={() => onaction("edit")}>
    Edit name and type…
  </button>
  {#if canWrap}
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={wrapText}
      onclick={() => onaction("toggle-wrap")}
    >
      <span>Wrap text</span>
      {#if wrapText}
        <span class="menu-check" aria-hidden="true">✓</span>
      {/if}
    </button>
  {/if}
  <hr aria-hidden="true" />
  <button type="button" role="menuitem" onclick={() => onaction("insert-left")}>
    Insert column left
  </button>
  <button
    type="button"
    role="menuitem"
    onclick={() => onaction("insert-right")}
  >
    Insert column right
  </button>
  <hr aria-hidden="true" />
  <button
    type="button"
    role="menuitem"
    disabled={!canMoveLeft}
    aria-keyshortcuts="Alt+ArrowLeft"
    onclick={() => onaction("move-left")}
  >
    Move left
    <span class="hint" aria-hidden="true">Alt ←</span>
  </button>
  <button
    type="button"
    role="menuitem"
    disabled={!canMoveRight}
    aria-keyshortcuts="Alt+ArrowRight"
    onclick={() => onaction("move-right")}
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
        onclick={() => onaction("reset-width")}
      >
        Reset width
      </button>
    {/if}
    {#if anyWidth}
      <button
        type="button"
        role="menuitem"
        onclick={() => onaction("reset-all-widths")}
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
    onclick={() => onaction("delete")}
  >
    Delete column
  </button>
</FloatingMenu>
