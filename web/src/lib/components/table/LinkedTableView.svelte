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
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'
  import ViewTableBlock from './ViewTableBlock.svelte'

  const features = tableFeatures({})

  interface Props {
    config: TableSectionConfig | null
    status: 'idle' | 'loading' | 'ready' | 'error'
    error: string
    /** The view block's own id; its column widths are remembered under it. */
    tableId?: string
    headerSnippet: Snippet<
      [
        {
          config: TableSectionConfig
          context: HeaderContext<typeof features, TableRowConfig, unknown>
        },
      ]
    >
    cellSnippet: Snippet<
      [
        {
          config: TableSectionConfig
          context: CellContext<typeof features, TableRowConfig, unknown>
        },
      ]
    >
  }

  let { config, status, error, tableId, headerSnippet, cellSnippet }: Props =
    $props()

  const columns = $derived.by(() => {
    const current = config
    if (!current) {
      return [] as Array<ColumnDef<typeof features, TableRowConfig>>
    }
    return current.columns.map((column) => ({
      id: column.id,
      header: (
        context: HeaderContext<typeof features, TableRowConfig, unknown>,
      ) => renderSnippet(headerSnippet, { config: current, context }),
      cell: (
        context: CellContext<typeof features, TableRowConfig, unknown>,
      ) => renderSnippet(cellSnippet, { config: current, context }),
    }))
  })
  const table = createTable({
    features,
    get columns() {
      return columns
    },
    get data() {
      return config?.rows ?? []
    },
    getRowId: (row, index) => row.id || String(index),
  })
</script>

<ViewTableBlock {table} {config} {status} {error} {tableId} />
