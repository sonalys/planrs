export function arrangeSelectionOffset(event: KeyboardEvent): -1 | 1 | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return null
  }
  if (event.key === 'ArrowUp') return -1
  if (event.key === 'ArrowDown') return 1
  return null
}

export function arrangeMoveOffset(event: KeyboardEvent): -1 | 1 | null {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return null
  }
  if (event.key === 'ArrowUp') return -1
  if (event.key === 'ArrowDown') return 1
  return null
}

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

export interface RowDropBounds<T> {
  value: T
  top: number
  height: number
}

export function rowDropTargetAtY<T>(
  rows: readonly RowDropBounds<T>[],
  y: number,
): { value: T; after: boolean } | null {
  const first = rows[0]
  if (!first) return null
  for (const row of rows) {
    if (y < row.top) return { value: row.value, after: false }
    if (y <= row.top + row.height) {
      return {
        value: row.value,
        after: y > row.top + row.height / 2,
      }
    }
  }
  const last = rows[rows.length - 1]
  return last ? { value: last.value, after: true } : null
}

export interface SectionGroupMove {
  keys: string[]
  insertAt: number
}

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

export function pageSectionDropIndexAt(
  event: DragEvent,
  index: number,
): number {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  return event.clientY > rect.top + rect.height / 2 ? index + 1 : index
}
