import { describe, expect, it } from 'vitest'
import {
  canvasObjectId,
  newColumnId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'
import { tableCellReferenceSection } from '@/lib/models/page/references'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { owningCanvasSectionId, resolvePageBlock } from './blockPath'

const textId = newSectionId()
const checklistId = newSectionId()
const tableId = newSectionId()
const recurringId = newSectionId()
const commentsId = newSectionId()
const canvasId = newSectionId()
const viewId = newSectionId()

const topEntryId = newSectionId()
const topRowId = newRowId()
const topColId = newColumnId()
const topTaskId = newSectionId()
const topCommentId = newSectionId()

const shapeObjId = canvasObjectId('0190a000-0000-7000-8000-00000000c101')
const canvasChecklistId = canvasObjectId('0190a000-0000-7000-8000-00000000c102')
const canvasTableId = canvasObjectId('0190a000-0000-7000-8000-00000000c103')
const canvasEntryId = newSectionId()
const canvasRowId = newRowId()
const canvasColId = newColumnId()

const sections: PageSectionEntry[] = [
  { id: textId, type: 'text', value: '<p>Hello</p>' },
  { id: checklistId, type: 'checklist' },
  { id: tableId, type: 'table' },
  { id: recurringId, type: 'recurring', recurring: { title: 'Chores' } },
  { id: commentsId, type: 'comments' },
  { id: canvasId, type: 'canvas' },
  { id: viewId, type: 'view' },
]

const inside: Record<string, CoreBlock[]> = {
  [checklistId]: [{ id: topEntryId, type: 'entry', parent: checklistId }],
  [tableId]: [
    { id: topColId, type: 'column', parent: tableId },
    { id: topRowId, type: 'row', parent: tableId },
  ],
  [recurringId]: [
    { id: topTaskId, type: 'recurring_task', parent: recurringId },
  ],
  [commentsId]: [{ id: topCommentId, type: 'comment', parent: commentsId }],
  [canvasId]: [
    {
      id: shapeObjId,
      type: 'canvas_object',
      parent: canvasId,
      shape: 'rectangle',
    },
    {
      id: canvasChecklistId,
      type: 'checklist',
      parent: canvasId,
      block: { type: 'checklist' },
    },
    {
      id: canvasTableId,
      type: 'table',
      parent: canvasId,
      block: { type: 'table' },
    },
  ],
  [canvasChecklistId]: [
    { id: canvasEntryId, type: 'entry', parent: canvasChecklistId },
  ],
  [canvasTableId]: [
    { id: canvasColId, type: 'column', parent: canvasTableId },
    { id: canvasRowId, type: 'row', parent: canvasTableId },
  ],
}

describe('resolvePageBlock (FR-NAV-016, FR-CANVAS-241)', () => {
  it('resolves top-level sections directly', () => {
    expect(resolvePageBlock(sections, inside, textId)).toEqual({
      kind: 'section',
      sectionId: textId,
      sectionType: 'text',
    })
    expect(resolvePageBlock(sections, inside, canvasId)).toEqual({
      kind: 'section',
      sectionId: canvasId,
      sectionType: 'canvas',
    })
    expect(
      owningCanvasSectionId(resolvePageBlock(sections, inside, canvasId)),
    ).toBe(canvasId)
    expect(
      owningCanvasSectionId(resolvePageBlock(sections, inside, viewId)),
    ).toBeNull()
  })
  it('resolves top-level checklist entries and table rows/columns', () => {
    expect(resolvePageBlock(sections, inside, topEntryId)).toEqual({
      kind: 'checklist-entry',
      sectionId: checklistId,
      entryId: topEntryId,
    })
    expect(resolvePageBlock(sections, inside, topRowId)).toEqual({
      kind: 'table-row',
      sectionId: tableId,
      rowId: topRowId,
    })
    expect(resolvePageBlock(sections, inside, topColId)).toEqual({
      kind: 'table-column',
      sectionId: tableId,
      columnId: topColId,
    })
    expect(
      resolvePageBlock(
        sections,
        inside,
        tableCellReferenceSection(topRowId, topColId),
      ),
    ).toEqual({
      kind: 'table-cell',
      sectionId: tableId,
      rowId: topRowId,
      columnId: topColId,
    })
    expect(
      resolvePageBlock(
        sections,
        inside,
        tableCellReferenceSection(topRowId, canvasColId),
      ),
    ).toBeNull()
    expect(resolvePageBlock(sections, inside, topTaskId)).toEqual({
      kind: 'recurring-task',
      sectionId: recurringId,
      taskId: topTaskId,
    })
    expect(resolvePageBlock(sections, inside, topCommentId)).toEqual({
      kind: 'comment',
      sectionId: commentsId,
      commentId: topCommentId,
    })
  })
  it('resolves direct canvas objects and nested canvas checklist/table blocks back to the canvas', () => {
    const shape = resolvePageBlock(sections, inside, shapeObjId)
    expect(shape).toEqual({
      kind: 'canvas-object',
      sectionId: canvasId,
      objectId: shapeObjId,
      blockType: 'canvas_object',
    })
    expect(owningCanvasSectionId(shape)).toBe(canvasId)

    const canvasChecklist = resolvePageBlock(
      sections,
      inside,
      canvasChecklistId,
    )
    expect(canvasChecklist).toEqual({
      kind: 'canvas-object',
      sectionId: canvasId,
      objectId: canvasChecklistId,
      blockType: 'checklist',
    })

    const nestedEntry = resolvePageBlock(sections, inside, canvasEntryId)
    expect(nestedEntry).toEqual({
      kind: 'canvas-checklist-entry',
      sectionId: canvasId,
      objectId: canvasChecklistId,
      entryId: canvasEntryId,
    })
    expect(owningCanvasSectionId(nestedEntry)).toBe(canvasId)

    const nestedRow = resolvePageBlock(sections, inside, canvasRowId)
    expect(nestedRow).toEqual({
      kind: 'canvas-table-row',
      sectionId: canvasId,
      objectId: canvasTableId,
      rowId: canvasRowId,
    })
    expect(owningCanvasSectionId(nestedRow)).toBe(canvasId)

    const nestedCol = resolvePageBlock(sections, inside, canvasColId)
    expect(nestedCol).toEqual({
      kind: 'canvas-table-column',
      sectionId: canvasId,
      objectId: canvasTableId,
      columnId: canvasColId,
    })
    expect(owningCanvasSectionId(nestedCol)).toBe(canvasId)

    const nestedCell = resolvePageBlock(
      sections,
      inside,
      tableCellReferenceSection(canvasRowId, canvasColId),
    )
    expect(nestedCell).toEqual({
      kind: 'canvas-table-cell',
      sectionId: canvasId,
      objectId: canvasTableId,
      rowId: canvasRowId,
      columnId: canvasColId,
    })
    expect(owningCanvasSectionId(nestedCell)).toBe(canvasId)
  })
  it('returns null for unknown, orphaned, cyclic, or bare unlisted canvas children and falls back for unknown checklist children', () => {
    const unknown = newSectionId()
    expect(resolvePageBlock(sections, inside, unknown)).toBeNull()
    expect(resolvePageBlock(sections, inside, null)).toBeNull()

    const bareCanvasChild = newSectionId()
    const bareGrandchild = newSectionId()
    const foreignChecklistChild = newSectionId()
    const orphanParent = newSectionId()
    const orphanChild = newSectionId()
    const cycleA = newSectionId()
    const cycleB = newSectionId()
    const damagedInside: Record<string, CoreBlock[]> = {
      [canvasId]: [
        { id: bareCanvasChild, type: 'checklist', parent: canvasId },
      ],
      [bareCanvasChild]: [
        { id: bareGrandchild, type: 'entry', parent: bareCanvasChild },
      ],
      [checklistId]: [
        { id: foreignChecklistChild, type: 'placeholder', parent: checklistId },
      ],
      [orphanParent]: [
        { id: orphanChild, type: 'entry', parent: orphanParent },
      ],
      [cycleA]: [{ id: cycleB, type: 'entry', parent: cycleA }],
      [cycleB]: [{ id: cycleA, type: 'entry', parent: cycleB }],
    }
    expect(
      resolvePageBlock(sections, damagedInside, bareCanvasChild),
    ).toBeNull()
    expect(resolvePageBlock(sections, damagedInside, bareGrandchild)).toBeNull()
    expect(
      resolvePageBlock(sections, damagedInside, foreignChecklistChild),
    ).toEqual({
      kind: 'section',
      sectionId: checklistId,
      sectionType: 'checklist',
    })
    expect(resolvePageBlock(sections, damagedInside, orphanChild)).toBeNull()
    expect(resolvePageBlock(sections, damagedInside, cycleA)).toBeNull()
  })
})
