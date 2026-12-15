<script lang="ts">
  import type { CellContext } from '@tanstack/svelte-table'
  import Icon from '@/lib/components/common/Icon.svelte'
  import type { ColumnId } from '@/lib/models/ids'
  import type { TableRowConfig } from '@/lib/models/types'
  import { accessState } from '@/lib/app/core/access.svelte'
  import { blockTableConfig } from '@/lib/app/page/blockTables.svelte'
  import {
    tableCellsState,
    tableFeatureSet,
    tableRowLabel,
  } from '@/lib/app/page/tableCells.svelte'
  import {
    handleTableRowReorderKeydown,
    removeTableRow,
  } from '@/lib/app/page/tableRows.svelte'

  let {
    sectionId,
    context,
  }: {
    sectionId: string
    context: CellContext<typeof tableFeatureSet, TableRowConfig, unknown>
  } = $props()

  const row = $derived(context.row.original)
  const firstColumnId = $derived(
    (context.table
      ?.getAllLeafColumns()
      .find((column) => column.id !== '__tools')?.id as ColumnId | undefined) ??
      null,
  )
  const firstCellValue = $derived(
    firstColumnId ? row.cells[firstColumnId] : undefined,
  )
  const label = $derived(
    firstColumnId
      ? tableRowLabel(row.id, {
          columns: [{ id: firstColumnId, name: '', type: 'string' }],
          rows: [{ id: row.id, cells: { [firstColumnId]: firstCellValue } }],
        })
      : tableRowLabel(row.id, blockTableConfig(sectionId)),
  )
</script>

{#if accessState.pageCanWrite}
  <button
    type="button"
    class="table-row-drag table-row-drag-outside"
    tabindex="-1"
    draggable={tableCellsState.tableCellEdit === null}
    data-touch-drag={tableCellsState.tableCellEdit === null ? 'immediate' : undefined}
    data-mouse-drag-fallback
    data-table-row-drag={row.id}
    aria-label={`Reorder row ${label}`}
    onkeydown={(event) =>
      handleTableRowReorderKeydown(event, context.row.original.id, sectionId)}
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
      onclick={() => void removeTableRow(context.row.original, sectionId)}
    >
      <Icon name="trash" />
    </button>
  </div>
{/if}
