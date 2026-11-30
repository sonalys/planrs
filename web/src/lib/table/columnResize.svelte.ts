import {
  clampColumnWidth,
  COLUMN_WIDTH_STEP,
  type ColumnWidths,
  readColumnWidths,
  saveColumnWidths,
} from './columnWidths'

const WIDTH_RESET_EVENT = 'planrs:column-width-reset'

/**
 * Ask the table block that contains `from` to forget a column's width, or
 * every width when `columnId` is null. The widths belong to the block, so a
 * control outside it (the column menu) asks instead of reaching in.
 */
export function requestColumnWidthReset(
  from: Element,
  columnId: string | null,
): void {
  from.dispatchEvent(
    new CustomEvent(WIDTH_RESET_EVENT, { bubbles: true, detail: { columnId } }),
  )
}

/** How far the pointer travels before a press on an edge becomes a resize. */
const DRAG_THRESHOLD = 3

/**
 * Column widths of one table block: the remembered widths, the drag that is
 * changing one, and how both are saved as a preference of this device.
 */
export class ColumnResize {
  widths = $state<ColumnWidths>({})
  /** Column whose edge is being dragged. */
  active = $state<string | null>(null)
  /** What the last keyboard change did, for assistive technology. */
  announcement = $state('')

  #tableId: string | undefined
  #startX = 0
  #startWidth = 0
  #moved = false

  constructor(tableId: string | undefined) {
    this.#tableId = tableId
    this.widths = readColumnWidths(tableId)
  }

  #headers(row: HTMLElement | null): HTMLElement[] {
    return [...(row?.querySelectorAll<HTMLElement>('th[data-column-id]') ?? [])]
  }

  /**
   * Give every column of the header row its current width. Changing one width
   * then leaves the others where they are, instead of letting the table share
   * the difference out among them.
   */
  #freeze(row: HTMLElement | null): boolean {
    const headers = this.#headers(row)
    if (headers.length === 0) return false
    const frozen: ColumnWidths = {}
    for (const header of headers) {
      const columnId = header.dataset.columnId
      if (!columnId) continue
      frozen[columnId] =
        this.widths[columnId] ??
        clampColumnWidth(header.getBoundingClientRect().width)
    }
    this.widths = frozen
    return true
  }

  #save(row: HTMLElement | null): void {
    const columnIds = this.#headers(row)
      .map((header) => header.dataset.columnId)
      .filter((columnId): columnId is string => !!columnId)
    // Without its header row there is nothing to tell which widths to keep.
    if (columnIds.length === 0) return
    saveColumnWidths(this.#tableId, this.widths, columnIds)
  }

  begin(event: PointerEvent, columnId: string): void {
    if (event.button !== 0) return
    const handle = event.currentTarget as HTMLElement
    const header = handle.closest<HTMLElement>('th')
    if (!header) return
    event.preventDefault()
    this.active = columnId
    this.#moved = false
    this.#startX = event.clientX
    this.#startWidth = header.getBoundingClientRect().width
    try {
      handle.setPointerCapture(event.pointerId)
    } catch {
      // Pointer capture is best-effort; resizing still works over the handle.
    }
  }

  move(event: PointerEvent): void {
    const columnId = this.active
    if (columnId === null) return
    const distance = event.clientX - this.#startX
    if (!this.#moved) {
      // A press that does not travel is not a resize: it changes no width
      // and leaves a table that sizes itself as it is (FR-TABLE-048).
      if (Math.abs(distance) < DRAG_THRESHOLD) return
      const handle = event.currentTarget as HTMLElement
      if (!this.#freeze(handle.closest('tr'))) return
      this.#moved = true
    }
    this.widths = {
      ...this.widths,
      [columnId]: clampColumnWidth(this.#startWidth + distance),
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
    if (!this.#moved) return
    this.#moved = false
    this.#save(handle.closest('tr'))
  }

  /**
   * Stop a drag whose handle is leaving the page, as when the column is
   * removed or moved by someone else. The pointer events that would end it
   * never reach a handle that is gone.
   */
  cancel(columnId: string): void {
    if (this.active !== columnId) return
    this.active = null
    this.#moved = false
  }

  /** Forget one column's width, so it sizes itself again. */
  reset(columnId: string, row: HTMLElement | null): void {
    if (this.widths[columnId] === undefined) return
    const next = { ...this.widths }
    delete next[columnId]
    this.widths = next
    this.#save(row)
  }

  /** Forget every width, so the table sizes its own columns again. */
  resetAll(row: HTMLElement | null): void {
    if (Object.keys(this.widths).length === 0) return
    this.widths = {}
    this.#save(row)
  }

  /**
   * Action for the table's wrapper: answers `requestColumnWidthReset` from a
   * control inside the block.
   */
  requests = (wrap: HTMLElement) => {
    const onReset = (event: Event) => {
      const columnId = (event as CustomEvent<{ columnId: string | null }>)
        .detail?.columnId
      const row = wrap.querySelector<HTMLElement>('thead tr')
      if (typeof columnId === 'string') this.reset(columnId, row)
      else this.resetAll(row)
    }
    wrap.addEventListener(WIDTH_RESET_EVENT, onReset)
    return {
      destroy() {
        wrap.removeEventListener(WIDTH_RESET_EVENT, onReset)
      },
    }
  }

  /**
   * Alt+Shift with the Left or Right arrow on a cell or a column header
   * narrows or widens that column, and with Home forgets its width. Listen in
   * the capture phase on the table's wrapper: without Shift the arrows move
   * the column.
   */
  key(event: KeyboardEvent, name: (columnId: string) => string): void {
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) {
      return
    }
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home'
    ) {
      return
    }
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    // In a field these keys extend the selection by a word, and an open cell
    // editor keeps its keys to itself. The table sits inside the page editor,
    // so only the target's own editability counts.
    if (
      target.matches('input, textarea, select') ||
      target.isContentEditable ||
      target.closest('.table-cell-editor')
    ) {
      return
    }
    const columnId =
      target.closest<HTMLElement>('[data-table-column-id]')?.dataset
        .tableColumnId ??
      target.closest<HTMLElement>('th[data-column-id]')?.dataset.columnId
    if (!columnId) return
    event.preventDefault()
    event.stopPropagation()
    const row = (event.currentTarget as HTMLElement).querySelector<HTMLElement>(
      'thead tr',
    )
    if (event.key === 'Home') {
      this.reset(columnId, row)
      this.announcement = `${name(columnId)}: width reset`
      return
    }
    this.nudge(columnId, event.key === 'ArrowRight' ? 1 : -1, row)
    const width = this.widths[columnId]
    if (width !== undefined) {
      this.announcement = `${name(columnId)}: ${width} pixels wide`
    }
  }

  /** Widen or narrow a column by keyboard steps. */
  nudge(columnId: string, steps: number, row: HTMLElement | null): void {
    if (!this.#freeze(row)) return
    const current = this.widths[columnId]
    if (current === undefined) return
    this.widths = {
      ...this.widths,
      [columnId]: clampColumnWidth(current + steps * COLUMN_WIDTH_STEP),
    }
    this.#save(row)
  }
}
