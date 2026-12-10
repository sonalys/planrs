import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import Topbar from './Topbar.svelte'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import { documentId, userId } from '@/lib/models/ids'

/*
 * Requirements: the topbar shows only the Contents toggle on page views
 * (FR-SECTION-100, FR-SECTION-106, FR-SECTION-148), folder actions on a folder
 * landing, and the mobile sidebar toggle. Actions stay hidden for settings and
 * profile views. Folder destructive/share actions require admin.
 */

function folder(): ResolvedFolder {
  return {
    id: 'workspace',
    blockId: 'workspace',
    name: 'Workspace',
    icon: '🏠',
    depth: 0,
    filter: { folder: 'workspace' },
    pages: [],
    children: [],
  }
}

function setup(overrides: Record<string, unknown> = {}) {
  const handlers = {
    onmobiletoggle: vi.fn(),
    ontoggletoc: vi.fn(),
    onnavigatebreadcrumb: vi.fn(),
    onopenbreadcrumbpage: vi.fn(),
    onopenuserprofile: vi.fn(),
    onsharefolder: vi.fn(),
    oncopyfolderlink: vi.fn(),
    ondeletefolder: vi.fn(),
  }
  render(Topbar, {
    mobileSidebarOpen: false,
    breadcrumbItems: [{ id: 'workspace', label: 'planrs' }],
    awarenessUsers: [],
    selectedId: null,
    profileUserId: null,
    settingsOpen: false,
    tocAvailable: false,
    tocOpen: false,
    folder: null,
    isAdmin: false,
    ...handlers,
    ...overrides,
  })
  return handlers
}

describe('Topbar', () => {
  // FR-SECTION-106, FR-SECTION-148
  it('shows only the Contents toggle on a page with headings', async () => {
    const handlers = setup({
      selectedId: documentId('0190a000-0000-7000-8000-000000000001'),
      tocAvailable: true,
      tocOpen: false,
    })

    const toggle = screen.getByRole('button', { name: 'Open contents' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveAttribute('aria-controls', 'page-toc-panel')
    expect(toggle).toHaveAttribute('aria-keyshortcuts', 'Control+]')
    expect(toggle).not.toHaveClass('active')

    // Page actions now live on the page header (PageMeta), not the top bar.
    expect(screen.queryByRole('button', { name: 'Share page' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Automations' })).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Copy link to page' }),
    ).toBeNull()
    expect(screen.queryByRole('button', { name: 'Move to trash' })).toBeNull()

    await fireEvent.click(toggle)
    expect(handlers.ontoggletoc).toHaveBeenCalledOnce()
  })

  // FR-SECTION-148
  it('marks the Contents toggle active and expanded while open', () => {
    setup({
      selectedId: documentId('0190a000-0000-7000-8000-000000000001'),
      tocAvailable: true,
      tocOpen: true,
    })

    const toggle = screen.getByRole('button', { name: 'Collapse contents' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle).toHaveClass('active')
  })

  // FR-SECTION-100, FR-SECTION-148
  it('hides the Contents toggle when the page has no headings', () => {
    setup({
      selectedId: documentId('0190a000-0000-7000-8000-000000000001'),
      tocAvailable: false,
    })
    expect(screen.queryByRole('button', { name: /contents/i })).toBeNull()
  })

  it('hides the Contents toggle when settings are open', () => {
    const handlers = setup({
      selectedId: documentId('0190a000-0000-7000-8000-000000000001'),
      tocAvailable: true,
      settingsOpen: true,
    })
    expect(handlers.ontoggletoc).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /contents/i })).toBeNull()
  })

  it('hides the Contents toggle when a user profile is open', () => {
    setup({
      selectedId: documentId('0190a000-0000-7000-8000-000000000001'),
      profileUserId: userId('0190a000-0000-7000-8000-0000000000aa'),
      tocAvailable: true,
    })
    expect(screen.queryByRole('button', { name: /contents/i })).toBeNull()
  })

  it('shows folder actions for admins', async () => {
    const folderValue = folder()
    const handlers = setup({ folder: folderValue, isAdmin: true })

    await fireEvent.click(screen.getByRole('button', { name: 'Share folder' }))
    await fireEvent.click(
      screen.getByRole('button', { name: 'Copy link to folder' }),
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Delete folder' }))

    expect(handlers.onsharefolder).toHaveBeenCalledWith(folderValue)
    expect(handlers.oncopyfolderlink).toHaveBeenCalledWith(folderValue)
    expect(handlers.ondeletefolder).toHaveBeenCalledWith(folderValue)
  })

  it('toggles the mobile sidebar', async () => {
    const handlers = setup()

    await fireEvent.click(screen.getByRole('button', { name: 'Open sidebar' }))

    expect(handlers.onmobiletoggle).toHaveBeenCalledOnce()
  })
})
