import { MAX_REFERENCE_INDENT, type ReferenceAnnotation } from '@/lib/models/types'

/**
 * Maximum visual nesting depth for one checklist row. The data model stores a
 * flat annotation array with a per-entry indent, so a cap keeps the page
 * readable and the drag/drop targets predictable.
 */
export const MAX_CHECKLIST_INDENT = MAX_REFERENCE_INDENT

/**
 * A row of a checklist as the list writers read it. `foreign` marks a block
 * inside a checklist block that is no entry (FR-CHECK-074): it has no indent
 * and takes no part in indenting the rows around it, so an entry after it is
 * indented against the entry before it.
 */
export interface ChecklistRowAnnotation extends ReferenceAnnotation {
  foreign?: true
}

/** FR-CHECK-074: whether a row is a block inside the checklist that is no entry. */
function isForeignChecklistRow(value: ReferenceAnnotation): boolean {
  return (value as ChecklistRowAnnotation).foreign === true
}

/** The nearest row before `index` that is an entry, if any. */
function entryBefore(
  list: readonly ReferenceAnnotation[],
  index: number,
): ReferenceAnnotation | undefined {
  for (let at = Math.min(index, list.length) - 1; at >= 0; at -= 1) {
    const entry = list[at]
    if (entry && !isForeignChecklistRow(entry)) return entry
  }
  return undefined
}

/** Read the stored indent, treating missing or invalid values as top level. */
export function checklistIndent(value: ReferenceAnnotation): number {
  return typeof value.indent === 'number' &&
    Number.isInteger(value.indent) &&
    value.indent > 0
    ? Math.min(value.indent, MAX_CHECKLIST_INDENT)
    : 0
}

/** Set or clear the indent without mutating the annotation. */
export function withChecklistIndent(
  value: ReferenceAnnotation,
  indent: number,
): ReferenceAnnotation {
  if (indent <= 0) {
    const { indent: _indent, ...rest } = value
    return rest
  }
  return { ...value, indent: Math.min(indent, MAX_CHECKLIST_INDENT) }
}

/**
 * Clamp every entry to at most one level deeper than the entry before it. A
 * pasted or concurrently edited list can otherwise jump two levels and render
 * a row under a parent that does not exist.
 */
export function normalizeChecklistIndents(
  list: readonly ReferenceAnnotation[],
): ReferenceAnnotation[] {
  let previous = -1
  return list.map((entry) => {
    // FR-CHECK-074: a row that is no entry is left out.
    if (isForeignChecklistRow(entry)) return entry
    const max = Math.min(previous + 1, MAX_CHECKLIST_INDENT)
    const indent = Math.min(checklistIndent(entry), max)
    previous = indent
    return withChecklistIndent(entry, indent)
  })
}

/**
 * End index (exclusive) of the entry and every row indented beneath it. A
 * row that is no entry among them goes with them; one after the last of
 * them does not (FR-CHECK-074), and has none beneath it.
 */
export function checklistSubtreeEnd(
  list: readonly ReferenceAnnotation[],
  index: number,
): number {
  const entry = index >= 0 && index < list.length ? list[index] : undefined
  if (entry && isForeignChecklistRow(entry)) return index + 1
  const base = entry ? checklistIndent(entry) : 0
  let end = index + 1
  for (let at = index + 1; at < list.length; at += 1) {
    const next = list[at]
    if (!next) break
    if (isForeignChecklistRow(next)) continue
    if (checklistIndent(next) <= base) break
    end = at + 1
  }
  return Math.min(end, list.length)
}

/**
 * Indent or outdent one entry and its descendants. Returns null when the move
 * is not allowed (first row, already at the maximum, or already top level).
 */
export function indentChecklistEntries(
  list: readonly ReferenceAnnotation[],
  index: number,
  direction: -1 | 1,
): ReferenceAnnotation[] | null {
  if (index < 0 || index >= list.length) return null
  const entry = list[index]
  if (!entry || isForeignChecklistRow(entry)) return null
  const current = checklistIndent(entry)
  if (direction > 0) {
    const previousEntry = entryBefore(list, index)
    if (!previousEntry) return null
    const previous = checklistIndent(previousEntry)
    if (current >= Math.min(previous + 1, MAX_CHECKLIST_INDENT)) return null
  } else if (current === 0) {
    return null
  }
  const end = checklistSubtreeEnd(list, index)
  if (direction > 0) {
    const deepest = Math.max(
      ...list
        .slice(index, end)
        .filter((entry) => !isForeignChecklistRow(entry))
        .map((entry) => checklistIndent(entry)),
    )
    if (deepest >= MAX_CHECKLIST_INDENT) return null
  }
  const delta = direction > 0 ? 1 : -1
  return list.map((entry, entryIndex) =>
    entryIndex >= index && entryIndex < end && !isForeignChecklistRow(entry)
      ? withChecklistIndent(entry, checklistIndent(entry) + delta)
      : entry,
  )
}

/**
 * Move an entry with its indented descendants. The destination indent is
 * clamped to the row before it, and the whole list is normalized so a drop
 * never creates a level that has no parent.
 */
export function moveChecklistSubtree(
  list: readonly ReferenceAnnotation[],
  sourceIndex: number,
  insertIndex: number,
): ReferenceAnnotation[] | null {
  if (
    sourceIndex < 0 ||
    sourceIndex >= list.length ||
    insertIndex < 0 ||
    insertIndex > list.length
  ) {
    return null
  }
  const end = checklistSubtreeEnd(list, sourceIndex)
  if (insertIndex > sourceIndex && insertIndex < end) return null
  if (insertIndex === sourceIndex || insertIndex === end) return null
  const subtree = list.slice(sourceIndex, end)
  const rest = [...list.slice(0, sourceIndex), ...list.slice(end)]
  const at = insertIndex > end ? insertIndex - (end - sourceIndex) : insertIndex
  const next = [...rest.slice(0, at), ...subtree, ...rest.slice(at)]
  const previous = entryBefore(next, at)
  const allowed = previous
    ? Math.min(checklistIndent(previous) + 1, MAX_CHECKLIST_INDENT)
    : 0
  const root = subtree[0]
  if (!root) return null
  const rootIndent = checklistIndent(root)
  const delta = rootIndent - allowed
  const shifted = delta > 0
    ? next.map((entry, entryIndex) =>
        entryIndex >= at &&
        entryIndex < at + subtree.length &&
        !isForeignChecklistRow(entry)
          ? withChecklistIndent(entry, checklistIndent(entry) - delta)
          : entry,
      )
    : next
  return normalizeChecklistIndents(shifted)
}
