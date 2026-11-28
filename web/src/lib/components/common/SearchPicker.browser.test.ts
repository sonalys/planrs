import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import SearchPicker from '@/lib/components/common/SearchPicker.svelte'
import { documentId } from '@/lib/models/ids'

const pages = [
  { id: documentId('0190a000-0000-7000-8000-000000000101'), title: 'Roadmap' },
  {
    id: documentId('0190a000-0000-7000-8000-000000000102'),
    title: 'Release tracker',
  },
]

function topElementAt(element: Element): Element | null {
  const rect = element.getBoundingClientRect()
  return document.elementFromPoint(
    rect.left + rect.width / 2,
    rect.top + rect.height / 2,
  )
}

describe('SearchPicker in a real browser', () => {
  it('keeps the chevron area clickable through the trigger', async () => {
    render(SearchPicker, {
      value: null,
      options: pages,
      ariaLabel: 'Search pages',
      onchange: vi.fn(),
    })

    const trigger = screen.getByRole('button', { name: 'Search pages' })
    const chevron = document.querySelector('.search-picker-chevron') as Element

    expect(topElementAt(chevron)?.closest('button')).toBe(trigger)
  })

  it('opens the listbox and reaches the clicked option', async () => {
    const onchange = vi.fn()
    render(SearchPicker, {
      value: null,
      options: pages,
      ariaLabel: 'Search pages',
      onchange,
    })

    await userEvent.click(
      screen.getByRole('button', { name: 'Search pages' }),
    )

    const menu = await screen.findByRole('listbox')
    const options = screen.getAllByRole('option')
    expect(options.map((option) => option.textContent?.trim())).toEqual([
      'Roadmap',
      'Release tracker',
    ])

    // The option must be the topmost element at its own centre. A stale
    // overlay or a menu stacked under the trigger would make the click land
    // somewhere else even though the option exists in the DOM.
    const tracker = screen.getByRole('option', { name: 'Release tracker' })
    expect(menu).toContainElement(tracker)
    expect(topElementAt(tracker)?.closest('[role="option"]')).toBe(tracker)

    await userEvent.click(tracker)
    expect(onchange).toHaveBeenCalledWith(pages[1]?.id)
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })
})
