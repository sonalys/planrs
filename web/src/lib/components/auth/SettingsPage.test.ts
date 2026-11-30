import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import SettingsPage from './SettingsPage.svelte'
import { userId } from '@/lib/models/ids'
import type { UserSummary } from '@/lib/models/types'

const alice = userId('0190a000-0000-7000-8000-000000000301')

function setup(overrides: Record<string, unknown> = {}) {
  const callbacks = {
    onSelectTab: vi.fn(),
    onClose: vi.fn(),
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
  render(SettingsPage, {
    session: { user_id: alice, username: 'alice', role: 'admin' },
    isAdmin: false,
    networkOnline: true,
    displayUsername: () => 'alice',
    settingsTab: 'user',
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
    roles: [],
    inviteRoleDraft: 'member',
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
  return callbacks
}

describe('SettingsPage', () => {
  it('renders the account tab and switches tabs through the parent', async () => {
    const user = userEvent.setup()
    const { onSelectTab } = setup({ isAdmin: true })

    expect(screen.getByRole('heading', { name: 'alice' })).toBeVisible()
    await user.click(screen.getByRole('tab', { name: 'Members' }))
    expect(onSelectTab).toHaveBeenCalledWith('users')
  })

  // FR-PROFILE-050
  it('sends account changes to the own profile instead of a settings form', async () => {
    const user = userEvent.setup()
    const { onOpenUserProfile } = setup()

    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByLabelText(/password/i)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Edit profile' }))
    expect(onOpenUserProfile).toHaveBeenCalledWith(alice)
  })

  it('refreshes offline storage from the offline tab', async () => {
    const user = userEvent.setup()
    const { onLoadOfflineStorage } = setup({
      settingsTab: 'offline',
      offlineStorageRows: [],
    })

    expect(screen.getByText('No pages cached offline yet.')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(onLoadOfflineStorage).toHaveBeenCalledOnce()
  })

  it('lists members and starts an edit from the members tab', async () => {
    const user = userEvent.setup()
    const member: UserSummary = {
      id: alice,
      username: 'alice',
      role: 'admin',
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
})
