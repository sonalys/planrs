<script lang="ts">
  import type { HeaderContext } from '@tanstack/svelte-table'
  import type { TableRowConfig, TableSectionConfig } from '@/lib/models/types'
  import { accessState } from '@/lib/app/core/access.svelte'
  import { tableCellsState, tableFeatureSet } from '@/lib/app/page/tableCells.svelte'
  import {
    handleTableColumnHeaderKeydown,
    tableColumnsState,
    toggleTableColumnMenu,
  } from '@/lib/app/page/tableColumns.svelte'

  let {
    config,
    context,
    readOnly = false,
  }: {
    config: TableSectionConfig
    context: HeaderContext<typeof tableFeatureSet, TableRowConfig, unknown>
    // A view shows its source's columns and cannot change them.
    readOnly?: boolean
  } = $props()

  const column = $derived(
    config.columns.find((entry) => entry.id === context.column.id),
  )
</script>

{#if column}
  <div class="table-column-head">
    {#if accessState.pageCanWrite && !readOnly}
      <!-- The header is one control: a press opens the column's menu, and a
           press that travels drags the column instead (FR-TABLE-049,
           FR-TABLE-053). A mouse drag takes the synthetic path because a
           browser's own drag does not start from a button everywhere. -->
      <button
        type="button"
        class="table-column-button"
        data-table-column={column.id}
        data-mouse-drag-fallback={tableCellsState.tableCellEdit === null ? '' : undefined}
        aria-haspopup="menu"
        aria-expanded={tableColumnsState.tableColumnMenu?.columnId === column.id}
        aria-controls={tableColumnsState.tableColumnMenu?.columnId === column.id
          ? 'table-column-menu'
          : undefined}
        title="Column actions"
        onkeydown={(event) =>
          handleTableColumnHeaderKeydown(event, context.column.id as typeof column.id)}
        onclick={(event) =>
          toggleTableColumnMenu(
            event.currentTarget,
            context.column.id as typeof column.id,
            event.detail === 0,
          )}
      >
        <span class="table-column-name">{column.name}</span>
        <span class="table-column-meta-row">
          <span class="table-column-meta">{column.type}</span>
          <span class="table-column-more" aria-hidden="true">⋯</span>
        </span>
      </button>
    {:else}
      <div class="table-column-button">
        <span class="table-column-name">{column.name}</span>
        <span class="table-column-meta">{column.type}</span>
      </div>
    {/if}
  </div>
{/if}
