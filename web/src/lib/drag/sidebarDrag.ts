export function sidebarDragIds<T extends string>(
  selectedIds: readonly T[],
  draggedId: T,
): T[] {
  return selectedIds.includes(draggedId) ? [...selectedIds] : [draggedId]
}
