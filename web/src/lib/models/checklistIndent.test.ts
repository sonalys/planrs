import { describe, expect, it } from 'vitest'
import { newDocumentId } from './ids'
import {
  MAX_CHECKLIST_INDENT,
  checklistIndent,
  checklistSubtreeEnd,
  indentChecklistEntries,
  moveChecklistSubtree,
  normalizeChecklistIndents,
  withChecklistIndent,
} from './checklistIndent'
import type { ReferenceAnnotation } from './types'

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

describe('checklist annotation validation', () => {
  it('accepts an indent only alongside the checklist mapping', async () => {
    const { isReferenceAnnotation } = await import('./types')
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
    const { isReferenceAnnotation } = await import('./types')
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
