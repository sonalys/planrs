export function syncTableHeaderWrap(tableNode: HTMLTableElement): () => void {
  let frame = 0
  let lastWidth = -1
  let lastContainerWidth = -1

  const containerWidth = (): number => {
    const wrap = tableNode.parentElement
    if (!wrap) return tableNode.clientWidth
    const style = getComputedStyle(wrap)
    return (
      wrap.clientWidth -
      (Number.parseFloat(style.paddingInlineStart) || 0) -
      (Number.parseFloat(style.paddingInlineEnd) || 0)
    )
  }

  const measure = (force = false): void => {
    const tableWidth = tableNode.clientWidth
    const availableTableWidth = containerWidth()
    if (
      !force &&
      tableWidth === lastWidth &&
      availableTableWidth === lastContainerWidth
    ) {
      return
    }
    const cells = [
      ...tableNode.querySelectorAll<HTMLElement>('thead .table-column-cell'),
    ]
    if (cells.length === 0 || (tableWidth === 0 && availableTableWidth === 0)) {
      tableNode.classList.remove('headers-wrapped')
      lastWidth = tableWidth
      lastContainerWidth = availableTableWidth
      return
    }
    tableNode.classList.remove('headers-wrapped')
    tableNode.classList.add('measuring-headers')
    const isFixed = tableNode.classList.contains('fixed-columns')
    let needsWrap = false
    for (const cell of cells) {
      const content = cell.querySelector<HTMLElement>('.table-column-content')
      const actions = cell.querySelector<HTMLElement>('.table-column-actions')
      if (!content || !actions) continue
      const style = getComputedStyle(cell)
      const padEnd = Number.parseFloat(style.paddingInlineEnd) || 0
      const gap = Number.parseFloat(style.columnGap) || 0
      const button = content.querySelector<HTMLElement>('.table-column-button')
      const contentWidth = button ? button.scrollWidth : content.scrollWidth
      if (
        contentWidth + actions.offsetWidth + gap + padEnd >
        cell.clientWidth + 1
      ) {
        needsWrap = true
        break
      }
    }
    if (
      !needsWrap &&
      !isFixed &&
      availableTableWidth > 0 &&
      tableNode.offsetWidth > availableTableWidth + 1
    ) {
      const unwrappedWidth = tableNode.offsetWidth
      tableNode.classList.remove('measuring-headers')
      tableNode.classList.add('headers-wrapped')
      needsWrap = tableNode.offsetWidth < unwrappedWidth - 1
      tableNode.classList.remove('headers-wrapped')
    } else {
      tableNode.classList.remove('measuring-headers')
    }
    tableNode.classList.toggle('headers-wrapped', needsWrap)
    lastWidth = tableNode.clientWidth
    lastContainerWidth = containerWidth()
  }

  const schedule = (): void => {
    if (frame !== 0) cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      frame = 0
      measure()
    })
  }

  measure(true)
  const observer =
    typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
  observer?.observe(tableNode)
  if (tableNode.parentElement) observer?.observe(tableNode.parentElement)
  return () => {
    if (frame !== 0) cancelAnimationFrame(frame)
    observer?.disconnect()
  }
}
