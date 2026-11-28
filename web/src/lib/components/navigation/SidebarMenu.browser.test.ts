import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import SidebarMenuDemo from '../../../stories/SidebarMenuDemo.svelte'

/*
 * Requirements: below 860 px the sidebar becomes an off-canvas drawer; the
 * menu opens it, and the backdrop, Escape, the close button, or selecting a
 * page/folder closes it. The row menu backdrop stays behind both the row and
 * its menu so a real tap reaches the option.
 */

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
      'Change icon',
      'Rename page',
      'Move to trash',
    ])
    expect(menu).toContainElement(options[0] ?? null)
    expect(menu.querySelector('.context-menu-title')).toBeNull()

    // A background backdrop must sit under the menu, not over it. Without
    // layout-aware hit testing a normal unit test would still pass because it
    // dispatches the click directly on the option.
    const rename = screen.getByRole('menuitem', { name: 'Rename page' })
    expect(topElementAt(rename)?.closest('[role="menuitem"]')).toBe(rename)

    await userEvent.click(rename)
    expect(onselect).toHaveBeenCalledWith('Rename page')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('keeps the backdrop behind both the row and its menu', async () => {
    render(SidebarMenuDemo, {
      title: 'Roadmap',
      forceTouch: false,
    })

    await userEvent.click(
      screen.getByRole('button', { name: 'Page menu for Roadmap' }),
    )
    const backdrop = screen.getByRole('button', {
      name: 'Close context menu',
    })
    const option = screen.getByRole('menuitem', { name: 'Change icon' })

    expect(topElementAt(option)?.closest('[role="menuitem"]')).toBe(option)
    expect(topElementAt(option)).not.toBe(backdrop)
    expect(screen.getByRole('menu', { name: 'Item actions' })).toBeVisible()
  })
})
