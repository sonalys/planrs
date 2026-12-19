import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import Breadcrumb from './Breadcrumb.svelte'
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

function setup(overrides: Record<string, unknown> = {}) {
  const onselect = vi.fn()
  const onopenpage = vi.fn()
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
    ...overrides,
  })
  return { onselect, onopenpage }
}

async function openMenu(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: /Projects/ }))
  return screen.getByRole('menu', { name: 'Projects' })
}

describe('Breadcrumb document menu', () => {
  it('opens the whole-crumb folder menu, navigates via Go to, and selects a document', async () => {
    const { onselect, onopenpage } = setup()
    const menu = await openMenu()

    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent?.trim()),
    ).toEqual(['🚀 Go to Projects', 'Roadmap', 'Release tracker'])

    await userEvent.click(
      within(menu).getByRole('menuitem', { name: /Go to Projects/ }),
    )
    expect(onselect).toHaveBeenCalledWith(
      expect.objectContaining({ label: 'Projects' }),
    )
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    const reopened = await openMenu()
    await userEvent.click(
      within(reopened).getByRole('menuitem', { name: 'Release tracker' }),
    )

    expect(onopenpage).toHaveBeenCalledWith(documents[1]?.id)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('toggles closed when the same folder trigger is used again', async () => {
    setup()
    await openMenu()

    await userEvent.click(screen.getByRole('button', { name: /Projects/ }))

    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('omits the Go to action when the crumb with documents is the current leaf', async () => {
    render(Breadcrumb, {
      items: [{ id: 'folder:projects', label: 'Projects', documents }],
      onselect: vi.fn(),
      onopenpage: vi.fn(),
    })

    const trigger = screen.getByRole('button', { name: 'Projects' })
    expect(trigger).toHaveAttribute('aria-current', 'page')
    await userEvent.click(trigger)

    const menu = screen.getByRole('menu', { name: 'Projects' })
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent?.trim()),
    ).toEqual(['Roadmap', 'Release tracker'])
  })

  it('closes when the user clicks outside or presses Escape', async () => {
    setup()
    await openMenu()
    await userEvent.click(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await openMenu()
    await fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })
  it('invokes an ancestor crumb onSelect handler directly without requiring onselect', async () => {
    const selectRoot = vi.fn()
    const fallback = vi.fn()
    render(Breadcrumb, {
      items: [
        { id: 'settings', label: 'Settings', icon: '⚙️', onSelect: selectRoot },
        { id: 'settings:offline', label: 'Offline' },
      ],
      onselect: fallback,
    })

    await userEvent.click(screen.getByRole('button', { name: /Settings/ }))
    expect(selectRoot).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
  })
})
