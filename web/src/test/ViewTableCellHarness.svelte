<script lang="ts">
  import ViewTableCell from '@/lib/components/table/ViewTableCell.svelte'
  import type { ColumnId, TableRowKey } from '@/lib/models/ids'
  import type { TableCellDirection } from '@/lib/table/tableCells'

  interface Props {
    rowRef: TableRowKey
    columnId: ColumnId
    onOpenReference?: () => void
    remoteSelectionColor?: string | null
    onNavigate?: (direction: TableCellDirection, cell: HTMLElement) => void
  }

  let {
    rowRef,
    columnId,
    onOpenReference,
    remoteSelectionColor = null,
    onNavigate,
  }: Props = $props()
</script>

<div class="page-editor" contenteditable="true" data-testid="page-editor">
  <p>page text</p>
</div>

<ViewTableCell {rowRef} {columnId} {remoteSelectionColor} {onNavigate}>
  <span>Cell text</span>
  <a
    href="#/p/source"
    data-testid="reference"
    onclick={(event) => {
      event.preventDefault()
      onOpenReference?.()
    }}
  >
    Reference
  </a>
</ViewTableCell>
