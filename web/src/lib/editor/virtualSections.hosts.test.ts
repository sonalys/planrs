import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import SectionHostsHarness from '@/test/SectionHostsHarness.svelte'

/*
 * Requirements: an opaque section (checklist, table, view) rendered inside the
 * page editor keeps following the page's state for as long as it is shown,
 * whatever the editor was doing when it created the section's node view.
 */

afterEach(() => {
  document.body.replaceChildren()
})

function widgetText(target: HTMLElement, id: string): string | null {
  return (
    target.querySelector(`[data-widget="${id}"]`)?.textContent?.trim() ?? null
  )
}

/** State changes here flush on their own, as they do in the running app. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('page section hosts', () => {
  // FR-TABLE-012
  it('keeps every widget reactive after the effect that created them runs again', async () => {
    const target = document.createElement('div')
    document.body.append(target)
    const view = render(SectionHostsHarness, { revision: 0, host: target })
    await waitFor(() => expect(widgetText(target, 'second')).toBe('one'))

    // The creating effect runs again, as it does when the page structure is
    // saved. The widgets it mounted earlier stay on the page.
    await view.rerender({ revision: 1 })
    await settle()
    view.component.setLabels({ first: 'two', second: 'two' })
    await settle()
    expect(widgetText(target, 'first')).toBe('two')
    expect(widgetText(target, 'second')).toBe('two')

    // Each widget must still follow a change that only it reads.
    view.component.setLabels({ second: 'three' })
    await settle()
    expect(widgetText(target, 'second')).toBe('three')
    view.component.setLabels({ first: 'four' })
    await settle()
    expect(widgetText(target, 'first')).toBe('four')
  })
})
