import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canvasObjectId, newSectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { canvasFocusKey } from '@/lib/navigation/canvasFocusKey'
import { canvasState } from '@/lib/app/canvas/canvas.svelte'
import { pageDocumentState } from './pageDocument.svelte'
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
 * still holds, or shows the block when none is left (FR-CANVAS-194).
 */

const first = canvasObjectId('0190a000-0000-7000-8000-00000000e001')
const second = canvasObjectId('0190a000-0000-7000-8000-00000000e002')
const gone = canvasObjectId('0190a000-0000-7000-8000-00000000e003')
const board = newSectionId()

let editor: HTMLElement
let block: HTMLElement
let surface: HTMLElement

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  const sections: PageSectionEntry[] = [
    {
      id: board as PageSectionEntry['id'],
      type: 'canvas',
    },
  ]
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: sections,
    inside: {
      [board]: [
        { id: first, type: 'canvas_object', parent: board },
        { id: second, type: 'canvas_object', parent: board },
      ],
    },
  }
  pageSectionsState.pageSections = sections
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
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
    inside: {},
  }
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

  // FR-CANVAS-193, FR-CANVAS-234: focusing a checklist entry inside an
  // embedded canvas checklist resolves to the enclosing canvas block rather
  // than leaking the inner checklist object id or raw `checklist:` entry key.
  it('resolves focus inside an embedded canvas checklist to the enclosing canvas block', () => {
    const embed = document.createElement('section')
    embed.dataset.canvasEmbed = 'checklist'
    embed.dataset.pageSection = first
    const row = document.createElement('div')
    row.dataset.focusKey = 'checklist:entry-1'
    row.tabIndex = 0
    embed.append(row)
    surface.append(embed)

    handleSectionFocusIn({ target: row } as unknown as FocusEvent)
    expect(routingState.focusedSectionKey).toBe(board)
  })
})
