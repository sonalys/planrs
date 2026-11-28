import { render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import FieldDropdown from '@/lib/forms/FieldDropdown.svelte'

describe('FieldDropdown', () => {
  it('shows every option with its type and note', () => {
    render(FieldDropdown, {
      value: 'status',
      options: [
        { value: 'status', label: 'Status', type: 'string' },
        { value: 'due', label: 'Due', type: 'date' },
        { value: 'owner', label: 'Owner', type: 'user', note: '1 member' },
      ],
      ariaLabel: 'Row property',
      onchange: vi.fn(),
    })

    const select = screen.getByRole('combobox', { name: 'Row property' })
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent?.trim()),
    ).toEqual([
      'Choose…',
      'Status · string',
      'Due · date',
      'Owner · user (1 member)',
    ])
  })

  it('applies the option chosen from the menu', async () => {
    const onchange = vi.fn()
    render(FieldDropdown, {
      value: 'status',
      options: [
        { value: 'status', label: 'Status', type: 'string' },
        { value: 'due', label: 'Due', type: 'date' },
      ],
      ariaLabel: 'Row property',
      onchange,
    })

    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Row property' }),
      'due',
    )

    expect(onchange).toHaveBeenCalledWith('due')
  })
})
