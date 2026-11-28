import { fireEvent, render, screen } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import Topbar from '@/lib/components/navigation/Topbar.svelte'
import type { ResolvedFolder } from '@/lib/models/folders'
import { documentId } from '@/lib/models/ids'

/*
 * Requirements: the topbar exposes page actions while a page is open, folder
 * actions on a folder landing, and the mobile sidebar toggle. Actions stay
 * hidden for settings and profile views. Destructive page actions require
 * write access; folder actions require admin.
 */

function folder(): ResolvedFolder {
  return {
    id: 'workspace',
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
    onnavigatebreadcrumb: vi.fn(),
    onopenbreadcrumbpage: vi.fn(),
    onopenuserprofile: vi.fn(),
    onsharepage: vi.fn(),
    oncopypagelink: vi.fn(),
    onopenofflinemenu: vi.fn(),
    ontrashpage: vi.fn(),
    onsharefolder: vi.fn(),
    oncopyfolderlink: vi.fn(),
    ondeletefolder: vi.fn(),
    onopendevtools: vi.fn(),
  }
  render(Topbar, {
    mobileSidebarOpen: false,
    breadcrumbItems: [{ id: 'workspace', label: 'planrs' }],
    awarenessUsers: [],
    selectedId: null,
    profileUserId: null,
    settingsOpen: false,
    canSharePage: false,
    selectedDeletedAt: null,
    selectedOffline: false,
    selectedOfflineLabel: 'Will be available offline after it loads',
    selectedOfflineStatus: 'idle',
    offlineMenuOpen: false,
    session: null,
    pageCanWrite: false,
    bulkBusy: false,
    folder: null,
    isAdmin: false,
    devToolsEnabled: false,
    ...handlers,
    ...overrides,
  })
  return handlers
}

describe('Topbar', () => {
  it('shows page actions for a writable page', async () => {
    const handlers = setup({
      selectedId: documentId('0190a000-0000-7000-8000-000000000001'),
      canSharePage: true,
      session: {
        user_id: '0190a000-0000-7000-8000-0000000000aa',
        username: 'admin',
        role: 'admin',
      },
      pageCanWrite: true,
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Share page' }))
    await fireEvent.click(
      screen.getByRole('button', { name: 'Copy link to page' }),
    )
    await fireEvent.click(
      screen.getByRole('button', {
        name: 'Will be available offline after it loads',
      }),
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Move to trash' }))

    expect(handlers.onsharepage).toHaveBeenCalledOnce()
    expect(handlers.oncopypagelink).toHaveBeenCalledOnce()
    expect(handlers.onopenofflinemenu).toHaveBeenCalledOnce()
    expect(handlers.ontrashpage).toHaveBeenCalledOnce()
  })

  it('omits destructive page actions without write access', () => {
    setup({
      selectedId: documentId('0190a000-0000-7000-8000-000000000001'),
      session: {
        user_id: '0190a000-0000-7000-8000-0000000000aa',
        username: 'guest',
        role: 'viewer',
      },
    })
    expect(screen.queryByRole('button', { name: 'Move to trash' })).toBeNull()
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

  it('toggles the mobile sidebar and exposes dev tools only when enabled', async () => {
    const handlers = setup({ devToolsEnabled: true })

    await fireEvent.click(screen.getByRole('button', { name: 'Open sidebar' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Dev tools' }))

    expect(handlers.onmobiletoggle).toHaveBeenCalledOnce()
    expect(handlers.onopendevtools).toHaveBeenCalledOnce()
  })
})
