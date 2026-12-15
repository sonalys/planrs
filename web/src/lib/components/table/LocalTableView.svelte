<script lang="ts">
  import {
    type CellContext,
    type ColumnDef,
    createTable,
    type HeaderContext,
    renderSnippet,
    tableFeatures,
  } from "@tanstack/svelte-table";
  import type { Snippet } from "svelte";
  import type { ColumnId, TableRowKey } from "@/lib/models/ids";
  import type { TableRowConfig, TableSectionConfig } from "@/lib/models/types";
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
    onAddRow?: () => void;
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
          context: CellContext<typeof features, TableRowConfig, unknown>;
        },
      ]
    >;
    actionsSnippet: Snippet<
      [
        {
          sectionId: string;
          context: CellContext<typeof features, TableRowConfig, unknown>;
        },
      ]
    >;
    toolsHeaderSnippet: Snippet<[{ sectionId: string }]>;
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
    headerSnippet,
    cellSnippet,
    actionsSnippet,
    toolsHeaderSnippet,
  }: Props = $props();

  const columnKey = $derived(
    config.columns.map((column) => column.id).join("\0"),
  );
  let lastColumnNames: Record<string, string> = {};
  const columnNames = $derived.by(() => {
    const cols = config.columns;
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
  const columns = $derived.by(() => {
    const ids = columnKey === "" ? [] : columnKey.split("\0");
    const writable = pageCanWrite;
    const header = headerSnippet;
    const cell = cellSnippet;
    const toolsHeader = toolsHeaderSnippet;
    const actions = actionsSnippet;
    const result: Array<ColumnDef<typeof features, TableRowConfig>> = ids.map(
      (id) => ({
        id,
        header: (context) =>
          renderSnippet(header, {
            get sectionId() {
              return sectionId;
            },
            get config() {
              return config;
            },
            context,
          }),
        cell: (context) =>
          renderSnippet(cell, {
            get sectionId() {
              return sectionId;
            },
            get config() {
              return config;
            },
            context,
          }),
      }),
    );
    if (writable) {
      result.push({
        id: "__tools",
        header: () =>
          renderSnippet(toolsHeader, {
            get sectionId() {
              return sectionId;
            },
          }),
        cell: (context) =>
          renderSnippet(actions, {
            get sectionId() {
              return sectionId;
            },
            context,
          }),
      });
    }
    return result;
  });
  const firstRowIndex = $derived.by(() => {
    const result = new Map<TableRowKey, number>();
    config.rows.forEach((row, index) => {
      if (!result.has(row.id)) result.set(row.id, index);
    });
    return result;
  });

  const table = createTable({
    features,
    get columns() {
      return columns;
    },
    get data() {
      return config.rows;
    },
    getRowId: (row, index) =>
      firstRowIndex.get(row.id) === index ? row.id : `${row.id}#${index}`,
  });
</script>

<TableBlock
  {table}
  tableId={sectionId}
  {columnNames}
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
/>
