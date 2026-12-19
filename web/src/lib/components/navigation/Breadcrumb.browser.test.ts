import { render, screen, within } from '@testing-library/svelte'
import { cdp, page, userEvent } from 'vitest/browser'
import { describe, expect, it, vi } from 'vitest'
import Breadcrumb from './Breadcrumb.svelte'
import BreadcrumbSearchHarness from '@/test/BreadcrumbSearchHarness.svelte'
import { documentId } from '@/lib/models/ids'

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
    await page.viewport(1024, 896)
    const onopenpage = vi.fn()
    const onselect = vi.fn()
    render(Breadcrumb, {
      items: [
        {
          id: '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002',
          label: 'Projects',
          icon: '🚀',
          documents,
        },
        {
          id: '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002/0190a000-0000-7000-8000-000000000003',
          label: 'Roadmap',
        },
      ],
      onselect,
      onopenpage,
    })

    const trigger = screen.getByRole('button', {
      name: /Projects/,
    })
    await userEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    const menu = await screen.findByRole('menu', {
      name: 'Projects',
    })
    expect(
      within(menu).getByRole('menuitem', { name: /Go to Projects/ }),
    ).toBeInTheDocument()
    const tracker = screen.getByRole('menuitem', { name: 'Release tracker' })
    expect(menu).toContainElement(tracker)
    expect(topElementAt(tracker)?.closest('[role="menuitem"]')).toBe(tracker)

    await userEvent.click(tracker)
    expect(onopenpage).toHaveBeenCalledWith(documents[1]?.id)
    expect(
      screen.queryByRole('menu', { name: 'Projects' }),
    ).not.toBeInTheDocument()
  })

  it('closes the breadcrumb dropdown and keeps it closed after Ctrl+K search Enter (R2-6)', async () => {
    await page.viewport(1024, 896)
    const onselect = vi.fn()
    render(BreadcrumbSearchHarness, {
      items: [
        {
          id: 'folder:projects',
          label: 'Projects',
          icon: '🚀',
          documents,
        },
        {
          id: 'page:roadmap',
          label: 'Roadmap',
        },
      ],
      searchGroups: [
        {
          key: 'pages',
          label: 'Pages',
          items: [
            {
              id: 'page:roadmap',
              kind: 'page',
              category: 'pages',
              title: 'Roadmap',
              subtitle: 'Projects',
              icon: 'page',
              score: 100,
              action: { kind: 'page', id: documents[0]!.id },
            },
          ],
        },
      ],
      onselect,
    })

    const trigger = screen.getByRole('button', {
      name: /Projects/,
    })
    await userEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await screen.findByRole('menu', { name: 'Projects' })

    const session = cdp() as unknown as {
      send: (method: string, params: Record<string, unknown>) => Promise<void>
    }
    await userEvent.keyboard('{Control>}k{/Control}')
    await screen.findByRole('dialog')
    await userEvent.keyboard('Roadmap')

    await session.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    })
    await session.send('Input.dispatchKeyEvent', {
      type: 'char',
      text: '\r',
      unmodifiedText: '\r',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    })
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    })

    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(onselect).toHaveBeenCalledTimes(1)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(
      screen.queryByRole('menu', { name: 'Projects' }),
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
    expect(topElementAt(team)?.closest('[role="menuitem"]')).toBe(team)
    await userEvent.click(team)
    expect(onselect).toHaveBeenCalledWith(path[1])
  })
})
