import { describe, expect, it } from 'vitest'
import { rebaseChecklistList } from './checklistRebase'
import type { ReferenceAnnotation } from './types'

/*
 * DR-0051, FR-SYNC-039: a change computed from the checklist on screen is
 * applied to the device's replica, which may already hold entries the screen
 * does not show yet. Those must survive the change.
 */

function list(...refs: string[]): ReferenceAnnotation[] {
  return refs.map((spec) => {
    const [ref, indent] = spec.split(':')
    return {
      $ref: ref,
      ...(indent ? { indent: Number(indent) } : {}),
    } as ReferenceAnnotation
  })
}

function refs(entries: ReferenceAnnotation[]): string[] {
  return entries.map(
    (entry) => `${entry.$ref}${entry.indent ? `:${entry.indent}` : ''}`,
  )
}

describe('rebaseChecklistList', () => {
  it('is the wanted list when the replica holds what the screen showed', () => {
    const base = list('a', 'b', 'c')
    expect(refs(rebaseChecklistList(base, list('c', 'a', 'b'), base))).toEqual([
      'c',
      'a',
      'b',
    ])
  })

  // FR-CHECK-056: an entry just made is in the replica before the screen.
  it('keeps an entry the replica has and the screen did not show yet', () => {
    const base = list('a', 'b', 'c')
    const current = list('a', 'b', 'new', 'c')
    // Backspace removed b on screen.
    expect(refs(rebaseChecklistList(base, list('a', 'c'), current))).toEqual([
      'a',
      'new',
      'c',
    ])
  })

  it('keeps entries a collaborator added, after the entry they follow', () => {
    const base = list('a', 'b', 'c')
    const current = list('x', 'a', 'b', 'y', 'c')
    // A drag moved c to the top.
    expect(refs(rebaseChecklistList(base, list('c', 'a', 'b'), current))).toEqual([
      'x',
      'c',
      'a',
      'b',
      'y',
    ])
  })

  it('keeps an entry removed since the change was computed removed', () => {
    const base = list('a', 'b', 'c')
    const current = list('a', 'c')
    expect(refs(rebaseChecklistList(base, list('c', 'b', 'a'), current))).toEqual([
      'c',
      'a',
    ])
  })

  // FR-CHECK-039: undo puts an entry back that neither list holds.
  it('adds an entry the change puts back', () => {
    const base = list('a', 'c')
    const current = list('a', 'c', 'd')
    expect(refs(rebaseChecklistList(base, list('a', 'b', 'c'), current))).toEqual([
      'a',
      'b',
      'c',
      'd',
    ])
  })

  // FR-CHECK-017: the change's indents win for the entries it holds.
  it('takes the indents of the change', () => {
    const base = list('a', 'b')
    const current = list('a', 'b', 'n')
    expect(refs(rebaseChecklistList(base, list('a', 'b:1'), current))).toEqual([
      'a',
      'b:1',
      'n',
    ])
  })
})
