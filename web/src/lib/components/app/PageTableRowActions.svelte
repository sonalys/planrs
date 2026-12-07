<script lang="ts">
  import type { CellContext } from '@tanstack/svelte-table'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { TableRowConfig } from '@/lib/models/types'
  import { accessState } from '@/lib/app/access.svelte'
  import {
    tableCellsState,
    tableFeatureSet,
    tableRowLabel,
  } from '@/lib/app/tableCells.svelte'
  import {
    handleTableRowReorderKeydown,
    removeTableRow,
  } from '@/lib/app/tableRows.svelte'

  let { context }: { context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown> } = $props()

  const row = $derived(context.row.original)
</script>

{#if accessState.pageCanWrite}
  <button
    type="button"
    class="table-row-drag table-row-drag-outside"
    tabindex="-1"
    draggable={tableCellsState.tableCellEdit === null}
    data-touch-drag={tableCellsState.tableCellEdit === null ? 'immediate' : undefined}
    data-mouse-drag-fallback
    data-table-row-drag={row.$ref}
    title={`Reorder row ${tableRowLabel(row.$ref)} (Alt+↑/↓)`}
    aria-label={`Reorder row ${tableRowLabel(row.$ref)}`}
    onkeydown={(event) =>
      handleTableRowReorderKeydown(event, context.row.original.$ref)}
  >
    <Icon name="grip" />
  </button>
  <div class="table-row-tools">
    <button
      type="button"
      class="row-action table-row-delete"
      data-touch-drag-ignore
      title="Remove row"
      aria-label="Remove table row"
      onclick={() => void removeTableRow(context.row.original)}
    >
      <Icon name="trash" />
    </button>
  </div>
{/if}
