<script lang="ts">
  import { FlexRender } from "@tanstack/svelte-table";
  import type { Table_Core } from "@tanstack/table-core";
  import type { ColumnId, TableRowKey } from "@/lib/models/ids";
  import type { TableRowConfig } from "@/lib/models/types";
  import { isNoopReorder } from "@/lib/drag/reorder";
  import { untrack } from "svelte";
  import ColumnResizer from "./ColumnResizer.svelte";
  import { ColumnResize } from "@/lib/table/columnResize.svelte";
  import { columnLayout } from "@/lib/table/columnWidths";
  type WorkspaceTable = Table_Core<Record<never, never>, TableRowConfig>;

  interface Props {
    table: WorkspaceTable;
    pageCanWrite: boolean;
    dragEnabled: boolean;
    columnDrag: ColumnId | null;
    columnDrop: { columnId: string; after: boolean } | null;
    rowDrag: TableRowKey | null;
    rowDrop: { rowRef: TableRowKey; after: boolean } | null;
    onColumnDragStart: (event: DragEvent, columnId: string) => void;
    onColumnDragEnd: () => void;
    onColumnDragOver: (event: DragEvent, columnId: string) => void;
    onColumnDrop: (event: DragEvent, columnId: string) => void;
    onRowDragStart: (event: DragEvent, rowRef: TableRowKey) => void;
    onRowDragEnd: () => void;
    onRowDragOver: (event: DragEvent, rowRef: TableRowKey) => void;
    onRowDrop: (event: DragEvent, rowRef: TableRowKey) => void;
    onAddRow?: () => void;

    tableId?: string;

    columnNames?: Record<string, string>;
  }

  let {
    table,
    pageCanWrite,
    dragEnabled,
    columnDrag,
    columnDrop,
    rowDrag,
    rowDrop,
    onColumnDragStart,
    onColumnDragEnd,
    onColumnDragOver,
    onColumnDrop,
    onRowDragStart,
    onRowDragEnd,
    onRowDragOver,
    onRowDrop,
    onAddRow,
    tableId,
    columnNames = {},
  }: Props = $props();
  const resize = new ColumnResize(untrack(() => tableId));
  let columnIds = $derived(
    table
      .getAllLeafColumns()
      .map((column) => column.id)
      .filter((id) => id !== "__tools"),
  );
  let layout = $derived(
    columnLayout(
      resize.widths,
      columnIds,
      table.getAllLeafColumns().some((column) => column.id === "__tools"),
    ),
  );

  let shellEl = $state<HTMLDivElement | null>(null);
  let wrapEl = $state<HTMLDivElement | null>(null);
  let tableEl = $state<HTMLTableElement | null>(null);
  let scrollable = $state(false);
  let canScrollLeft = $state(false);
  let canScrollRight = $state(false);

  function updateScrollIndicators(): void {
    const shell = shellEl;
    const wrap = wrapEl;
    const tableNode = tableEl;
    if (!shell || !wrap || !tableNode) {
      scrollable = false;
      canScrollLeft = false;
      canScrollRight = false;
      return;
    }
    const available = shell.clientWidth;
    const overflows = available > 0 && tableNode.offsetWidth > available + 1;
    scrollable = overflows;
    if (!overflows) {
      canScrollLeft = false;
      canScrollRight = false;
      return;
    }
    canScrollLeft = wrap.scrollLeft > 1;
    canScrollRight = wrap.scrollLeft + wrap.clientWidth < wrap.scrollWidth - 1;
  }

  let scrollIndicatorFrame: number | null = null;

  function scheduleScrollIndicators(): void {
    if (typeof requestAnimationFrame === "undefined") {
      updateScrollIndicators();
      return;
    }
    if (scrollIndicatorFrame !== null) return;
    scrollIndicatorFrame = requestAnimationFrame(() => {
      scrollIndicatorFrame = null;
      updateScrollIndicators();
    });
  }

  $effect(() => {
    const shell = shellEl;
    const wrap = wrapEl;
    const tableNode = tableEl;
    if (!shell || !wrap || !tableNode) return;
    scheduleScrollIndicators();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        if (scrollIndicatorFrame !== null) {
          cancelAnimationFrame(scrollIndicatorFrame);
          scrollIndicatorFrame = null;
        }
      };
    }
    const observer = new ResizeObserver(scheduleScrollIndicators);
    observer.observe(shell);
    observer.observe(wrap);
    observer.observe(tableNode);
    return () => {
      observer.disconnect();
      if (scrollIndicatorFrame !== null) {
        cancelAnimationFrame(scrollIndicatorFrame);
        scrollIndicatorFrame = null;
      }
    };
  });

  $effect(() => {
    void layout;
    void columnIds.length;
    if (!shellEl || !wrapEl || !tableEl) return;
    scheduleScrollIndicators();
  });

  function columnDropSide(columnId: string): "before" | "after" | null {
    if (!columnDrop || columnDrop.columnId !== columnId || !columnDrag) {
      return null;
    }
    const columns = table.getAllLeafColumns();
    const sourceIndex = columns.findIndex((column) => column.id === columnDrag);
    const targetIndex = columns.findIndex((column) => column.id === columnId);
    if (isNoopReorder(sourceIndex, targetIndex, columnDrop.after)) return null;
    return columnDrop.after ? "after" : "before";
  }

  function rowDropSide(rowRef: TableRowKey): "before" | "after" | null {
    if (!rowDrop || rowDrop.rowRef !== rowRef || !rowDrag) return null;
    const rows = table.getRowModel().rows;
    const sourceIndex = rows.findIndex((row) => row.original.id === rowDrag);
    const targetIndex = rows.findIndex((row) => row.original.id === rowRef);
    if (isNoopReorder(sourceIndex, targetIndex, rowDrop.after)) return null;
    return rowDrop.after ? "after" : "before";
  }
</script>

<div
  class="data-table-shell"
  class:is-scrollable={scrollable}
  class:can-scroll-left={canScrollLeft}
  class:can-scroll-right={canScrollRight}
  bind:this={shellEl}
>
  <div
    class="data-table-wrap"
    class:is-scrollable={scrollable}
    class:resizing={resize.active !== null}
    bind:this={wrapEl}
    role={scrollable ? "region" : undefined}
    aria-label={scrollable ? "Scrollable table" : undefined}
    tabindex={scrollable ? 0 : undefined}
    use:resize.requests
    onscroll={updateScrollIndicators}
    onkeydowncapture={(event) =>
      resize.key(event, (columnId) => columnNames[columnId] ?? "Column")}
  >
    <span class="table-width-status" role="status">{resize.announcement}</span>
        <table
      class="data-table"
      class:fixed-columns={layout.fixed}
      bind:this={tableEl}
      style:width={layout.width === null ? undefined : `${layout.width + 2}px`}
      style:min-width={layout.minWidth === null
        ? undefined
        : `${layout.minWidth + 2}px`}
    >
      <thead>
        {#each table.getHeaderGroups() as group (group.id)}
          <tr>
            {#each group.headers as header (header.id)}
              {#if !header.isPlaceholder}
                {@const dropSide = columnDropSide(header.column.id)}
                <th
                  class:table-tools-head={header.column.id === "__tools"}
                  class:dragging={columnDrag === header.column.id}
                  class:drop-before={dropSide === "before"}
                  class:drop-after={dropSide === "after"}
                  draggable={dragEnabled && header.column.id !== "__tools"}
                  data-touch-drag={dragEnabled && header.column.id !== "__tools"
                    ? "hold"
                    : undefined}
                  data-column-id={header.column.id === "__tools"
                    ? undefined
                    : header.column.id}
                  aria-keyshortcuts={header.column.id === "__tools"
                    ? undefined
                    : "Alt+Shift+ArrowLeft Alt+Shift+ArrowRight Alt+Shift+Home"}
                  style:width={resize.widths[header.column.id] === undefined
                    ? undefined
                    : `${resize.widths[header.column.id]}px`}
                  ondragstart={dragEnabled && header.column.id !== "__tools"
                    ? (event) => {
                        if (resize.active !== null) {
                          event.preventDefault();
                          return;
                        }
                        onColumnDragStart(event, header.column.id);
                      }
                    : undefined}
                  ondragend={dragEnabled ? onColumnDragEnd : undefined}
                  ondragover={pageCanWrite
                    ? (event) => onColumnDragOver(event, header.column.id)
                    : undefined}
                  ondrop={pageCanWrite
                    ? (event) => onColumnDrop(event, header.column.id)
                    : undefined}
                >
                  <FlexRender {header} />
                  {#if header.column.id !== "__tools"}
                    <ColumnResizer
                      {resize}
                      columnId={header.column.id}
                      name={columnNames[header.column.id] ?? ""}
                    />
                  {/if}
                </th>
              {/if}
            {/each}
          </tr>
        {/each}
      </thead>
      <tbody>
        {#each table.getRowModel().rows as row (row.id)}
          {@const dropSide = rowDropSide(row.original.id)}
          {#if dropSide === "before"}
            <tr class="table-drop-placeholder" aria-hidden="true">
              <td colspan={row.getAllCells().length}></td>
            </tr>
          {/if}
          <tr
            class:dragging={rowDrag === row.original.id}
            data-touch-drag={dragEnabled ? "hold" : undefined}
            data-table-row-ref={row.original.id}
            ondragstart={dragEnabled
              ? (event) => onRowDragStart(event, row.original.id)
              : undefined}
            ondragend={dragEnabled ? onRowDragEnd : undefined}
            ondragover={pageCanWrite
              ? (event) => onRowDragOver(event, row.original.id)
              : undefined}
            ondrop={pageCanWrite
              ? (event) => onRowDrop(event, row.original.id)
              : undefined}
          >
            {#each row.getAllCells() as cell (cell.id)}
              <td class:table-tools-cell={cell.column.id === "__tools"}>
                <FlexRender {cell} />
              </td>
            {/each}
            {#if row.getAllCells().length === 0}
              <td class="table-empty-row-cell"></td>
            {/if}
          </tr>
          {#if dropSide === "after"}
            <tr class="table-drop-placeholder" aria-hidden="true">
              <td colspan={row.getAllCells().length}></td>
            </tr>
          {/if}
        {/each}
      </tbody>
    </table>
  </div>
</div>
{#if pageCanWrite && onAddRow}
  <button
    type="button"
    class="table-ghost-add table-add-row"
    title="Add row"
    aria-label="Add row"
    onclick={onAddRow}
  >
    <span aria-hidden="true">+</span>
    <span>Add row</span>
  </button>
{/if}
