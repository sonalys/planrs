/** Return the section selection direction for a plain arrow key. */
export function arrangeSelectionOffset(event: KeyboardEvent): -1 | 1 | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return null
  }
  if (event.key === 'ArrowUp') return -1
  if (event.key === 'ArrowDown') return 1
  return null
}

/** Return the section reorder direction for Alt+Arrow. */
export function arrangeMoveOffset(event: KeyboardEvent): -1 | 1 | null {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return null
  }
  if (event.key === 'ArrowUp') return -1
  if (event.key === 'ArrowDown') return 1
  return null
}

/** Pick the drop slot whose center is nearest to `y`, ignoring X entirely. */
export function nearestDropCenter(
  centers: readonly number[],
  y: number,
): number {
  if (centers.length === 0) return 0
  let nearest = 0
  let nearestDistance = Number.POSITIVE_INFINITY
  centers.forEach((center, index) => {
    const distance = Math.abs(y - center)
    if (distance < nearestDistance) {
      nearestDistance = distance
      nearest = index
    }
  })
  return nearest
}

export interface SectionGroupMove {
  keys: string[]
  insertAt: number
}

/**
 * Plan moving the selected sections to `dropIndex`, preserving their current
 * order. Returns null when the page order would not change.
 */
export function planSectionGroupMove(
  order: readonly string[],
  selected: readonly string[],
  dropIndex: number,
): SectionGroupMove | null {
  const selectedSet = new Set(selected)
  const keys = order.filter((id) => selectedSet.has(id))
  if (keys.length === 0) return null
  const clamped = Math.max(0, Math.min(dropIndex, order.length))
  const remaining = order.filter((id) => !selectedSet.has(id))
  const insertAt = order
    .slice(0, clamped)
    .filter((id) => !selectedSet.has(id)).length
  const next = [
    ...remaining.slice(0, insertAt),
    ...keys,
    ...remaining.slice(insertAt),
  ]
  if (next.every((id, index) => id === order[index])) return null
  return { keys, insertAt }
}

/** Choose the insertion index for a section drop at the pointer's height. */
export function pageSectionDropIndexAt(
  event: DragEvent,
  index: number,
): number {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  return event.clientY > rect.top + rect.height / 2 ? index + 1 : index
}
