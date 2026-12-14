import {
  MAX_REFERENCE_INDENT,
  type ReferenceAnnotation,
} from '@/lib/models/types'

export const MAX_CHECKLIST_INDENT = MAX_REFERENCE_INDENT

export interface ChecklistRowAnnotation extends ReferenceAnnotation {
  foreign?: true
}

function isForeignChecklistRow(value: ReferenceAnnotation): boolean {
  return (value as ChecklistRowAnnotation).foreign === true
}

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

export function checklistIndent(value: ReferenceAnnotation): number {
  return typeof value.indent === 'number' &&
    Number.isInteger(value.indent) &&
    value.indent > 0
    ? Math.min(value.indent, MAX_CHECKLIST_INDENT)
    : 0
}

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

export function normalizeChecklistIndents(
  list: readonly ReferenceAnnotation[],
): ReferenceAnnotation[] {
  let previous = -1
  return list.map((entry) => {
    if (isForeignChecklistRow(entry)) return entry
    const max = Math.min(previous + 1, MAX_CHECKLIST_INDENT)
    const indent = Math.min(checklistIndent(entry), max)
    previous = indent
    return withChecklistIndent(entry, indent)
  })
}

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
  const shifted =
    delta > 0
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
