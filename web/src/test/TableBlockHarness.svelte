<script lang="ts">
  import {
    createTable,
    tableFeatures,
    type ColumnDef,
  } from "@tanstack/svelte-table";
  import TableBlock from "@/lib/components/table/TableBlock.svelte";
  import type { ColumnId, TableRowKey } from "@/lib/models/ids";
  import type { TableRowConfig, TableSectionConfig } from "@/lib/models/types";

  interface Props {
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
    onAddRow?: () => void;
    onOpenRowMenu?: (
      rowRef: TableRowKey,
      point: { x: number; y: number },
    ) => void;
    withRowHandle?: boolean;
    hasNoWrap?: boolean;
    tableId?: string;
  }

  let {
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
    withRowHandle = false,
    hasNoWrap = false,
    tableId,
  }: Props = $props();

  const features = tableFeatures({});
  const columns = $derived<Array<ColumnDef<typeof features, TableRowConfig>>>(
    config.columns.map(
      (column): ColumnDef<typeof features, TableRowConfig> => ({
        id: column.id,
        header: () => column.name,
        cell: (context) => `Cell ${context.row.index + 1}`,
      }),
    ),
  );
  const table = createTable({
    features,
    get columns() {
      return columns;
    },
    get data() {
      return config.rows;
    },
  });
</script>

{#snippet rowHandleSnippet(args: { row: TableRowConfig })}
  <button
    type="button"
    class="table-row-drag"
    tabindex="-1"
    draggable={dragEnabled}
    data-touch-drag={dragEnabled ? "immediate" : undefined}
    data-mouse-drag-fallback
    data-table-row-drag={args.row.id}
    aria-label={`Reorder row ${args.row.id}`}
  ></button>
{/snippet}

<TableBlock
  {table}
  {tableId}
  {hasNoWrap}
  columnNames={Object.fromEntries(
    config.columns.map((column) => [column.id, column.name]),
  )}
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
  rowHandleSnippet={withRowHandle ? rowHandleSnippet : undefined}
/>
