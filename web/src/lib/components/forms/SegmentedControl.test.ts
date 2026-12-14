import { render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import SegmentedControl from './SegmentedControl.svelte'

describe('SegmentedControl', () => {
  it('renders an accessible button group with pressed state, optional counts, and fires onchange', async () => {
    const user = userEvent.setup()
    const onchange = vi.fn()
    render(SegmentedControl, {
      value: 'all',
      ariaLabel: 'Filter items',
      options: [
        { value: 'all', label: 'All', count: 5 },
        { value: 'triggers', label: 'Triggers', count: 3 },
        { value: 'queries', label: 'Queries', count: 2 },
      ],
      onchange,
    })

    const group = screen.getByRole('group', { name: 'Filter items' })
    const allBtn = within(group).getByRole('button', { name: /All\s*5/ })
    const triggersBtn = within(group).getByRole('button', {
      name: /Triggers\s*3/,
    })

    expect(allBtn).toHaveAttribute('aria-pressed', 'true')
    expect(triggersBtn).toHaveAttribute('aria-pressed', 'false')

    await user.click(triggersBtn)
    expect(onchange).toHaveBeenCalledWith('triggers')
  })

  it('respects disabled state on the group or individual options', async () => {
    const user = userEvent.setup()
    const onchange = vi.fn()
    render(SegmentedControl, {
      value: 'light',
      ariaLabel: 'Theme',
      options: [
        { value: 'light', label: 'Light' },
        { value: 'dark', label: 'Dark', disabled: true },
      ],
      onchange,
    })

    const darkBtn = screen.getByRole('button', { name: 'Dark' })
    expect(darkBtn).toBeDisabled()
    await user.click(darkBtn)
    expect(onchange).not.toHaveBeenCalled()
  })
})
