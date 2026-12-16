import { render, screen, waitFor } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import SidebarMenuDemo from '@/stories/SidebarMenuDemo.svelte'

function topElementAt(element: Element): Element | null {
  const rect = element.getBoundingClientRect()
  return document.elementFromPoint(
    rect.left + rect.width / 2,
    rect.top + rect.height / 2,
  )
}

describe('touch sidebar row menu', () => {
  it('shows the menu button at touch widths and lets a real click reach an option', async () => {
    const onopen = vi.fn()
    const onselect = vi.fn()
    const onrowclick = vi.fn()
    render(SidebarMenuDemo, {
      title: 'Roadmap',
      forceTouch: false,
      onopen,
      onselect,
      onrowclick,
    })

    const trigger = screen.getByRole('button', {
      name: 'Page menu for Roadmap',
    })
    expect(getComputedStyle(trigger).display).toBe('grid')

    await userEvent.click(trigger)
    expect(onopen).toHaveBeenCalledOnce()
    expect(onrowclick).not.toHaveBeenCalled()

    const menu = await screen.findByRole('menu', { name: 'Item actions' })
    const options = screen.getAllByRole('menuitem')
    expect(options.map((option) => option.textContent?.trim())).toEqual([
      'Change emoji',
      'Rename page',
      'Move to trash',
    ])
    expect(menu).toContainElement(options[0] ?? null)
    expect(menu.querySelector('.context-menu-title')).toBeNull()
    const rename = screen.getByRole('menuitem', { name: 'Rename page' })
    expect(topElementAt(rename)?.closest('[role="menuitem"]')).toBe(rename)

    await userEvent.click(rename)
    expect(onselect).toHaveBeenCalledWith('Rename page')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('renders the menu in a top-layer popover above the row and closes on Escape', async () => {
    render(SidebarMenuDemo, {
      title: 'Roadmap',
      forceTouch: false,
    })

    await userEvent.click(
      screen.getByRole('button', { name: 'Page menu for Roadmap' }),
    )
    const menu = await screen.findByRole('menu', { name: 'Item actions' })
    const popover = menu.closest<HTMLElement>('[popover]')
    const option = screen.getByRole('menuitem', { name: 'Change emoji' })

    expect(popover?.matches(':popover-open')).toBe(true)
    expect(topElementAt(option)?.closest('[role="menuitem"]')).toBe(option)
    await waitFor(() => expect(menu).toBeVisible())

    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
  })
})
