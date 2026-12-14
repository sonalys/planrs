import { render, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import SectionHostsHarness from '@/test/SectionHostsHarness.svelte'

afterEach(() => {
  document.body.replaceChildren()
})

function widgetText(target: HTMLElement, id: string): string | null {
  return (
    target.querySelector(`[data-widget="${id}"]`)?.textContent?.trim() ?? null
  )
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('page section hosts', () => {
  it('keeps every widget reactive after the effect that created them runs again', async () => {
    const target = document.createElement('div')
    document.body.append(target)
    const view = render(SectionHostsHarness, { revision: 0, host: target })
    await waitFor(() => expect(widgetText(target, 'second')).toBe('one'))
    await view.rerender({ revision: 1 })
    await settle()
    view.component.setLabels({ first: 'two', second: 'two' })
    await settle()
    expect(widgetText(target, 'first')).toBe('two')
    expect(widgetText(target, 'second')).toBe('two')
    view.component.setLabels({ second: 'three' })
    await settle()
    expect(widgetText(target, 'second')).toBe('three')
    view.component.setLabels({ first: 'four' })
    await settle()
    expect(widgetText(target, 'first')).toBe('four')
  })
})
