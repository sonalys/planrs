<script lang="ts">
  import { FlexRender } from '@tanstack/svelte-table'
  import type { Table_Core } from '@tanstack/table-core'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'
  import { untrack } from 'svelte'
  import ColumnResizer from './ColumnResizer.svelte'
  import { ColumnResize } from '@/lib/table/columnResize.svelte'
  import { columnLayout } from '@/lib/table/columnWidths'

  // biome-ignore lint/complexity/noBannedTypes: `{}` is the empty feature map for the table core.
  type WorkspaceTable = Table_Core<{}, TableRowConfig>

  interface Props {
    table: WorkspaceTable
    config: TableSectionConfig | null
    status: 'idle' | 'loading' | 'ready' | 'error'
    error: string
    /** Identifies this view for the column widths remembered on the device. */
    tableId?: string
  }

  let { table, config, status, error, tableId }: Props = $props()

  // A view block keeps its own widths, apart from the table it shows.
  const resize = new ColumnResize(untrack(() => tableId))
  let layout = $derived(
    columnLayout(
      resize.widths,
      (config?.columns ?? []).map((column) => column.id),
      false,
    ),
  )
</script>

{#if status === 'error'}
  <p class="muted small">{error}</p>
{:else if config}
  <!-- The wrapper only listens for the column width keys of its cells and
       headers; it is not a control itself. -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="data-table-wrap"
    class:resizing={resize.active !== null}
    use:resize.requests
    onkeydowncapture={(event) =>
      resize.key(event, (columnId) =>
        config?.columns.find((column) => column.id === columnId)?.name ??
        'Column')}
  >
    <span class="table-width-status" role="status">{resize.announcement}</span>
    <!-- The two pixels are the table's own border. -->
    <table
      class="data-table"
      class:fixed-columns={layout.fixed}
      style:width={layout.width === null ? undefined : `${layout.width + 2}px`}
      style:min-width={layout.minWidth === null
        ? undefined
        : `${layout.minWidth + 2}px`}
    >
      <thead>
        {#each table.getHeaderGroups() as group (group.id)}
          <tr>
            {#each group.headers as header (header.id)}
              {#if !header.isPlaceholder}
                <th
                  data-column-id={header.column.id}
                  aria-keyshortcuts="Alt+Shift+ArrowLeft Alt+Shift+ArrowRight Alt+Shift+Home"
                  style:width={resize.widths[header.column.id] === undefined
                    ? undefined
                    : `${resize.widths[header.column.id]}px`}
                >
                  <FlexRender {header} />
                  <ColumnResizer
                    {resize}
                    columnId={header.column.id}
                    name={config.columns.find(
                      (column) => column.id === header.column.id,
                    )?.name ?? ''}
                  />
                </th>
              {/if}
            {/each}
          </tr>
        {/each}
      </thead>
      <tbody>
        {#each table.getRowModel().rows as row (row.id)}
          <tr>
            {#each row.getAllCells() as cell (cell.id)}
              <td>
                <FlexRender {cell} />
              </td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{:else}
  <p class="muted small">Loading linked table…</p>
{/if}
