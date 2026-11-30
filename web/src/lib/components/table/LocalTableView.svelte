<script lang="ts">
  import {
    type CellContext,
    type ColumnDef,
    createTable,
    type HeaderContext,
    renderSnippet,
    tableFeatures,
  } from '@tanstack/svelte-table'
  import type { Snippet } from 'svelte'
  import type { ColumnId, TableRowKey } from '@/lib/models/ids'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'
  import TableBlock from './TableBlock.svelte'

  const features = tableFeatures({})

  interface Props {
    sectionId: string
    config: TableSectionConfig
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
    headerSnippet: Snippet<
      [
        {
          sectionId: string
          config: TableSectionConfig
          context: HeaderContext<typeof features, TableRowConfig, unknown>
        },
      ]
    >
    cellSnippet: Snippet<
      [
        {
          sectionId: string
          config: TableSectionConfig
          context: CellContext<typeof features, TableRowConfig, unknown>
        },
      ]
    >
    actionsSnippet: Snippet<
      [
        {
          sectionId: string
          context: CellContext<typeof features, TableRowConfig, unknown>
        },
      ]
    >
    toolsHeaderSnippet: Snippet<[{ sectionId: string }]>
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
  }: Props = $props()

  const columns = $derived.by(() => {
    const result: Array<ColumnDef<typeof features, TableRowConfig>> =
      config.columns.map((column) => ({
        id: column.id,
        header: (context) =>
          renderSnippet(headerSnippet, { sectionId, config, context }),
        cell: (context) =>
          renderSnippet(cellSnippet, { sectionId, config, context }),
      }))
    if (pageCanWrite) {
      result.push({
        id: '__tools',
        header: () => renderSnippet(toolsHeaderSnippet, { sectionId }),
        cell: (context) => renderSnippet(actionsSnippet, { sectionId, context }),
      })
    }
    return result
  })

  // Rows are identified by the document they point at, so a row keeps its DOM,
  // focus, and open editor when it is reordered. A repeated reference (possible
  // in a concurrently edited document) falls back to a positional id so keys
  // stay unique.
  const firstRowIndex = $derived.by(() => {
    const result = new Map<TableRowKey, number>()
    config.rows.forEach((row, index) => {
      if (!result.has(row.$ref)) result.set(row.$ref, index)
    })
    return result
  })

  const table = createTable({
    features,
    get columns() {
      return columns
    },
    get data() {
      return config.rows
    },
    getRowId: (row, index) =>
      firstRowIndex.get(row.$ref) === index
        ? row.$ref
        : `${row.$ref}#${index}`,
  })
</script>

<TableBlock
  {table}
  tableId={sectionId}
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
/>
