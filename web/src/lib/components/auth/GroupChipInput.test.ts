import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import GroupChipInput from './GroupChipInput.svelte'
import type { GroupSummary } from '@/lib/models/types'

const GROUPS: GroupSummary[] = [
  { name: 'admin', builtin: true },
  { name: 'member', builtin: true },
  { name: 'design', builtin: false },
  { name: 'engineering', builtin: false },
]

function setup(
  overrides: Partial<{
    selected: string[]
    lockedGroups: ReadonlySet<string>
    hint: string
    disabled: boolean
    onchange: (groups: string[]) => void
  }> = {},
) {
  const onchange = overrides.onchange ?? vi.fn()
  render(GroupChipInput, {
    label: 'Groups',
    groups: GROUPS,
    selected: overrides.selected ?? ['member'],
    lockedGroups: overrides.lockedGroups ?? new Set<string>(),
    hint: overrides.hint ?? '',
    disabled: overrides.disabled ?? false,
    onchange,
  })
  return { onchange }
}

describe('GroupChipInput', () => {
  it('renders selected groups as removable chips and filters unselected groups on type', async () => {
    const user = userEvent.setup()
    const { onchange } = setup({ selected: ['member'] })

    const input = screen.getByRole('combobox', { name: 'Groups' })
    expect(
      screen.getByRole('button', { name: 'Remove member group' }),
    ).toBeVisible()

    await user.click(input)
    const listbox = screen.getByRole('listbox', { name: 'Groups options' })
    const options = within(listbox).getAllByRole('option')
    expect(
      options.map((el) => el.textContent?.replace(/\s+/g, ' ').trim()),
    ).toEqual(['admin Built in', 'design', 'engineering'])

    await user.type(input, 'eng')
    const filtered = within(listbox).getAllByRole('option')
    expect(filtered).toHaveLength(1)
    expect(filtered[0]).toHaveTextContent('engineering')

    await user.click(filtered[0])
    expect(onchange).toHaveBeenCalledWith(['member', 'engineering'])
    expect(input).toHaveValue('')
    expect(screen.queryByRole('listbox')).toBeNull()
  })
  it('navigates options with ArrowDown/ArrowUp and selects with Enter', async () => {
    const user = userEvent.setup()
    const { onchange } = setup({ selected: ['member'] })

    const input = screen.getByRole('combobox', { name: 'Groups' })
    await user.click(input)
    const listbox = screen.getByRole('listbox', { name: 'Groups options' })
    const options = within(listbox).getAllByRole('option')

    expect(input).toHaveAttribute('aria-activedescendant', options[0].id)
    await user.keyboard('{ArrowDown}')
    expect(input).toHaveAttribute('aria-activedescendant', options[1].id)
    expect(options[1]).toHaveAttribute('aria-selected', 'true')

    await user.keyboard('{ArrowDown}')
    expect(input).toHaveAttribute('aria-activedescendant', options[2].id)

    await user.keyboard('{ArrowUp}')
    expect(input).toHaveAttribute('aria-activedescendant', options[1].id)

    await user.keyboard('{Enter}')
    expect(onchange).toHaveBeenCalledWith(['member', 'design'])
    expect(input).toHaveValue('')
  })
  it('removes the last unlocked chip on Backspace when empty and also supports the explicit remove button', async () => {
    const user = userEvent.setup()
    const onchange = vi.fn()
    setup({
      selected: ['admin', 'engineering'],
      lockedGroups: new Set(['admin']),
      onchange,
    })

    const input = screen.getByRole('combobox', { name: 'Groups' })
    await user.click(input)
    await user.keyboard('{Backspace}')
    expect(onchange).toHaveBeenCalledWith(['admin'])

    onchange.mockClear()
    await user.click(
      screen.getByRole('button', { name: 'Remove engineering group' }),
    )
    expect(onchange).toHaveBeenCalledWith(['admin'])
    expect(document.activeElement).toBe(input)
  })
  it('prevents Enter from submitting a parent form even when no option matches', async () => {
    const user = userEvent.setup()
    const { onchange } = setup({ selected: ['member'] })
    const input = screen.getByRole('combobox', { name: 'Groups' })
    await user.click(input)
    await user.type(input, 'no-such-group')
    const enterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    input.dispatchEvent(enterEvent)
    expect(enterEvent.defaultPrevented).toBe(true)
    expect(onchange).not.toHaveBeenCalled()
  })
  it('hides the remove button for locked groups and links hints via aria-describedby', () => {
    setup({
      selected: ['admin', 'engineering'],
      lockedGroups: new Set(['admin']),
      hint: 'You cannot remove yourself from the admin group.',
    })

    const input = screen.getByRole('combobox', { name: 'Groups' })
    expect(input).toHaveAccessibleDescription(
      'You cannot remove yourself from the admin group.',
    )
    expect(
      screen.queryByRole('button', { name: 'Remove admin group' }),
    ).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Remove engineering group' }),
    ).toBeVisible()
  })
  it('consumes Escape only while the dropdown is open so Settings stays open', async () => {
    const user = userEvent.setup()
    setup({ selected: ['member'] })

    const input = screen.getByRole('combobox', { name: 'Groups' })
    const bubbleSpy = vi.fn()
    window.addEventListener('keydown', bubbleSpy)
    try {
      await user.click(input)
      expect(
        screen.getByRole('listbox', { name: 'Groups options' }),
      ).toBeVisible()

      await fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.queryByRole('listbox')).toBeNull()
      expect(bubbleSpy).not.toHaveBeenCalled()

      await fireEvent.keyDown(window, { key: 'Escape' })
      expect(bubbleSpy).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('keydown', bubbleSpy)
    }
  })
})
