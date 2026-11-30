import {
  clampColumnWidth,
  COLUMN_WIDTH_STEP,
  type ColumnWidths,
  readColumnWidths,
  saveColumnWidths,
} from './columnWidths'

/**
 * Column widths of one table block: the remembered widths, the drag that is
 * changing one, and how both are saved as a preference of this device.
 */
export class ColumnResize {
  widths = $state<ColumnWidths>({})
  /** Column whose edge is being dragged. */
  active = $state<string | null>(null)

  #tableId: string | undefined
  #startX = 0
  #startWidth = 0

  constructor(tableId: string | undefined) {
    this.#tableId = tableId
    this.widths = readColumnWidths(tableId)
  }

  /**
   * Give every column of the header row its current width. Changing one width
   * then leaves the others where they are, instead of letting the table share
   * the difference out among them.
   */
  #freeze(row: HTMLElement | null): string[] {
    const headers = [
      ...(row?.querySelectorAll<HTMLElement>('th[data-column-id]') ?? []),
    ]
    const frozen: ColumnWidths = {}
    for (const header of headers) {
      const columnId = header.dataset.columnId
      if (!columnId) continue
      frozen[columnId] =
        this.widths[columnId] ??
        clampColumnWidth(header.getBoundingClientRect().width)
    }
    this.widths = frozen
    return Object.keys(frozen)
  }

  #save(row: HTMLElement | null): void {
    const columnIds = [
      ...(row?.querySelectorAll<HTMLElement>('th[data-column-id]') ?? []),
    ]
      .map((header) => header.dataset.columnId)
      .filter((columnId): columnId is string => !!columnId)
    saveColumnWidths(this.#tableId, this.widths, columnIds)
  }

  begin(event: PointerEvent, columnId: string): void {
    if (event.button !== 0) return
    const handle = event.currentTarget as HTMLElement
    const header = handle.closest<HTMLElement>('th')
    if (!header) return
    event.preventDefault()
    this.#freeze(header.parentElement)
    this.active = columnId
    this.#startX = event.clientX
    this.#startWidth =
      this.widths[columnId] ?? header.getBoundingClientRect().width
    try {
      handle.setPointerCapture(event.pointerId)
    } catch {
      // Pointer capture is best-effort; resizing still works over the handle.
    }
  }

  move(event: PointerEvent): void {
    const columnId = this.active
    if (columnId === null) return
    this.widths = {
      ...this.widths,
      [columnId]: clampColumnWidth(
        this.#startWidth + event.clientX - this.#startX,
      ),
    }
  }

  end(event: PointerEvent): void {
    if (this.active === null) return
    this.active = null
    const handle = event.currentTarget as HTMLElement
    try {
      handle.releasePointerCapture(event.pointerId)
    } catch {
      // The pointer may already have been released.
    }
    this.#save(handle.closest('tr'))
  }

  /** Forget one column's width, so it sizes itself again. */
  reset(columnId: string, row: HTMLElement | null): void {
    if (this.widths[columnId] === undefined) return
    const next = { ...this.widths }
    delete next[columnId]
    this.widths = next
    this.#save(row)
  }

  /**
   * Alt+Shift with the Left or Right arrow on a cell or a column header
   * narrows or widens that column. Listen in the capture phase on the table's
   * wrapper: without Shift the same keys move the column.
   */
  key(event: KeyboardEvent): void {
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) {
      return
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    // In a field these keys extend the selection by a word. The table itself
    // sits inside the page editor, so only the target's own editability counts.
    if (target.matches('input, textarea, select') || target.isContentEditable) {
      return
    }
    const columnId =
      target.closest<HTMLElement>('[data-table-column-id]')?.dataset
        .tableColumnId ??
      target.closest<HTMLElement>('th[data-column-id]')?.dataset.columnId
    if (!columnId) return
    event.preventDefault()
    event.stopPropagation()
    const wrap = event.currentTarget as HTMLElement
    this.nudge(
      columnId,
      event.key === 'ArrowRight' ? 1 : -1,
      wrap.querySelector('thead tr'),
    )
  }

  /** Widen or narrow a column by keyboard steps. */
  nudge(columnId: string, steps: number, row: HTMLElement | null): void {
    if (!this.#freeze(row).includes(columnId)) return
    const current = this.widths[columnId]
    if (current === undefined) return
    this.widths = {
      ...this.widths,
      [columnId]: clampColumnWidth(current + steps * COLUMN_WIDTH_STEP),
    }
    this.#save(row)
  }
}
