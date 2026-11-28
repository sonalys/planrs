<script lang="ts">
  import {
    type CellContext,
    type HeaderContext,
    tableFeatures,
  } from '@tanstack/svelte-table'
  import LocalTableView from '../lib/components/table/LocalTableView.svelte'
  import type { TableRowConfig, TableSectionConfig } from '../lib/models/types'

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

{#snippet actionsSnippet(_args: {
  sectionId: string
  context: CellContext<typeof features, TableRowConfig, unknown>
})}
  <span>actions</span>
{/snippet}

{#snippet toolsHeaderSnippet()}
  <span>tools</span>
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
  {actionsSnippet}
  {toolsHeaderSnippet}
/>
