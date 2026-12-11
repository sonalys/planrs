import { isCanvasObjectBlock } from '@/lib/models/canvas/canvasBlock'
import type { CanvasObjectId } from '@/lib/models/ids'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'

/**
 * Result of resolving a single block UUID within an open page's CRDT hierarchy
 * (`FR-NAV-016`, `FR-CANVAS-241`, DR-0097).
 */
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

const MAX_BLOCK_DEPTH = 16

/**
 * Walk the open page's CRDT block tree (`sections` + `inside`) upward from a
 * single `blockId` to recover its owning top-level section and, for canvas
 * objects or blocks nested inside a canvas-hosted checklist or table, its
 * owning canvas block and hosting canvas object (`FR-NAV-016`, `FR-CANVAS-241`).
 */
export function resolvePageBlock(
  sections: readonly PageSectionEntry[],
  inside: Readonly<Record<string, readonly CoreBlock[]>> | undefined,
  blockId: string | null | undefined,
): ResolvedPageBlock | null {
  if (!blockId) return null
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
    if (rootSection.type === 'canvas') {
      if (!isCanvasObjectBlock(child)) return null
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
  }

  if (descendants.length === 2) {
    const [container, leaf] = descendants
    if (rootSection.type === 'canvas') {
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

  if (rootSection.type === 'canvas') {
    if (!isCanvasObjectBlock(descendants[0])) return null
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

/**
 * Owning canvas block UUID for a resolved page block, or `null` when the block
 * is not a canvas or inside one.
 */
export function owningCanvasSectionId(
  resolved: ResolvedPageBlock | null,
): string | null {
  if (!resolved) return null
  if (
    resolved.kind === 'canvas-object' ||
    resolved.kind === 'canvas-checklist-entry' ||
    resolved.kind === 'canvas-table-row' ||
    resolved.kind === 'canvas-table-column'
  ) {
    return resolved.sectionId
  }
  if (resolved.kind === 'section' && resolved.sectionType === 'canvas') {
    return resolved.sectionId
  }
  return null
}
