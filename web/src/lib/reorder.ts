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
