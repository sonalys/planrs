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

/** True when inserting at `dropIndex` would leave the section where it is. */
export function isSameSectionDrop(
  sourceIndex: number,
  dropIndex: number,
): boolean {
  if (sourceIndex < 0) return false
  const targetIndex = sourceIndex < dropIndex ? dropIndex - 1 : dropIndex
  return targetIndex === sourceIndex
}
