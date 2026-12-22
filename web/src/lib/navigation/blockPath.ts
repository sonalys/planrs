import { isCanvasObjectBlock } from '@/lib/models/canvas/canvasBlock'
import type { CanvasObjectId, ColumnId, TableRowKey } from '@/lib/models/ids'
import { parseTableCellReferenceSection } from '@/lib/models/page/references'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'

export type ResolvedPageBlock =
  | {
      kind: 'section'
      sectionId: string
      sectionType: PageSectionEntry['type']
    }
  | {
      kind: 'checklist-entry'
      sectionId: string
      entryId: string
    }
  | {
      kind: 'table-row'
      sectionId: string
      rowId: string
    }
  | {
      kind: 'table-column'
      sectionId: string
      columnId: string
    }
  | {
      kind: 'table-cell'
      sectionId: string
      rowId: TableRowKey
      columnId: ColumnId
    }
  | {
      kind: 'recurring-task'
      sectionId: string
      taskId: string
    }
  | {
      kind: 'comment'
      sectionId: string
      commentId: string
    }
  | {
      kind: 'canvas-object'
      sectionId: string
      objectId: CanvasObjectId
      blockType: string
    }
  | {
      kind: 'canvas-checklist-entry'
      sectionId: string
      objectId: CanvasObjectId
      entryId: string
    }
  | {
      kind: 'canvas-table-row'
      sectionId: string
      objectId: CanvasObjectId
      rowId: string
    }
  | {
      kind: 'canvas-table-column'
      sectionId: string
      objectId: CanvasObjectId
      columnId: string
    }
  | {
      kind: 'canvas-table-cell'
      sectionId: string
      objectId: CanvasObjectId
      rowId: TableRowKey
      columnId: ColumnId
    }

const MAX_BLOCK_DEPTH = 16

export function resolvePageBlock(
  sections: readonly PageSectionEntry[],
  inside: Readonly<Record<string, readonly CoreBlock[]>> | undefined,
  blockId: string | null | undefined,
): ResolvedPageBlock | null {
  if (!blockId) return null
  const cellRef = parseTableCellReferenceSection(blockId)
  if (cellRef) {
    const resolvedRow = resolvePageBlock(sections, inside, cellRef.rowId)
    if (resolvedRow?.kind === 'table-row') {
      const hasColumn = (inside?.[resolvedRow.sectionId] ?? []).some(
        (block) => block.type === 'column' && block.id === cellRef.columnId,
      )
      return hasColumn
        ? {
            kind: 'table-cell',
            sectionId: resolvedRow.sectionId,
            rowId: cellRef.rowId,
            columnId: cellRef.columnId,
          }
        : null
    }
    if (resolvedRow?.kind === 'canvas-table-row') {
      const hasColumn = (inside?.[resolvedRow.objectId] ?? []).some(
        (block) => block.type === 'column' && block.id === cellRef.columnId,
      )
      return hasColumn
        ? {
            kind: 'canvas-table-cell',
            sectionId: resolvedRow.sectionId,
            objectId: resolvedRow.objectId,
            rowId: cellRef.rowId,
            columnId: cellRef.columnId,
          }
        : null
    }
    return null
  }
  const sectionById = new Map<string, PageSectionEntry>()
  for (const section of sections) {
    if (section.id === blockId) {
      return {
        kind: 'section',
        sectionId: section.id,
        sectionType: section.type,
      }
    }
    sectionById.set(section.id, section)
  }
  if (!inside) return null

  const childIndex = new Map<string, { parentId: string; block: CoreBlock }>()
  for (const [parentId, children] of Object.entries(inside)) {
    for (const block of children) {
      if (!childIndex.has(block.id)) {
        childIndex.set(block.id, { parentId, block })
      }
    }
  }

  const descendants: CoreBlock[] = []
  const visited = new Set<string>()
  let cursor = blockId
  let rootSection: PageSectionEntry | null = null

  for (let depth = 0; depth < MAX_BLOCK_DEPTH; depth += 1) {
    if (visited.has(cursor)) return null
    visited.add(cursor)
    const entry = childIndex.get(cursor)
    if (!entry) return null
    descendants.unshift(entry.block)
    const parentSection = sectionById.get(entry.parentId)
    if (parentSection) {
      rootSection = parentSection
      break
    }
    cursor = entry.parentId
  }

  if (!rootSection || descendants.length === 0) return null

  if (descendants.length === 1) {
    const [child] = descendants
    if (rootSection.type === 'canvas' || rootSection.type === 'map') {
      if (!isCanvasObjectBlock(child) && child.type !== 'map_object') {
        return null
      }
      return {
        kind: 'canvas-object',
        sectionId: rootSection.id,
        objectId: child.id as CanvasObjectId,
        blockType: child.type ?? 'canvas_object',
      }
    }
    if (rootSection.type === 'checklist' && child.type === 'entry') {
      return {
        kind: 'checklist-entry',
        sectionId: rootSection.id,
        entryId: child.id,
      }
    }
    if (rootSection.type === 'table' && child.type === 'row') {
      return {
        kind: 'table-row',
        sectionId: rootSection.id,
        rowId: child.id,
      }
    }
    if (rootSection.type === 'table' && child.type === 'column') {
      return {
        kind: 'table-column',
        sectionId: rootSection.id,
        columnId: child.id,
      }
    }
    if (rootSection.type === 'recurring' && child.type === 'recurring_task') {
      return {
        kind: 'recurring-task',
        sectionId: rootSection.id,
        taskId: child.id,
      }
    }
    if (rootSection.type === 'comments' && child.type === 'comment') {
      return {
        kind: 'comment',
        sectionId: rootSection.id,
        commentId: child.id,
      }
    }
  }

  if (descendants.length === 2) {
    const [container, leaf] = descendants
    if (rootSection.type === 'canvas' || rootSection.type === 'map') {
      if (!isCanvasObjectBlock(container)) return null
      if (container.type === 'checklist' && leaf.type === 'entry') {
        return {
          kind: 'canvas-checklist-entry',
          sectionId: rootSection.id,
          objectId: container.id as CanvasObjectId,
          entryId: leaf.id,
        }
      }
      if (container.type === 'table' && leaf.type === 'row') {
        return {
          kind: 'canvas-table-row',
          sectionId: rootSection.id,
          objectId: container.id as CanvasObjectId,
          rowId: leaf.id,
        }
      }
      if (container.type === 'table' && leaf.type === 'column') {
        return {
          kind: 'canvas-table-column',
          sectionId: rootSection.id,
          objectId: container.id as CanvasObjectId,
          columnId: leaf.id,
        }
      }
    }
  }

  if (rootSection.type === 'canvas' || rootSection.type === 'map') {
    if (
      !isCanvasObjectBlock(descendants[0]) &&
      descendants[0].type !== 'map_object'
    ) {
      return null
    }
    return {
      kind: 'canvas-object',
      sectionId: rootSection.id,
      objectId: descendants[0].id as CanvasObjectId,
      blockType: descendants[0].type ?? 'canvas_object',
    }
  }

  return {
    kind: 'section',
    sectionId: rootSection.id,
    sectionType: rootSection.type,
  }
}

export function owningCanvasSectionId(
  resolved: ResolvedPageBlock | null,
): string | null {
  if (!resolved) return null
  if (
    resolved.kind === 'canvas-object' ||
    resolved.kind === 'canvas-checklist-entry' ||
    resolved.kind === 'canvas-table-row' ||
    resolved.kind === 'canvas-table-column' ||
    resolved.kind === 'canvas-table-cell'
  ) {
    return resolved.sectionId
  }
  if (
    resolved.kind === 'section' &&
    (resolved.sectionType === 'canvas' || resolved.sectionType === 'map')
  ) {
    return resolved.sectionId
  }
  return null
}
