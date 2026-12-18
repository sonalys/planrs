<script lang="ts">
  import {
    createTable,
    tableFeatures,
    type ColumnDef,
  } from '@tanstack/svelte-table'
  import ViewTableBlock from '@/lib/components/table/ViewTableBlock.svelte'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'

  interface Props {
    config: TableSectionConfig
    status: 'idle' | 'loading' | 'ready' | 'error'
    error: string
    tableId?: string
  }

  let { config, status, error, tableId }: Props = $props()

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

<ViewTableBlock {table} {config} {status} {error} {tableId} />
