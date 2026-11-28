import { describe, expect, it } from 'vitest'
import { sameValue } from '@/lib/utils/equality'

describe('sameValue', () => {
  it('compares primitives and missing values', () => {
    expect(sameValue('same', 'same')).toBe(true)
    expect(sameValue(1, 1)).toBe(true)
    expect(sameValue(true, true)).toBe(true)
    expect(sameValue(null, null)).toBe(true)
    expect(sameValue(undefined, undefined)).toBe(true)
    expect(sameValue(undefined, null)).toBe(false)
    expect(sameValue('value', 'other')).toBe(false)
    expect(sameValue(0, false)).toBe(false)
  })

  it('compares arrays by value', () => {
    expect(sameValue([1, 2], [1, 2])).toBe(true)
    expect(sameValue([{ done: true }], [{ done: true }])).toBe(true)
    expect(sameValue([1, 2], [1, 2, 3])).toBe(false)
    expect(sameValue([1, 2], [2, 1])).toBe(false)
  })

  it('compares objects regardless of key order', () => {
    expect(
      sameValue(
        { type: 'reference', value: { $ref: 'page' } },
        { value: { $ref: 'page' }, type: 'reference' },
      ),
    ).toBe(true)
    expect(
      sameValue(
        { type: 'string', value: 'Title' },
        { type: 'string', value: 'Other' },
      ),
    ).toBe(false)
    expect(sameValue({ value: undefined }, {})).toBe(true)
  })
})
