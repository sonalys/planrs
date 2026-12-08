import { describe, expect, it } from 'vitest'
import { newDocumentId } from '@/lib/models/ids'
import {
  MAX_CHECKLIST_INDENT,
  checklistIndent,
  type ChecklistRowAnnotation,
  checklistSubtreeEnd,
  indentChecklistEntries,
  moveChecklistSubtree,
  normalizeChecklistIndents,
  withChecklistIndent,
} from './checklistIndent'
import type { ReferenceAnnotation } from '@/lib/models/types'

function row(indent = 0): ReferenceAnnotation {
  const annotation: ReferenceAnnotation = {
    $ref: newDocumentId(),
    properties: { label: 'title', done: 'done' },
  }
  return indent > 0 ? withChecklistIndent(annotation, indent) : annotation
}

function indents(list: readonly ReferenceAnnotation[]): number[] {
  return list.map(checklistIndent)
}

describe('checklist indentation', () => {
  it('clamps a jump to one level under the previous row', () => {
    const list = [row(0), row(3), row(3)]
    expect(indents(normalizeChecklistIndents(list))).toEqual([0, 1, 2])
  })

  it('caps the deepest row', () => {
    const list = Array.from({ length: 6 }, () => row(6))
    expect(Math.max(...indents(normalizeChecklistIndents(list)))).toBe(
      MAX_CHECKLIST_INDENT,
    )
  })

  it('indents the whole subtree and finds its end', () => {
    const list = [row(0), row(0), row(1), row(2), row(0)]
    expect(checklistSubtreeEnd(list, 1)).toBe(4)
    const next = indentChecklistEntries(list, 1, 1)
    expect(next && indents(next)).toEqual([0, 1, 2, 3, 0])
  })

  it('refuses to indent the first row or past the level limit', () => {
    expect(indentChecklistEntries([row(0), row(0)], 0, 1)).toBeNull()
    const list = [row(0), row(MAX_CHECKLIST_INDENT)]
    expect(indentChecklistEntries(list, 1, 1)).toBeNull()
    const nested = [row(0), row(2), row(MAX_CHECKLIST_INDENT)]
    expect(indentChecklistEntries(nested, 1, 1)).toBeNull()
  })

  it('outdents the whole subtree and refuses to outdent a top row', () => {
    const list = [row(0), row(1), row(2), row(0)]
    const next = indentChecklistEntries(list, 1, -1)
    expect(next && indents(next)).toEqual([0, 0, 1, 0])
    expect(indentChecklistEntries(list, 0, -1)).toBeNull()
  })

  it('moves a subtree with its children and keeps its depth when allowed', () => {
    const list = [row(0), row(1), row(2), row(0)]
    const next = moveChecklistSubtree(list, 1, 4)
    expect(next && indents(next)).toEqual([0, 0, 1, 2])
    expect(next?.[2]?.$ref).toBe(list[1]?.$ref)
    expect(next?.[3]?.$ref).toBe(list[2]?.$ref)
  })

  it('clamps a dropped subtree to the destination level', () => {
    const list = [row(0), row(0), row(1)]
    const next = moveChecklistSubtree(list, 2, 0)
    expect(next && indents(next)).toEqual([0, 0, 0])
  })

  it('rejects dropping a row inside its own subtree', () => {
    const list = [row(0), row(1), row(2)]
    expect(moveChecklistSubtree(list, 0, 2)).toBeNull()
  })
})

// FR-CHECK-074: a block inside the checklist that is no entry has no indent
// and takes no part in indenting the entries around it.
describe('checklist indentation around a row that is no entry', () => {
  const foreign = (): ChecklistRowAnnotation => ({ $ref: newDocumentId(), foreign: true })

  it('clamps an entry after it against the entry before it', () => {
    const list = [row(0), row(1), foreign(), row(2), row(3)]
    const next = normalizeChecklistIndents(list)
    expect(indents(next)).toEqual([0, 1, 0, 2, 3])
    expect(next[2]).toBe(list[2])
    // A first entry after one is still at the top.
    expect(indents(normalizeChecklistIndents([foreign(), row(2)]))).toEqual([0, 0])
  })

  it('indents an entry after it against the entry before it, and never itself', () => {
    const list = [row(0), foreign(), row(0)]
    const next = indentChecklistEntries(list, 2, 1)
    expect(next && indents(next)).toEqual([0, 0, 1])
    expect(next?.[1]).toBe(list[1])
    expect(indentChecklistEntries(list, 1, 1)).toBeNull()
    expect(indentChecklistEntries([foreign(), row(0)], 1, 1)).toBeNull()
  })

  it('goes with the entries around it when they move, and has none under it', () => {
    const list = [row(0), row(1), foreign(), row(2), row(0)]
    expect(checklistSubtreeEnd(list, 1)).toBe(4)
    expect(checklistSubtreeEnd(list, 2)).toBe(3)
    // Outdenting the parent leaves the row that is no entry as it is.
    const outdented = indentChecklistEntries(list, 1, -1)
    expect(outdented && indents(outdented)).toEqual([0, 0, 0, 1, 0])
    expect(outdented?.[2]).toBe(list[2])
    // A trailing one is not under the entry before it.
    expect(checklistSubtreeEnd([row(0), row(1), foreign()], 0)).toBe(2)
    // It moves on its own, and an entry dropped after it is clamped
    // against the entry before it.
    const moved = moveChecklistSubtree(list, 2, 0)
    expect(moved?.[0]).toEqual(list[2])
    const dropped = moveChecklistSubtree([row(0), row(1), foreign(), row(0), row(2)], 3, 3)
    expect(dropped).toBeNull()
    const after = moveChecklistSubtree([row(0), row(1), foreign(), row(1)], 3, 2)
    expect(after && indents(after)).toEqual([0, 1, 1, 0])
  })
})

describe('checklist annotation validation', () => {
  it('accepts an indent only alongside the checklist mapping', async () => {
    const { isReferenceAnnotation } = await import('@/lib/models/types')
    expect(
      isReferenceAnnotation({
        $ref: newDocumentId(),
        properties: { label: 'title', done: 'done' },
        indent: 2,
      }),
    ).toBe(true)
    expect(
      isReferenceAnnotation({ $ref: newDocumentId(), indent: 0 }),
    ).toBe(true)
  })

  it('rejects indent on non-checklist references or invalid depths', async () => {
    const { isReferenceAnnotation } = await import('@/lib/models/types')
    expect(
      isReferenceAnnotation({
        $ref: newDocumentId(),
        section: 'checklist',
        indent: 1,
      }),
    ).toBe(false)
    expect(
      isReferenceAnnotation({ $ref: newDocumentId(), indent: -1 }),
    ).toBe(false)
    expect(
      isReferenceAnnotation({ $ref: newDocumentId(), indent: 1.5 }),
    ).toBe(false)
    expect(
      isReferenceAnnotation({
        $ref: newDocumentId(),
        indent: MAX_CHECKLIST_INDENT + 1,
      }),
    ).toBe(false)
    expect(
      isReferenceAnnotation({ $ref: newDocumentId(), indent: 1, extra: true }),
    ).toBe(false)
  })
})
