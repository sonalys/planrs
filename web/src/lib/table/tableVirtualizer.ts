export const VIRTUAL_TABLE_ROW_THRESHOLD = 40
export const VIRTUAL_TABLE_OVERSCAN = 10
export const VIRTUAL_TABLE_INITIAL_ROWS = 28
export const DEFAULT_VIRTUAL_ROW_HEIGHT = 36

export function findVerticalScrollContainer(
  element: HTMLElement,
): HTMLElement | Window {
  let current = element.parentElement
  while (
    current &&
    current !== document.body &&
    current !== document.documentElement
  ) {
    if (!current.classList.contains('data-table-wrap')) {
      const overflowY = getComputedStyle(current).overflowY
      if (
        overflowY === 'auto' ||
        overflowY === 'scroll' ||
        overflowY === 'overlay'
      ) {
        return current
      }
    }
    current = current.parentElement
  }
  return window
}

export function measureAverageRowHeight(
  tbody: HTMLElement,
  fallback: number,
): number {
  const rows = tbody.querySelectorAll<HTMLTableRowElement>(
    ':scope > tr[data-table-row-ref], :scope > tr[data-table-view-row]',
  )
  let sum = 0
  let count = 0
  const limit = Math.min(rows.length, 8)
  for (let index = 0; index < limit; index += 1) {
    const height = rows[index]?.offsetHeight ?? 0
    if (height >= 16 && height <= 320) {
      sum += height
      count += 1
    }
  }
  return count > 0 ? Math.max(24, Math.round(sum / count)) : fallback
}

export function computeVirtualRowWindow(
  table: HTMLTableElement,
  scrollContainer: HTMLElement | Window,
  totalRows: number,
  rowHeight: number,
): { start: number; end: number } {
  if (totalRows <= VIRTUAL_TABLE_ROW_THRESHOLD) {
    return { start: 0, end: totalRows }
  }
  const tableRect = table.getBoundingClientRect()
  const headHeight = table.tHead?.offsetHeight ?? 0
  const bodyTop = tableRect.top + headHeight
  let viewportTop = 0
  let viewportBottom = typeof window !== 'undefined' ? window.innerHeight : 0
  if (scrollContainer !== window) {
    const containerRect = (
      scrollContainer as HTMLElement
    ).getBoundingClientRect()
    viewportTop = containerRect.top
    viewportBottom = containerRect.bottom
  }
  if (viewportBottom <= viewportTop) {
    return {
      start: 0,
      end: Math.min(totalRows, VIRTUAL_TABLE_INITIAL_ROWS),
    }
  }
  const visibleTop = Math.max(0, viewportTop - bodyTop)
  const visibleBottom = Math.max(0, viewportBottom - bodyTop)
  const maxStart = Math.max(0, totalRows - VIRTUAL_TABLE_INITIAL_ROWS)
  const start = Math.min(
    maxStart,
    Math.max(0, Math.floor(visibleTop / rowHeight) - VIRTUAL_TABLE_OVERSCAN),
  )
  const rawEnd = Math.ceil(visibleBottom / rowHeight) + VIRTUAL_TABLE_OVERSCAN
  const end = Math.min(
    totalRows,
    Math.max(rawEnd, start + VIRTUAL_TABLE_INITIAL_ROWS),
  )
  return { start, end }
}
