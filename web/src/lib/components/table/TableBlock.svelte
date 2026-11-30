<script lang="ts">
  import { FlexRender } from '@tanstack/svelte-table'
  import type { Table_Core } from '@tanstack/table-core'
  import type {
    ColumnId,
    TableRowKey,
  } from '@/lib/models/ids'
  import type { TableRowConfig } from '@/lib/models/types'
  import { isNoopReorder } from '@/lib/drag/reorder'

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
    onAddRow?: () => void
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
  }: Props = $props()

  function columnDropSide(columnId: string): 'before' | 'after' | null {
    if (!columnDrop || columnDrop.columnId !== columnId || !columnDrag) {
      return null
    }
    const columns = table.getAllLeafColumns()
    const sourceIndex = columns.findIndex((column) => column.id === columnDrag)
    const targetIndex = columns.findIndex((column) => column.id === columnId)
    if (isNoopReorder(sourceIndex, targetIndex, columnDrop.after)) return null
    return columnDrop.after ? 'after' : 'before'
  }

  function rowDropSide(rowRef: TableRowKey): 'before' | 'after' | null {
    if (!rowDrop || rowDrop.rowRef !== rowRef || !rowDrag) return null
    const rows = table.getRowModel().rows
    const sourceIndex = rows.findIndex((row) => row.original.$ref === rowDrag)
    const targetIndex = rows.findIndex((row) => row.original.$ref === rowRef)
    if (isNoopReorder(sourceIndex, targetIndex, rowDrop.after)) return null
    return rowDrop.after ? 'after' : 'before'
  }
</script>

<div class="data-table-wrap">
  <table class="data-table">
    <thead>
      {#each table.getHeaderGroups() as group (group.id)}
        <tr>
          {#each group.headers as header (header.id)}
            {#if !header.isPlaceholder}
              {@const dropSide = columnDropSide(header.column.id)}
              <th
                class:table-tools-head={header.column.id === '__tools'}
                class:dragging={columnDrag === header.column.id}
                class:drop-before={dropSide === 'before'}
                class:drop-after={dropSide === 'after'}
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
        {@const dropSide = rowDropSide(row.original.$ref)}
        {#if dropSide === 'before'}
          <tr class="table-drop-placeholder" aria-hidden="true">
            <td colspan={row.getAllCells().length}></td>
          </tr>
        {/if}
        <!-- The row is not a native drag source so mouse presses in a cell keep
             selecting text; the gutter grip starts native drags and the hold
             marker keeps the touch path. -->
        <tr
          class:dragging={rowDrag === row.original.$ref}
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
        {#if dropSide === 'after'}
          <tr class="table-drop-placeholder" aria-hidden="true">
            <td colspan={row.getAllCells().length}></td>
          </tr>
        {/if}
      {/each}
    </tbody>
  </table>
</div>
{#if pageCanWrite && onAddRow}
  <button
    type="button"
    class="table-ghost-add table-add-row"
    title="Add row"
    aria-label="Add row"
    onclick={onAddRow}
  >
    +
  </button>
{/if}
