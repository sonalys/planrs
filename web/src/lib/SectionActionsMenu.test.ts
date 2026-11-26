import { fireEvent, render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import SectionActionsMenu from './SectionActionsMenu.svelte'

function setup(overrides: Record<string, unknown> = {}) {
  const onViewLink = vi.fn()
  const onCopyLink = vi.fn()
  const onRemove = vi.fn()
  render(SectionActionsMenu, {
    focusKey: 'section-1',
    viewLinkKey: 'section-1',
    showViewLink: true,
    canWrite: true,
    onViewLink,
    onCopyLink,
    onRemove,
    ...overrides,
  })
  return { onViewLink, onCopyLink, onRemove }
}

async function openMenu(): Promise<HTMLElement> {
  await userEvent.click(
    screen.getByRole('button', { name: 'Section actions' }),
  )
  return screen.getByRole('menu', { name: 'Section actions' })
}

describe('SectionActionsMenu', () => {
  it('toggles the actions menu from the trigger', async () => {
    setup()
    const trigger = screen.getByRole('button', { name: 'Section actions' })
    expect(trigger).toHaveAttribute('data-view-link', 'section-1')

    await userEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const items = screen.getAllByRole('menuitem')
    expect(items.map((item) => item.getAttribute('aria-label'))).toEqual([
      'Change linked source',
      'Copy link to this section',
      'Delete section',
    ])

    await userEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('runs the chosen action and closes the menu', async () => {
    const { onViewLink, onCopyLink, onRemove } = setup()
    await openMenu()

    await userEvent.click(
      screen.getByRole('menuitem', { name: 'Change linked source' }),
    )
    expect(onViewLink).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await openMenu()
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'Copy link to this section' }),
    )
    expect(onCopyLink).toHaveBeenCalledOnce()

    await openMenu()
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'Delete section' }),
    )
    expect(onRemove).toHaveBeenCalledOnce()
  })

  it('hides actions that are not available', async () => {
    setup({ focusKey: '', showViewLink: false, canWrite: false })
    await openMenu()

    expect(screen.queryAllByRole('menuitem')).toHaveLength(0)
  })

  it('closes on Escape and on an outside press', async () => {
    setup()
    await openMenu()

    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await openMenu()
    await fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
})
