<script lang="ts">
  import type { CellContext, HeaderContext } from "@tanstack/svelte-table";
  import PageTableAddColumn from "@/lib/components/app/PageTableAddColumn.svelte";
  import PageTableCell from "@/lib/components/app/PageTableCell.svelte";
  import PageTableColumnHeader from "@/lib/components/app/PageTableColumnHeader.svelte";
  import PageTableRowActions from "@/lib/components/app/PageTableRowActions.svelte";
  import PageViewTableCell from "@/lib/components/app/PageViewTableCell.svelte";
  import LinkedTableView from "@/lib/components/table/LinkedTableView.svelte";
  import LocalTableView from "@/lib/components/table/LocalTableView.svelte";
  import { blockTableConfig } from "@/lib/app/page/blockTables.svelte";
  import {
    activateTableSection,
    createPageTableCellHandlers,
    tableCellsState,
    tableFeatureSet,
  } from "@/lib/app/page/tableCells.svelte";
  import {
    beginTableColumnDrag,
    dragOverTableColumn,
    dropTableColumn,
    endTableColumnDrag,
    tableColumnsState,
  } from "@/lib/app/page/tableColumns.svelte";
  import {
    addTableRow,
    beginTableRowDrag,
    dragOverTableRow,
    dropTableRow,
    endTableRowDrag,
    openTableRowMenu,
    tableRowsState,
  } from "@/lib/app/page/tableRows.svelte";
  import { pageTableSortLookups } from "@/lib/app/page/tableSort.svelte";
  import type { CanvasEmbedContext } from "@/lib/models/canvas/canvasBlock";
  import type { ColumnId } from "@/lib/models/ids";
  import type {
    TableColumnConfig,
    TableRowConfig,
    TableSectionConfig,
  } from "@/lib/models/types";
  import { setTableBodyEventHandlers } from "@/lib/table/tableBodyEvents";
  import { keepWheelInContent } from "./embedScroll";

  let { ctx }: { ctx: CanvasEmbedContext } = $props();
  setTableBodyEventHandlers(createPageTableCellHandlers());

  const id = $derived(ctx.objectId as string);
  const readOnly = $derived(!ctx.canWrite);
  const config = $derived(blockTableConfig(id));
  const name = $derived(ctx.text.trim() || "Table");
</script>

{#snippet headerSnippet(args: {
  sectionId: string;
  config: TableSectionConfig;
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>;
})}
  <PageTableColumnHeader config={args.config} context={args.context} />
{/snippet}

{#snippet addColumnSnippet(args: { sectionId: string })}
  <PageTableAddColumn sectionId={args.sectionId} />
{/snippet}

{#snippet rowHandleSnippet(args: {
  sectionId: string;
  row: TableRowConfig;
  firstColumnId: ColumnId | null;
  sorted: boolean;
})}
  <PageTableRowActions
    sectionId={args.sectionId}
    row={args.row}
    firstColumnId={args.firstColumnId}
    sorted={args.sorted}
  />
{/snippet}

{#snippet cellSnippet(args: {
  sectionId: string;
  config: TableSectionConfig;
  column?: TableColumnConfig;
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>;
})}
  <PageTableCell
    sectionId={args.sectionId}
    config={args.config}
    column={args.column}
    context={args.context}
  />
{/snippet}

{#snippet readOnlyHeaderSnippet(args: {
  config: TableSectionConfig;
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>;
})}
  <PageTableColumnHeader config={args.config} context={args.context} readOnly />
{/snippet}

{#snippet readOnlyCellSnippet(args: {
  config: TableSectionConfig;
  column?: TableColumnConfig;
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>;
})}
  <PageViewTableCell
    config={args.config}
    column={args.column}
    context={args.context}
  />
{/snippet}

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<section
  class="canvas-table-embed"
  data-canvas-embed="table"
  data-page-section={id}
  aria-label={name}
  tabindex="0"
  use:keepWheelInContent
  onpointerdowncapture={!readOnly ? () => activateTableSection(id) : undefined}
  onfocusincapture={!readOnly ? () => activateTableSection(id) : undefined}
>
  {#if !readOnly}
    <LocalTableView
      sectionId={id}
      {config}
      pageCanWrite={true}
      dragEnabled={tableCellsState.tableCellEdit === null}
      columnDrag={tableColumnsState.tableColumnDrag}
      columnDrop={tableColumnsState.tableColumnDrop}
      rowDrag={tableRowsState.tableRowDragSection === id
        ? tableRowsState.tableRowDrag
        : null}
      rowDrop={tableRowsState.tableRowDragSection === id
        ? tableRowsState.tableRowDrop
        : null}
      onColumnDragStart={(event, columnId) =>
        beginTableColumnDrag(event, columnId as ColumnId)}
      onColumnDragEnd={endTableColumnDrag}
      onColumnDragOver={(event, columnId) =>
        dragOverTableColumn(event, columnId)}
      onColumnDrop={(event, columnId) => dropTableColumn(event, columnId)}
      onRowDragStart={(event, rowRef) => beginTableRowDrag(event, rowRef)}
      onRowDragEnd={endTableRowDrag}
      onRowDragOver={(event, rowRef) => dragOverTableRow(event, rowRef)}
      onRowDrop={(event, rowRef) => dropTableRow(event, rowRef)}
      onAddRow={(options) => addTableRow(id, options)}
      onOpenRowMenu={(rowRef, point) => openTableRowMenu(id, rowRef, { point })}
      {headerSnippet}
      {cellSnippet}
      {rowHandleSnippet}
      {addColumnSnippet}
      sortLookups={pageTableSortLookups()}
      showLayoutControls={false}
    />
  {:else}
        <LinkedTableView
      {config}
      status="ready"
      error=""
      tableId={id}
      headerSnippet={readOnlyHeaderSnippet}
      cellSnippet={readOnlyCellSnippet}
      sortLookups={pageTableSortLookups()}
    />
  {/if}
</section>

<style>
  .canvas-table-embed {
    display: block;
    box-sizing: border-box;
    inline-size: 100%;
    block-size: 100%;
    overflow: auto;
    overscroll-behavior: contain;
    background: var(--page);
  }

  .canvas-table-embed:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .canvas-table-embed :global(.table-block-frame) {
    inline-size: var(--table-frame-width, 100%);
    max-inline-size: none;
    margin-inline: 0;
  }

  .canvas-table-embed :global(.data-table-wrap) {
    inline-size: auto;
    margin: 0;
    padding: 0;
    overflow: visible;
  }

  .canvas-table-embed :global(.data-table) {
    border: 0;
    border-radius: 0;
  }

  .canvas-table-embed :global(.data-table :is(th, td)) {
    border-radius: 0;
  }

  .canvas-table-embed :global(.data-table-shell::before),
  .canvas-table-embed :global(.data-table-shell::after) {
    display: none;
  }

  .canvas-table-embed :global(.data-table thead th) {
    position: sticky;
    inset-block-start: 0;
    z-index: 4;
    background: color-mix(in srgb, var(--bg) 70%, var(--page));
  }

  .canvas-table-embed :global(.table-row-drag) {
    inset-inline-start: 1px;
    inline-size: 10px;
  }

  .canvas-table-embed
    :global(.data-table tbody td:first-child > .table-cell) {
    padding-inline-start: 14px;
  }

  @media (hover: none), (pointer: coarse) {
    .canvas-table-embed :global(.table-row-drag) {
      display: none;
    }
  }

  .canvas-table-embed :global(.table-footer-actions) {
    margin-top: 0;
  }
</style>
