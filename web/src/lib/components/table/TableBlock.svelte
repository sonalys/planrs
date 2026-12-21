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
  import { flushSync, untrack, type Snippet } from "svelte";
  import BlockLayoutFooter from "@/lib/components/common/BlockLayoutFooter.svelte";
  import BlockResizeHandle from "@/lib/components/common/BlockResizeHandle.svelte";
  import ColumnFilterMenu from "@/lib/components/common/ColumnFilterMenu.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import ColumnResizer from "./ColumnResizer.svelte";
  import ColumnSortButton from "./ColumnSortButton.svelte";
  import type { CollectionFilterRule } from "@/lib/models/types";
  import {
    isCompleteFilterRule,
    matchesRawFilterRule,
  } from "@/lib/models/workspace/collectionRules";
  import {
    BLOCK_WIDTH_STEP,
    type BlockAlign,
    blockContainerMaxWidth,
    clampBlockWidth,
    onActiveResizeBlockChange,
    readBlockAlign,
    readBlockWidth,
    saveBlockAlign,
    saveBlockWidth,
    setActiveResizeBlock,
  } from "@/lib/table/blockLayout";
  import { ColumnResize } from "@/lib/table/columnResize.svelte";
  import { columnLayout } from "@/lib/table/columnWidths";
  import type { TableSortState } from "@/lib/table/tableSort";
  import { bindTableSortCommand } from "@/lib/table/tableSort.svelte";
  import { syncTableHeaderWrap } from "@/lib/table/tableHeaderWrap";
  import { watchLongPress } from "@/lib/utils/longPress";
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
    onAddRow?: (options?: {
      allowBlank?: boolean
      beforeRowId?: TableRowKey | null
      afterRowId?: TableRowKey | null
    }) => void;
    onOpenRowMenu?: (rowRef: TableRowKey, point: { x: number; y: number }) => void;
    rowHandleSnippet?: Snippet<[{ row: TableRowConfig }]>;
    addColumnSnippet?: Snippet;
    hasNoWrap?: boolean;

    tableId?: string;

    columnNames?: Record<string, string>;

    sort?: TableSortState | null;
    sortAnnouncement?: string;
    onToggleSort?: (columnId: string) => void;
    showLayoutControls?: boolean;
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
    onOpenRowMenu,
    rowHandleSnippet,
    addColumnSnippet,
    hasNoWrap = false,
    tableId,
    columnNames = {},
    sort = null,
    sortAnnouncement = "",
    onToggleSort,
    showLayoutControls = true,
  }: Props = $props();
  const tableUid = $props.id();
  const tableElementId = `table-${tableUid}`;
  const isSorted = $derived(sort !== null);
  const rowDragEnabled = $derived(dragEnabled && !isSorted);
  let frameEl = $state<HTMLElement | null>(null);
  let align = $state<BlockAlign>(readBlockAlign(untrack(() => tableId)));
  let blockWidth = $state<number | "full" | null>(
    readBlockWidth(untrack(() => tableId)),
  );
  let resizeMode = $state(false);
  let lastLayoutTableId = untrack(() => tableId);

  $effect(() => {
    const unsubscribe = onActiveResizeBlockChange((active) => {
      resizeMode = active === tableUid;
    });
    return () => {
      unsubscribe();
      if (resizeMode) setActiveResizeBlock(null);
    };
  });

  $effect(() => {
    if (tableId === lastLayoutTableId) return;
    lastLayoutTableId = tableId;
    align = readBlockAlign(tableId);
    blockWidth = readBlockWidth(tableId);
    filterRules = [];
    if (resizeMode) setActiveResizeBlock(null);
  });

  function setBlockAlign(next: BlockAlign): void {
    align = next;
    saveBlockAlign(tableId, next);
    if (blockWidth === "full") {
      blockWidth = null;
      saveBlockWidth(tableId, null);
    }
  }

  function commitBlockWidth(width: number | "full"): void {
    blockWidth = width;
    saveBlockWidth(tableId, width);
  }

  function resetBlockWidth(): void {
    blockWidth = null;
    saveBlockWidth(tableId, null);
  }

  function stepBlockWidth(direction: -1 | 1): void {
    if (!frameEl) return;
    const max = blockContainerMaxWidth(frameEl);
    const current = frameEl.getBoundingClientRect().width;
    const sign = align === "right" ? -direction : direction;
    commitBlockWidth(clampBlockWidth(current + sign * BLOCK_WIDTH_STEP, max));
  }
  const rowDropEnabled = $derived(pageCanWrite && !isSorted);
  const bodyHandlers = getTableBodyEventHandlers();
  const resize = new ColumnResize(untrack(() => tableId));
  let columnIds = $derived(
    table.getAllLeafColumns().map((column) => column.id),
  );
  let colCount = $derived(Math.max(1, table.getAllLeafColumns().length));
  let filterRules = $state<CollectionFilterRule[]>([]);
  const activeFilterRules = $derived(filterRules.filter(isCompleteFilterRule));
  let rawRows = $derived(table.getRowModel().rows);
  let allRows = $derived(
    activeFilterRules.length === 0
      ? rawRows
      : rawRows.filter((row) =>
          activeFilterRules.every((rule) =>
            matchesRawFilterRule(row.original.cells[rule.property], rule),
          ),
        ),
  );
  let virtualized = $derived(allRows.length > VIRTUAL_TABLE_ROW_THRESHOLD);
  let layout = $derived(columnLayout(resize.widths, columnIds, hasNoWrap));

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

  $effect(() => {
    const tableNode = tableEl;
    if (!tableNode) return;
    return syncTableHeaderWrap(tableNode);
  });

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

  type VirtualTableRow = (typeof allRows)[number];
  type VirtualEntry =
    | { kind: "row"; key: string; row: VirtualTableRow; index: number }
    | { kind: "spacer"; key: string; height: number };

  let virtualEntries = $derived.by<VirtualEntry[]>(() => {
    const rows = allRows;
    const total = rows.length;
    if (total <= VIRTUAL_TABLE_ROW_THRESHOLD) {
      return rows.map((row, index) => ({
        kind: "row",
        key: row.id,
        row,
        index,
      }));
    }
    const start = Math.max(0, Math.min(windowStart, Math.max(0, total - 1)));
    const end = Math.min(total, Math.max(windowEnd, start + 1));
    const pinnedBefore: number[] = [];
    const pinnedAfter: number[] = [];
    const seenPinned = new Set<number>();
    for (const ref of [focusedRowRef, rowDrag]) {
      if (ref === null) continue;
      const index = rows.findIndex((row) => row.original.id === ref);
      if (index < 0 || seenPinned.has(index)) continue;
      seenPinned.add(index);
      if (index < start) pinnedBefore.push(index);
      else if (index >= end) pinnedAfter.push(index);
    }
    pinnedBefore.sort((a, b) => a - b);
    pinnedAfter.sort((a, b) => a - b);
    const entries: VirtualEntry[] = [];
    let cursor = 0;
    for (let pos = 0; pos < pinnedBefore.length; pos += 1) {
      const idx = pinnedBefore[pos] as number;
      const row = rows[idx];
      if (!row) continue;
      if (idx > cursor) {
        entries.push({
          kind: "spacer",
          key: pos === 0 ? "__spacer_top" : `__spacer_before_${row.id}`,
          height: (idx - cursor) * estimatedRowHeight,
        });
      }
      entries.push({ kind: "row", key: row.id, row, index: idx });
      cursor = idx + 1;
    }
    if (start > cursor) {
      entries.push({
        kind: "spacer",
        key: pinnedBefore.length === 0 ? "__spacer_top" : "__spacer_gap_top",
        height: (start - cursor) * estimatedRowHeight,
      });
    }
    for (let idx = start; idx < end; idx += 1) {
      const row = rows[idx];
      if (row) entries.push({ kind: "row", key: row.id, row, index: idx });
    }
    cursor = end;
    for (let pos = 0; pos < pinnedAfter.length; pos += 1) {
      const idx = pinnedAfter[pos] as number;
      const row = rows[idx];
      if (!row) continue;
      if (idx > cursor) {
        entries.push({
          kind: "spacer",
          key: pos === 0 ? "__spacer_gap_bottom" : `__spacer_after_${row.id}`,
          height: (idx - cursor) * estimatedRowHeight,
        });
      }
      entries.push({ kind: "row", key: row.id, row, index: idx });
      cursor = idx + 1;
    }
    if (total > cursor) {
      entries.push({
        kind: "spacer",
        key: "__spacer_bottom",
        height: (total - cursor) * estimatedRowHeight,
      });
    }
    return entries;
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

  function handleBodyContextMenu(event: MouseEvent): void {
    if (!pageCanWrite || !onOpenRowMenu) return;
    if (
      event.target instanceof Element &&
      event.target.closest(".table-cell-editor") !== null
    ) {
      return;
    }
    const ref = rowRefFromEvent(event);
    if (ref === null) return;
    event.preventDefault();
    event.stopPropagation();
    onOpenRowMenu(ref, { x: event.clientX, y: event.clientY });
  }

  function bindRowLongPress(node: HTMLTableSectionElement) {
    return {
      destroy: watchLongPress<{
        rowRef: TableRowKey;
        x: number;
        y: number;
      }>(node, {
        accept(target, event) {
          if (!pageCanWrite || !onOpenRowMenu) return null;
          if (
            target.closest(".table-cell-editor, [data-table-row-drag]") !== null
          ) {
            return null;
          }
          const row = target.closest<HTMLElement>("tr[data-table-row-ref]");
          const rowRef = tryTableRowKey(row?.dataset.tableRowRef);
          if (rowRef === null) return null;
          return { rowRef, x: event.clientX, y: event.clientY };
        },
        onLongPress({ rowRef, x, y }) {
          onOpenRowMenu?.(rowRef, { x, y });
        },
      }),
    };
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
  function handleWrapKeydown(event: KeyboardEvent): void {
    if (
      event.defaultPrevented ||
      !pageCanWrite ||
      !onAddRow ||
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      event.shiftKey ||
      event.isComposing ||
      event.key !== "Enter"
    ) {
      return;
    }
    if (
      event.target instanceof Element &&
      event.target.closest(
        '.table-cell-editor, .table-column-editor, [role="menu"]',
      ) !== null
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const afterRowId = rowRefFromEvent(event);
    onAddRow({ allowBlank: true, afterRowId });
  }
</script>

<div
  bind:this={frameEl}
  class="table-block-frame"
  data-align={align}
  data-fixed-width={layout.width === null ? undefined : ""}
  data-full-width={blockWidth === "full" ? "" : undefined}
  data-custom-width={typeof blockWidth === "number" ? "" : undefined}
  style:--table-frame-width={blockWidth === "full"
    ? "100%"
    : blockWidth !== null
      ? `${blockWidth}px`
      : layout.width === null
        ? undefined
        : `${layout.width + 2}px`}
>
  {#if pageCanWrite && showLayoutControls && resizeMode}
    <BlockResizeHandle
      {align}
      getHost={() => frameEl}
      onResize={(width) => {
        blockWidth = width;
      }}
      onCommit={commitBlockWidth}
      onReset={resetBlockWidth}
    />
  {/if}
  {#if activeFilterRules.length > 0}
    <div class="table-active-filter-bar" role="status">
      <Icon name="filter" size={12} />
      <span>
        Filtered ({activeFilterRules.length}
        {activeFilterRules.length === 1 ? "column" : "columns"}) · Showing
        {allRows.length} of {rawRows.length}
      </span>
      <button
        type="button"
        class="table-active-filter-clear"
        onclick={() => {
          filterRules = [];
        }}
      >
        Clear
      </button>
    </div>
  {/if}
  <div
    class="data-table-shell"
    class:is-scrollable={scrollable}
    class:can-scroll-left={canScrollLeft}
    class:can-scroll-right={canScrollRight}
    bind:this={shellEl}
  >
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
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
    onkeydown={handleWrapKeydown}
  >
    <span class="table-width-status" role="status">{resize.announcement}</span>
    <span class="table-sort-status" role="status">{sortAnnouncement}</span>
        <table
      id={tableElementId}
      class="data-table"
      class:fixed-columns={layout.fixed}
      class:is-virtualized={virtualized}
      bind:this={tableEl}
      use:bindTableSortCommand={() => onToggleSort}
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
                {@const headerLabelId = `${tableUid}-col-${header.column.id}`}
                {@const ariaSort =
                  sort?.columnId === header.column.id
                    ? sort.direction === "asc"
                      ? "ascending"
                      : "descending"
                    : undefined}
                <th
                  scope="col"
                  aria-labelledby={headerLabelId}
                  aria-sort={ariaSort}
                  class:dragging={columnDrag === header.column.id}
                  class:drop-before={dropSide === "before"}
                  class:drop-after={dropSide === "after"}
                  draggable={dragEnabled}
                  data-touch-drag={dragEnabled ? "hold" : undefined}
                  data-column-id={header.column.id}
                  aria-keyshortcuts="Alt+Shift+ArrowLeft Alt+Shift+ArrowRight Alt+Shift+Home"
                  style:width={resize.widths[header.column.id] === undefined
                    ? undefined
                    : `${resize.widths[header.column.id]}px`}
                  ondragstart={dragEnabled
                    ? (event) => {
                        if (
                          resize.active !== null ||
                          (event.target instanceof Element &&
                            event.target.closest(".table-column-sort") !== null)
                        ) {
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
                  <div class="table-column-cell">
                    <div class="table-column-content" id={headerLabelId}>
                      <FlexRender {header} />
                    </div>
                    <span class="table-column-actions">
                      {#if onToggleSort}
                        <ColumnSortButton
                          columnId={header.column.id}
                          name={columnNames[header.column.id] ?? ""}
                          {tableElementId}
                          onToggle={onToggleSort}
                        />
                      {/if}
                      <ColumnFilterMenu
                        propertyKey={header.column.id}
                        label={columnNames[header.column.id] ?? "Column"}
                        kind="string"
                        rules={filterRules}
                        onUpdateRules={(next) => {
                          filterRules = next;
                        }}
                      />
                    </span>
                  </div>
                  <ColumnResizer
                    {resize}
                    columnId={header.column.id}
                    name={columnNames[header.column.id] ?? ""}
                  />
                </th>
              {/if}
            {/each}
          </tr>
        {/each}
      </thead>
      <tbody
        bind:this={tbodyEl}
        use:bindBodyEvents
        use:bindRowLongPress
        oncontextmenu={handleBodyContextMenu}
        onfocusin={handleBodyFocusIn}
        onfocusout={handleBodyFocusOut}
        ondragstart={rowDragEnabled ? handleBodyDragStart : undefined}
        ondragend={rowDragEnabled ? handleBodyDragEnd : undefined}
        ondragover={rowDropEnabled ? handleBodyDragOver : undefined}
        ondrop={rowDropEnabled ? handleBodyDrop : undefined}
      >
        {#each virtualEntries as entry (entry.key)}
          {#if entry.kind === "spacer"}
            <tr class="table-virtual-spacer" aria-hidden="true">
              <td colspan={colCount} style:height={`${entry.height}px`}></td>
            </tr>
          {:else}
            {@const row = entry.row}
            {@const dropSide = rowDropSide(row.original.id)}
            {#if dropSide === "before"}
              <tr class="table-drop-placeholder" aria-hidden="true">
                <td colspan={row.getAllCells().length}></td>
              </tr>
            {/if}
            <tr
              class:dragging={rowDrag === row.original.id}
              data-table-row-ref={row.original.id}
              data-row-even={virtualized && entry.index % 2 === 1
                ? ""
                : undefined}
            >
              {#each row.getAllCells() as cell, cellIndex (cell.id)}
                <td>
                  {#if cellIndex === 0 && pageCanWrite && rowHandleSnippet}
                    {@render rowHandleSnippet({ row: row.original })}
                  {/if}
                  <FlexRender {cell} />
                </td>
              {/each}
              {#if row.getAllCells().length === 0}
                <td class="table-empty-row-cell">
                  {#if pageCanWrite && rowHandleSnippet}
                    {@render rowHandleSnippet({ row: row.original })}
                  {/if}
                </td>
              {/if}
            </tr>
            {#if dropSide === "after"}
              <tr class="table-drop-placeholder" aria-hidden="true">
                <td colspan={row.getAllCells().length}></td>
              </tr>
            {/if}
          {/if}
        {/each}
        {#if activeFilterRules.length > 0 && allRows.length === 0}
          <tr class="table-empty-filter-row">
            <td colspan={colCount} class="table-empty-filter-cell">
              No rows match the active filters
              <button
                type="button"
                class="table-active-filter-clear"
                onclick={() => {
                  filterRules = [];
                }}
              >
                Clear filters
              </button>
            </td>
          </tr>
        {/if}
      </tbody>
    </table>
    </div>
  </div>
  {#if pageCanWrite}
    <div class="table-footer-actions">
      {#if onAddRow}
        <button
          type="button"
          class="table-ghost-add table-add-row"
          title="Add row (Ctrl+Enter)"
          aria-label="Add row"
          onclick={() => onAddRow?.()}
          onkeydown={handleWrapKeydown}
        >
          <span aria-hidden="true">+</span>
          <span>Add row</span>
        </button>
      {/if}
      {#if addColumnSnippet}
        {@render addColumnSnippet()}
      {/if}
      {#if showLayoutControls}
        <BlockLayoutFooter
          {align}
          fullWidth={blockWidth === "full"}
          resizing={resizeMode}
          hasCustomWidth={blockWidth !== null}
          onAlignChange={setBlockAlign}
          onFullWidth={() => {
            commitBlockWidth("full");
            if (resizeMode) setActiveResizeBlock(null);
          }}
          onToggleResize={() => {
            setActiveResizeBlock(resizeMode ? null : tableUid);
          }}
          onExitResize={() => {
            if (resizeMode) setActiveResizeBlock(null);
          }}
          onStepWidth={stepBlockWidth}
          onResetWidth={resetBlockWidth}
        />
      {/if}
    </div>
  {/if}
</div>
