import { describe, expect, it } from 'vitest'
import { moveItemToIndex } from './reorder'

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
