import { render, screen } from '@testing-library/svelte'
import { userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import SectionActionsMenu from './SectionActionsMenu.svelte'

function topElementAt(element: Element): Element | null {
  const rect = element.getBoundingClientRect()
  return document.elementFromPoint(
    rect.left + rect.width / 2,
    rect.top + rect.height / 2,
  )
}

describe('SectionActionsMenu on touch', () => {
  it('keeps the trigger visible and reaches a menu action with a real tap', async () => {
    const onCopyLink = vi.fn()
    render(SectionActionsMenu, {
      focusKey: 'section-1',
      showViewLink: true,
      canWrite: true,
      onCopyLink,
    })

    const trigger = screen.getByRole('button', { name: 'Section actions' })
    expect(getComputedStyle(trigger).opacity).toBe('1')
    expect(trigger.getBoundingClientRect().width).toBeGreaterThanOrEqual(36)

    await userEvent.click(trigger)
    const menu = await screen.findByRole('menu', { name: 'Section actions' })
    const copy = screen.getByRole('menuitem', {
      name: 'Copy link to this section',
    })
    expect(menu).toContainElement(copy)
    expect(topElementAt(copy)?.closest('[role="menuitem"]')).toBe(copy)

    await userEvent.click(copy)
    expect(onCopyLink).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('closes when the trigger is tapped again or the user taps outside', async () => {
    render(SectionActionsMenu, {
      focusKey: 'section-1',
      canWrite: true,
      onRemove: vi.fn(),
    })
    const trigger = screen.getByRole('button', { name: 'Section actions' })

    await userEvent.click(trigger)
    await screen.findByRole('menu', { name: 'Section actions' })
    await userEvent.click(trigger)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await userEvent.click(trigger)
    await screen.findByRole('menu', { name: 'Section actions' })
    const outside = document.createElement('button')
    outside.textContent = 'Outside'
    document.body.append(outside)
    await userEvent.click(outside)
    outside.remove()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})
