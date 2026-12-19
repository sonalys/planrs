<script lang="ts">
  import type { Snippet } from "svelte";
  import type { ColumnId, TableRowKey } from "@/lib/models/ids";
  import {
    type TableCellDirection,
    tableCellKey,
  } from "@/lib/table/tableCells";

  const ARROW_DIRECTIONS: Record<string, TableCellDirection> = {
    ArrowUp: "up",
    ArrowDown: "down",
    ArrowLeft: "left",
    ArrowRight: "right",
  };

  interface Props {
    rowRef: TableRowKey;
    columnId: ColumnId;
    noWrap?: boolean;
    remoteFocused?: boolean;
    remoteFocusColor?: string | null;
    remoteFocusLabel?: string | null;

    remoteSelectionColor?: string | null;

    onNavigate?: (direction: TableCellDirection, cell: HTMLElement) => void;
    children: Snippet;
  }

  let {
    rowRef,
    columnId,
    noWrap = false,
    remoteFocused = false,
    remoteFocusColor = null,
    remoteFocusLabel = null,
    remoteSelectionColor = null,
    onNavigate,
    children,
  }: Props = $props();

  const cellKey = $derived(tableCellKey(rowRef, columnId));
  let cell = $state<HTMLDivElement | null>(null);
  let pressFocusedCell = false;

  function handlePointerDown(event: PointerEvent): void {
    pressFocusedCell = false;
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, select, textarea")) return;
    const focused = cell?.contains(document.activeElement) ?? false;
    if (target?.closest("a")) {
      pressFocusedCell = !focused;
      return;
    }
    focusCell();
  }

  function handleClickCapture(event: MouseEvent): void {
    if (!pressFocusedCell) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (!target?.closest("a")) return;
    event.preventDefault();
    event.stopPropagation();
    focusCell();
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.target !== event.currentTarget) return;
    const direction = ARROW_DIRECTIONS[event.key];
    if (
      direction &&
      onNavigate &&
      cell &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      onNavigate(direction, cell);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    const reference = cell?.querySelector<HTMLElement>("a[href], button");
    if (!reference) return;
    event.preventDefault();
    reference.click();
  }

  function focusCell(): void {
    pressFocusedCell = false;
    cell?.focus();
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={cell}
  class="table-cell"
  class:no-wrap={noWrap}
  class:remote-cell-focus={remoteFocused}
  class:remote-selection-tint={remoteSelectionColor !== null}
  data-table-cell={cellKey}
  data-table-row-ref={rowRef}
  data-table-column-id={columnId}
  data-cell-focus-label={remoteFocusLabel ?? undefined}
  data-selection-key={cellKey}
  data-selection-private="true"
  style:--cell-focus-color={remoteFocusColor ?? undefined}
  style:--remote-selection-color={remoteSelectionColor ?? undefined}
  tabindex="-1"
  onpointerdown={handlePointerDown}
  onclickcapture={handleClickCapture}
  onkeydown={handleKeydown}
>
  {@render children()}
</div>
