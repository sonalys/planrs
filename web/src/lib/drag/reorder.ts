export function isSameInsertion(
  sourceIndex: number,
  insertIndex: number,
): boolean {
  if (sourceIndex < 0) return false
  return insertIndex === sourceIndex || insertIndex === sourceIndex + 1
}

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
