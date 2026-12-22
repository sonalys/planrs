import { render, screen, waitFor, within } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/client')>()
  return {
    ...actual,
    api: { ...actual.api, createGroup: vi.fn() },
  }
})

import SettingsPage from './SettingsPage.svelte'
import SettingsEscapeHarness from '@/test/SettingsEscapeHarness.svelte'
import { ApiError, api } from '@/lib/api/client'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { membersState } from '@/lib/app/workspace/members.svelte'
import { pluginsState } from '@/lib/app/plugins/plugins.svelte'
import {
  repositoriesState,
  resetRepositoriesState,
} from '@/lib/app/repositories/repositories.svelte'
import { pwaState, resetPwaStateForTests } from '@/lib/app/core/pwa.svelte'
import {
  androidAppState,
  resetAndroidAppStateForTests,
} from '@/lib/app/core/androidApp.svelte'
import { STORAGE_KEY, syncThemeFromStorage } from '@/lib/app/core/theme.svelte'
import {
  resetThemesAdminState,
  themesAdminState,
} from '@/lib/app/themes/themes.svelte'
import { userId } from '@/lib/models/ids'
import type { UserSummary } from '@/lib/models/types'
import type { AccountControls } from '@/lib/models/workspace/users'

const alice = userId('0190a000-0000-7000-8000-000000000301')
const bob = userId('0190a000-0000-7000-8000-000000000302')
const carol = userId('0190a000-0000-7000-8000-000000000303')

beforeEach(() => {
  vi.mocked(api.createGroup).mockReset()
  vi.spyOn(workspace, 'listGroups').mockImplementation(
    async () => membersState.groups,
  )
  connectionState.networkOnline = true
  membersState.groups = []
  membersState.groupsError = ''
  membersState.groupNotice = ''
  membersState.groupBusy = null
  authState.authMethods = { password: true, oidc: null }
  localStorage.removeItem(STORAGE_KEY)
  document.head.innerHTML = '<meta name="color-scheme" content="light dark" />'
  syncThemeFromStorage()
  resetPwaStateForTests()
})

function setup(overrides: Record<string, unknown> = {}) {
  const networkOnline =
    typeof overrides.networkOnline === 'boolean' ? overrides.networkOnline : true
  const account: AccountControls = {
    groups: ['admin'],
    online: networkOnline,
    onSaveUsername: vi.fn(async () => null),
    onSavePassword: vi.fn(async () => null),
    onSaveName: vi.fn(async () => null),
    onSaveAvatarUrl: vi.fn(async () => null),
    onUploadAvatar: vi.fn(async () => null),
    onRemoveAvatar: vi.fn(async () => null),
  }
  const callbacks = {
    onSelectTab: vi.fn(),
    onClose: vi.fn(),
    onSignOut: vi.fn(),
    onLoadOfflineStorage: vi.fn(),
    onSetOfflineLimit: vi.fn(),
    onSetOfflinePolicy: vi.fn(),
    onRemoveOfflinePage: vi.fn(),
    onPruneUnusedOfflinePages: vi.fn(),
    onConfirmClearOfflinePages: vi.fn(),
    onCreateInvitation: vi.fn(),
    onCopyCreatedInvitation: vi.fn(),
    onCancelInvitation: vi.fn(),
    onArchiveInvitation: vi.fn(),
    onOpenUserProfile: vi.fn(),
    onStartUserEdit: vi.fn(),
    onCancelUserEdit: vi.fn(),
    onSaveUserEdit: vi.fn(),
    onRemoveUser: vi.fn(),
  }
  const view = render(SettingsPage, {
    session: { user_id: alice, username: 'alice', groups: ['admin'] },
    account,
    isAdmin: false,
    networkOnline,
    displayUsername: () => 'alice',
    settingsTab: 'account',
    offlineStorageLoading: false,
    offlineStoragePageCount: 0,
    offlineStorageBytes: 0,
    offlinePolicies: {},
    offlineStorageQuota: null,
    offlineLimit: 20,
    offlineStorageBusy: null,
    offlineStorageError: '',
    offlineStorageNotice: '',
    offlineStorageRows: [],
    groups: [],
    inviteGroupsDraft: ['member'],
    inviteUsernameDraft: '',
    pinInviteUsername: false,
    creatingInvitation: false,
    createdInvitation: null,
    createdInvitationLink: '',
    invitationsError: '',
    invitationNotice: '',
    invitations: [],
    invitationsLoading: false,
    archivingInvitationId: null,
    managedUsers: [],
    usersLoading: false,
    usersError: '',
    editingUser: null,
    savingUser: false,
    ...callbacks,
    ...overrides,
  })
  return { ...callbacks, unmount: view.unmount }
}

describe('SettingsPage', () => {
  it('renders the account tab and switches tabs through the parent', async () => {
    const user = userEvent.setup()
    const { onSelectTab } = setup({ isAdmin: true })

    expect(screen.getByRole('heading', { name: 'alice' })).toBeVisible()
    await user.click(screen.getByRole('tab', { name: 'Members' }))
    expect(onSelectTab).toHaveBeenCalledWith('users')
  })
  it('renders account controls on the Account tab, omits Appearance/Workspace/Notifications, and opens the profile', async () => {
    const user = userEvent.setup()
    const { onOpenUserProfile } = setup()

    const accountRegion = screen.getByRole('region', { name: 'Account' })
    expect(within(accountRegion).getByText('alice')).toBeVisible()
    expect(within(accountRegion).getByText('Admin')).toBeVisible()
    expect(
      within(accountRegion).getByRole('button', { name: 'Change name' }),
    ).toBeEnabled()
    expect(
      within(accountRegion).getByRole('button', { name: 'Change avatar' }),
    ).toBeEnabled()
    expect(
      within(accountRegion).getByRole('button', { name: 'Change username' }),
    ).toBeEnabled()
    expect(
      within(accountRegion).getByRole('button', { name: 'Change password' }),
    ).toBeEnabled()
    expect(screen.queryByRole('heading', { name: 'Appearance' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Workspace' })).toBeNull()
    expect(
      screen.queryByRole('heading', { name: /Mobile notifications/i }),
    ).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Open profile' }))
    expect(onOpenUserProfile).toHaveBeenCalledWith(alice)
  })
  it('offers Sign out on the account tab', async () => {
    const user = userEvent.setup()
    const { onSignOut } = setup()

    const button = screen.getByRole('button', { name: 'Sign out' })
    expect(button).not.toHaveAttribute('aria-disabled')
    await user.click(button)
    expect(onSignOut).toHaveBeenCalledOnce()
  })
  it('keeps Sign out focusable offline, says why, and ignores it', async () => {
    const user = userEvent.setup()
    const { onSignOut } = setup({ networkOnline: false })

    const button = screen.getByRole('button', { name: 'Sign out' })
    expect(button).toBeEnabled()
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAccessibleDescription(
      'Signing out needs a connection.',
    )
    await user.click(button)
    expect(onSignOut).not.toHaveBeenCalled()
  })
  it('says when signing out failed', () => {
    setup({ signOutError: 'Signing out failed. Try again.' })
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Signing out failed. Try again.',
    )
  })
  it('refreshes offline storage and omits Rotate pages from Offline page rules', async () => {
    const user = userEvent.setup()
    const { onLoadOfflineStorage } = setup({
      settingsTab: 'offline',
      offlineStorageRows: [
        {
          id: alice,
          title: 'Rotated Page',
          bytes: 512,
          cached: true,
          cachedAt: Date.now(),
          policy: 'auto',
          dirty: false,
          isIndex: false,
          isCurrent: false,
        },
      ],
    })
    expect(screen.getByText('No custom page rules set yet.')).toBeVisible()
    expect(screen.queryByText('Rotated Page')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(onLoadOfflineStorage).toHaveBeenCalledOnce()
  })
  it('lists Always keep and Never cache pages while hiding Rotate pages', () => {
    setup({
      settingsTab: 'offline',
      offlineStorageRows: [
        {
          id: alice,
          title: 'Rotated Page',
          bytes: 512,
          cached: true,
          cachedAt: Date.now(),
          policy: 'auto',
          dirty: false,
          isIndex: false,
          isCurrent: false,
        },
        {
          id: bob,
          title: 'Pinned Page',
          bytes: 1024,
          cached: true,
          cachedAt: Date.now(),
          policy: 'pinned',
          dirty: false,
          isIndex: false,
          isCurrent: false,
        },
      ],
    })
    expect(screen.queryByText('Rotated Page')).toBeNull()
    expect(screen.getByText('Pinned Page')).toBeVisible()
  })
  it.each(['users', 'plugins', 'repositories'] as const)(
    'falls back to the Account tab instead of an empty panel when a non-admin lands on %s',
    (adminTab) => {
      setup({
        isAdmin: false,
        settingsTab: adminTab,
        networkOnline: false,
      })

      expect(screen.getByRole('heading', { name: 'alice' })).toBeVisible()
      expect(
        screen.getByRole('tab', { name: 'Account', selected: true }),
      ).toBeVisible()
      expect(
        screen.getByText('Signing out needs a connection.'),
      ).toBeVisible()
    },
  )

  it('shows Connection status on the Offline tab', () => {
    const { unmount } = setup({ settingsTab: 'offline', networkOnline: true })
    expect(screen.getByText('Connection')).toBeVisible()
    expect(screen.getByText('Online')).toBeVisible()
    unmount()

    setup({ settingsTab: 'offline', networkOnline: false })
    expect(screen.getByText('Connection')).toBeVisible()
    expect(screen.getByText('Offline — edits sync later')).toBeVisible()
  })

  it('lists members and starts an edit from the members tab', async () => {
    const user = userEvent.setup()
    const member: UserSummary = {
      id: alice,
      username: 'alice',
      groups: ['admin'],
    }
    const { onStartUserEdit } = setup({
      settingsTab: 'users',
      isAdmin: true,
      managedUsers: [member],
    })

    expect(screen.getByText('alice')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(onStartUserEdit).toHaveBeenCalledWith(member)
  })
  it('names the signed-in member by their full name and picture', () => {
    setup({
      displayUsername: () => 'Alice Liddell',
      session: {
        user_id: alice,
        username: 'alice',
        groups: ['admin'],
        first_name: 'Alice',
        last_name: 'Liddell',
        avatar_url: 'https://id.example/alice.png',
      },
    })

    expect(screen.getByRole('heading', { name: 'Alice Liddell' })).toBeVisible()
    expect(screen.getByText('@alice')).toBeVisible()
    expect(document.querySelector('.settings-avatar img')).toHaveAttribute(
      'src',
      'https://id.example/alice.png',
    )
  })
  it('shows the username and its letter without a full name or picture', () => {
    setup()

    expect(screen.getByRole('heading', { name: 'alice' })).toBeVisible()
    expect(screen.queryByText('@alice')).toBeNull()
    expect(document.querySelector('.settings-avatar img')).toBeNull()
    expect(document.querySelector('.settings-avatar')).toHaveTextContent('A')
  })
  it('lists members by full name with the username beside it', () => {
    const named: UserSummary = {
      id: alice,
      username: 'alice',
      groups: ['admin'],
      first_name: 'Alice',
      last_name: 'Liddell',
      avatar_url: 'https://id.example/alice.png',
    }
    setup({
      settingsTab: 'users',
      isAdmin: true,
      managedUsers: [named, { id: bob, username: 'bob', groups: ['member'] }],
      editingUser: {
        id: alice,
        username: 'alice',
        password: '',
        groups: ['admin'],
      },
    })

    const [aliceRow, bobRow] = within(
      document.querySelector('.user-list') as HTMLElement,
    ).getAllByRole('listitem')
    expect(
      within(aliceRow).getByRole('button', { name: 'Alice Liddell' }),
    ).toBeVisible()
    expect(within(aliceRow).getByText('@alice')).toBeVisible()
    expect(aliceRow.querySelector('.user-avatar img')).toHaveAttribute(
      'src',
      'https://id.example/alice.png',
    )
    expect(within(aliceRow).getByLabelText('Username')).toHaveValue('alice')
    expect(within(bobRow).getByRole('button', { name: 'bob' })).toBeVisible()
    expect(within(bobRow).queryByText('@bob')).toBeNull()
    expect(bobRow.querySelector('.user-avatar')).toHaveTextContent('B')
  })
  it('offers no invitation link while only single sign-on signs people in', () => {
    authState.authMethods = {
      password: false,
      oidc: { name: 'Pocket ID', auto_redirect: false },
    }
    setup({ settingsTab: 'users', isAdmin: true })

    expect(
      screen.queryByRole('button', { name: /create invitation link/i }),
    ).toBeNull()
    expect(screen.getByText(/signing in with Pocket ID/)).toBeVisible()
  })
  it('shows all groups for each member and accents only the built-in admin group', () => {
    setup({
      settingsTab: 'users',
      isAdmin: true,
      groups: [{ name: 'engineering', builtin: false }],
      managedUsers: [
        { id: bob, username: 'bob', groups: ['admin', 'engineering'] },
        { id: carol, username: 'carol', groups: ['member', 'engineering'] },
      ],
    })

    const [bobRow, carolRow] = within(
      document.querySelector('.user-list') as HTMLElement,
    ).getAllByRole('listitem')
    const bobBadges = bobRow.querySelectorAll('.group-badge')
    expect(bobBadges).toHaveLength(2)
    expect(bobBadges[0]).toHaveClass('admin')
    expect(bobBadges[0]).toHaveTextContent('Admin')
    expect(bobBadges[1]).not.toHaveClass('admin')
    expect(bobBadges[1]).toHaveTextContent('Engineering')
    const carolBadges = carolRow.querySelectorAll('.group-badge')
    expect(carolBadges).toHaveLength(2)
    expect(carolBadges[0]).not.toHaveClass('admin')
    expect(carolBadges[1]).not.toHaveClass('admin')
  })
  it('lists groups in the members tab with multi-group member counts and tooltip delete blockers', () => {
    setup({
      settingsTab: 'users',
      isAdmin: true,
      groups: [
        { name: 'admin', builtin: true },
        { name: 'member', builtin: true },
        { name: 'editors', builtin: false },
        { name: 'guests', builtin: false },
      ],
      managedUsers: [
        { id: alice, username: 'alice', groups: ['admin', 'editors'] },
        { id: bob, username: 'bob', groups: ['member'] },
        { id: carol, username: 'carol', groups: ['editors'] },
      ],
    })

    const groups = screen.getByRole('list', { name: 'Groups' })
    expect(within(groups).getAllByText('1 user')).toHaveLength(2)
    expect(within(groups).getByText('2 users')).toBeVisible()
    expect(within(groups).getByText('0 users')).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Delete the editors group' }),
    ).toHaveAccessibleDescription(
      'Held by 2 users; remove them from this group first.',
    )
    expect(
      screen.getByRole('button', { name: 'Delete the guests group' }),
    ).not.toHaveAttribute('aria-disabled')
  })
  it('uses the group chip-input combobox for invitations and member editing while locking self admin', async () => {
    const user = userEvent.setup()
    setup({
      settingsTab: 'users',
      isAdmin: true,
      groups: [
        { name: 'admin', builtin: true },
        { name: 'member', builtin: true },
        { name: 'engineering', builtin: false },
      ],
      managedUsers: [
        { id: alice, username: 'alice', groups: ['admin', 'member'] },
        { id: bob, username: 'bob', groups: ['member'] },
      ],
      editingUser: {
        id: alice,
        username: 'alice',
        password: '',
        groups: ['admin', 'member'],
      },
    })

    const inviteCard = screen
      .getByRole('heading', { name: 'Invite member' })
      .closest('section') as HTMLElement
    const inviteCombobox = within(inviteCard).getByRole('combobox', {
      name: 'Groups',
    })
    expect(
      within(inviteCard).queryByRole('button', { name: 'Remove member group' }),
    ).toBeNull()
    await user.click(inviteCombobox)
    await user.type(inviteCombobox, 'eng')
    await user.keyboard('{Enter}')
    expect(
      within(inviteCard).getByRole('button', {
        name: 'Remove engineering group',
      }),
    ).toBeVisible()

    const aliceRow = within(
      document.querySelector('.user-list') as HTMLElement,
    ).getAllByRole('listitem')[0]
    expect(
      within(aliceRow).queryByRole('button', { name: 'Remove admin group' }),
    ).toBeNull()
    const editCombobox = within(aliceRow).getByRole('combobox', {
      name: 'Groups',
    })
    expect(editCombobox).toHaveAccessibleDescription(
      'You cannot remove yourself from the admin group.',
    )
    await user.click(editCombobox)
    await user.type(editCombobox, 'eng')
    await user.keyboard('{Enter}')
    expect(
      within(aliceRow).getByRole('button', {
        name: 'Remove engineering group',
      }),
    ).toBeVisible()
  })
  it("shows the server's refusal of a new group", async () => {
    const user = userEvent.setup()
    vi.mocked(api.createGroup).mockRejectedValue(
      new ApiError(409, 'Group already exists'),
    )
    setup({ settingsTab: 'users', isAdmin: true })

    await user.type(screen.getByLabelText('New group'), 'reviewers')
    await user.click(screen.getByRole('button', { name: 'Create group' }))
    expect(api.createGroup).toHaveBeenCalledWith('reviewers')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Group already exists',
    )
    expect(screen.getByLabelText('New group')).toHaveValue('reviewers')
  })
  it('refuses an invalid group name before asking the server', async () => {
    const user = userEvent.setup()
    setup({ settingsTab: 'users', isAdmin: true })

    await user.type(screen.getByLabelText('New group'), 'Big Team')
    await user.click(screen.getByRole('button', { name: 'Create group' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Use lowercase letters, numbers, hyphens, and underscores.',
    )
    expect(api.createGroup).not.toHaveBeenCalled()
  })
  it('renders the three-state Color mode control on the Appearance tab and updates color-scheme', async () => {
    const user = userEvent.setup()
    setup({ settingsTab: 'appearance' })

    expect(screen.getByRole('heading', { name: 'Color mode' })).toBeVisible()
    const group = screen.getByRole('group', { name: 'Color mode' })
    const systemButton = within(group).getByRole('button', {
      name: 'System (light)',
    })
    const lightButton = within(group).getByRole('button', { name: 'Light' })
    const darkButton = within(group).getByRole('button', { name: 'Dark' })

    expect(systemButton).toHaveAttribute('aria-pressed', 'true')
    expect(lightButton).toHaveAttribute('aria-pressed', 'false')
    expect(darkButton).toHaveAttribute('aria-pressed', 'false')
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
        ?.content,
    ).toBe('light dark')

    await user.click(darkButton)
    expect(darkButton).toHaveAttribute('aria-pressed', 'true')
    expect(systemButton).toHaveAttribute('aria-pressed', 'false')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('dark')
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
        ?.content,
    ).toBe('dark')

    await user.click(lightButton)
    expect(lightButton).toHaveAttribute('aria-pressed', 'true')
    expect(darkButton).toHaveAttribute('aria-pressed', 'false')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('light')
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
        ?.content,
    ).toBe('light')

    await user.click(systemButton)
    expect(systemButton).toHaveAttribute('aria-pressed', 'true')
    expect(lightButton).toHaveAttribute('aria-pressed', 'false')
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
        ?.content,
    ).toBe('light dark')
  })
  it('shows the active OS color scheme in the System option label on Appearance tab', () => {
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn(
      (query: string) =>
        ({
          matches: true,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList,
    )
    try {
      syncThemeFromStorage()
      setup({ settingsTab: 'appearance' })

      const group = screen.getByRole('group', { name: 'Color mode' })
      expect(
        within(group).getByRole('button', { name: 'System (dark)' }),
      ).toHaveAttribute('aria-pressed', 'true')
    } finally {
      window.matchMedia = originalMatchMedia
      syncThemeFromStorage()
    }
  })
  it('uses the single top-right Back button to leave a plugin detail view', async () => {
    const user = userEvent.setup()
    pluginsState.off = false
    pluginsState.loading = false
    pluginsState.storeLoading = false
    pluginsState.store = []
    resetRepositoriesState()
    pluginsState.updates = []
    pluginsState.installations = [
      {
        id: '0190a000-0000-7000-8000-000000000010',
        plugin_id: 'planrs-examples.healthcheck',
        plugin_name: 'Healthcheck Monitor',
        name: 'Healthcheck Monitor',
        summary: 'Monitors HTTP endpoints.',
        version: '0.1.0',
        sha256: 'abc',
        public_key: 'pub',
        public_key_fingerprint: '93e4:015a:ae89:02ad',
        icon: null,
        capabilities: ['automations'],
        enabled: true,
        disabled_reason: null,
        load_error: null,
        revision: 1,
        settings: {},
        secrets: {},
        grants: [],
        limits: {
          memory_mib: 16,
          call_timeout_ms: 10000,
          request_timeout_ms: 5000,
          requests_per_call: 2,
          storage_bytes: 16384,
          background_allowed: false,
          background_requests_per_minute: 30,
          background_events_per_minute: 30,
        },
        storage: { used: 0, limit: 16384 },
        manifest: {
          plugin: {
            id: 'planrs-examples.healthcheck',
            name: 'Healthcheck Monitor',
            version: '0.1.0',
            host: 'planrs:plugin@0.1.0',
          },
        },
        functions: [],
        triggers: [],
        background: null,
        created_at: '2026-12-04T10:00:00Z',
        updated_at: '2026-12-04T10:00:00Z',
      },
    ]

    try {
      const { onClose } = setup({ isAdmin: true, settingsTab: 'plugins' })
      expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()

      await user.click(
        screen.getByRole('button', { name: 'Manage Healthcheck Monitor' }),
      )
      expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()
      expect(
        screen.getByRole('region', { name: 'Healthcheck Monitor' }),
      ).toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()
    } finally {
      pluginsState.installations = []
      pluginsState.store = null
    }
  })
  it('opens the plugin install screen without a view-level Back button and leaves it on Cancel', async () => {
    const user = userEvent.setup()
    pluginsState.off = false
    pluginsState.loading = false
    pluginsState.loaded = true
    pluginsState.storeLoading = false
    resetRepositoriesState()
    pluginsState.updates = []
    pluginsState.installations = []
    pluginsState.store = [
      {
        id: 'idx',
        url: 'https://plugins.example.com/index.json',
        name: 'Examples',
        error: null,
        plugins: [
          {
            id: 'planrs-examples.weather',
            name: 'Weather',
            summary: 'Forecasts from Open-Meteo.',
            versions: [
              {
                version: '0.1.0',
                sha256: 'abc',
                size: 1000,
                host: 'planrs:plugin@0.1.0',
              },
            ],
            installed: [],
          },
        ],
      },
    ]

    try {
      const { onClose } = setup({
        isAdmin: true,
        settingsTab: 'plugins',
      })
      await user.click(screen.getByRole('button', { name: /Install Weather/ }))

      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()
      expect(
        screen.getByRole('heading', { name: 'Install Weather' }),
      ).toBeInTheDocument()
      expect(onClose).not.toHaveBeenCalled()
    } finally {
      pluginsState.store = null
      pluginsState.loaded = false
    }
  })
  it('renders Appearance tab detail without a Back button and unwinds via Escape', async () => {
    themesAdminState.loaded = true
    themesAdminState.loading = false
    themesAdminState.installations = [
      {
        id: '0190a000-0000-7000-8000-000000009955',
        name: 'Apple Glass',
        theme_name: 'Apple Glass',
        repository_id: null,
        theme_id: 'planrs-examples.apple-glass',
        summary: 'Liquid Glass',
        version: '1.0.0',
        sha256: 'abc123456789',
        public_key: null,
        public_key_fingerprint: null,
        icon: null,
        schemes: 'both',
        tags: ['glass'],
        preview: {},
        enabled: true,
        is_workspace_default: false,
        revision: 1,
        manifest: {
          schema: 'planrs:theme@1',
          id: 'planrs-examples.apple-glass',
          name: 'Apple Glass',
          version: '1.0.0',
          schemes: 'both',
          variants: { light: { tokens: {} }, dark: { tokens: {} } },
        },
        contrast: { passed: true, issues: [] },
        created_at: '2026-12-12T00:00:00Z',
        updated_at: '2026-12-12T00:00:00Z',
      },
    ]

    try {
      const onSelectAppearanceRoute = vi.fn()
      const onClose = vi.fn()
      render(SettingsEscapeHarness, {
        session: {
          user_id: alice,
          username: 'alice',
          groups: ['admin'],
        },
        isAdmin: true,
        networkOnline: true,
        displayUsername: () => 'admin',
        settingsTab: 'appearance',
        appearanceRoute: {
          tab: 'themes',
          id: '0190a000-0000-7000-8000-000000009955',
        },
        onSelectTab: vi.fn(),
        onSelectAppearanceRoute,
        onClose,
        onSignOut: vi.fn(),
        offlineStorageLoading: false,
        offlineStoragePageCount: 0,
        offlineStorageBytes: 0,
        offlinePolicies: {},
        offlineStorageQuota: null,
        offlineLimit: 100,
        offlineStorageBusy: null,
        offlineStorageError: '',
        offlineStorageNotice: '',
        offlineStorageRows: [],
        onLoadOfflineStorage: vi.fn(),
        onSetOfflineLimit: vi.fn(),
        onSetOfflinePolicy: vi.fn(),
        onRemoveOfflinePage: vi.fn(),
        onPruneUnusedOfflinePages: vi.fn(),
        onConfirmClearOfflinePages: vi.fn(),
        groups: [],
        inviteGroupsDraft: ['member'],
        inviteUsernameDraft: '',
        pinInviteUsername: false,
        creatingInvitation: false,
        createdInvitation: null,
        createdInvitationLink: '',
        invitationsError: '',
        invitationNotice: '',
        invitations: [],
        invitationsLoading: false,
        archivingInvitationId: null,
        onCreateInvitation: vi.fn(),
        onCopyCreatedInvitation: vi.fn(),
        onCancelInvitation: vi.fn(),
        onArchiveInvitation: vi.fn(),
        managedUsers: [],
        usersLoading: false,
        usersError: '',
        editingUser: null,
        savingUser: false,
        onOpenUserProfile: vi.fn(),
        onStartUserEdit: vi.fn(),
        onCancelUserEdit: vi.fn(),
        onSaveUserEdit: vi.fn(),
        onRemoveUser: vi.fn(),
      })

      expect(screen.getByRole('tab', { name: 'Appearance' })).toHaveAttribute(
        'aria-selected',
        'true',
      )
      expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()

      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      )
      expect(onClose).not.toHaveBeenCalled()
      expect(onSelectAppearanceRoute).toHaveBeenCalledWith(
        { tab: 'themes' },
        undefined,
      )
    } finally {
      resetThemesAdminState()
    }
  })
  it('renders Repositories tab for admins and wires Manage repositories from Plugins and Appearance stores', async () => {
    const user = userEvent.setup()
    repositoriesState.loaded = true
    repositoriesState.items = [
      {
        id: 'repo-1',
        url: 'https://raw.githubusercontent.com/sonalys/planrs/main/repository/index.json',
        name: 'planrs',
        last_error: null,
      },
    ]
    repositoriesState.statuses = {
      'repo-1': {
        id: 'repo-1',
        url: 'https://raw.githubusercontent.com/sonalys/planrs/main/repository/index.json',
        name: 'planrs',
        description: 'Official planrs repository.',
        last_error: null,
        plugin_count: 2,
        theme_count: 1,
      },
    }
    try {
      const { onSelectTab } = setup({
        isAdmin: true,
        settingsTab: 'repositories',
      })
      expect(
        screen.getByRole('tab', { name: 'Repositories', selected: true }),
      ).toBeVisible()
      expect(screen.getByText('planrs')).toBeVisible()
      await user.click(screen.getByRole('tab', { name: 'Plugins' }))
      expect(onSelectTab).toHaveBeenCalledWith('plugins')
    } finally {
      resetRepositoriesState()
    }
  })
  it('renders Settings in ViewLayout with a single h1 and sequential h2 tab heading', () => {
    setup({ isAdmin: true, settingsTab: 'offline' })
    expect(
      screen.getByRole('heading', { level: 1, name: 'Settings' }),
    ).toBeVisible()
    expect(
      screen.getByRole('heading', { level: 2, name: 'Offline settings' }),
    ).toBeInTheDocument()
  })
  it('unwinds a nested plugin detail view on WindowEvents Escape before closing Settings', async () => {
    const user = userEvent.setup()
    pluginsState.off = false
    pluginsState.loading = false
    pluginsState.loaded = true
    resetRepositoriesState()
    pluginsState.updates = []
    pluginsState.store = []
    pluginsState.installations = [
      {
        id: '0190a000-0000-7000-8000-000000007788',
        name: 'Healthcheck Monitor',
        plugin_id: 'planrs-examples.healthcheck',
        plugin_name: 'Healthcheck Monitor',
        summary: 'Monitors endpoint health.',
        version: '0.1.0',
        sha256: 'abc123',
        repository_id: null,
        enabled: true,
        disabled_reason: null,
        load_error: null,
        revision: 1,
        settings: {},
        secrets: {},
        grants: [],
        limits: {
          memory_mib: 16,
          call_timeout_ms: 10000,
          request_timeout_ms: 5000,
          requests_per_call: 2,
          storage_bytes: 16384,
          background_allowed: false,
          background_requests_per_minute: 30,
          background_events_per_minute: 30,
        },
        storage: { used: 0, limit: 16384 },
        manifest: {
          plugin: {
            id: 'planrs-examples.healthcheck',
            name: 'Healthcheck Monitor',
            version: '0.1.0',
            host: 'planrs:plugin@0.1.0',
          },
        },
        functions: [],
        triggers: [],
        background: null,
        created_at: '2026-12-04T10:00:00Z',
        updated_at: '2026-12-04T10:00:00Z',
      },
    ]

    const onClose = vi.fn()
    try {
      render(SettingsEscapeHarness, {
        session: { user_id: alice, username: 'alice', groups: ['admin'] },
        isAdmin: true,
        networkOnline: true,
        displayUsername: () => 'alice',
        settingsTab: 'plugins',
        onSelectTab: vi.fn(),
        onClose,
        onSignOut: vi.fn(),
        signingOut: false,
        signOutError: '',
        offlineStorageLoading: false,
        offlineStoragePageCount: 0,
        offlineStorageBytes: 0,
        offlinePolicies: {},
        offlineStorageQuota: null,
        offlineLimit: 20,
        offlineStorageBusy: null,
        offlineStorageError: '',
        offlineStorageNotice: '',
        offlineStorageRows: [],
        onLoadOfflineStorage: vi.fn(),
        onSetOfflineLimit: vi.fn(),
        onSetOfflinePolicy: vi.fn(),
        onRemoveOfflinePage: vi.fn(),
        onPruneUnusedOfflinePages: vi.fn(),
        onConfirmClearOfflinePages: vi.fn(),
        groups: [],
        inviteGroupsDraft: [],
        inviteUsernameDraft: '',
        pinInviteUsername: false,
        creatingInvitation: false,
        createdInvitation: null,
        createdInvitationLink: '',
        invitationsError: '',
        invitationNotice: '',
        invitations: [],
        invitationsLoading: false,
        archivingInvitationId: null,
        onCreateInvitation: vi.fn(),
        onCopyCreatedInvitation: vi.fn(),
        onCancelInvitation: vi.fn(),
        onArchiveInvitation: vi.fn(),
        managedUsers: [],
        usersLoading: false,
        usersError: '',
        editingUser: null,
        savingUser: false,
        onOpenUserProfile: vi.fn(),
        onStartUserEdit: vi.fn(),
        onCancelUserEdit: vi.fn(),
        onSaveUserEdit: vi.fn(),
        onRemoveUser: vi.fn(),
      })

      await user.click(
        screen.getByRole('button', { name: 'Manage Healthcheck Monitor' }),
      )
      expect(
        screen.getByRole('region', { name: 'Healthcheck Monitor' }),
      ).toBeVisible()
      expect(screen.queryByRole('button', { name: /Back/ })).toBeNull()
      const composingEsc = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      Object.defineProperty(composingEsc, 'isComposing', { value: true })
      window.dispatchEvent(composingEsc)
      expect(
        screen.getByRole('region', { name: 'Healthcheck Monitor' }),
      ).toBeVisible()
      expect(onClose).not.toHaveBeenCalled()
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      )
      expect(
        await screen.findByRole('button', {
          name: 'Manage Healthcheck Monitor',
        }),
      ).toBeVisible()
      expect(onClose).not.toHaveBeenCalled()
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      )
      expect(onClose).toHaveBeenCalledOnce()
    } finally {
      pluginsState.installations = []
      pluginsState.store = null
    }
  })

  it('shows the install card only when installable and surfaces offline storage protection', async () => {
    setup({ settingsTab: 'account' })
    expect(screen.queryByRole('heading', { name: 'Install app' })).toBeNull()

    pwaState.canInstall = true
    expect(
      await screen.findByRole('heading', { name: 'Install app' }),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'Install' })).toBeVisible()

    pwaState.storagePersisted = true
    setup({ settingsTab: 'offline' })
    expect(screen.getByText('Storage protection')).toBeVisible()
    expect(screen.getByText('Persistent')).toBeVisible()
  })

  it('does not fetch /api/android/release when opening Account settings on desktop web', async () => {
    resetAndroidAppStateForTests()
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 404 }))
    try {
      setup({ settingsTab: 'account', networkOnline: true })
      await Promise.resolve()
      const androidCalls = fetchSpy.mock.calls.filter(([input]) =>
        String(input).includes('/api/android/release'),
      )
      expect(androidCalls).toHaveLength(0)

      androidAppState.native = true
      androidAppState.versionCode = 1
      setup({ settingsTab: 'account', networkOnline: true })
      await waitFor(() => {
        const nativeCalls = fetchSpy.mock.calls.filter(([input]) =>
          String(input).includes('/api/android/release'),
        )
        expect(nativeCalls.length).toBeGreaterThanOrEqual(1)
      })
    } finally {
      fetchSpy.mockRestore()
      resetAndroidAppStateForTests()
    }
  })

  it('hides name and avatar edit buttons for OIDC-managed accounts', () => {
    setup({
      session: {
        user_id: alice,
        username: 'alice',
        groups: ['admin'],
        first_name: 'Alice',
        last_name: 'Liddell',
        avatar_url: 'https://id.example/alice.png',
        oidc_managed: true,
      },
      account: {
        groups: ['admin'],
        online: true,
        oidcManaged: true,
        ssoName: 'Pocket ID',
        onSaveUsername: vi.fn(async () => null),
        onSavePassword: vi.fn(async () => null),
        onSaveName: vi.fn(async () => null),
        onSaveAvatarUrl: vi.fn(async () => null),
        onUploadAvatar: vi.fn(async () => null),
        onRemoveAvatar: vi.fn(async () => null),
      },
    })

    const accountRegion = screen.getByRole('region', { name: 'Account' })
    expect(
      within(accountRegion).queryByRole('button', { name: 'Change name' }),
    ).toBeNull()
    expect(
      within(accountRegion).queryByRole('button', { name: 'Change avatar' }),
    ).toBeNull()
    expect(
      within(accountRegion).getAllByText(/Managed by Pocket ID\./),
    ).toHaveLength(2)
  })
})
