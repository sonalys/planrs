import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import SidebarMenuButtonHarness from '../../../test/SidebarMenuButtonHarness.svelte'

/*
 * Requirements: opening the row menu must not select the row; the menu button
 * stays visible on touch and narrow layouts.
 */

describe('SidebarMenuButton', () => {
  it('opens the row menu without selecting the row', async () => {
    const onopen = vi.fn()
    const onrowclick = vi.fn()
    render(SidebarMenuButtonHarness, { onopen, onrowclick })

    const button = screen.getByRole('button', {
      name: 'Page menu for Roadmap',
    })
    expect(button).toHaveAttribute('title', 'Page menu')

    await userEvent.click(button)

    expect(onopen).toHaveBeenCalledOnce()
    expect(onopen.mock.calls[0]?.[0]).toBeInstanceOf(MouseEvent)
    expect(onrowclick).not.toHaveBeenCalled()
  })
})
