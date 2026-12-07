<script lang="ts">
  import type { Snippet } from 'svelte'
  import type { ColumnId, TableRowKey } from '@/lib/models/ids'
  import {
    type TableCellDirection,
    tableCellKey,
  } from '@/lib/table/tableCells'

  const ARROW_DIRECTIONS: Record<string, TableCellDirection> = {
    ArrowUp: 'up',
    ArrowDown: 'down',
    ArrowLeft: 'left',
    ArrowRight: 'right',
  }

  interface Props {
    rowRef: TableRowKey
    columnId: ColumnId
    remoteFocused?: boolean
    remoteFocusColor?: string | null
    /** A remote selection that covers only opaque references in this cell. */
    remoteSelectionColor?: string | null
    /** An arrow key was pressed on the cell; `cell` is its element. */
    onNavigate?: (direction: TableCellDirection, cell: HTMLElement) => void
    children: Snippet
  }

  let {
    rowRef,
    columnId,
    remoteFocused = false,
    remoteFocusColor = null,
    remoteSelectionColor = null,
    onNavigate,
    children,
  }: Props = $props()

  const cellKey = $derived(tableCellKey(rowRef, columnId))
  let cell = $state<HTMLDivElement | null>(null)
  // Set when a press starts while the cell is not the active element. The click
  // that follows belongs to focusing the cell, not to a link inside it.
  let pressFocusedCell = false

  function handlePointerDown(event: PointerEvent): void {
    pressFocusedCell = false
    if (event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('button, input, select, textarea')) return
    const focused = cell?.contains(document.activeElement) ?? false
    if (target?.closest('a')) {
      // Leave the link in place for the click that follows. The capture handler
      // decides whether that click only focuses the cell or follows the link.
      pressFocusedCell = !focused
      return
    }
    focusCell()
  }

  function handleClickCapture(event: MouseEvent): void {
    if (!pressFocusedCell) return
    // Modified presses keep their normal link behavior, matching the local
    // table's reference cells.
    if (event.ctrlKey || event.metaKey || event.shiftKey) return
    const target = event.target as HTMLElement | null
    if (!target?.closest('a')) return
    // The first press focuses the cell. Following the reference happens on the
    // next press, once the cell already owns focus.
    event.preventDefault()
    event.stopPropagation()
    focusCell()
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.target !== event.currentTarget) return
    const direction = ARROW_DIRECTIONS[event.key]
    if (
      direction &&
      onNavigate &&
      cell &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      event.preventDefault()
      onNavigate(direction, cell)
      return
    }
    if (event.key !== 'Enter' && event.key !== ' ') return
    const reference = cell?.querySelector<HTMLElement>('a[href], button')
    if (!reference) return
    event.preventDefault()
    reference.click()
  }

  function focusCell(): void {
    pressFocusedCell = false
    cell?.focus()
  }
</script>

<!-- FR-SECTION-129: read-only table view cells live inside native <td> cells
     and must not expose role="button" or flood the Tab order with static cells.
     tabindex="-1" keeps pointer focus (FR-TABLE-009) and arrow-key navigation
     (FR-TABLE-027) working while inner links remain natively tabbable. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={cell}
  class="table-cell"
  class:remote-cell-focus={remoteFocused}
  class:remote-selection-tint={remoteSelectionColor !== null}
  data-table-cell={cellKey}
  data-table-row-ref={rowRef}
  data-table-column-id={columnId}
  data-selection-key={cellKey}
  data-selection-private="true"
  style:--cell-focus-color={remoteFocusColor ?? undefined}
  style:--remote-selection-color={remoteSelectionColor ?? undefined}
  tabindex="-1"
  onpointerdown={handlePointerDown}
  onclickcapture={handleClickCapture}
  onkeydown={handleKeydown}
>
  {@render children()}
</div>
