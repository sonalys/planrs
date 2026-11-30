<script lang="ts">
  import ViewTableCell from '@/lib/components/table/ViewTableCell.svelte'
  import type { ColumnId, TableRowKey } from '@/lib/models/ids'

  interface Props {
    rowRef: TableRowKey
    columnId: ColumnId
    onOpenReference?: () => void
  }

  let { rowRef, columnId, onOpenReference }: Props = $props()
</script>

<div class="page-editor" contenteditable="true" data-testid="page-editor">
  <p>page text</p>
</div>

<ViewTableCell {rowRef} {columnId}>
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
