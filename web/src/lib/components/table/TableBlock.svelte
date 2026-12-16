<script lang="ts">
  import { FlexRender } from "@tanstack/svelte-table";
  import type { Table_Core } from "@tanstack/table-core";
  import {
    type ColumnId,
    type TableRowKey,
    tryTableRowKey,
  } from "@/lib/models/ids";
  import type { TableRowConfig } from "@/lib/models/types";
  import { isNoopReorder } from "@/lib/drag/reorder";
  import { flushSync, untrack } from "svelte";
  import ColumnResizer from "./ColumnResizer.svelte";
  import { ColumnResize } from "@/lib/table/columnResize.svelte";
  import { columnLayout } from "@/lib/table/columnWidths";
  import {
    getTableBodyEventHandlers,
    REVEAL_TABLE_ROW_EVENT,
    type RevealTableRowDetail,
  } from "@/lib/table/tableBodyEvents";
  import {
    computeVirtualRowWindow,
    DEFAULT_VIRTUAL_ROW_HEIGHT,
    findVerticalScrollContainer,
    measureAverageRowHeight,
    VIRTUAL_TABLE_INITIAL_ROWS,
    VIRTUAL_TABLE_OVERSCAN,
    VIRTUAL_TABLE_ROW_THRESHOLD,
  } from "@/lib/table/tableVirtualizer";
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
  const bodyHandlers = getTableBodyEventHandlers();
  const resize = new ColumnResize(untrack(() => tableId));
  let columnIds = $derived(
    table
      .getAllLeafColumns()
      .map((column) => column.id)
      .filter((id) => id !== "__tools"),
  );
  let colCount = $derived(Math.max(1, table.getAllLeafColumns().length));
  let allRows = $derived(table.getRowModel().rows);
  let virtualized = $derived(allRows.length > VIRTUAL_TABLE_ROW_THRESHOLD);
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
  let tbodyEl = $state<HTMLTableSectionElement | null>(null);
  let scrollable = $state(false);
  let canScrollLeft = $state(false);
  let canScrollRight = $state(false);
  let estimatedRowHeight = $state(DEFAULT_VIRTUAL_ROW_HEIGHT);
  let windowStart = $state(0);
  let windowEnd = $state(VIRTUAL_TABLE_INITIAL_ROWS);
  let focusedRowRef = $state<TableRowKey | null>(null);
  let observedShellWidth = 0;
  let observedTableWidth = 0;
  let hasObservedSize = false;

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
    const tableWidth = tableNode.offsetWidth;
    observedShellWidth = available;
    observedTableWidth = tableWidth;
    const overflows = available > 0 && tableWidth > available + 1;
    scrollable = overflows;
    if (!overflows) {
      canScrollLeft = false;
      canScrollRight = false;
      return;
    }
    const scrollLeft = wrap.scrollLeft;
    const clientWidth = wrap.clientWidth;
    const scrollWidth = wrap.scrollWidth;
    canScrollLeft = scrollLeft > 1;
    canScrollRight = scrollLeft + clientWidth < scrollWidth - 1;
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

  function applyObservedWidths(): void {
    if (observedShellWidth <= 0) return;
    const overflows = observedTableWidth > observedShellWidth + 1;
    if (!overflows) {
      if (scrollable) scrollable = false;
      if (canScrollLeft) canScrollLeft = false;
      if (canScrollRight) canScrollRight = false;
      return;
    }
    scheduleScrollIndicators();
  }

  let virtualWindowFrame: number | null = null;

  function updateVirtualWindow(
    scrollContainer: HTMLElement | Window,
    measureHeight = false,
  ): void {
    const tableNode = tableEl;
    const total = allRows.length;
    if (!tableNode || total <= VIRTUAL_TABLE_ROW_THRESHOLD) return;
    let rowHeight = estimatedRowHeight;
    if (measureHeight && tbodyEl) {
      const measured = measureAverageRowHeight(tbodyEl, rowHeight);
      if (Math.abs(measured - rowHeight) > 2) {
        rowHeight = measured;
        estimatedRowHeight = measured;
      }
    }
    const next = computeVirtualRowWindow(
      tableNode,
      scrollContainer,
      total,
      rowHeight,
    );
    if (next.start !== windowStart) windowStart = next.start;
    if (next.end !== windowEnd) windowEnd = next.end;
  }

  let scrollHost: HTMLElement | Window | null = null;
  let measureVirtualHeight = true;

  function scheduleVirtualWindow(): void {
    const host = scrollHost;
    if (!host || !virtualized) return;
    if (typeof requestAnimationFrame === "undefined") {
      updateVirtualWindow(host, measureVirtualHeight);
      measureVirtualHeight = false;
      return;
    }
    if (virtualWindowFrame !== null) return;
    virtualWindowFrame = requestAnimationFrame(() => {
      virtualWindowFrame = null;
      if (!scrollHost) return;
      updateVirtualWindow(scrollHost, measureVirtualHeight);
      measureVirtualHeight = false;
    });
  }

  $effect(() => {
    const shell = shellEl;
    const wrap = wrapEl;
    const tableNode = tableEl;
    if (!shell || !wrap || !tableNode) return;
    if (typeof ResizeObserver === "undefined") {
      scheduleScrollIndicators();
      return () => {
        if (scrollIndicatorFrame !== null) {
          cancelAnimationFrame(scrollIndicatorFrame);
          scrollIndicatorFrame = null;
        }
      };
    }
    const observer = new ResizeObserver((entries) => {
      hasObservedSize = true;
      let widthUpdated = false;
      for (const entry of entries) {
        if (entry.target === shell) {
          observedShellWidth = entry.contentRect.width;
          widthUpdated = true;
        } else if (entry.target === tableNode) {
          observedTableWidth =
            entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
          widthUpdated = true;
        }
      }
      if (widthUpdated) {
        applyObservedWidths();
      } else {
        scheduleScrollIndicators();
      }
      if (virtualized) {
        scheduleVirtualWindow();
      }
    });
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
    if (!hasObservedSize || !shellEl || !wrapEl || !tableEl) return;
    scheduleScrollIndicators();
  });

  $effect(() => {
    const tableNode = tableEl;
    const isVirtualized = virtualized;
    if (!tableNode || !isVirtualized) {
      scrollHost = null;
      return;
    }
    const scrollContainer = findVerticalScrollContainer(tableNode);
    scrollHost = scrollContainer;
    measureVirtualHeight = true;
    const onReveal = (event: Event) => {
      const detail = (event as CustomEvent<RevealTableRowDetail>).detail;
      if (!detail) return;
      const index = allRows.findIndex(
        (row) => row.original.id === detail.rowRef,
      );
      if (index < 0) return;
      const start = Math.max(0, index - VIRTUAL_TABLE_OVERSCAN);
      const end = Math.min(
        allRows.length,
        Math.max(
          index + VIRTUAL_TABLE_OVERSCAN + 1,
          start + VIRTUAL_TABLE_INITIAL_ROWS,
        ),
      );
      flushSync(() => {
        windowStart = start;
        windowEnd = end;
        focusedRowRef = detail.rowRef;
      });
      detail.revealed = true;
    };
    scrollContainer.addEventListener("scroll", scheduleVirtualWindow, {
      passive: true,
    });
    window.addEventListener("resize", scheduleVirtualWindow, { passive: true });
    tableNode.addEventListener(REVEAL_TABLE_ROW_EVENT, onReveal);
    return () => {
      scrollHost = null;
      scrollContainer.removeEventListener("scroll", scheduleVirtualWindow);
      window.removeEventListener("resize", scheduleVirtualWindow);
      tableNode.removeEventListener(REVEAL_TABLE_ROW_EVENT, onReveal);
      if (virtualWindowFrame !== null) {
        cancelAnimationFrame(virtualWindowFrame);
        virtualWindowFrame = null;
      }
    };
  });

  let virtualSlice = $derived.by(() => {
    const rows = allRows;
    const total = rows.length;
    if (total <= VIRTUAL_TABLE_ROW_THRESHOLD) {
      return {
        start: 0,
        end: total,
        items: rows,
        pinnedBefore: null as (typeof rows)[number] | null,
        pinnedBeforeIndex: -1,
        pinnedAfter: null as (typeof rows)[number] | null,
        pinnedAfterIndex: -1,
        topSpacerHeight: 0,
        bottomSpacerHeight: 0,
      };
    }
    const start = Math.max(0, Math.min(windowStart, Math.max(0, total - 1)));
    const end = Math.min(total, Math.max(windowEnd, start + 1));
    let pinnedBefore: (typeof rows)[number] | null = null;
    let pinnedBeforeIndex = -1;
    let pinnedAfter: (typeof rows)[number] | null = null;
    let pinnedAfterIndex = -1;
    const keepRef = focusedRowRef;
    if (keepRef !== null) {
      const keepIndex = rows.findIndex((row) => row.original.id === keepRef);
      if (keepIndex >= 0 && keepIndex < start) {
        pinnedBefore = rows[keepIndex] ?? null;
        pinnedBeforeIndex = keepIndex;
      } else if (keepIndex >= end) {
        pinnedAfter = rows[keepIndex] ?? null;
        pinnedAfterIndex = keepIndex;
      }
    }
    const topRows = Math.max(0, start - (pinnedBefore ? 1 : 0));
    const bottomRows = Math.max(0, total - end - (pinnedAfter ? 1 : 0));
    return {
      start,
      end,
      items: rows.slice(start, end),
      pinnedBefore,
      pinnedBeforeIndex,
      pinnedAfter,
      pinnedAfterIndex,
      topSpacerHeight: topRows * estimatedRowHeight,
      bottomSpacerHeight: bottomRows * estimatedRowHeight,
    };
  });

  function rowRefFromEvent(event: Event): TableRowKey | null {
    const target = event.target;
    if (!(target instanceof Element)) return null;
    const row = target.closest<HTMLElement>("tr[data-table-row-ref]");
    return tryTableRowKey(row?.dataset.tableRowRef);
  }

  function handleBodyFocusIn(event: FocusEvent): void {
    const ref = rowRefFromEvent(event);
    if (ref !== null) focusedRowRef = ref;
  }

  function handleBodyFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget;
    if (next instanceof Node && tbodyEl?.contains(next)) return;
    focusedRowRef = null;
  }

  function handleBodyDragStart(event: DragEvent): void {
    const ref = rowRefFromEvent(event);
    if (ref !== null) onRowDragStart(event, ref);
  }

  function handleBodyDragEnd(event: DragEvent): void {
    if (rowRefFromEvent(event) !== null) onRowDragEnd();
  }

  function handleBodyDragOver(event: DragEvent): void {
    const ref = rowRefFromEvent(event);
    if (ref !== null) onRowDragOver(event, ref);
  }

  function bindBodyEvents(node: HTMLTableSectionElement) {
    if (!bodyHandlers) return;
    const { onpointerdown, onclickcapture, onclick, onkeydown } = bodyHandlers;
    if (onpointerdown) node.addEventListener("pointerdown", onpointerdown);
    if (onclickcapture) node.addEventListener("click", onclickcapture, true);
    if (onclick) node.addEventListener("click", onclick);
    if (onkeydown) node.addEventListener("keydown", onkeydown);
    return {
      destroy() {
        if (onpointerdown) {
          node.removeEventListener("pointerdown", onpointerdown);
        }
        if (onclickcapture) {
          node.removeEventListener("click", onclickcapture, true);
        }
        if (onclick) node.removeEventListener("click", onclick);
        if (onkeydown) node.removeEventListener("keydown", onkeydown);
      },
    };
  }

  function handleBodyDrop(event: DragEvent): void {
    const ref = rowRefFromEvent(event);
    if (ref !== null) onRowDrop(event, ref);
  }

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
      class:is-virtualized={virtualized}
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
      <tbody
        bind:this={tbodyEl}
        use:bindBodyEvents
        onfocusin={virtualized ? handleBodyFocusIn : undefined}
        onfocusout={virtualized ? handleBodyFocusOut : undefined}
        ondragstart={dragEnabled ? handleBodyDragStart : undefined}
        ondragend={dragEnabled ? handleBodyDragEnd : undefined}
        ondragover={pageCanWrite ? handleBodyDragOver : undefined}
        ondrop={pageCanWrite ? handleBodyDrop : undefined}
      >
        {#if virtualSlice.pinnedBefore}
          {@const row = virtualSlice.pinnedBefore}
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
            data-row-even={virtualSlice.pinnedBeforeIndex % 2 === 1
              ? ""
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
        {/if}
        {#if virtualSlice.topSpacerHeight > 0}
          <tr class="table-virtual-spacer" aria-hidden="true">
            <td
              colspan={colCount}
              style:height={`${virtualSlice.topSpacerHeight}px`}
            ></td>
          </tr>
        {/if}
        {#each virtualSlice.items as row, offset (row.id)}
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
            data-row-even={virtualized && (virtualSlice.start + offset) % 2 === 1
              ? ""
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
        {#if virtualSlice.bottomSpacerHeight > 0}
          <tr class="table-virtual-spacer" aria-hidden="true">
            <td
              colspan={colCount}
              style:height={`${virtualSlice.bottomSpacerHeight}px`}
            ></td>
          </tr>
        {/if}
        {#if virtualSlice.pinnedAfter}
          {@const row = virtualSlice.pinnedAfter}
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
            data-row-even={virtualSlice.pinnedAfterIndex % 2 === 1
              ? ""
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
        {/if}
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
