import { render, screen, within } from '@testing-library/svelte'
import { page, userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import Breadcrumb from './Breadcrumb.svelte'
import { documentId } from '@/lib/models/ids'

/*
 * Requirements: crumb menus render above the page and are reachable with real
 * hit testing; deep paths collapse their middle only when space is tight.
 */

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
    // Widen the viewport so the folder crumb and its menu trigger stay visible.
    await page.viewport(1024, 896)
    const onopenpage = vi.fn()
    render(Breadcrumb, {
      items: [
        {
          id: '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002',
          label: 'Projects',
          icon: '🚀',
          documents,
        },
        { id: '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002/0190a000-0000-7000-8000-000000000003', label: 'Roadmap' },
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

describe('Breadcrumb collapsing in a real browser', () => {
  const path = [
    { id: 'folder:workspace', label: 'Workspace' },
    { id: 'folder:team', label: 'Team' },
    { id: 'folder:resources', label: 'Resources' },
    { id: 'page:notes', label: 'Private notes' },
  ]

  function visibleList(): HTMLElement {
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    return nav.querySelector(':scope > ol') as HTMLElement
  }

  it('shows the full path when it fits', async () => {
    await page.viewport(1200, 896)
    render(Breadcrumb, { items: path })

    const list = visibleList()
    for (const item of path) {
      expect(within(list).getByText(item.label)).toBeInTheDocument()
    }
    expect(
      screen.queryByRole('button', { name: /Show full path/ }),
    ).not.toBeInTheDocument()
    // FR-NAV-014: ancestor breadcrumb parts render in normal body text color rather than muted grey.
    const ancestor = within(list).getByText('Workspace')
    const current = within(list).getByText('Private notes')
    expect(getComputedStyle(ancestor).color).toBe(
      getComputedStyle(current).color,
    )
  })

  it('keeps the deepest crumbs and opens the full path when space is tight', async () => {
    await page.viewport(240, 640)
    const onselect = vi.fn()
    render(Breadcrumb, { items: path, onselect })

    const ellipsis = await screen.findByRole('button', {
      name: /Show full path/,
    })
    const list = visibleList()
    expect(within(list).getByText('Private notes')).toBeInTheDocument()
    expect(within(list).queryByText('Workspace')).not.toBeInTheDocument()

    await userEvent.click(ellipsis)
    const menu = await screen.findByRole('menu', { name: 'Full path' })
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent?.trim()),
    ).toEqual(['Workspace', 'Team', 'Resources', 'Private notes'])

    const team = within(menu).getByRole('menuitem', { name: 'Team' })
    // The portalled menu wins hit testing over the collapsed breadcrumb.
    expect(topElementAt(team)?.closest('[role="menuitem"]')).toBe(team)
    await userEvent.click(team)
    expect(onselect).toHaveBeenCalledWith(path[1])
  })
})
