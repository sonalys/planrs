<script lang="ts">
  import type { Snippet } from 'svelte'
  import { FlexRender } from '@tanstack/svelte-table'
  import type { Table_Core } from '@tanstack/table-core'
  import type {
    ColumnId,
    TableRowKey,
  } from './ids'
  import type { TableRowConfig, TableSectionConfig } from './types'

  type WorkspaceTable = Table_Core<{}, TableRowConfig>

  interface Props {
    table: WorkspaceTable
    config: TableSectionConfig
    pageCanWrite: boolean
    columnDrag: ColumnId | null
    columnDrop: { columnId: string; after: boolean } | null
    rowDrag: TableRowKey | null
    rowDrop: { rowRef: TableRowKey; after: boolean } | null
    onColumnDragOver: (event: DragEvent, columnId: string) => void
    onColumnDrop: (event: DragEvent, columnId: string) => void
    onRowDragOver: (event: DragEvent, rowRef: TableRowKey) => void
    onRowDrop: (event: DragEvent, rowRef: TableRowKey) => void
    onAddRow: () => void
    onOpenRowSearch: () => void
    rowSearchPanel: Snippet
  }

  let {
    table,
    config,
    pageCanWrite,
    columnDrag,
    columnDrop,
    rowDrag,
    rowDrop,
    onColumnDragOver,
    onColumnDrop,
    onRowDragOver,
    onRowDrop,
    onAddRow,
    onOpenRowSearch,
    rowSearchPanel,
  }: Props = $props()
</script>

<div class="data-table-wrap">
  <table class="data-table">
    <thead>
      {#each table.getHeaderGroups() as group (group.id)}
        <tr>
          {#each group.headers as header (header.id)}
            {#if !header.isPlaceholder}
              <th
                class:table-tools-head={header.column.id === '__tools'}
                class:dragging={columnDrag === header.column.id}
                class:drop-before={columnDrop?.columnId === header.column.id &&
                  !columnDrop.after}
                class:drop-after={columnDrop?.columnId === header.column.id &&
                  columnDrop.after}
                ondragover={pageCanWrite
                  ? (event) => onColumnDragOver(event, header.column.id)
                  : undefined}
                ondrop={pageCanWrite
                  ? (event) => onColumnDrop(event, header.column.id)
                  : undefined}
              >
                <FlexRender {header} />
              </th>
            {/if}
          {/each}
        </tr>
      {/each}
    </thead>
    <tbody>
      {#each table.getRowModel().rows as row (row.id)}
        <tr
          class:dragging={rowDrag === row.original.$ref}
          class:drop-before={rowDrop?.rowRef === row.original.$ref &&
            !rowDrop.after}
          class:drop-after={rowDrop?.rowRef === row.original.$ref &&
            rowDrop.after}
          ondragover={pageCanWrite
            ? (event) => onRowDragOver(event, row.original.$ref)
            : undefined}
          ondrop={pageCanWrite
            ? (event) => onRowDrop(event, row.original.$ref)
            : undefined}
        >
          {#each row.getAllCells() as cell (cell.id)}
            <td class:table-tools-cell={cell.column.id === '__tools'}>
              <FlexRender {cell} />
            </td>
          {/each}
          {#if row.getAllCells().length === 0}
            <td class="table-empty-row-cell"></td>
          {/if}
        </tr>
      {/each}
      {#if pageCanWrite}
        <tr class="table-ghost-row">
          <td
            class="table-ghost-row-cell"
            colspan={Math.max(1, config.columns.length + 1)}
          >
            <div class="table-ghost-row-actions">
              <button type="button" class="table-ghost-add" onclick={onAddRow}>
                + New row
              </button>
              <button
                type="button"
                class="table-ghost-link"
                data-table-link-row
                title="Link an existing page as a row"
                aria-label="Link an existing page as a row"
                onclick={onOpenRowSearch}
              >
                # Link page
              </button>
            </div>
          </td>
        </tr>
      {/if}
    </tbody>
  </table>
</div>
{@render rowSearchPanel()}
