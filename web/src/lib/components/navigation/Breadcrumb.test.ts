import { fireEvent, render, screen, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import Breadcrumb from './Breadcrumb.svelte'
import { documentId } from '@/lib/models/ids'

/*
 * Requirements: the topbar breadcrumb mirrors the resolved index path, for
 * example `planrs / 🏠 Workspace / 🚀 Projects / 📊 Release tracker`. Folder
 * crumbs are clickable and reopen the folder page. Every folder crumb has a
 * chevron menu listing that folder's documents, anchored below the chevron
 * with a viewport-limited height and scrolling. Deep paths collapse their
 * middle into an ellipsis that expands inline.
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
      { id: '0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002/0190a000-0000-7000-8000-000000000003', label: 'Roadmap' },
    ],
    onselect,
    onopenpage,
    ...overrides,
  })
  return { onselect, onopenpage }
}

async function openMenu(): Promise<HTMLElement> {
  await userEvent.click(
    screen.getByRole('button', { name: 'List documents in Projects' }),
  )
  return screen.getByRole('menu', { name: 'Documents in Projects' })
}

describe('Breadcrumb document menu', () => {
  it('opens the folder menu and selects a document', async () => {
    const { onopenpage } = setup()
    const menu = await openMenu()

    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent?.trim()),
    ).toEqual(['Roadmap', 'Release tracker'])

    await userEvent.click(
      within(menu).getByRole('menuitem', { name: 'Release tracker' }),
    )

    expect(onopenpage).toHaveBeenCalledWith(documents[1]?.id)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('toggles closed when the same folder trigger is used again', async () => {
    setup()
    await openMenu()

    await userEvent.click(
      screen.getByRole('button', { name: 'List documents in Projects' }),
    )

    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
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

  // FR-NAV-023: per-item onSelect runs directly without needing a centralized onselect dispatcher.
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
