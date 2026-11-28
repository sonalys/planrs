<script lang="ts">
  import { FlexRender } from '@tanstack/svelte-table'
  import type { Table_Core } from '@tanstack/table-core'
  import type { TableRowConfig, TableSectionConfig } from '../../models/types'

  // biome-ignore lint/complexity/noBannedTypes: `{}` is the empty feature map for the table core.
  type WorkspaceTable = Table_Core<{}, TableRowConfig>

  interface Props {
    table: WorkspaceTable
    config: TableSectionConfig | null
    status: 'idle' | 'loading' | 'ready' | 'error'
    error: string
  }

  let { table, config, status, error }: Props = $props()
</script>

{#if status === 'error'}
  <p class="muted small">{error}</p>
{:else if config}
  <div class="data-table-wrap">
    <table class="data-table">
      <thead>
        {#each table.getHeaderGroups() as group (group.id)}
          <tr>
            {#each group.headers as header (header.id)}
              {#if !header.isPlaceholder}
                <th>
                  <FlexRender {header} />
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
