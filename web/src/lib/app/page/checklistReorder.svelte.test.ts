import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { type DocumentId, newDocumentId, newSectionId } from '@/lib/models/ids'
import type { ReferenceAnnotation } from '@/lib/models/types'

/*
 * Requirements: Alt+ArrowUp / Alt+ArrowDown moves a checklist entry together
 * with its indented descendants across sibling subtrees without flattening
 * child indentation; drag-hover rejects drop slots inside the dragged parent's
 * own subtree; rapid consecutive Shift+Tab presses apply every valid outdent
 * step even before reactive checklist state catches up (FR-CHECK-018,
 * FR-CHECK-094).
 */

const SECTION = newSectionId()
const SOURCE_ID = newDocumentId()

const state = vi.hoisted(() => ({
  annotations: [] as ReferenceAnnotation[],
  items: [] as ChecklistItemState[],
  writes: [] as ReferenceAnnotation[][],
}))

vi.mock('./blockChecklists.svelte', () => ({
  blockChecklistForSection: vi.fn((sectionId: string) =>
    sectionId === SECTION
      ? {
          sourceId: SOURCE_ID,
          section: 'checklist',
          sectionId: SECTION,
          annotations: state.annotations,
          items: state.items,
        }
      : null,
  ),
  checklistListFor: vi.fn((sectionId?: string) =>
    sectionId === SECTION ? state.annotations : [],
  ),
  setChecklistList: vi.fn(
    async (_sectionId: string | undefined, next: ReferenceAnnotation[]) => {
      state.writes.push(next)
      return true
    },
  ),
}))

vi.mock('./checklistEntries.svelte', () => ({
  focusChecklistLabelEnd: vi.fn(),
}))

const { accessState } = await import('@/lib/app/core/access.svelte')
const {
  checklistDropAt,
  checklistReorderState,
  handleChecklistReorderKeydown,
  indentChecklistItem,
  moveChecklistSubtreeByOffset,
} = await import('./checklistReorder.svelte')

function makeItems(
  specs: Array<{ label: string; indent?: number }>,
): { annotations: ReferenceAnnotation[]; items: ChecklistItemState[] } {
  const annotations: ReferenceAnnotation[] = specs.map(({ indent }) => ({
    $ref: newDocumentId(),
    ...(indent ? { indent } : {}),
  }))
  const items: ChecklistItemState[] = annotations.map((entry, index) => ({
    key: `${entry.$ref}:${index}`,
    targetId: entry.$ref as DocumentId,
    index,
    indent: entry.indent ?? 0,
    label: specs[index]?.label ?? '',
    labelIsProperty: false,
    done: false,
    mapping: { label: 'title', done: 'done' },
    loaded: true,
    status: 'live',
  }))
  return { annotations, items }
}

describe('checklist keyboard subtree reorder and drop targets', () => {
  beforeEach(() => {
    accessState.pageCanWrite = true
    state.annotations = []
    state.items = []
    state.writes = []
    checklistReorderState.checklistDragKey = null
    checklistReorderState.checklistDragSection = null
    checklistReorderState.checklistDrop = null
  })

  // FR-CHECK-018, FR-CHECK-094
  it('moves a parent subtree down past the next sibling and back up without flattening children', () => {
    const { annotations } = makeItems([
      { label: 'Parent 1', indent: 0 },
      { label: 'Child 1a', indent: 1 },
      { label: 'Child 1b', indent: 2 },
      { label: 'Grand 1b-i', indent: 3 },
      { label: 'Parent 2', indent: 0 },
      { label: 'Child 2a', indent: 1 },
    ])
    const ids = annotations.map((entry) => entry.$ref)

    const movedDown = moveChecklistSubtreeByOffset(annotations, 0, 1)
    expect(movedDown?.map((entry) => [entry.$ref, entry.indent ?? 0])).toEqual([
      [ids[4], 0],
      [ids[5], 1],
      [ids[0], 0],
      [ids[1], 1],
      [ids[2], 2],
      [ids[3], 3],
    ])

    const movedUp = movedDown
      ? moveChecklistSubtreeByOffset(movedDown, 2, -1)
      : null
    expect(movedUp?.map((entry) => [entry.$ref, entry.indent ?? 0])).toEqual([
      [ids[0], 0],
      [ids[1], 1],
      [ids[2], 2],
      [ids[3], 3],
      [ids[4], 0],
      [ids[5], 1],
    ])
  })

  // FR-CHECK-018, FR-CHECK-094
  it('handles Alt+ArrowDown by moving the full nested subtree', async () => {
    const built = makeItems([
      { label: 'Parent 1', indent: 0 },
      { label: 'Child 1a', indent: 1 },
      { label: 'Parent 2', indent: 0 },
    ])
    state.annotations = built.annotations
    state.items = built.items
    const parent1 = built.items[0]
    if (!parent1) throw new Error('parent missing')

    const event = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      altKey: true,
      cancelable: true,
    })
    handleChecklistReorderKeydown(event, parent1.key, SECTION)
    expect(event.defaultPrevented).toBe(true)
    await vi.waitFor(() => expect(state.writes).toHaveLength(1))

    expect(
      state.writes[0]?.map((entry) => [entry.$ref, entry.indent ?? 0]),
    ).toEqual([
      [built.annotations[2]?.$ref, 0],
      [built.annotations[0]?.$ref, 0],
      [built.annotations[1]?.$ref, 1],
    ])
  })

  // FR-CHECK-018, FR-CHECK-094
  it('rejects drag drop slots inside the dragged parent subtree and at its boundaries', () => {
    const built = makeItems([
      { label: 'Parent 1', indent: 0 },
      { label: 'Child 1a', indent: 1 },
      { label: 'Grand 1b', indent: 2 },
      { label: 'Parent 2', indent: 0 },
    ])
    state.annotations = built.annotations
    state.items = built.items
    checklistReorderState.checklistDragKey = built.items[0]?.key ?? null
    checklistReorderState.checklistDragSection = SECTION

    // Slots 0..3 are before Parent 1, inside its subtree, or immediately after it.
    expect(checklistDropAt(0)).toBeNull()
    expect(checklistDropAt(1)).toBeNull()
    expect(checklistDropAt(2)).toBeNull()
    expect(checklistDropAt(3)).toBeNull()
    // Slot 4 (after Parent 2) is a valid target.
    expect(checklistDropAt(4)).toEqual({ index: 4 })
  })

  // FR-CHECK-094
  it('applies 3 rapid Shift+Tab outdent steps before reactive state catches up', async () => {
    const built = makeItems([
      { label: 'L0', indent: 0 },
      { label: 'L1', indent: 1 },
      { label: 'L2', indent: 2 },
      { label: 'L3', indent: 3 },
    ])
    state.annotations = built.annotations
    state.items = built.items
    const deep = built.items[3]
    if (!deep) throw new Error('deep item missing')

    // Three rapid calls while `state.annotations` still holds the initial snapshot.
    await Promise.all([
      indentChecklistItem(deep, -1, SECTION),
      indentChecklistItem(deep, -1, SECTION),
      indentChecklistItem(deep, -1, SECTION),
    ])

    expect(state.writes).toHaveLength(3)
    expect(state.writes[0]?.[3]?.indent).toBe(2)
    expect(state.writes[1]?.[3]?.indent).toBe(1)
    expect(state.writes[2]?.[3]?.indent).toBeUndefined()
  })
})
