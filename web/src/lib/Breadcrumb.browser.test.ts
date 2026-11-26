import { render, screen } from '@testing-library/svelte'
import { page, userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import Breadcrumb from './Breadcrumb.svelte'
import { documentId } from './ids'

const documents = [
  {
    id: documentId('0190a000-0000-7000-8000-000000000201'),
    label: 'Roadmap',
  },
  {
    id: documentId('0190a000-0000-7000-8000-000000000202'),
    label: 'Release tracker',
  },
]

function topElementAt(element: Element): Element | null {
  const rect = element.getBoundingClientRect()
  return document.elementFromPoint(
    rect.left + rect.width / 2,
    rect.top + rect.height / 2,
  )
}

describe('Breadcrumb document menu in a real browser', () => {
  it('opens the portal menu above the page and selects an option', async () => {
    // Below 560px the app intentionally collapses the breadcrumb to its leaf,
    // so widen the viewport to keep the folder crumb menu reachable.
    await page.viewport(1024, 896)
    const onopenpage = vi.fn()
    render(Breadcrumb, {
      items: [
        { id: 'workspace', label: 'planrs', icon: '🏠' },
        {
          id: 'workspace/projects',
          label: 'Projects',
          icon: '🚀',
          documents,
        },
        { id: 'workspace/projects/current', label: 'Roadmap' },
      ],
      onopenpage,
    })

    const trigger = screen.getByRole('button', {
      name: 'List documents in Projects',
    })
    await userEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    const menu = await screen.findByRole('menu', {
      name: 'Documents in Projects',
    })
    const tracker = screen.getByRole('menuitem', { name: 'Release tracker' })
    expect(menu).toContainElement(tracker)

    // The menu is portalled to the body. Verify it wins hit testing at the
    // option centre instead of the trigger, topbar, or any backdrop.
    expect(topElementAt(tracker)?.closest('[role="menuitem"]')).toBe(tracker)

    await userEvent.click(tracker)
    expect(onopenpage).toHaveBeenCalledWith(documents[1]?.id)
    expect(
      screen.queryByRole('menu', { name: 'Documents in Projects' }),
    ).not.toBeInTheDocument()
  })
})
