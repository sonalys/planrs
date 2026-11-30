import { beforeEach, describe, expect, it } from 'vitest'
import {
  clampColumnWidth,
  COLUMN_MAX_WIDTH,
  COLUMN_MIN_WIDTH,
  columnLayout,
  readColumnWidths,
  saveColumnWidths,
} from './columnWidths'

const KEY = 'planrs:offline:tableColumnWidths:table-1'

describe('column widths', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  // FR-TABLE-041
  it('keeps a width between the narrowest and the widest column', () => {
    expect(clampColumnWidth(10)).toBe(COLUMN_MIN_WIDTH)
    expect(clampColumnWidth(5000)).toBe(COLUMN_MAX_WIDTH)
    expect(clampColumnWidth(180.4)).toBe(180)
  })

  // FR-TABLE-042
  it('remembers widths per table on this device', () => {
    saveColumnWidths('table-1', { a: 200, b: 90 }, ['a', 'b'])
    saveColumnWidths('table-2', { a: 300 }, ['a'])

    expect(JSON.parse(localStorage.getItem(KEY) ?? 'null')).toEqual({
      a: 200,
      b: 90,
    })
    expect(readColumnWidths('table-1')).toEqual({ a: 200, b: 90 })
    expect(readColumnWidths('table-2')).toEqual({ a: 300 })
    expect(readColumnWidths('table-3')).toEqual({})
  })

  // FR-TABLE-042
  it('drops widths of columns the table no longer has', () => {
    saveColumnWidths('table-1', { a: 200, gone: 150 }, ['a', 'b'])

    expect(readColumnWidths('table-1')).toEqual({ a: 200 })
  })

  // FR-TABLE-043
  it('forgets a table that has no widths left', () => {
    saveColumnWidths('table-1', { a: 200 }, ['a'])
    saveColumnWidths('table-1', {}, ['a'])

    expect(localStorage.getItem(KEY)).toBeNull()
  })

  // FR-TABLE-042
  it('ignores stored values that are not widths', () => {
    for (const stored of ['[120, 200]', '"wide"', '{"a":"200","b":null}', '{']) {
      localStorage.setItem(KEY, stored)
      expect(readColumnWidths('table-1')).toEqual({})
    }
    localStorage.setItem(KEY, '{"a":12,"b":99999,"c":240}')
    expect(readColumnWidths('table-1')).toEqual({
      a: COLUMN_MIN_WIDTH,
      b: COLUMN_MAX_WIDTH,
      c: 240,
    })
  })

  // FR-TABLE-042
  it('remembers nothing for a block without an id', () => {
    saveColumnWidths(undefined, { a: 200 }, ['a'])

    expect(localStorage.length).toBe(0)
    expect(readColumnWidths(undefined)).toEqual({})
  })

  // FR-TABLE-026
  it('leaves the table to size itself while no column has a width', () => {
    expect(columnLayout({}, ['a', 'b'], true)).toEqual({
      fixed: false,
      width: null,
      minWidth: null,
    })
  })

  // FR-TABLE-041
  it('makes the table as wide as its columns when all have a width', () => {
    expect(columnLayout({ a: 200, b: 100 }, ['a', 'b'], true)).toEqual({
      fixed: true,
      width: 344,
      minWidth: null,
    })
    expect(columnLayout({ a: 200, b: 100 }, ['a', 'b'], false).width).toBe(300)
  })

  // FR-TABLE-043
  it('lets a column without a width take what is left, down to its minimum', () => {
    expect(columnLayout({ a: 200 }, ['a', 'b', 'c'], true)).toEqual({
      fixed: true,
      width: null,
      minWidth: 200 + 120 + 120 + 44,
    })
  })
})
