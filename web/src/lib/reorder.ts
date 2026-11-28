/** True when inserting at `insertIndex` leaves the item where it is. */
export function isSameInsertion(
  sourceIndex: number,
  insertIndex: number,
): boolean {
  if (sourceIndex < 0) return false
  return (
    insertIndex === sourceIndex || insertIndex === sourceIndex + 1
  )
}

/** True when moving `sourceIndex` next to `targetIndex` leaves it in place. */
export function isNoopReorder(
  sourceIndex: number,
  targetIndex: number,
  after: boolean,
): boolean {
  if (sourceIndex < 0 || targetIndex < 0) return false
  let insertIndex = after ? targetIndex + 1 : targetIndex
  if (sourceIndex < insertIndex) insertIndex -= 1
  return insertIndex === sourceIndex
}

/** Move `sourceIndex` next to `targetIndex`, returning a new array or null. */
export function reorderItems<T>(
  items: readonly T[],
  sourceIndex: number,
  targetIndex: number,
  after: boolean,
): T[] | null {
  if (sourceIndex < 0 || targetIndex < 0) return null
  let insertIndex = after ? targetIndex + 1 : targetIndex
  if (sourceIndex < insertIndex) insertIndex -= 1
  if (insertIndex === sourceIndex) return null
  const next = [...items]
  const [moved] = next.splice(sourceIndex, 1)
  if (moved === undefined) return null
  next.splice(insertIndex, 0, moved)
  return next
}

/**
 * Move the item at `sourceIndex` into the slot at `insertIndex` (0..length),
 * returning a new array or null when the item would stay in place.
 */
export function moveItemToIndex<T>(
  items: readonly T[],
  sourceIndex: number,
  insertIndex: number,
): T[] | null {
  if (
    sourceIndex < 0 ||
    insertIndex < 0 ||
    insertIndex > items.length ||
    isSameInsertion(sourceIndex, insertIndex)
  ) {
    return null
  }
  const next = [...items]
  const [moved] = next.splice(sourceIndex, 1)
  if (moved === undefined) return null
  next.splice(
    insertIndex > sourceIndex ? insertIndex - 1 : insertIndex,
    0,
    moved,
  )
  return next
}

/** Move the item at `index` by `offset`, returning a new array or null. */
export function moveItemByOffset<T>(
  items: readonly T[],
  index: number,
  offset: number,
): T[] | null {
  const target = index + offset
  if (index < 0 || target < 0 || target >= items.length) return null
  const next = [...items]
  const [moved] = next.splice(index, 1)
  if (moved === undefined) return null
  next.splice(target, 0, moved)
  return next
}
