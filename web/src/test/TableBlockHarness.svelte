<script lang="ts">
  import {
    createTable,
    tableFeatures,
    type ColumnDef,
  } from '@tanstack/svelte-table'
  import TableBlock from '../lib/TableBlock.svelte'
  import type { ColumnId, TableRowKey } from '../lib/ids'
  import type { TableRowConfig, TableSectionConfig } from '../lib/types'

  interface Props {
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
  }

  let {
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
  }: Props = $props()

  const features = tableFeatures({})
  const columns = $derived<Array<ColumnDef<typeof features, TableRowConfig>>>(
    config.columns.map((column) => ({
      id: column.id,
      header: () => column.name,
      cell: (context) => `Cell ${context.row.index + 1}`,
    })),
  )
  const table = createTable({
    features,
    get columns() {
      return columns
    },
    get data() {
      return config.rows
    },
  })
</script>

<TableBlock
  {table}
  {pageCanWrite}
  {columnDrag}
  {columnDrop}
  {rowDrag}
  {rowDrop}
  {onColumnDragOver}
  {onColumnDrop}
  {onRowDragOver}
  {onRowDrop}
/>
