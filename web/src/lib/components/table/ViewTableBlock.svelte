<script lang="ts">
  import { FlexRender } from "@tanstack/svelte-table";
  import type { Table_Core } from "@tanstack/table-core";
  import type { TableRowConfig, TableSectionConfig } from "@/lib/models/types";
  import { isTextualColumnType } from "@/lib/models/page/properties";
  import { flushSync, untrack } from "svelte";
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
    type BlockAlign,
    readBlockAlign,
    readBlockWidth,
  } from "@/lib/table/blockLayout";
  import { ColumnResize } from "@/lib/table/columnResize.svelte";
  import { columnLayout } from "@/lib/table/columnWidths";
  import type { TableSortState } from "@/lib/table/tableSort";
  import { bindTableSortCommand } from "@/lib/table/tableSort.svelte";
  import { syncTableHeaderWrap } from "@/lib/table/tableHeaderWrap";
  import {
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
    config: TableSectionConfig | null;
    status: "idle" | "loading" | "ready" | "error";
    error: string;

    tableId?: string;

    sort?: TableSortState | null;
    sortAnnouncement?: string;
    onToggleSort?: (columnId: string) => void;
  }

  let {
    table,
    config,
    status,
    error,
    tableId,
    sort = null,
    sortAnnouncement = "",
    onToggleSort,
  }: Props = $props();
  const tableUid = $props.id();
  const tableElementId = `view-table-${tableUid}`;
  const resize = new ColumnResize(untrack(() => tableId));
  let align = $state<BlockAlign>(readBlockAlign(untrack(() => tableId)));
  let blockWidth = $state<number | "full" | null>(
    readBlockWidth(untrack(() => tableId)),
  );
  let filterRules = $state<CollectionFilterRule[]>([]);
  const activeFilterRules = $derived(filterRules.filter(isCompleteFilterRule));
  let lastLayoutTableId = untrack(() => tableId);
  $effect(() => {
    if (tableId === lastLayoutTableId) return;
    lastLayoutTableId = tableId;
    align = readBlockAlign(tableId);
    blockWidth = readBlockWidth(tableId);
    filterRules = [];
  });
  let hasNoWrap = $derived(
    (config?.columns ?? []).some(
      (column) => isTextualColumnType(column.type) && column.wrap === false,
    ),
  );
  let layout = $derived(
    columnLayout(
      resize.widths,
      (config?.columns ?? []).map((column) => column.id),
      hasNoWrap,
    ),
  );
  let tableEl = $state<HTMLTableElement | null>(null);
  let tbodyEl = $state<HTMLTableSectionElement | null>(null);

  $effect(() => {
    const tableNode = tableEl;
    if (!tableNode) return;
    return syncTableHeaderWrap(tableNode);
  });
  let rawRows = $derived(table ? table.getRowModel().rows : []);
  let allRows = $derived(
    activeFilterRules.length === 0
      ? rawRows
      : rawRows.filter((row) =>
          activeFilterRules.every((rule) =>
            matchesRawFilterRule(row.original.cells[rule.property], rule),
          ),
        ),
  );
  let colCount = $derived(Math.max(1, table ? table.getAllLeafColumns().length : 1));
  let virtualized = $derived(allRows.length > VIRTUAL_TABLE_ROW_THRESHOLD);
  let estimatedRowHeight = $state(DEFAULT_VIRTUAL_ROW_HEIGHT);
  let windowStart = $state(0);
  let windowEnd = $state(VIRTUAL_TABLE_INITIAL_ROWS);

  $effect(() => {
    const tableNode = tableEl;
    const isVirtualized = virtualized;
    if (!tableNode || !isVirtualized) return;
    const scrollContainer = findVerticalScrollContainer(tableNode);
    let frame: number | null = null;
    let measureNext = true;
    const update = () => {
      const currentTotal = allRows.length;
      if (currentTotal <= VIRTUAL_TABLE_ROW_THRESHOLD) return;
      let rowHeight = estimatedRowHeight;
      if (measureNext && tbodyEl) {
        const measured = measureAverageRowHeight(tbodyEl, rowHeight);
        if (Math.abs(measured - rowHeight) > 2) {
          rowHeight = measured;
          estimatedRowHeight = measured;
        }
        measureNext = false;
      }
      const next = computeVirtualRowWindow(
        tableNode,
        scrollContainer,
        currentTotal,
        rowHeight,
      );
      if (next.start !== windowStart) windowStart = next.start;
      if (next.end !== windowEnd) windowEnd = next.end;
    };
    const schedule = () => {
      if (typeof requestAnimationFrame === "undefined") {
        update();
        return;
      }
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        update();
      });
    };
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
      });
      detail.revealed = true;
    };
    scrollContainer.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    tableNode.addEventListener(REVEAL_TABLE_ROW_EVENT, onReveal);
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(schedule)
        : null;
    observer?.observe(tableNode);
    return () => {
      observer?.disconnect();
      scrollContainer.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      tableNode.removeEventListener(REVEAL_TABLE_ROW_EVENT, onReveal);
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
    };
  });

  let virtualSlice = $derived.by(() => {
    const rows = allRows;
    const total = rows.length;
    if (total <= VIRTUAL_TABLE_ROW_THRESHOLD) {
      return {
        start: 0,
        items: rows,
        topSpacerHeight: 0,
        bottomSpacerHeight: 0,
      };
    }
    const start = Math.max(0, Math.min(windowStart, Math.max(0, total - 1)));
    const end = Math.min(total, Math.max(windowEnd, start + 1));
    return {
      start,
      items: rows.slice(start, end),
      topSpacerHeight: start * estimatedRowHeight,
      bottomSpacerHeight: Math.max(0, total - end) * estimatedRowHeight,
    };
  });
</script>

{#if status === "error"}
  <div class="view-block-error view-table-error" role="alert"><Icon name="alert-circle" size={14} /><span>{error || "This table view could not be loaded."}</span></div>
{:else if config}
  <div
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
      class="data-table-wrap"
      class:resizing={resize.active !== null}
      use:resize.requests
      onkeydowncapture={(event) =>
        resize.key(
          event,
          (columnId) =>
            config?.columns.find((column) => column.id === columnId)?.name ??
            "Column",
        )}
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
                {@const columnName =
                  config.columns.find((column) => column.id === header.column.id)
                    ?.name ?? ""}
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
                  data-column-id={header.column.id}
                  aria-keyshortcuts="Alt+Shift+ArrowLeft Alt+Shift+ArrowRight Alt+Shift+Home"
                  style:width={resize.widths[header.column.id] === undefined
                    ? undefined
                    : `${resize.widths[header.column.id]}px`}
                >
                  <div class="table-column-cell">
                    <div class="table-column-content" id={headerLabelId}>
                      <FlexRender {header} />
                    </div>
                    <span class="table-column-actions">
                      {#if onToggleSort}
                        <ColumnSortButton
                          columnId={header.column.id}
                          name={columnName}
                          {tableElementId}
                          onToggle={onToggleSort}
                        />
                      {/if}
                      <ColumnFilterMenu
                        propertyKey={header.column.id}
                        label={columnName || "Column"}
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
                    name={columnName}
                  />
                </th>
              {/if}
            {/each}
          </tr>
        {/each}
      </thead>
      <tbody bind:this={tbodyEl}>
        {#if virtualSlice.topSpacerHeight > 0}
          <tr class="table-virtual-spacer" aria-hidden="true">
            <td
              colspan={colCount}
              style:height={`${virtualSlice.topSpacerHeight}px`}
            ></td>
          </tr>
        {/if}
        {#each virtualSlice.items as row, offset (row.id)}
          <tr
            data-table-view-row={row.original.id}
            data-row-even={virtualized && (virtualSlice.start + offset) % 2 === 1
              ? ""
              : undefined}
          >
            {#each row.getAllCells() as cell (cell.id)}
              <td>
                <FlexRender {cell} />
              </td>
            {/each}
          </tr>
        {/each}
        {#if virtualSlice.bottomSpacerHeight > 0}
          <tr class="table-virtual-spacer" aria-hidden="true">
            <td
              colspan={colCount}
              style:height={`${virtualSlice.bottomSpacerHeight}px`}
            ></td>
          </tr>
        {/if}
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
{:else}
  <p class="muted small">Loading linked table…</p>
{/if}
