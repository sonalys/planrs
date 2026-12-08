import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId, newSectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { canvasFocusKey } from '@/lib/navigation/canvasFocusKey'
import { canvasState } from '@/lib/app/canvas/canvas.svelte'
import { pageSectionsState } from './pageSections.svelte'
import {
  handleSectionFocusIn,
  reportCanvasRouteSelection,
  restoreFocusKey,
} from './presence'
import { routingState } from '@/lib/app/core/routing.svelte'

/*
 * Requirements: the address names the objects selected on a canvas
 * (FR-CANVAS-193), and opening such an address selects the ones the canvas
 * still lists, or shows the block when none is left (FR-CANVAS-194).
 */

const first = documentId('0190a000-0000-7000-8000-00000000e001')
const second = documentId('0190a000-0000-7000-8000-00000000e002')
const gone = documentId('0190a000-0000-7000-8000-00000000e003')
const board = newSectionId()

let editor: HTMLElement
let block: HTMLElement
let surface: HTMLElement

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  pageSectionsState.pageSections = [
    {
      id: board as PageSectionEntry['id'],
      type: 'canvas',
      canvas: { objects: [{ $ref: first }, { $ref: second }] },
    },
  ]
  editor = document.createElement('div')
  editor.dataset.flowEditor = ''
  block = document.createElement('section')
  block.dataset.pageSection = board
  block.dataset.focusKey = board
  surface = document.createElement('div')
  surface.tabIndex = 0
  block.append(surface)
  editor.append(block)
  document.body.append(editor)
  canvasState.selectRequest = null
})

afterEach(() => {
  reportCanvasRouteSelection(board, [])
  editor.remove()
  pageSectionsState.pageSections = []
  routingState.focusedSectionKey = null
  canvasState.selectRequest = null
})

describe('a link to objects of a canvas', () => {
  // FR-CANVAS-194
  it('asks the canvas to show and select the objects it still lists', () => {
    const key = canvasFocusKey(board, [second, gone, first])
    routingState.focusedSectionKey = key
    restoreFocusKey(key)
    expect(canvasState.selectRequest).toMatchObject({
      sectionId: board,
      ids: [second, first],
      reveal: true,
    })
    expect(routingState.focusedSectionKey).toBe(key)
  })

  // FR-CANVAS-194
  it('shows the block itself when none of the objects is left', () => {
    const focused = vi.fn()
    editor.addEventListener('planrs-focus-section', (event) =>
      focused((event as CustomEvent<{ id: string }>).detail.id),
    )
    const key = canvasFocusKey(board, [gone])
    routingState.focusedSectionKey = key
    restoreFocusKey(key)
    expect(canvasState.selectRequest).toBeNull()
    expect(routingState.focusedSectionKey).toBe(board)
    expect(focused).toHaveBeenCalledWith(board)
  })
})

describe('the address of a canvas selection', () => {
  // FR-CANVAS-193
  it('names the selected objects while the canvas has the focus, and the block once none is', () => {
    routingState.focusedSectionKey = board
    reportCanvasRouteSelection(board, [first, second])
    expect(routingState.focusedSectionKey).toBe(
      canvasFocusKey(board, [first, second]),
    )
    // Focusing the canvas keeps the objects in the address.
    surface.focus()
    handleSectionFocusIn({ target: surface } as unknown as FocusEvent)
    expect(routingState.focusedSectionKey).toBe(
      canvasFocusKey(board, [first, second]),
    )
    reportCanvasRouteSelection(board, [])
    expect(routingState.focusedSectionKey).toBe(board)
  })

  // FR-CANVAS-193
  it('names objects selected before the focus moved into the canvas', () => {
    routingState.focusedSectionKey = 'title'
    reportCanvasRouteSelection(board, [second])
    expect(routingState.focusedSectionKey).toBe('title')
    handleSectionFocusIn({ target: surface } as unknown as FocusEvent)
    expect(routingState.focusedSectionKey).toBe(canvasFocusKey(board, [second]))
  })
})
