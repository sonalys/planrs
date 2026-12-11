import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import {
  FLOW_POINTER_FIELD,
  FLOW_SELECTION_FIELD,
  FLOW_VIEW_FIELD,
} from '@/lib/collab/awareness'
import { pageDocumentState } from './pageDocument.svelte'
import {
  clearFlowAwareness,
  clearFlowPointer,
  handleSectionFocusOut,
  presenceState,
  publishFlowPointer,
  publishFlowSelection,
  publishFlowView,
  resetFlowAwarenessTimers,
  restoreFocusKey,
} from './presence'
import { routingState } from '@/lib/app/core/routing.svelte'

/*
 * Requirements: a contents entry names its owning block UUID in the page's
 * route even when choosing it took focus out of the page text
 * (FR-SECTION-102, FR-NAV-016), and opening it scrolls directly to that
 * heading without moving focus there (FR-SECTION-099).
 */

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
  // FR-SECTION-099, FR-SECTION-102, FR-NAV-016
  it('keeps the owning block UUID in the route when the page text loses focus to a contents entry', () => {
    const editor = document.querySelector<HTMLElement>('[data-flow-editor]')
    const entry = document.querySelector<HTMLElement>('button')
    const risksHeading = document.querySelector<HTMLElement>('h3')
    if (!editor || !entry || !risksHeading) throw new Error('fixture missing')
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    editor.focus()
    routingState.focusedSectionKey = blockId

    // Pressing the entry takes focus out of the page text; the clear that
    // focus change schedules runs only after the entry has been opened.
    entry.focus()
    handleSectionFocusOut(new FocusEvent('focusout'))
    routingState.focusedSectionKey = blockId
    restoreFocusKey(blockId, 0, false, risksHeading)
    vi.runAllTimers()

    expect(routingState.focusedSectionKey).toBe(blockId)
    expect(scroll.mock.contexts[0]).toBe(risksHeading)
    expect(document.activeElement).toBe(entry)
  })

  // FR-SECTION-102
  it('holds off a clear only briefly for a block that never appears', () => {
    const entry = document.querySelector<HTMLElement>('button')
    if (!entry) throw new Error('fixture missing')
    routingState.focusedSectionKey = missingBlockId
    restoreFocusKey(missingBlockId, 0, false)
    // The lookup keeps retrying for a while; past the first quarter second
    // a focus leaving for another control clears the anchor again.
    vi.advanceTimersByTime(300)

    entry.focus()
    handleSectionFocusOut(new FocusEvent('focusout'))
    vi.advanceTimersByTime(0)

    expect(routingState.focusedSectionKey).toBeNull()
  })
})

describe('flow canvas awareness publishing (FR-AUTO-235)', () => {
  let doc: Y.Doc | null = null
  let awareness: Awareness | null = null

  beforeEach(() => {
    resetFlowAwarenessTimers()
    doc = new Y.Doc()
    awareness = new Awareness(doc)
    pageDocumentState.collabAwareness = awareness
  })

  afterEach(() => {
    clearFlowAwareness()
    pageDocumentState.collabAwareness = null
    pageDocumentState.remoteFlowPointers = {}
    pageDocumentState.remoteFlowSelections = {}
    pageDocumentState.remoteFlowViews = {}
    awareness?.destroy()
    doc?.destroy()
    awareness = null
    doc = null
  })

  it('publishes throttled pointer and view, immediate selection, and scopes cleanup per automation', () => {
    if (!awareness) throw new Error('awareness missing')

    // Leading edge publishes immediately
    publishFlowPointer('auto-1', { x: 120.6, y: 45.2 })
    expect(awareness.getLocalState()?.[FLOW_POINTER_FIELD]).toEqual({
      automation: 'auto-1',
      x: 121,
      y: 45,
    })

    // Rapid move within 50ms window coalesces onto the trailing edge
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

    // Selection publishes immediately, dedupes nodeIds, and rejects invalid/control ids
    publishFlowSelection('auto-1', ['r0:act:0', 'r0:act:0', 'bad\u0000id', ''])
    expect(awareness.getLocalState()?.[FLOW_SELECTION_FIELD]).toEqual({
      automation: 'auto-1',
      nodeIds: ['r0:act:0'],
    })

    // View publishes with rounded coordinates, zoom, and optional Map List scope (`FR-AUTO-265`)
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

    // Invalid coordinates/zoom are ignored without clobbering valid state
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

    // Leaving another automation id or empty/invalid id must NOT clear auto-1's state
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

    // Clearing matching automation (including trimmed key) cancels pending timers and clears all 3 fields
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
