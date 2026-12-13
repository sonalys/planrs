import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api/client'
import { LINK_UNAVAILABLE } from '@/lib/models/page/references'
import { documentId, newSectionId, userId, WORKSPACE_FOLDER_KEY } from '@/lib/models/ids'
import type { DocumentSummary } from '@/lib/models/types'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import * as accessModule from './access.svelte'
import { authState } from './auth.svelte'
import { connectionState } from './connection.svelte'
import { documentsState, metadataSockets } from './documents.svelte'
import { registerCoreLifecycle } from './lifecycle'
import { membersState } from '@/lib/app/workspace/members.svelte'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import {
  closeUserProfile,
  handleHashChange,
  openDocumentReference,
  openUserProfile,
  profileBackTitle,
  returnToPublicMode,
  routingState,
  syncRouteHash,
  syncTabTitle,
} from './routing.svelte'
import { sessionState } from './session.svelte'
import {
  getSettingsBreadcrumbs,
  settingsState,
} from '@/lib/app/workspace/settings.svelte'
import { trashState } from '@/lib/app/workspace/trash.svelte'
import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
import { leavePublicMode } from '@/lib/app/workspace/workspaceLoad'

/*
 * Requirements: hash-only navigation from the sign-in screen opens public
 * pages, folders, and invitations without a page reload (FR-NAV-008); leaving
 * public mode for sign-in tears down active page state, preserves the address,
 * and allows returning to the public route via Back (FR-NAV-009).
 */

const PUBLIC_PAGE = documentId('0190a000-0000-7000-8000-000000002001')
const PRIVATE_PAGE = documentId('0190a000-0000-7000-8000-000000002002')
const AUTHOR_ID = userId('0190a000-0000-7000-8000-00000000a009')

beforeEach(() => {
  localStorage.clear()
  authState.booting = false
  authState.setupRequired = false
  authState.session = null
  authState.publicMode = false
  authState.invitationCode = null
  authState.invitationError = ''
  authState.loginError = ''
  sessionState.ended = false
  sessionState.unsentCount = 0
  sessionState.otherAccount = null
  connectionState.networkOnline = true
  routingState.selectedId = null
  routingState.selectedFolderId = null
  routingState.profileUserId = null
  routingState.pendingRoute = null
  routingState.publicReturnHash = null
  routingState.initialRouteDone = false
  routingState.lastAppliedHash = ''
  documentsState.documents = []
  documentsState.pageActivity = null
  trashState.trashDocuments = []
  trashState.trashOpen = false
  membersState.userDirectory = []
  workspaceIndexState.indexReady = false
  workspaceIndexState.pageTree = []
  workspaceIndexState.pageFolderMap = {}
  window.history.replaceState(null, '', '#/')
})

afterEach(() => {
  vi.restoreAllMocks()
  metadataSockets.clear()
  localStorage.clear()
  window.history.replaceState(null, '', '#/')
})

describe('signed-out hash navigation (FR-NAV-008)', () => {
  // FR-NAV-008
  it('enters public mode on hash change from sign-in before initialRouteDone', async () => {
    routingState.lastAppliedHash = '#/'
    const enterPublic = vi
      .spyOn(accessModule, 'enterPublicMode')
      .mockImplementation(async () => {
        authState.publicMode = true
        routingState.selectedId = PUBLIC_PAGE
        routingState.initialRouteDone = true
        return true
      })

    window.history.replaceState(null, '', `#/p/${PUBLIC_PAGE}`)
    await handleHashChange()

    expect(enterPublic).toHaveBeenCalledOnce()
    expect(authState.publicMode).toBe(true)
    expect(routingState.selectedId).toBe(PUBLIC_PAGE)
    expect(routingState.lastAppliedHash).toBe(`#/p/${PUBLIC_PAGE}`)
  })

  // FR-NAV-008
  it('stays on sign-in with unavailable notice and no stray selection for private links', async () => {
    routingState.lastAppliedHash = '#/'
    vi.spyOn(accessModule, 'enterPublicMode').mockImplementation(async () => {
      // Simulate a failed enterPublicMode where a fallback page briefly opened.
      routingState.selectedId = PUBLIC_PAGE
      authState.publicMode = false
      authState.loginError = LINK_UNAVAILABLE
      return false
    })

    window.history.replaceState(null, '', `#/p/${PRIVATE_PAGE}`)
    await handleHashChange()

    expect(authState.publicMode).toBe(false)
    expect(authState.loginError).toBe(LINK_UNAVAILABLE)
    expect(routingState.selectedId).toBeNull()
    expect(routingState.initialRouteDone).toBe(false)
  })

  // FR-NAV-008
  it('loads invitation routes on hash change while initialRouteDone is false', async () => {
    routingState.lastAppliedHash = '#/'
    const getInvitation = vi.spyOn(api, 'getInvitation').mockResolvedValue({
      groups: ['member'],
      username: 'guest-user',
      username_pinned: false,
      expires_at: '2027-01-01T00:00:00Z',
    })

    window.history.replaceState(null, '', '#/join/test-code')
    await handleHashChange()

    expect(authState.invitationCode).toBe('test-code')
    expect(getInvitation).toHaveBeenCalledWith('test-code')
  })

  // FR-NAV-008, FR-SESSION-014
  it('keeps the sign-in screen up when ended-session unsent changes wait', async () => {
    routingState.lastAppliedHash = '#/'
    sessionState.ended = true
    sessionState.unsentCount = 2
    const enterPublic = vi.spyOn(accessModule, 'enterPublicMode')

    window.history.replaceState(null, '', `#/p/${PUBLIC_PAGE}`)
    await handleHashChange()

    expect(enterPublic).not.toHaveBeenCalled()
    expect(authState.publicMode).toBe(false)
  })
})

describe('guest sign-in teardown and Back return (FR-NAV-009)', () => {
  // FR-NAV-009
  it('tears down active page state, keeps the address, and returns via Back', async () => {
    authState.publicMode = true
    routingState.selectedId = PUBLIC_PAGE
    routingState.initialRouteDone = true
    window.history.replaceState(null, '', `#/p/${PUBLIC_PAGE}`)
    routingState.lastAppliedHash = `#/p/${PUBLIC_PAGE}`
    documentsState.documents = [
      {
        id: PUBLIC_PAGE,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        deleted_at: null,
        deleted_by: null,
        properties: { content_type: 'page', title: 'All features' },
      } satisfies DocumentSummary,
    ]
    membersState.userDirectory = [{ id: AUTHOR_ID, username: 'admin' }]
    trashState.trashDocuments = [...documentsState.documents]
    trashState.trashOpen = true
    const docSocketClose = vi.fn()
    const metaSocketClose = vi.fn()
    pageDocumentState.socket = {
      close: docSocketClose,
    } as unknown as typeof pageDocumentState.socket
    metadataSockets.set(PUBLIC_PAGE, {
      close: metaSocketClose,
    } as unknown as NonNullable<typeof pageDocumentState.socket>)

    leavePublicMode()

    expect(authState.publicMode).toBe(false)
    expect(docSocketClose).toHaveBeenCalledOnce()
    expect(metaSocketClose).toHaveBeenCalledOnce()
    expect(metadataSockets.size).toBe(0)
    expect(routingState.selectedId).toBeNull()
    expect(routingState.initialRouteDone).toBe(false)
    expect(documentsState.documents).toEqual([])
    expect(trashState.trashDocuments).toEqual([])
    expect(trashState.trashOpen).toBe(false)
    expect(membersState.userDirectory).toEqual([])
    expect(routingState.publicReturnHash).toBe(`#/p/${PUBLIC_PAGE}`)
    expect(location.hash).toBe(`#/p/${PUBLIC_PAGE}`)

    // syncRouteHash must not clobber the address while on SignInScreen.
    syncRouteHash()
    expect(location.hash).toBe(`#/p/${PUBLIC_PAGE}`)

    const enterPublic = vi
      .spyOn(accessModule, 'enterPublicMode')
      .mockImplementation(async () => {
        authState.publicMode = true
        routingState.selectedId = PUBLIC_PAGE
        routingState.initialRouteDone = true
        return true
      })

    await expect(returnToPublicMode()).resolves.toBe(true)
    expect(enterPublic).toHaveBeenCalledOnce()
    expect(routingState.publicReturnHash).toBeNull()
    expect(authState.publicMode).toBe(true)
    expect(routingState.selectedId).toBe(PUBLIC_PAGE)
  })
})

describe('automation flow and nested Map List topbar breadcrumbs (FR-NAV-011)', () => {
  // FR-NAV-011, FR-NAV-004
  it('appends the open automation name and nested Map List scopes to breadcrumbItems and document title', () => {
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    routingState.selectedId = PUBLIC_PAGE
    documentsState.documents = [
      {
        id: PUBLIC_PAGE,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        deleted_at: null,
        deleted_by: null,
        properties: { content_type: 'page', title: 'All features' },
      } satisfies DocumentSummary,
    ]
    let crumbs = $state<Array<{ id: string; label: string }>>([
      { id: 'automation:root', label: 'Complete Checklist via Map List' },
    ])
    let routeMapPath = $state<string[]>([])
    const dispose = registerCoreLifecycle({
      getAutomationsRoute: () => ({
        view: 'edit',
        id: 'auto-1',
        ...(routeMapPath.length > 0 ? { mapPath: routeMapPath } : {}),
      }),
      getAutomationBreadcrumbs: () => crumbs,
    })
    try {
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
        })),
      ).toEqual([
        { id: `page:${PUBLIC_PAGE}`, label: 'All features' },
        { id: 'automations', label: 'Automations' },
        { id: 'automation:root', label: 'Complete Checklist via Map List' },
      ])
      syncTabTitle()
      expect(document.title).toBe('Complete Checklist via Map List · planrs')

      routeMapPath = ['n5', 'n9']
      crumbs = [
        { id: 'automation:root', label: 'Complete Checklist via Map List' },
        { id: 'automation:map:n5', label: 'Map Local checklist' },
        { id: 'automation:map:n9', label: 'Map Subtasks' },
      ]
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
        })),
      ).toEqual([
        { id: `page:${PUBLIC_PAGE}`, label: 'All features' },
        { id: 'automations', label: 'Automations' },
        { id: 'automation:root', label: 'Complete Checklist via Map List' },
        { id: 'automation:map:n5', label: 'Map Local checklist' },
        { id: 'automation:map:n9', label: 'Map Subtasks' },
      ])
      syncTabTitle()
      expect(document.title).toBe('Map Subtasks · planrs')
    } finally {
      dispose()
    }
  })
})

describe('settings Plugins deep-path breadcrumbs and tab titles (FR-NAV-012)', () => {
  // FR-NAV-012, FR-NAV-004
  it('appends Plugins sub-tabs and open extension name to breadcrumbItems and document title', () => {
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    let settingsOpen = $state(true)
    let crumbs = $state<Array<{ id: string; label: string }>>([
      { id: 'settings:plugins', label: 'Plugins' },
      { id: 'settings:plugins:store', label: 'Store' },
    ])
    const dispose = registerCoreLifecycle({
      isSettingsOpen: () => settingsOpen,
      getSettingsTab: () => 'plugins',
      getPluginsRoute: () => ({ tab: 'store' }),
      getSettingsBreadcrumbs: () => crumbs,
    })
    try {
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
        })),
      ).toEqual([
        { id: 'settings', label: 'Settings' },
        { id: 'settings:plugins', label: 'Plugins' },
        { id: 'settings:plugins:store', label: 'Store' },
      ])
      syncTabTitle()
      expect(document.title).toBe('Store · planrs')

      crumbs = [
        { id: 'settings:plugins', label: 'Plugins' },
        { id: 'settings:plugins:installed:healthcheck', label: 'Healthcheck Monitor' },
      ]
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
        })),
      ).toEqual([
        { id: 'settings', label: 'Settings' },
        { id: 'settings:plugins', label: 'Plugins' },
        { id: 'settings:plugins:installed:healthcheck', label: 'Healthcheck Monitor' },
      ])
      syncTabTitle()
      expect(document.title).toBe('Healthcheck Monitor · planrs')

      // FR-NAV-013: install and update screens extend breadcrumbs and tab title.
      crumbs = [
        { id: 'settings:plugins', label: 'Plugins' },
        { id: 'settings:plugins:store', label: 'Store' },
        { id: 'settings:plugins:store:install', label: 'Install Weather' },
      ]
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
        })),
      ).toEqual([
        { id: 'settings', label: 'Settings' },
        { id: 'settings:plugins', label: 'Plugins' },
        { id: 'settings:plugins:store', label: 'Store' },
        { id: 'settings:plugins:store:install', label: 'Install Weather' },
      ])
      syncTabTitle()
      expect(document.title).toBe('Install Weather · planrs')

      crumbs = [
        { id: 'settings:plugins', label: 'Plugins' },
        { id: 'settings:plugins:installed:weather', label: 'Weather' },
        { id: 'settings:plugins:update', label: 'Update Weather' },
      ]
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
        })),
      ).toEqual([
        { id: 'settings', label: 'Settings' },
        { id: 'settings:plugins', label: 'Plugins' },
        { id: 'settings:plugins:installed:weather', label: 'Weather' },
        { id: 'settings:plugins:update', label: 'Update Weather' },
      ])
      syncTabTitle()
      expect(document.title).toBe('Update Weather · planrs')
    } finally {
      settingsOpen = false
      dispose()
    }
  })
})

describe('flat page routes, /b/ block segments, and folder resolution (FR-NAV-015, FR-NAV-018)', () => {
  // FR-NAV-015, FR-NAV-018
  it('resolves the owning folder from pageFolderMap on #/p/<page-id>/b/<block-id> and ignores legacy route shapes', async () => {
    const folderId = '0190a000-0000-7000-8000-00000000f001'
    const blockId = newSectionId()
    const folder: ResolvedFolder = {
      id: folderId,
      blockId: folderId,
      name: '🛠 Engineering',
      depth: 0,
      filter: { folder: WORKSPACE_FOLDER_KEY },
      pages: [],
      children: [],
    }
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    routingState.initialRouteDone = true
    documentsState.documents = [
      {
        id: PUBLIC_PAGE,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        deleted_at: null,
        deleted_by: null,
        properties: { content_type: 'page', title: 'All features' },
      } satisfies DocumentSummary,
    ]
    const restoreFocus = vi.fn()
    const pushStateSpy = vi.spyOn(window.history, 'pushState')
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState')
    const dispose = registerCoreLifecycle({
      getPageTree: () => [folder],
      getPageFolderMap: () => ({ [PUBLIC_PAGE]: folderId }),
      getFolderDocuments: () => [{ id: PUBLIC_PAGE, label: 'All features' }],
      connectDocument: async (id) => {
        routingState.selectedId = id
      },
      isPageInitialLoaded: () => true,
      hasPageBlocks: () => true,
      isFocusKeyAllowed: (key) => key === blockId,
      restoreFocusKey: restoreFocus,
    })
    try {
      const targetHash = `#/p/${PUBLIC_PAGE}/b/${blockId}`
      window.history.replaceState(null, '', targetHash)
      replaceStateSpy.mockClear()
      pushStateSpy.mockClear()

      await handleHashChange()

      expect(routingState.selectedId).toBe(PUBLIC_PAGE)
      expect(routingState.selectedFolderId).toBe(folderId)
      expect(routingState.focusedSectionKey).toBe(blockId)
      expect(restoreFocus).toHaveBeenCalledWith(blockId)
      expect(location.hash).toBe(targetHash)
      expect(pushStateSpy).not.toHaveBeenCalled()
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
        })),
      ).toEqual([
        { id: `folder:${folderId}`, label: '🛠 Engineering' },
        { id: `page:${PUBLIC_PAGE}`, label: 'All features' },
      ])
      expect(routingState.breadcrumbItems[0]?.icon).toBeUndefined()

      // Legacy `/w/.../p/.../s/...` and bare `/p/<page>/<block>` hashes are ignored.
      restoreFocus.mockClear()
      window.history.replaceState(
        null,
        '',
        `#/w/${WORKSPACE_FOLDER_KEY}/p/${PUBLIC_PAGE}/s/${blockId}`,
      )
      await handleHashChange()
      expect(restoreFocus).not.toHaveBeenCalled()

      window.history.replaceState(null, '', `#/p/${PUBLIC_PAGE}/${blockId}`)
      await handleHashChange()
      expect(restoreFocus).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })

  // FR-NAV-016: cross-page reference navigation holds the target block URL
  // while loading and drops stale focus restoration if superseded mid-load.
  it('preserves block focus during cross-page openDocumentReference and ignores superseded loads', async () => {
    const blockId = newSectionId()
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    routingState.initialRouteDone = true
    routingState.selectedId = PUBLIC_PAGE
    vi.spyOn(accessModule, 'canReadReference').mockReturnValue(true)

    let resolveConnect = () => {}
    const restoreFocus = vi.fn()
    const dispose = registerCoreLifecycle({
      connectDocument: async (id) => {
        // Mirror `connectDocument` clearing focusedSectionKey before settling.
        routingState.focusedSectionKey = null
        routingState.selectedId = id
        await new Promise<void>((resolve) => {
          resolveConnect = resolve
        })
      },
      isPageInitialLoaded: () => true,
      hasPageBlocks: () => true,
      isFocusKeyAllowed: (key) => key === blockId,
      restoreFocusKey: restoreFocus,
    })
    try {
      const pending = openDocumentReference(PRIVATE_PAGE, blockId)
      expect(location.hash).toBe(`#/p/${PRIVATE_PAGE}/b/${blockId}`)

      // While `connectDocument` is in flight, `syncRouteHash` must not strip `/b/<blockId>`.
      syncRouteHash()
      expect(location.hash).toBe(`#/p/${PRIVATE_PAGE}/b/${blockId}`)

      // Supersede with another page before the first load completes.
      routingState.selectedId = PUBLIC_PAGE
      resolveConnect()
      await pending

      expect(restoreFocus).not.toHaveBeenCalled()
      expect(routingState.focusedSectionKey).toBeNull()

      // Normal completion restores focus on the target page.
      const second = openDocumentReference(PRIVATE_PAGE, blockId)
      resolveConnect()
      await second
      expect(routingState.selectedId).toBe(PRIVATE_PAGE)
      expect(routingState.focusedSectionKey).toBe(blockId)
      expect(restoreFocus).toHaveBeenCalledWith(blockId)
    } finally {
      dispose()
    }
  })

  // FR-EDITOR-072: title references navigate without expanding Page Properties,
  // while non-title property references still open Page Properties.
  it('skips openPageProperties for title references and opens it for non-title properties', async () => {
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    routingState.initialRouteDone = true
    routingState.selectedId = PUBLIC_PAGE
    vi.spyOn(accessModule, 'canReadReference').mockReturnValue(true)

    const openPageProperties = vi.fn()
    const dispose = registerCoreLifecycle({
      connectDocument: async (id) => {
        routingState.selectedId = id
      },
      openPageProperties,
    })
    try {
      await openDocumentReference(PRIVATE_PAGE, null, 'title')
      expect(routingState.selectedId).toBe(PRIVATE_PAGE)
      expect(openPageProperties).not.toHaveBeenCalled()

      await openDocumentReference(PRIVATE_PAGE, null, 'status')
      expect(openPageProperties).toHaveBeenCalledOnce()
    } finally {
      dispose()
    }
  })

  // FR-NAV-021, FR-NAV-004
  it('renders a Profile root breadcrumb consistent with Settings while keeping the member label in the tab title', () => {
    const dispose = registerCoreLifecycle({
      getUserDirectory: () => [
        {
          id: AUTHOR_ID,
          username: 'admin',
          first_name: 'Alice',
          last_name: 'Admin',
        },
      ],
    })
    try {
      authState.session = {
        user_id: AUTHOR_ID,
        username: 'admin',
        groups: ['admin'],
      }
      routingState.profileUserId = AUTHOR_ID
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
          icon: item.icon,
        })),
      ).toEqual([
        { id: 'profile', label: 'Profile', icon: '👤' },
        { id: `profile:${AUTHOR_ID}`, label: 'Alice Admin', icon: undefined },
      ])
      syncTabTitle()
      expect(document.title).toBe('Alice Admin · planrs')

      // Activating the Profile root crumb while viewing another member navigates
      // back to the signed-in member's own profile (FR-NAV-021, FR-NAV-023).
      const OTHER_USER_ID = userId('0190a000-0000-7000-8000-00000000a099')
      routingState.profileUserId = OTHER_USER_ID
      routingState.breadcrumbItems[0]?.onSelect?.()
      expect(routingState.profileUserId).toBe(AUTHOR_ID)
    } finally {
      dispose()
    }
  })

  // FR-NAV-023, FR-NAV-004: every Settings tab appends its tab crumb with an onSelect action.
  it('emits Settings tab breadcrumbs with self-contained onSelect handlers for all tabs', () => {
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    const dispose = registerCoreLifecycle({
      isSettingsOpen: () => settingsState.settingsOpen,
      getSettingsTab: () => settingsState.settingsTab,
      getSettingsBreadcrumbs: () => getSettingsBreadcrumbs(),
      openSettings: (tab) => {
        settingsState.settingsOpen = true
        settingsState.settingsTab = tab
      },
    })
    try {
      settingsState.settingsOpen = true
      for (const [tab, expectedLabel] of [
        ['user', 'User'],
        ['appearance', 'Appearance'],
        ['offline', 'Offline'],
        ['users', 'Members'],
        ['plugins', 'Plugins'],
      ] as const) {
        settingsState.settingsTab = tab
        expect(
          routingState.breadcrumbItems.map((item) => ({
            id: item.id,
            label: item.label,
          })),
        ).toEqual([
          { id: 'settings', label: 'Settings' },
          { id: `settings:${tab}`, label: expectedLabel },
        ])
        syncTabTitle()
        expect(document.title).toBe(`${expectedLabel} · planrs`)
      }

      // Clicking the Settings root crumb returns to the User tab directly via onSelect.
      settingsState.settingsTab = 'offline'
      routingState.breadcrumbItems[0]?.onSelect?.()
      expect(settingsState.settingsTab).toBe('user')
    } finally {
      settingsState.settingsOpen = false
      settingsState.settingsTab = 'user'
      dispose()
    }
  })

  // FR-NAV-024: Profile Back returns to the prior workspace place or default folder on deep link.
  it('returns from UserProfile to the prior Settings/workspace route or falls back to the first folder', async () => {
    const folderId = '0190a000-0000-7000-8000-00000000f002'
    const folder: ResolvedFolder = {
      id: folderId,
      blockId: folderId,
      name: '🏠 Workspace',
      depth: 0,
      filter: { folder: WORKSPACE_FOLDER_KEY },
      pages: [],
      children: [],
    }
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    const openFolderSpy = vi.fn()
    const openSettingsSpy = vi.fn()
    let settingsOpen = $state(true)
    const dispose = registerCoreLifecycle({
      getPageTree: () => [folder],
      openFolder: openFolderSpy,
      isSettingsOpen: () => settingsOpen,
      getSettingsTab: () => 'users',
      openSettings: (tab, plugins, appearance) => {
        settingsOpen = true
        openSettingsSpy(tab, plugins, appearance)
      },
      closeSettings: () => {
        settingsOpen = false
      },
    })
    try {
      // Opening profile from Settings -> Members remembers `#/settings/users`.
      openUserProfile(AUTHOR_ID)
      expect(routingState.profileUserId).toBe(AUTHOR_ID)
      expect(profileBackTitle()).toBe('Back to settings')

      await closeUserProfile()
      expect(routingState.profileUserId).toBeNull()
      expect(openSettingsSpy).toHaveBeenCalledWith('users', null, null)

      // Direct deep link into a profile with no prior return route falls back to the first folder.
      settingsOpen = false
      routingState.profileReturnHash = null
      routingState.profileUserId = AUTHOR_ID
      expect(profileBackTitle()).toBe('Back to workspace')

      await closeUserProfile()
      expect(routingState.profileUserId).toBeNull()
      expect(openFolderSpy).toHaveBeenCalledWith(folder)
    } finally {
      routingState.profileUserId = null
      routingState.profileReturnHash = null
      dispose()
    }
  })

  // FR-NAV-024: returning from UserProfile to a page guards against
  // syncRouteHash overwriting history and holds profileUserId until ready.
  it('preserves history and avoids flashing FolderView while returning from UserProfile to a page', async () => {
    const pageId = documentId('0190a000-0000-7000-8000-00000000a099')
    const blockId = '0190a000-0000-7000-8000-00000000b099'
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    documentsState.documents = [
      {
        id: pageId,
        created_at: '2026-12-13T00:00:00Z',
        updated_at: '2026-12-13T00:00:00Z',
        deleted_at: null,
        deleted_by: null,
        properties: { content_type: 'page', title: 'Notes' },
      } satisfies DocumentSummary,
    ]
    routingState.initialRouteDone = true
    routingState.selectedId = pageId
    routingState.focusedSectionKey = blockId
    window.history.replaceState(null, '', `#/p/${pageId}/b/${blockId}`)

    let resolveConnect!: () => void
    const connectReady = new Promise<void>((resolve) => {
      resolveConnect = resolve
    })
    let loaded = false
    const restoreFocusSpy = vi.fn()
    const dispose = registerCoreLifecycle({
      connectDocument: async (id) => {
        await connectReady
        routingState.selectedId = id
        loaded = true
      },
      isPageInitialLoaded: () => loaded,
      restoreFocusKey: restoreFocusSpy,
    })

    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    const pushSpy = vi.spyOn(window.history, 'pushState')
    try {
      openUserProfile(AUTHOR_ID)
      expect(location.hash).toBe(`#/u/${AUTHOR_ID}`)
      expect(routingState.profileReturnHash).toBe(`#/p/${pageId}/b/${blockId}`)
      replaceSpy.mockClear()
      pushSpy.mockClear()

      const pending = closeUserProfile()
      await Promise.resolve()

      // Mid-await: profile stays mounted (no FolderView flash) and syncRouteHash
      // does not overwrite `#/u/<id>` with `#/`.
      expect(routingState.profileUserId).toBe(AUTHOR_ID)
      syncRouteHash()
      expect(replaceSpy).not.toHaveBeenCalled()
      expect(location.hash).toBe(`#/u/${AUTHOR_ID}`)

      resolveConnect()
      await pending

      expect(routingState.profileUserId).toBeNull()
      expect(routingState.selectedId).toBe(pageId)
      expect(routingState.focusedSectionKey).toBe(blockId)
      expect(restoreFocusSpy).toHaveBeenCalledWith(blockId)
      expect(location.hash).toBe(`#/p/${pageId}/b/${blockId}`)
      expect(pushSpy).toHaveBeenCalledWith(
        null,
        '',
        `#/p/${pageId}/b/${blockId}`,
      )
    } finally {
      replaceSpy.mockRestore()
      pushSpy.mockRestore()
      routingState.profileUserId = null
      routingState.profileReturnHash = null
      routingState.selectedId = null
      routingState.focusedSectionKey = null
      documentsState.documents = []
      dispose()
    }
  })
})
