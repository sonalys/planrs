<script lang="ts">
  import type { CellContext, HeaderContext } from "@tanstack/svelte-table";
  import PageTableAddColumn from "@/lib/components/app/PageTableAddColumn.svelte";
  import PageTableCell from "@/lib/components/app/PageTableCell.svelte";
  import PageTableColumnEditor from "@/lib/components/app/PageTableColumnEditor.svelte";
  import PageTableColumnHeader from "@/lib/components/app/PageTableColumnHeader.svelte";
  import PageTableRowActions from "@/lib/components/app/PageTableRowActions.svelte";
  import LocalTableView from "@/lib/components/table/LocalTableView.svelte";
  import { blockTableConfig } from "@/lib/app/page/blockTables.svelte";
  import {
    activateTableSection,
    createPageTableCellHandlers,
    tableCellsState,
    tableFeatureSet,
  } from "@/lib/app/page/tableCells.svelte";
  import {
    addTableRow,
    openTableRowMenu,
  } from "@/lib/app/page/tableRows.svelte";
  import { pageTableSortLookups } from "@/lib/app/page/tableSort.svelte";
  import { installArrowTrail } from "@/lib/navigation/arrowTrail";
  import type { ColumnId } from "@/lib/models/ids";
  import type {
    TableColumnConfig,
    TableRowConfig,
    TableSectionConfig,
  } from "@/lib/models/types";
  import { setTableBodyEventHandlers } from "@/lib/table/tableBodyEvents";

  interface Props {
    sectionId: string;
    pageWidth?: number;
    mainHeight?: number;
    pageCanWrite?: boolean;
  }

  let {
    sectionId,
    pageWidth = 480,
    mainHeight = 320,
    pageCanWrite = true,
  }: Props = $props();

  setTableBodyEventHandlers(createPageTableCellHandlers());

  const config = $derived(blockTableConfig(sectionId));
  let pageEl = $state<HTMLElement | null>(null);

  $effect(() => {
    if (!pageEl) return;
    return installArrowTrail(pageEl);
  });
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

<div class="app-shell">
  <main
    class="main"
    style:height={`${mainHeight}px`}
    style:overflow-y="auto"
    style:overflow-x="hidden"
  >
    <div class="page-shell">
      <article
        class="page"
        bind:this={pageEl}
        style:width={`${pageWidth}px`}
        style:padding="16px"
      >
        <section
          class="block table-block page-block"
          data-page-section={sectionId}
        >
          <div
            class="page-block-content"
            data-focus-key={sectionId}
            onpointerdowncapture={() => activateTableSection(sectionId)}
            onfocusincapture={() => activateTableSection(sectionId)}
          >
            <LocalTableView
              {sectionId}
              {config}
              {pageCanWrite}
              dragEnabled={pageCanWrite && tableCellsState.tableCellEdit === null}
              columnDrag={null}
              columnDrop={null}
              rowDrag={null}
              rowDrop={null}
              onColumnDragStart={() => {}}
              onColumnDragEnd={() => {}}
              onColumnDragOver={() => {}}
              onColumnDrop={() => {}}
              onRowDragStart={() => {}}
              onRowDragEnd={() => {}}
              onRowDragOver={() => {}}
              onRowDrop={() => {}}
              onAddRow={(options) => addTableRow(sectionId, options)}
              onOpenRowMenu={(rowRef, point) =>
                openTableRowMenu(sectionId, rowRef, { point })}
              {headerSnippet}
              {cellSnippet}
              {rowHandleSnippet}
              {addColumnSnippet}
              sortLookups={pageTableSortLookups()}
            />
          </div>
        </section>
        <PageTableColumnEditor />
      </article>
    </div>
  </main>
</div>
