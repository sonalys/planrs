<script lang="ts">
  import type { ColumnId } from '@/lib/models/ids'
  import type { TableRowConfig } from '@/lib/models/types'
  import { accessState } from '@/lib/app/core/access.svelte'
  import { blockTableConfig } from '@/lib/app/page/blockTables.svelte'
  import {
    tableCellsState,
    tableRowLabel,
  } from '@/lib/app/page/tableCells.svelte'
  import {
    handleTableRowReorderKeydown,
    tableRowsState,
    toggleTableRowMenu,
  } from '@/lib/app/page/tableRows.svelte'

  let {
    sectionId,
    row,
    firstColumnId = null,
  }: {
    sectionId: string
    row: TableRowConfig
    firstColumnId?: ColumnId | null
  } = $props()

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
  const menuOpen = $derived(
    tableRowsState.tableRowMenu?.sectionId === sectionId &&
      tableRowsState.tableRowMenu?.rowRef === row.id,
  )
</script>

{#if accessState.pageCanWrite}
  <button
    type="button"
    class="table-row-drag"
    tabindex="-1"
    draggable={tableCellsState.tableCellEdit === null}
    data-touch-drag={tableCellsState.tableCellEdit === null
      ? 'immediate'
      : undefined}
    data-mouse-drag-fallback
    data-table-row-drag={row.id}
    aria-haspopup="menu"
    aria-expanded={menuOpen}
    aria-controls={menuOpen ? 'table-row-menu' : undefined}
    aria-label={`Reorder row ${label}`}
    onclick={(event) => {
      event.stopPropagation()
      toggleTableRowMenu(
        sectionId,
        row.id,
        event.currentTarget,
        event.detail === 0,
      )
    }}
    onkeydown={(event) =>
      handleTableRowReorderKeydown(event, row.id, sectionId)}
  ></button>
{/if}
