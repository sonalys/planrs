import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleSectionFocusOut, restoreFocusKey } from './presence.svelte'
import { routingState } from './routing.svelte'

/*
 * Requirements: a contents entry names its heading in the page's section
 * anchor even when choosing it took focus out of the page text
 * (FR-SECTION-102), and opening it scrolls to that heading without moving
 * focus there (FR-SECTION-099).
 */

const blockId = '0190a000-0000-7000-8000-000000000501'
const tocKey = `toc:${blockId}:1`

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
  // FR-SECTION-099, FR-SECTION-102
  it('keeps the entry in the section anchor when the page text loses focus to it', () => {
    const editor = document.querySelector<HTMLElement>('[data-flow-editor]')
    const entry = document.querySelector<HTMLElement>('button')
    if (!editor || !entry) throw new Error('fixture missing')
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    editor.focus()
    routingState.focusedSectionKey = blockId

    // Pressing the entry takes focus out of the page text; the clear that
    // focus change schedules runs only after the entry has been opened.
    entry.focus()
    handleSectionFocusOut(new FocusEvent('focusout'))
    routingState.focusedSectionKey = tocKey
    restoreFocusKey(tocKey, 0, false)
    vi.runAllTimers()

    expect(routingState.focusedSectionKey).toBe(tocKey)
    expect(scroll.mock.contexts[0]).toHaveTextContent('Risks')
    expect(document.activeElement).toBe(entry)
  })

  // FR-SECTION-102
  it('holds off a clear only briefly for a heading that never appears', () => {
    const entry = document.querySelector<HTMLElement>('button')
    if (!entry) throw new Error('fixture missing')
    const missing = `toc:${blockId}:7`
    routingState.focusedSectionKey = missing
    restoreFocusKey(missing, 0, false)
    // The lookup keeps retrying for a while; past the first quarter second
    // a focus leaving for another control clears the anchor again.
    vi.advanceTimersByTime(300)

    entry.focus()
    handleSectionFocusOut(new FocusEvent('focusout'))
    vi.advanceTimersByTime(0)

    expect(routingState.focusedSectionKey).toBeNull()
  })
})
