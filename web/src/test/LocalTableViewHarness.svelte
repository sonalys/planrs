<script lang="ts">
  import {
    type CellContext,
    type HeaderContext,
    tableFeatures,
  } from '@tanstack/svelte-table'
  import LocalTableView from '@/lib/components/table/LocalTableView.svelte'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'

  interface Props {
    config: TableSectionConfig
    sectionId?: string
    pageCanWrite?: boolean
  }

  let {
    config,
    sectionId = 'section-one',
    pageCanWrite = false,
  }: Props = $props()
  const features = tableFeatures({})
</script>

{#snippet headerSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: HeaderContext<typeof features, TableRowConfig, unknown>
})}
  <span>
    {args.config.columns.find(
      (column) => column.id === args.context.column.id,
    )?.name}
  </span>
{/snippet}

{#snippet cellSnippet(args: {
  sectionId: string
  config: TableSectionConfig
  context: CellContext<typeof features, TableRowConfig, unknown>
})}
  <span>{args.sectionId} cell {args.context.row.index + 1}</span>
{/snippet}

{#snippet rowHandleSnippet(args: {
  sectionId: string
  row: TableRowConfig
})}
  <span>handle {args.row.id}</span>
{/snippet}

{#snippet addColumnSnippet(args: { sectionId: string })}
  <span>add-column {args.sectionId}</span>
{/snippet}

<LocalTableView
  {sectionId}
  {config}
  {pageCanWrite}
  dragEnabled={false}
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
  {headerSnippet}
  {cellSnippet}
  {rowHandleSnippet}
  {addColumnSnippet}
/>
