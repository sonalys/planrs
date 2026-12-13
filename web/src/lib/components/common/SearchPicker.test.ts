import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import SearchPicker from './SearchPicker.svelte'

const pages = [
  { id: documentId('0190a000-0000-7000-8000-000000000101'), title: 'Roadmap' },
  {
    id: documentId('0190a000-0000-7000-8000-000000000102'),
    title: 'Release tracker',
  },
  {
    id: documentId('0190a000-0000-7000-8000-000000000103'),
    title: 'Launch checklist',
  },
]

function setup(overrides: Record<string, unknown> = {}) {
  const onchange = vi.fn()
  render(SearchPicker, {
    value: null,
    options: pages,
    ariaLabel: 'Search pages',
    onchange,
    ...overrides,
  })
  return { onchange }
}

async function openPicker(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: 'Search pages' }))
  return screen.getByRole('listbox')
}

describe('SearchPicker', () => {
  it('opens a menu of page options and applies the chosen page', async () => {
    const { onchange } = setup()
    const menu = await openPicker()

    expect(
      within(menu)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual(['Roadmap', 'Release tracker', 'Launch checklist'])

    await userEvent.click(
      within(menu).getByRole('option', { name: 'Release tracker' }),
    )

    expect(onchange).toHaveBeenCalledWith(pages[1]?.id)
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(
      await screen.findByRole('button', { name: 'Search pages' }),
    ).toHaveFocus()
  })

  it('filters options by title and selects the first match with Enter', async () => {
    const { onchange } = setup()
    await openPicker()

    await userEvent.type(
      screen.getByRole('combobox', { name: 'Search pages' }),
      'launch{Enter}',
    )

    expect(onchange).toHaveBeenCalledWith(pages[2]?.id)
  })

  it('closes when the user presses Escape and restores focus to the trigger', async () => {
    setup()
    await openPicker()

    await userEvent.keyboard('{Escape}')

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(
      await screen.findByRole('button', { name: 'Search pages' }),
    ).toHaveFocus()
  })

  it('closes when the user taps outside the picker', async () => {
    setup()
    await openPicker()

    await fireEvent.pointerDown(document.body)

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('opens the menu immediately when autoOpen is set', async () => {
    setup({ autoOpen: true })

    expect(await screen.findByRole('listbox')).toBeInTheDocument()
    const input = screen.getByRole('combobox', { name: 'Search pages' })
    await waitFor(() => expect(input).toHaveFocus())
  })

  it('keeps one chevron and marks the picker open while expanded', async () => {
    setup()
    const chevron = document.querySelector('.search-picker-chevron')
    const picker = document.querySelector('.search-picker')

    expect(chevron).not.toBeNull()

    await openPicker()

    expect(picker).toHaveClass('open')
    expect(document.querySelector('.search-picker-chevron')).toBe(chevron)

    await userEvent.keyboard('{Escape}')

    expect(picker).not.toHaveClass('open')
    expect(document.querySelector('.search-picker-chevron')).toBe(chevron)
  })
})
