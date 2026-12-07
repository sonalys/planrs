import { describe, expect, it } from 'vitest'
import { cellEditorMinWidth, cellEditorPlacement } from './cellEditorSurface'

const phone = { left: 0, top: 0, width: 414, height: 896 }
const desktop = { left: 0, top: 0, width: 1280, height: 800 }

describe('cell editor surface', () => {
  // FR-TABLE-033
  it('asks for more room for a list or a dictionary than for text', () => {
    expect(cellEditorMinWidth('list')).toBeGreaterThan(
      cellEditorMinWidth('string'),
    )
    expect(cellEditorMinWidth('dict')).toBe(cellEditorMinWidth('list'))
    expect(cellEditorMinWidth('reference')).toBeGreaterThan(
      cellEditorMinWidth('date'),
    )
    expect(cellEditorMinWidth('unknown')).toBe(cellEditorMinWidth('string'))
    // FR-PROP-063: a colour cell editor holds the whole colour picker.
    expect(cellEditorMinWidth('color')).toBeGreaterThan(
      cellEditorMinWidth('string'),
    )
  })

  // FR-TABLE-033
  it('widens a narrow cell to the minimum and keeps its corner', () => {
    const cell = { left: 40, top: 300, width: 120, height: 30 }
    expect(cellEditorPlacement(cell, phone, 320, 30)).toMatchObject({
      left: 40,
      top: 300,
      width: 320,
      minHeight: 30,
    })
  })

  // FR-TABLE-033
  it('keeps the width of a cell that is already wide enough', () => {
    const cell = { left: 200, top: 100, width: 480, height: 30 }
    expect(cellEditorPlacement(cell, desktop, 220, 30)).toMatchObject({
      left: 200,
      width: 480,
    })
  })

  // FR-TABLE-034
  it('moves left to stay inside the viewport at the right edge', () => {
    const cell = { left: 280, top: 300, width: 120, height: 30 }
    const placed = cellEditorPlacement(cell, phone, 320, 30)
    expect(placed.left + placed.width).toBe(414 - 8)
    expect(placed.width).toBe(320)
  })

  // FR-TABLE-034
  it('is never wider than the viewport', () => {
    const narrow = { left: 0, top: 0, width: 300, height: 600 }
    const cell = { left: 10, top: 100, width: 120, height: 30 }
    expect(cellEditorPlacement(cell, narrow, 320, 30)).toMatchObject({
      left: 8,
      width: 284,
    })
  })

  // FR-TABLE-034
  it('moves up when its content would pass the bottom edge', () => {
    const cell = { left: 40, top: 860, width: 120, height: 30 }
    const placed = cellEditorPlacement(cell, phone, 320, 200)
    expect(placed.top).toBe(896 - 8 - 200)
  })

  // FR-TABLE-034
  it('caps content taller than the viewport and scrolls it', () => {
    const cell = { left: 40, top: 300, width: 120, height: 30 }
    const placed = cellEditorPlacement(cell, phone, 320, 2000)
    expect(placed.maxHeight).toBe(896 - 16)
    expect(placed.top).toBe(8)
  })

  // FR-TABLE-034
  it('measures against the visible viewport when it is offset', () => {
    // An on-screen keyboard shrinks the visible area and can shift it.
    const visible = { left: 0, top: 120, width: 414, height: 400 }
    const cell = { left: 40, top: 100, width: 120, height: 30 }
    const placed = cellEditorPlacement(cell, visible, 220, 30)
    expect(placed.top).toBe(128)
    expect(placed.maxHeight).toBe(384)
  })

  // FR-TABLE-095
  it('caps minHeight when widening past a tall narrow wrapped cell', () => {
    const narrowWrapped = { left: 40, top: 100, width: 80, height: 246 }
    const widened = cellEditorPlacement(narrowWrapped, desktop, 220, 75)
    expect(widened.width).toBe(220)
    expect(widened.minHeight).toBe(40)

    // When the cell is already wide enough, keep its height floor.
    const alreadyWide = { left: 40, top: 100, width: 260, height: 120 }
    const sameWidth = cellEditorPlacement(alreadyWide, desktop, 220, 120)
    expect(sameWidth.width).toBe(260)
    expect(sameWidth.minHeight).toBe(120)
  })
})
