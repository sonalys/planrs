import { describe, expect, it } from 'vitest'
import { isNoopReorder, isSameInsertion, moveItemToIndex } from '@/lib/drag/reorder'

describe('isSameInsertion', () => {
  it('treats both slots around the source as no-ops', () => {
    expect(isSameInsertion(2, 2)).toBe(true)
    expect(isSameInsertion(2, 3)).toBe(true)
  })

  it('treats other slots as real moves', () => {
    expect(isSameInsertion(2, 0)).toBe(false)
    expect(isSameInsertion(2, 1)).toBe(false)
    expect(isSameInsertion(2, 4)).toBe(false)
  })

  it('handles unknown sources', () => {
    expect(isSameInsertion(-1, 0)).toBe(false)
  })
})

describe('isNoopReorder', () => {
  it('treats the source item and its neighbouring edges as no-ops', () => {
    expect(isNoopReorder(2, 2, false)).toBe(true)
    expect(isNoopReorder(2, 2, true)).toBe(true)
    expect(isNoopReorder(2, 1, true)).toBe(true)
    expect(isNoopReorder(2, 3, false)).toBe(true)
  })

  it('treats other targets as real moves', () => {
    expect(isNoopReorder(2, 0, false)).toBe(false)
    expect(isNoopReorder(2, 1, false)).toBe(false)
    expect(isNoopReorder(2, 3, true)).toBe(false)
    expect(isNoopReorder(0, 3, false)).toBe(false)
  })

  it('rejects unknown positions', () => {
    expect(isNoopReorder(-1, 0, false)).toBe(false)
    expect(isNoopReorder(0, -1, false)).toBe(false)
  })
})

describe('moveItemToIndex', () => {
  it('moves an item into a later slot', () => {
    expect(moveItemToIndex(['a', 'b', 'c'], 0, 3)).toEqual(['b', 'c', 'a'])
  })

  it('moves an item into an earlier slot', () => {
    expect(moveItemToIndex(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b'])
  })

  it('returns null when the item stays in place', () => {
    expect(moveItemToIndex(['a', 'b', 'c'], 1, 1)).toBeNull()
    expect(moveItemToIndex(['a', 'b', 'c'], 1, 2)).toBeNull()
  })

  it('rejects out-of-range positions', () => {
    expect(moveItemToIndex(['a'], -1, 0)).toBeNull()
    expect(moveItemToIndex(['a'], 0, -1)).toBeNull()
    expect(moveItemToIndex(['a'], 0, 2)).toBeNull()
  })
})
