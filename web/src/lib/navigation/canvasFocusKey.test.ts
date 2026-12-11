import { describe, expect, it } from 'vitest'
import { canvasObjectId } from '@/lib/models/ids'
import { canvasFocusKey, parseCanvasFocusKey } from './canvasFocusKey'

const first = canvasObjectId('0190a000-0000-7000-8000-00000000c001')
const second = canvasObjectId('0190a000-0000-7000-8000-00000000c002')

describe('canvas focus keys', () => {
  // FR-CANVAS-193
  it('names the selected objects of a canvas in selection order', () => {
    expect(canvasFocusKey('board', [second, first])).toBe(
      `canvas:board|${second},${first}`,
    )
    expect(canvasFocusKey('board', [first])).toBe(`canvas:board|${first}`)
  })

  // FR-CANVAS-193
  it('names the canvas block itself while nothing is selected', () => {
    expect(canvasFocusKey('board', [])).toBe('board')
  })

  // FR-CANVAS-194
  it('reads back the block and the objects, one or several', () => {
    expect(parseCanvasFocusKey(canvasFocusKey('board', [first]))).toEqual({
      sectionId: 'board',
      ids: [first],
    })
    expect(
      parseCanvasFocusKey(canvasFocusKey('board', [second, first])),
    ).toEqual({ sectionId: 'board', ids: [second, first] })
    expect(parseCanvasFocusKey(`canvas:board|${first},${first}`)).toEqual({
      sectionId: 'board',
      ids: [first],
    })
  })

  // FR-CANVAS-194
  it('reads no canvas from other or malformed keys', () => {
    for (const key of [
      null,
      undefined,
      '',
      'board',
      `cell:${first}`,
      'canvas:',
      'canvas:board',
      `canvas:|${first}`,
      'canvas:board|',
      `canvas:board|${first},`,
      `canvas:board|${first},nope`,
    ]) {
      expect(parseCanvasFocusKey(key)).toBeNull()
    }
  })
})
