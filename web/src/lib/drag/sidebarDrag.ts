/**
 * Ids to drag for the pressed sidebar entry. A pressed entry that is already
 * part of the selection drags the whole selection; any other entry drags alone.
 * The selection itself is never changed by starting a drag.
 */
export function sidebarDragIds<T extends string>(
  selectedIds: readonly T[],
  draggedId: T,
): T[] {
  return selectedIds.includes(draggedId) ? [...selectedIds] : [draggedId]
}
