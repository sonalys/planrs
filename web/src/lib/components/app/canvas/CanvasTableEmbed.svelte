<script lang="ts">
  import type { CellContext, HeaderContext } from '@tanstack/svelte-table'
  import PageTableAddColumn from '@/lib/components/app/PageTableAddColumn.svelte'
  import PageTableCell from '@/lib/components/app/PageTableCell.svelte'
  import PageTableColumnHeader from '@/lib/components/app/PageTableColumnHeader.svelte'
  import PageTableRowActions from '@/lib/components/app/PageTableRowActions.svelte'
  import PageViewTableCell from '@/lib/components/app/PageViewTableCell.svelte'
  import LinkedTableView from '@/lib/components/table/LinkedTableView.svelte'
  import LocalTableView from '@/lib/components/table/LocalTableView.svelte'
  import {
    blockTableConfig,
    linkedTablePage,
  } from '@/lib/app/page/blockTables.svelte'
  import { retainViewSource } from '@/lib/app/page/viewSources.svelte'
  import {
    activateTableSection,
    tableCellsState,
    tableFeatureSet,
  } from '@/lib/app/page/tableCells.svelte'
  import {
    beginTableColumnDrag,
    dragOverTableColumn,
    dropTableColumn,
    endTableColumnDrag,
    tableColumnsState,
  } from '@/lib/app/page/tableColumns.svelte'
  import {
    addTableRow,
    beginTableRowDrag,
    dragOverTableRow,
    dropTableRow,
    endTableRowDrag,
    tableRowsState,
  } from '@/lib/app/page/tableRows.svelte'
  import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
  import type { ColumnId } from '@/lib/models/ids'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'
  import { keepWheelInContent } from './embedScroll'

  /**
   * The content of a table block object on a canvas (FR-CANVAS-181,
   * DR-0057): the page's table, edited in place as a table block is
   * (FR-TABLE). The object is a virtual section whose id is its document
   * id, so the table modules find it, save it in the object's `block`
   * property, and make its rows parts of it. It fills the content box and
   * scrolls inside it both ways. A viewer who cannot change it gets the
   * page's read-only table (FR-CANVAS-188).
   */
  let { ctx }: { ctx: CanvasEmbedContext } = $props()

  const id = $derived(ctx.objectId as string)
  // FR-CANVAS-221: an object another page owns is read from that page, kept
  // open while it is shown, and is read only here.
  const linkedPage = $derived(ctx.inView ? null : linkedTablePage(id))
  $effect(() => {
    if (linkedPage) return retainViewSource(linkedPage)
  })
  const readOnly = $derived(!ctx.canWrite || linkedPage !== null)
  const config = $derived(blockTableConfig(id))
  const name = $derived(ctx.text.trim() || 'Table')
</script>

{#snippet headerSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageTableColumnHeader config={args.config} context={args.context} />
{/snippet}

{#snippet toolsHeaderSnippet(args: { sectionId: string })}
  <PageTableAddColumn sectionId={args.sectionId} />
{/snippet}

{#snippet actionsSnippet(args: {
  sectionId: string
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageTableRowActions sectionId={args.sectionId} context={args.context} />
{/snippet}

{#snippet cellSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageTableCell
    sectionId={args.sectionId}
    config={args.config}
    context={args.context}
  />
{/snippet}

{#snippet readOnlyHeaderSnippet(args: {
  config: TableSectionConfig
  context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageTableColumnHeader config={args.config} context={args.context} readOnly />
{/snippet}

{#snippet readOnlyCellSnippet(args: {
  config: TableSectionConfig
  context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
})}
  <PageViewTableCell config={args.config} context={args.context} />
{/snippet}

<!-- The scroll box is a named region the keyboard can reach and scroll; the
     element names the virtual section, so the table's own focus moves stay
     inside this table (DR-0057). -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<section
  class="canvas-table-embed"
  data-canvas-embed="table"
  data-page-section={id}
  aria-label={name}
  tabindex="0"
  use:keepWheelInContent
  onpointerdowncapture={!readOnly
    ? () => activateTableSection(id)
    : undefined}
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
      onAddRow={() => addTableRow(id)}
      {headerSnippet}
      {cellSnippet}
      {actionsSnippet}
      {toolsHeaderSnippet}
    />
  {:else}
    <!-- FR-CANVAS-188: the page's read-only table, as a view shows one. -->
    <LinkedTableView
      {config}
      status="ready"
      error=""
      tableId={id}
      headerSnippet={readOnlyHeaderSnippet}
      cellSnippet={readOnlyCellSnippet}
    />
  {/if}
</section>

<style>
  /* FR-CANVAS-181: the table fills the content box from edge to edge, and
     the box scrolls both ways when the table is larger. */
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

  /* On the page the table reaches into the margin for its row grips; here
     the box is the whole of it, and the box scrolls rather than the table. */
  .canvas-table-embed :global(.data-table-wrap) {
    inline-size: auto;
    margin: 0;
    padding: 0;
    overflow: visible;
  }

  /* The box draws the frame; the table needs no border or corners of its
     own. */
  .canvas-table-embed :global(.data-table) {
    border: 0;
    border-radius: 0;
  }

  .canvas-table-embed :global(.data-table :is(th, td)) {
    border-radius: 0;
  }

  /* Column names stay in sight while the rows scroll under them. */
  .canvas-table-embed :global(.data-table thead th) {
    position: sticky;
    inset-block-start: 0;
    z-index: 2;
    background: color-mix(in srgb, var(--bg) 70%, var(--page));
  }

  /* The row grip sits in the row's tools cell, beside its remove action,
     instead of hanging in a gutter past the table's edge. */
  .canvas-table-embed :global(.data-table .table-tools-cell) {
    inline-size: 52px;
    min-inline-size: 52px;
    white-space: nowrap;
  }

  .canvas-table-embed :global(.table-row-drag-outside) {
    position: static;
    display: inline-grid;
    inline-size: 18px;
    block-size: 22px;
    border: 0;
    border-radius: 4px;
    vertical-align: middle;
  }

  .canvas-table-embed :global(.table-tools-cell .table-row-tools) {
    display: inline-flex;
    vertical-align: middle;
  }

  /* Touch holds a row to drag it, as on the page; the grip only gets in the
     way there. */
  @media (hover: none), (pointer: coarse) {
    .canvas-table-embed :global(.table-row-drag-outside) {
      display: none;
    }
  }

  .canvas-table-embed :global(.table-add-row) {
    inline-size: 100%;
  }
</style>
