<script lang="ts">
  import { FlexRender } from '@tanstack/svelte-table'
  import type { Table_Core } from '@tanstack/table-core'
  import type {
    ColumnId,
    TableRowKey,
  } from './ids'
  import type { TableRowConfig } from './types'

  // biome-ignore lint/complexity/noBannedTypes: `{}` is the empty feature map for the table core.
  type WorkspaceTable = Table_Core<{}, TableRowConfig>

  interface Props {
    table: WorkspaceTable
    pageCanWrite: boolean
    dragEnabled: boolean
    columnDrag: ColumnId | null
    columnDrop: { columnId: string; after: boolean } | null
    rowDrag: TableRowKey | null
    rowDrop: { rowRef: TableRowKey; after: boolean } | null
    onColumnDragStart: (event: DragEvent, columnId: string) => void
    onColumnDragEnd: () => void
    onColumnDragOver: (event: DragEvent, columnId: string) => void
    onColumnDrop: (event: DragEvent, columnId: string) => void
    onRowDragStart: (event: DragEvent, rowRef: TableRowKey) => void
    onRowDragEnd: () => void
    onRowDragOver: (event: DragEvent, rowRef: TableRowKey) => void
    onRowDrop: (event: DragEvent, rowRef: TableRowKey) => void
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
                draggable={dragEnabled && header.column.id !== '__tools'}
                data-touch-drag={dragEnabled && header.column.id !== '__tools'
                  ? 'hold'
                  : undefined}
                ondragstart={dragEnabled && header.column.id !== '__tools'
                  ? (event) => onColumnDragStart(event, header.column.id)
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
          draggable={dragEnabled}
          data-touch-drag={dragEnabled ? 'hold' : undefined}
          data-table-row-ref={row.original.$ref}
          ondragstart={dragEnabled
            ? (event) => onRowDragStart(event, row.original.$ref)
            : undefined}
          ondragend={dragEnabled ? onRowDragEnd : undefined}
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
    </tbody>
  </table>
</div>

