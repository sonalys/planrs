<script lang="ts">
  import {
    type CellContext,
    type ColumnDef,
    createTable,
    type HeaderContext,
    renderSnippet,
    tableFeatures,
  } from "@tanstack/svelte-table";
  import { untrack, type Snippet } from "svelte";
  import type { ColumnId, TableRowKey } from "@/lib/models/ids";
  import { isTextualColumnType } from "@/lib/models/page/properties";
  import type {
    TableColumnConfig,
    TableRowConfig,
    TableSectionConfig,
  } from "@/lib/models/types";
  import { ReactiveTableModel } from "@/lib/table/reactiveTableRows.svelte";
  import {
    applyTableSort,
    resolveTableSort,
    type TableSortLookups,
  } from "@/lib/table/tableSort";
  import { TableSort } from "@/lib/table/tableSort.svelte";
  import TableBlock from "./TableBlock.svelte";

  const features = tableFeatures({});

  interface Props {
    sectionId: string;
    config: TableSectionConfig;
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
    onOpenRowMenu?: (
      rowRef: TableRowKey,
      point: { x: number; y: number },
    ) => void;
    headerSnippet: Snippet<
      [
        {
          sectionId: string;
          config: TableSectionConfig;
          context: HeaderContext<typeof features, TableRowConfig, unknown>;
        },
      ]
    >;
    cellSnippet: Snippet<
      [
        {
          sectionId: string;
          config: TableSectionConfig;
          column?: TableColumnConfig;
          context: CellContext<typeof features, TableRowConfig, unknown>;
        },
      ]
    >;
    rowHandleSnippet?: Snippet<
      [
        {
          sectionId: string;
          row: TableRowConfig;
          firstColumnId: ColumnId | null;
          sorted: boolean;
        },
      ]
    >;
    addColumnSnippet?: Snippet<[{ sectionId: string }]>;
    sortLookups?: TableSortLookups;
    showLayoutControls?: boolean;
  }

  let {
    sectionId,
    config,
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
    headerSnippet,
    cellSnippet,
    rowHandleSnippet,
    addColumnSnippet,
    sortLookups,
    showLayoutControls = true,
  }: Props = $props();

  const sort = new TableSort(untrack(() => sectionId));
  const activeSort = $derived(resolveTableSort(sort.current, config.columns));
  const displayedConfig = $derived(
    activeSort ? applyTableSort(config, activeSort, sortLookups) : config,
  );
  const model = new ReactiveTableModel(
    untrack(() => applyTableSort(config, sort.current, sortLookups)),
    true,
  );

  $effect.pre(() => {
    sort.syncTableId(sectionId);
    model.sync(displayedConfig);
  });

  const columnKey = $derived(
    model.columns.map((column) => column.id).join("\0"),
  );
  let lastColumnNames: Record<string, string> = {};
  const columnNames = $derived.by(() => {
    const cols = model.columns;
    const prevKeys = Object.keys(lastColumnNames);
    if (
      prevKeys.length === cols.length &&
      cols.every((column) => lastColumnNames[column.id] === column.name)
    ) {
      return lastColumnNames;
    }
    const next: Record<string, string> = {};
    for (const column of cols) next[column.id] = column.name;
    lastColumnNames = next;
    return next;
  });
  const firstColumnId = $derived<ColumnId | null>(
    model.columns[0]?.id ?? null,
  );
  const hasNoWrap = $derived(
    model.columns.some(
      (column) => isTextualColumnType(column.type) && column.wrap === false,
    ),
  );
  const columns = $derived.by(() => {
    const ids = columnKey === "" ? [] : columnKey.split("\0");
    const header = headerSnippet;
    const cell = cellSnippet;
    const stableConfig = model.config;
    const result: Array<ColumnDef<typeof features, TableRowConfig>> = ids.map(
      (id) => ({
        id,
        header: (context) =>
          renderSnippet(header, {
            get sectionId() {
              return sectionId;
            },
            config: stableConfig,
            context,
          }),
        cell: (context) =>
          renderSnippet(cell, {
            get sectionId() {
              return sectionId;
            },
            config: stableConfig,
            get column() {
              return model.columnsById.get(id);
            },
            context,
          }),
      }),
    );
    return result;
  });

  const table = createTable({
    features,
    get columns() {
      return columns;
    },
    get data() {
      return model.stableRows;
    },
    getRowId: (row) => (row as { rowKey?: string }).rowKey ?? row.id,
  });
</script>

{#snippet boundRowHandle(args: { row: TableRowConfig })}
  {#if rowHandleSnippet}
    {@render rowHandleSnippet({
      sectionId,
      row: args.row,
      firstColumnId,
      sorted: activeSort !== null,
    })}
  {/if}
{/snippet}

{#snippet boundAddColumn()}
  {#if addColumnSnippet}
    {@render addColumnSnippet({ sectionId })}
  {/if}
{/snippet}

<TableBlock
  {table}
  tableId={sectionId}
  {columnNames}
  {hasNoWrap}
  {pageCanWrite}
  {dragEnabled}
  {columnDrag}
  {columnDrop}
  {rowDrag}
  {rowDrop}
  {onColumnDragStart}
  {onColumnDragEnd}
  {onColumnDragOver}
  {onColumnDrop}
  {onRowDragStart}
  {onRowDragEnd}
  {onRowDragOver}
  {onRowDrop}
  {onAddRow}
  {onOpenRowMenu}
  rowHandleSnippet={rowHandleSnippet ? boundRowHandle : undefined}
  addColumnSnippet={addColumnSnippet ? boundAddColumn : undefined}
  sort={activeSort}
  sortAnnouncement={sort.announcement}
  onToggleSort={(columnId) =>
    sort.toggle(columnId, model.columns, model.rows.length)}
  {showLayoutControls}
/>
