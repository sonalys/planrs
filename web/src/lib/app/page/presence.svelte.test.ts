import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Awareness } from '@/lib/collab/collabAwareness'
import {
  CELL_FOCUS_FIELD,
  FLOW_POINTER_FIELD,
  FLOW_SELECTION_FIELD,
  FLOW_VIEW_FIELD,
  SELECTION_FIELD,
} from '@/lib/collab/awareness'
import { pageDocumentState } from './pageDocument.svelte'
import {
  clearFlowAwareness,
  clearFlowPointer,
  handleSectionFocusIn,
  handleSectionFocusOut,
  presenceState,
  publishFlowPointer,
  publishFlowSelection,
  publishFlowView,
  resetFlowAwarenessTimers,
  restoreFocusKey,
} from './presence'
import { routingState } from '@/lib/app/core/routing.svelte'

const blockId = '0190a000-0000-7000-8000-000000000501'
const missingBlockId = '0190a000-0000-7000-8000-000000000599'

beforeEach(() => {
  vi.useFakeTimers()
  Element.prototype.scrollIntoView ??= () => {}
  document.body.innerHTML = `
    <div data-flow-editor contenteditable="true">
      <section data-page-section="${blockId}" data-section-kind="text" data-focus-key="${blockId}">
        <h2>Goals</h2><p>Body</p><h3>Risks</h3>
      </section>
    </div>
    <button type="button">Risks</button>`
})

afterEach(() => {
  vi.useRealTimers()
  routingState.focusedSectionKey = null
  document.body.replaceChildren()
})

describe('restoreFocusKey for a contents entry', () => {
  it('keeps the owning block UUID in the route when the page text loses focus to a contents entry', () => {
    const editor = document.querySelector<HTMLElement>('[data-flow-editor]')
    const entry = document.querySelector<HTMLElement>('button')
    const risksHeading = document.querySelector<HTMLElement>('h3')
    if (!editor || !entry || !risksHeading) throw new Error('fixture missing')
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    editor.focus()
    routingState.focusedSectionKey = blockId
    entry.focus()
    handleSectionFocusOut(new FocusEvent('focusout'))
    routingState.focusedSectionKey = blockId
    restoreFocusKey(blockId, 0, false, risksHeading)
    vi.runAllTimers()

    expect(routingState.focusedSectionKey).toBe(blockId)
    expect(scroll.mock.contexts[0]).toBe(risksHeading)
    expect(document.activeElement).toBe(entry)
  })
  it('holds off a clear only briefly for a block that never appears', () => {
    const entry = document.querySelector<HTMLElement>('button')
    if (!entry) throw new Error('fixture missing')
    routingState.focusedSectionKey = missingBlockId
    restoreFocusKey(missingBlockId, 0, false)
    vi.advanceTimersByTime(300)

    entry.focus()
    handleSectionFocusOut(new FocusEvent('focusout'))
    vi.advanceTimersByTime(0)

    expect(routingState.focusedSectionKey).toBeNull()
  })
})

describe('flow canvas awareness publishing (FR-AUTO-235)', () => {
  let awareness: Awareness | null = null

  beforeEach(() => {
    resetFlowAwarenessTimers()
    awareness = new Awareness({ clientID: 1 })
    pageDocumentState.collabAwareness = awareness
  })

  afterEach(() => {
    clearFlowAwareness()
    pageDocumentState.collabAwareness = null
    pageDocumentState.remoteFlowPointers = {}
    pageDocumentState.remoteFlowSelections = {}
    pageDocumentState.remoteFlowViews = {}
    awareness?.destroy()
    awareness = null
  })

  it('publishes throttled pointer and view, immediate selection, and scopes cleanup per automation', () => {
    if (!awareness) throw new Error('awareness missing')
    publishFlowPointer('auto-1', { x: 120.6, y: 45.2 })
    expect(awareness.getLocalState()?.[FLOW_POINTER_FIELD]).toEqual({
      automation: 'auto-1',
      x: 121,
      y: 45,
    })
    publishFlowPointer('auto-1', { x: 200, y: 80 })
    expect(awareness.getLocalState()?.[FLOW_POINTER_FIELD]).toEqual({
      automation: 'auto-1',
      x: 121,
      y: 45,
    })
    vi.advanceTimersByTime(50)
    expect(awareness.getLocalState()?.[FLOW_POINTER_FIELD]).toEqual({
      automation: 'auto-1',
      x: 200,
      y: 80,
    })
    publishFlowSelection('auto-1', ['r0:act:0', 'r0:act:0', 'bad\u0000id', ''])
    expect(awareness.getLocalState()?.[FLOW_SELECTION_FIELD]).toEqual({
      automation: 'auto-1',
      nodeIds: ['r0:act:0'],
    })
    publishFlowView('auto-1', { x: 320.126, y: 140.444, zoom: 1.25 }, 'n5')
    expect(awareness.getLocalState()?.[FLOW_VIEW_FIELD]).toEqual({
      automation: 'auto-1',
      x: 320.13,
      y: 140.44,
      zoom: 1.25,
      scope: 'n5',
    })
    publishFlowView('auto-1', { x: 320.126, y: 140.444, zoom: 1.25 })
    vi.advanceTimersByTime(50)
    expect(awareness.getLocalState()?.[FLOW_VIEW_FIELD]).toEqual({
      automation: 'auto-1',
      x: 320.13,
      y: 140.44,
      zoom: 1.25,
    })
    publishFlowPointer('auto-1', { x: Number.NaN, y: 10 })
    publishFlowView('auto-1', { x: 0, y: 0, zoom: 0 })
    vi.advanceTimersByTime(60)
    expect(awareness.getLocalState()?.[FLOW_POINTER_FIELD]).toEqual({
      automation: 'auto-1',
      x: 200,
      y: 80,
    })
    expect(awareness.getLocalState()?.[FLOW_VIEW_FIELD]).toEqual({
      automation: 'auto-1',
      x: 320.13,
      y: 140.44,
      zoom: 1.25,
    })
    clearFlowPointer('auto-other')
    clearFlowPointer('   ')
    clearFlowAwareness('auto-other')
    clearFlowAwareness('')
    expect(awareness.getLocalState()?.[FLOW_POINTER_FIELD]).toEqual({
      automation: 'auto-1',
      x: 200,
      y: 80,
    })
    expect(awareness.getLocalState()?.[FLOW_SELECTION_FIELD]).toEqual({
      automation: 'auto-1',
      nodeIds: ['r0:act:0'],
    })
    expect(awareness.getLocalState()?.[FLOW_VIEW_FIELD]).toEqual({
      automation: 'auto-1',
      x: 320.13,
      y: 140.44,
      zoom: 1.25,
    })
    publishFlowPointer('auto-1', { x: 999, y: 999 })
    clearFlowPointer(' auto-1 ')
    vi.advanceTimersByTime(100)
    expect(awareness.getLocalState()?.[FLOW_POINTER_FIELD]).toBeNull()
    clearFlowAwareness(' auto-1 ')
    expect(awareness.getLocalState()?.[FLOW_SELECTION_FIELD]).toBeNull()
    expect(awareness.getLocalState()?.[FLOW_VIEW_FIELD]).toBeNull()
  })

  it('exposes reactive flowPointers, flowSelections, and flowViews on presenceState', () => {
    const samplePointer = {
      clientId: 7,
      name: 'Alice',
      color: '#123456',
      x: 42,
      y: 84,
    }
    presenceState.flowPointers = { 'auto-1': [samplePointer] }
    expect(pageDocumentState.remoteFlowPointers['auto-1']).toEqual([
      samplePointer,
    ])
    expect(presenceState.flowPointers['auto-1']).toEqual([samplePointer])
  })
})

describe('collab selection clearing on non-text focus transitions', () => {
  let awareness: Awareness | null = null

  beforeEach(() => {
    vi.advanceTimersByTime(5000)
    awareness = new Awareness({ clientID: 1 })
    pageDocumentState.collabAwareness = awareness
    presenceState.collabFocusKey = null
    presenceState.collabCellFocusKey = null
    presenceState.collabSelectionSignature = ''
  })

  afterEach(() => {
    pageDocumentState.collabAwareness = null
    awareness?.destroy()
    awareness = null
  })

  it('clears stale text selection on blur, non-text focus, and both table cell focus and editing', () => {
    if (!awareness) throw new Error('awareness missing')
    const rowRef = '0190a000-0000-7000-8000-000000000511'
    const columnId = '0190a000-0000-7000-8000-000000000522'
    document.body.innerHTML = `
      <div class="table-cell" data-table-cell="${rowRef}|${columnId}" data-table-row-ref="${rowRef}" data-table-column-id="${columnId}" data-selection-key="${rowRef}|${columnId}" tabindex="0">
        <span>Cell</span>
        <div class="table-cell-editor"><input id="cell-input" value="Cell" /></div>
      </div>
      <section data-focus-key="properties" tabindex="0">Properties</section>
      <button type="button" id="outside">Outside</button>`
    const cell = document.querySelector<HTMLElement>('[data-table-cell]')
    const cellInput = document.querySelector<HTMLInputElement>('#cell-input')
    const propsBlock = document.querySelector<HTMLElement>('[data-focus-key]')
    const outside = document.querySelector<HTMLElement>('#outside')
    if (!cell || !cellInput || !propsBlock || !outside) {
      throw new Error('fixture missing')
    }

    const staleSelection = {
      parts: [
        {
          kind: 'text',
          key: blockId,
          anchor: 1,
          head: 4,
          text: 'oal',
          prefix: 'G',
          suffix: 's',
        },
      ],
    }
    awareness.setLocalStateField(SELECTION_FIELD, staleSelection)
    presenceState.collabSelectionSignature = JSON.stringify(staleSelection.parts)

    outside.focus()
    handleSectionFocusOut(new FocusEvent('focusout'))
    vi.advanceTimersByTime(50)
    expect(awareness.getLocalState()?.[SELECTION_FIELD]).toBeNull()

    awareness.setLocalStateField(SELECTION_FIELD, staleSelection)
    presenceState.collabSelectionSignature = JSON.stringify(staleSelection.parts)
    cell.focus()
    const cellEvent = new FocusEvent('focusin', { bubbles: true })
    Object.defineProperty(cellEvent, 'target', { value: cell })
    handleSectionFocusIn(cellEvent)
    vi.advanceTimersByTime(50)
    expect(awareness.getLocalState()?.[CELL_FOCUS_FIELD]).toEqual({
      key: `${rowRef}|${columnId}`,
    })
    expect(awareness.getLocalState()?.[SELECTION_FIELD]).toBeNull()

    awareness.setLocalStateField(SELECTION_FIELD, staleSelection)
    presenceState.collabSelectionSignature = JSON.stringify(staleSelection.parts)
    cellInput.focus()
    cellInput.setSelectionRange(0, 4)
    const editEvent = new FocusEvent('focusin', { bubbles: true })
    Object.defineProperty(editEvent, 'target', { value: cellInput })
    handleSectionFocusIn(editEvent)
    vi.advanceTimersByTime(50)
    expect(awareness.getLocalState()?.[CELL_FOCUS_FIELD]).toEqual({
      key: `${rowRef}|${columnId}`,
    })
    expect(awareness.getLocalState()?.[SELECTION_FIELD]).toBeNull()

    awareness.setLocalStateField(SELECTION_FIELD, staleSelection)
    presenceState.collabSelectionSignature = JSON.stringify(staleSelection.parts)
    propsBlock.focus()
    const propsEvent = new FocusEvent('focusin', { bubbles: true })
    Object.defineProperty(propsEvent, 'target', { value: propsBlock })
    handleSectionFocusIn(propsEvent)
    vi.advanceTimersByTime(50)
    expect(awareness.getLocalState()?.focus).toEqual({ key: 'properties' })
    expect(awareness.getLocalState()?.[SELECTION_FIELD]).toBeNull()
  })
})
