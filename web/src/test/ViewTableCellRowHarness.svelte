<script lang="ts">
  import ViewTableCell from '@/lib/components/table/ViewTableCell.svelte'
  import type { ColumnId, TableRowKey } from '@/lib/models/ids'

  interface Props {
    rowRef: TableRowKey
    columnIds: [ColumnId, ColumnId]
  }

  let { rowRef, columnIds }: Props = $props()
</script>

<table class="data-table">
  <tbody>
    <tr>
      <td>
        <ViewTableCell {rowRef} columnId={columnIds[0]}>
          <span>Short</span>
        </ViewTableCell>
      </td>
      <td>
        <ViewTableCell {rowRef} columnId={columnIds[1]}>
          <span class="tall-cell-content">Tall content</span>
        </ViewTableCell>
      </td>
    </tr>
  </tbody>
</table>

<style>
  .tall-cell-content {
    display: block;
    height: 80px;
  }
</style>
