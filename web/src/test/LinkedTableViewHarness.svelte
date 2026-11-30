<script lang="ts">
  import {
    type CellContext,
    type HeaderContext,
    tableFeatures,
  } from '@tanstack/svelte-table'
  import LinkedTableView from '@/lib/components/table/LinkedTableView.svelte'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'

  interface Props {
    config: TableSectionConfig
    status?: 'idle' | 'loading' | 'ready' | 'error'
    error?: string
    tableId?: string
  }

  let { config, status = 'ready', error = '', tableId }: Props = $props()
  const features = tableFeatures({})
</script>

{#snippet headerSnippet(args: {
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
  config: TableSectionConfig
  context: CellContext<typeof features, TableRowConfig, unknown>
})}
  <span>Cell {args.context.row.index + 1}</span>
{/snippet}

<LinkedTableView
  {config}
  {tableId}
  {status}
  {error}
  headerSnippet={headerSnippet}
  cellSnippet={cellSnippet}
/>
