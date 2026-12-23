import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api/client'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { membersState } from '@/lib/app/workspace/members.svelte'
import {
  getSettingsBreadcrumbs,
  openSettings,
  settingsState,
} from '@/lib/app/workspace/settings.svelte'
import { trashState } from '@/lib/app/workspace/trash.svelte'
import { workspaceIndexState } from '@/lib/app/workspace/workspaceIndex.svelte'
import { leavePublicMode } from '@/lib/app/workspace/workspaceLoad'
import {
  documentId,
  newSectionId,
  userId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import { LINK_UNAVAILABLE } from '@/lib/models/page/references'
import type { DocumentSummary } from '@/lib/models/types'
import type { ResolvedFolder } from '@/lib/models/workspace/folders'
import * as accessModule from './access.svelte'
import { authState } from './auth.svelte'
import { connectionState } from './connection.svelte'
import { documentsState, metadataSockets } from './documents.svelte'
import { registerCoreLifecycle } from './lifecycle'
import {
  applyRoute,
  closeUserProfile,
  handleHashChange,
  openDocumentReference,
  openRouteHash,
  openUserProfile,
  profileBackTitle,
  returnToPublicMode,
  routingState,
  runRouteTransition,
  syncRouteHash,
  syncTabTitle,
} from './routing.svelte'
import { sessionState } from './session.svelte'

const PUBLIC_PAGE = documentId('0190a000-0000-7000-8000-000000002001')
const PRIVATE_PAGE = documentId('0190a000-0000-7000-8000-000000002002')
const AUTHOR_ID = userId('0190a000-0000-7000-8000-00000000a009')

beforeEach(() => {
  localStorage.clear()
  accessModule.accessState.accessControl = null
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
  routingState.profileReturnHash = null
  routingState.initialRouteDone = false
  routingState.lastAppliedHash = ''
  routingState.focusedSectionKey = null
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
  it('stays on sign-in with unavailable notice and no stray selection for private links', async () => {
    routingState.lastAppliedHash = '#/'
    vi.spyOn(accessModule, 'enterPublicMode').mockImplementation(async () => {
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
        {
          id: 'settings:plugins:installed:healthcheck',
          label: 'Healthcheck Monitor',
        },
      ]
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
        })),
      ).toEqual([
        { id: 'settings', label: 'Settings' },
        { id: 'settings:plugins', label: 'Plugins' },
        {
          id: 'settings:plugins:installed:healthcheck',
          label: 'Healthcheck Monitor',
        },
      ])
      syncTabTitle()
      expect(document.title).toBe('Healthcheck Monitor · planrs')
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
      syncRouteHash()
      expect(location.hash).toBe(`#/p/${PRIVATE_PAGE}/b/${blockId}`)
      routingState.selectedId = PUBLIC_PAGE
      resolveConnect()
      await pending

      expect(restoreFocus).not.toHaveBeenCalled()
      expect(routingState.focusedSectionKey).toBeNull()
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
      const OTHER_USER_ID = userId('0190a000-0000-7000-8000-00000000a099')
      routingState.profileUserId = OTHER_USER_ID
      routingState.breadcrumbItems[0]?.onSelect?.()
      expect(routingState.profileUserId).toBe(AUTHOR_ID)
    } finally {
      dispose()
    }
  })
  it('emits Settings tab breadcrumbs with workspace root and self-contained onSelect handlers for all tabs', () => {
    const workspaceRoot: ResolvedFolder = {
      id: 'workspace',
      blockId: 'workspace',
      name: '🏠 Workspace',
      depth: 0,
      filter: { folder: WORKSPACE_FOLDER_KEY },
      pages: [],
      children: [],
    }
    const openFolderSpy = vi.fn()
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    const dispose = registerCoreLifecycle({
      getPageTree: () => [workspaceRoot],
      openFolder: openFolderSpy,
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
        ['account', 'Account'],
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
          { id: 'folder:workspace', label: '🏠 Workspace' },
          { id: 'settings', label: 'Settings' },
          { id: `settings:${tab}`, label: expectedLabel },
        ])
        syncTabTitle()
        expect(document.title).toBe(`${expectedLabel} · planrs`)
      }
      settingsState.settingsTab = 'offline'
      routingState.breadcrumbItems[0]?.onSelect?.()
      expect(openFolderSpy).toHaveBeenCalledWith(workspaceRoot)
      routingState.breadcrumbItems[1]?.onSelect?.()
      expect(settingsState.settingsTab).toBe('account')
    } finally {
      settingsState.settingsOpen = false
      settingsState.settingsTab = 'account'
      dispose()
    }
  })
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
      openSettings: (tab, plugins, appearance, pushHistory) => {
        settingsOpen = true
        openSettingsSpy(tab, plugins, appearance, pushHistory)
      },
      closeSettings: () => {
        settingsOpen = false
      },
    })
    try {
      openUserProfile(AUTHOR_ID)
      expect(routingState.profileUserId).toBe(AUTHOR_ID)
      expect(profileBackTitle()).toBe('Back to settings')
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
        })),
      ).toEqual([
        { id: `folder:${folderId}`, label: '🏠 Workspace' },
        { id: 'profile', label: 'Profile' },
        { id: `profile:${AUTHOR_ID}`, label: AUTHOR_ID },
      ])
      routingState.breadcrumbItems[0]?.onSelect?.()
      expect(openFolderSpy).toHaveBeenCalledWith(folder)
      openFolderSpy.mockClear()

      await closeUserProfile()
      expect(routingState.profileUserId).toBeNull()
      expect(openSettingsSpy).toHaveBeenCalledWith('users', null, null, false)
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

  it('renders Collection breadcrumbs and tab titles when a Collection route is selected', () => {
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    const collectionNode = {
      id: '0',
      blockId: '0190a000-0000-7000-8000-000000000ccc',
      kind: 'collection' as const,
      name: '✨ Active Sprint',
      depth: 0,
      filter: {},
      collectionFilter: { match: 'all' as const, rules: [] },
      pages: [],
      children: [],
    }
    const dispose = registerCoreLifecycle({
      getPageTree: () => [collectionNode],
      getSelectedFolder: () => collectionNode,
    })
    try {
      routingState.selectedId = null
      routingState.selectedFolderId = '0'
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
        })),
      ).toEqual([{ id: 'folder:0', label: '✨ Active Sprint' }])
      syncTabTitle()
      expect(document.title).toBe('✨ Active Sprint · planrs')
    } finally {
      routingState.selectedFolderId = null
      dispose()
    }
  })

  it('renders Trash breadcrumbs, tab title, and trashed-page return breadcrumb', async () => {
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    const workspaceRoot: ResolvedFolder = {
      id: 'workspace',
      blockId: 'workspace',
      name: '🏠 Workspace',
      depth: 0,
      filter: { folder: WORKSPACE_FOLDER_KEY },
      pages: [],
      children: [],
    }
    const openFolderSpy = vi.fn()
    const openTrash = vi.fn(() => {
      trashState.trashOpen = true
    })
    const closeTrash = vi.fn(() => {
      trashState.trashOpen = false
    })
    const dispose = registerCoreLifecycle({
      getPageTree: () => [workspaceRoot],
      openFolder: openFolderSpy,
      isTrashOpen: () => trashState.trashOpen,
      openTrash,
      closeTrash,
    })
    try {
      routingState.profileUserId = AUTHOR_ID
      const applied = await applyRoute({
        folderKey: null,
        pageId: null,
        focus: null,
        trash: true,
      })
      expect(applied).toBe(true)
      expect(openTrash).toHaveBeenCalledWith(false)
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
          iconName: item.iconName,
        })),
      ).toEqual([
        { id: 'folder:workspace', label: '🏠 Workspace', iconName: undefined },
        { id: 'trash', label: 'Trash', iconName: 'trash' },
      ])
      routingState.breadcrumbItems[0]?.onSelect?.()
      expect(openFolderSpy).toHaveBeenCalledWith(workspaceRoot)
      syncTabTitle()
      expect(document.title).toBe('Trash · planrs')

      trashState.trashOpen = false
      const trashedDoc: DocumentSummary = {
        id: PRIVATE_PAGE,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        deleted_at: '2026-12-02T00:00:00Z',
        properties: { content_type: 'page', title: 'Archived Notes' },
      }
      documentsState.documents = [trashedDoc]
      documentsState.documentDeletedAt = {
        [PRIVATE_PAGE]: '2026-12-02T00:00:00Z',
      }
      routingState.selectedId = PRIVATE_PAGE
      expect(
        routingState.breadcrumbItems.map((item) => ({
          id: item.id,
          label: item.label,
          iconName: item.iconName,
        })),
      ).toEqual([
        { id: 'folder:workspace', label: '🏠 Workspace', iconName: undefined },
        { id: 'trash', label: 'Trash', iconName: 'trash' },
        {
          id: `page:${PRIVATE_PAGE}`,
          label: 'Archived Notes',
          iconName: undefined,
        },
      ])
      openTrash.mockClear()
      routingState.breadcrumbItems[1]?.onSelect?.()
      expect(openTrash).toHaveBeenCalledOnce()
    } finally {
      trashState.trashOpen = false
      routingState.selectedId = null
      routingState.profileUserId = null
      documentsState.documents = []
      documentsState.documentDeletedAt = {}
      dispose()
    }
  })

  it('does not push history when applying a Settings route via hash or popstate navigation', async () => {
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    routingState.initialRouteDone = true
    const pushStateSpy = vi.spyOn(window.history, 'pushState')
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState')
    const dispose = registerCoreLifecycle({
      isSettingsOpen: () => settingsState.settingsOpen,
      getSettingsTab: () => settingsState.settingsTab,
      openSettings: (tab, plugins, appearance, pushHistory) => {
        openSettings(tab, plugins, appearance, pushHistory)
      },
      closeSettings: () => {
        settingsState.settingsOpen = false
      },
    })
    try {
      window.history.replaceState(null, '', '#/settings')
      routingState.lastAppliedHash = '#/'
      pushStateSpy.mockClear()
      replaceStateSpy.mockClear()

      await handleHashChange()

      expect(settingsState.settingsOpen).toBe(true)
      expect(settingsState.settingsTab).toBe('account')
      expect(location.hash).toBe('#/settings/account')
      expect(pushStateSpy).not.toHaveBeenCalled()
      expect(replaceStateSpy).toHaveBeenCalledWith(
        null,
        '',
        '#/settings/account',
      )
    } finally {
      pushStateSpy.mockRestore()
      replaceStateSpy.mockRestore()
      settingsState.settingsOpen = false
      settingsState.settingsTab = 'account'
      dispose()
    }
  })

  it('suppresses syncRouteHash while runRouteTransition is in flight', async () => {
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    routingState.initialRouteDone = true
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState')
    try {
      window.history.replaceState(null, '', '/')
      replaceStateSpy.mockClear()
      await runRouteTransition(async () => {
        syncRouteHash()
        expect(replaceStateSpy).not.toHaveBeenCalled()
      })
      syncRouteHash()
      expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '#/')
    } finally {
      replaceStateSpy.mockRestore()
    }
  })

  it('overrides pendingRoute during cold boot and re-focuses same hash when warm in openRouteHash', async () => {
    const taskId = newSectionId()
    const stalePage = PRIVATE_PAGE
    const targetHash = `#/p/${PUBLIC_PAGE}/b/${taskId}`

    authState.booting = true
    routingState.initialRouteDone = false
    routingState.pendingRoute = {
      folderKey: null,
      pageId: stalePage,
      focus: null,
    }

    await expect(openRouteHash(`/${targetHash}`)).resolves.toBe(true)
    expect(routingState.pendingRoute).toEqual({
      folderKey: null,
      pageId: PUBLIC_PAGE,
      focus: taskId,
    })
    expect(routingState.focusedSectionKey).toBe(taskId)
    expect(location.hash).toBe(targetHash)

    authState.booting = false
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    routingState.initialRouteDone = true
    routingState.selectedId = PUBLIC_PAGE
    routingState.lastAppliedHash = targetHash
    documentsState.documents = [
      {
        id: PUBLIC_PAGE,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        deleted_at: null,
        deleted_by: null,
        properties: { content_type: 'page', title: 'Chores' },
      } satisfies DocumentSummary,
    ]
    const restoreFocusSpy = vi.fn()
    const dispose = registerCoreLifecycle({
      isPageInitialLoaded: () => true,
      restoreFocusKey: restoreFocusSpy,
    })
    try {
      await expect(openRouteHash(`/${targetHash}`)).resolves.toBe(true)
      expect(restoreFocusSpy).toHaveBeenCalledWith(taskId)
    } finally {
      dispose()
    }
  })

  it('closes Settings, Share, and Automations overlays when openDocumentReference targets the already-selected page', async () => {
    const folderId = '0190a000-0000-7000-8000-00000000f010'
    const staleBlockId = newSectionId()
    const targetBlockId = newSectionId()
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    routingState.initialRouteDone = true
    routingState.selectedId = PUBLIC_PAGE
    routingState.focusedSectionKey = staleBlockId
    vi.spyOn(accessModule, 'canReadReference').mockReturnValue(true)

    let shareOpen = false
    let automationsOpen = false
    const connectDocument = vi.fn(async () => {})
    const restoreFocus = vi.fn()
    const pushStateSpy = vi.spyOn(window.history, 'pushState')
    const dispose = registerCoreLifecycle({
      getPageFolderMap: () => ({ [PUBLIC_PAGE]: folderId }),
      isSettingsOpen: () => settingsState.settingsOpen,
      getSettingsTab: () => settingsState.settingsTab,
      openSettings: (tab, plugins, appearance, pushHistory) => {
        openSettings(tab, plugins, appearance, pushHistory)
      },
      closeSettings: () => {
        settingsState.settingsOpen = false
      },
      getShareRoute: () => (shareOpen ? { tab: 'permissions' } : null),
      closeShare: () => {
        shareOpen = false
      },
      getAutomationsRoute: () => (automationsOpen ? { view: 'list' } : null),
      showAutomations: (route) => {
        automationsOpen = route !== null
      },
      connectDocument,
      restoreFocusKey: restoreFocus,
    })
    try {
      openSettings('appearance')
      expect(settingsState.settingsOpen).toBe(true)
      expect(location.hash).toBe('#/settings/appearance')
      pushStateSpy.mockClear()

      await openDocumentReference(PUBLIC_PAGE)

      expect(settingsState.settingsOpen).toBe(false)
      expect(routingState.selectedId).toBe(PUBLIC_PAGE)
      expect(routingState.selectedFolderId).toBe(folderId)
      expect(routingState.focusedSectionKey).toBeNull()
      expect(location.hash).toBe(`#/p/${PUBLIC_PAGE}`)
      expect(pushStateSpy).toHaveBeenCalledWith(null, '', `#/p/${PUBLIC_PAGE}`)
      expect(connectDocument).not.toHaveBeenCalled()

      shareOpen = true
      window.history.replaceState(null, '', `#/p/${PUBLIC_PAGE}/share`)
      routingState.lastAppliedHash = `#/p/${PUBLIC_PAGE}/share`
      pushStateSpy.mockClear()

      await openDocumentReference(PUBLIC_PAGE, targetBlockId)

      expect(shareOpen).toBe(false)
      expect(routingState.focusedSectionKey).toBe(targetBlockId)
      expect(restoreFocus).toHaveBeenCalledWith(targetBlockId)
      expect(location.hash).toBe(`#/p/${PUBLIC_PAGE}/b/${targetBlockId}`)
      expect(pushStateSpy).toHaveBeenCalledWith(
        null,
        '',
        `#/p/${PUBLIC_PAGE}/b/${targetBlockId}`,
      )

      automationsOpen = true
      window.history.replaceState(null, '', `#/p/${PUBLIC_PAGE}/automations`)
      routingState.lastAppliedHash = `#/p/${PUBLIC_PAGE}/automations`
      pushStateSpy.mockClear()

      await openDocumentReference(PUBLIC_PAGE)

      expect(automationsOpen).toBe(false)
      expect(routingState.focusedSectionKey).toBeNull()
      expect(location.hash).toBe(`#/p/${PUBLIC_PAGE}`)
      expect(pushStateSpy).toHaveBeenCalledWith(null, '', `#/p/${PUBLIC_PAGE}`)
      expect(connectDocument).not.toHaveBeenCalled()
    } finally {
      settingsState.settingsOpen = false
      settingsState.settingsTab = 'account'
      pushStateSpy.mockRestore()
      dispose()
    }
  })

  it('reconnects the live page when openDocumentReference targets the selected page while viewing a snapshot', async () => {
    authState.session = {
      user_id: AUTHOR_ID,
      username: 'admin',
      groups: ['admin'],
    }
    routingState.initialRouteDone = true
    routingState.selectedId = PUBLIC_PAGE
    vi.spyOn(accessModule, 'canReadReference').mockReturnValue(true)

    let viewingSnapshotId: string | null = '42'
    const connectDocument = vi.fn(async (id) => {
      routingState.selectedId = id
    })
    const dispose = registerCoreLifecycle({
      isSettingsOpen: () => settingsState.settingsOpen,
      getSettingsTab: () => settingsState.settingsTab,
      openSettings: (tab, plugins, appearance, pushHistory) => {
        openSettings(tab, plugins, appearance, pushHistory)
      },
      closeSettings: () => {
        settingsState.settingsOpen = false
      },
      getViewingSnapshotId: () => viewingSnapshotId,
      onBeforeSelectPage: () => {
        viewingSnapshotId = null
      },
      connectDocument,
      isPageInitialLoaded: () => true,
    })
    try {
      openSettings('account')
      await openDocumentReference(PUBLIC_PAGE)

      expect(settingsState.settingsOpen).toBe(false)
      expect(viewingSnapshotId).toBeNull()
      expect(connectDocument).toHaveBeenCalledExactlyOnceWith(PUBLIC_PAGE)
      expect(location.hash).toBe(`#/p/${PUBLIC_PAGE}`)
    } finally {
      settingsState.settingsOpen = false
      settingsState.settingsTab = 'account'
      dispose()
    }
  })
})
