<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import PluginsTab from '@/lib/components/app/plugins/PluginsTab.svelte'
  import SettingsGeneralTab from '@/lib/components/app/settings/SettingsGeneralTab.svelte'
  import SettingsInvitationsTab from '@/lib/components/app/settings/SettingsInvitationsTab.svelte'
  import SettingsMembersTab from '@/lib/components/app/settings/SettingsMembersTab.svelte'
  import SettingsOfflineTab, {
    type OfflineStorageRow,
  } from '@/lib/components/app/settings/SettingsOfflineTab.svelte'
  import type { OfflinePagePolicy } from '@/lib/storage/jsonCache'
  import type { SettingsTab } from '@/lib/navigation/router'
  import type {
    CreatedInvitation,
    InvitationSummary,
    RoleSummary,
    UserSummary,
    WhoAmI,
  } from '@/lib/models/types'
  import {
    invitationStatus,
    type UserEditState,
  } from '@/lib/models/workspace/users'

  interface Props {
    session: WhoAmI | null
    isAdmin: boolean
    networkOnline: boolean
    displayUsername: () => string
    settingsTab: SettingsTab
    onSelectTab: (tab: SettingsTab) => void
    onClose: () => void
    /** FR-SESSION-001: the user tab's Sign out. */
    onSignOut: () => void
    signingOut?: boolean
    /** Why the last sign-out failed (FR-SESSION-005), or empty. */
    signOutError?: string

    offlineStorageLoading: boolean
    offlineStoragePageCount: number
    offlineStorageBytes: number
    offlinePolicies: Record<string, OfflinePagePolicy>
    offlineStorageQuota: { usage: number; quota: number } | null
    offlineLimit: number
    offlineStorageBusy: string | null
    offlineStorageError: string
    offlineStorageNotice: string
    offlineStorageRows: OfflineStorageRow[]
    onLoadOfflineStorage: () => void
    onSetOfflineLimit: (value: string) => void
    onSetOfflinePolicy: (id: string, value: string) => void
    onRemoveOfflinePage: (id: string) => void
    onPruneUnusedOfflinePages: () => void
    onConfirmClearOfflinePages: () => void

    roles: RoleSummary[]
    inviteRoleDraft: string
    inviteUsernameDraft: string
    pinInviteUsername: boolean
    creatingInvitation: boolean
    createdInvitation: CreatedInvitation | null
    createdInvitationLink: string
    invitationsError: string
    invitationNotice: string
    invitations: InvitationSummary[]
    invitationsLoading: boolean
    archivingInvitationId: string | null
    onCreateInvitation: () => void
    onCopyCreatedInvitation: () => void
    onCancelInvitation: (invitation: InvitationSummary) => void
    onArchiveInvitation: (invitation: InvitationSummary) => void

    managedUsers: UserSummary[]
    usersLoading: boolean
    usersError: string
    editingUser: UserEditState | null
    savingUser: boolean
    onOpenUserProfile: (id: UserSummary['id']) => void
    onStartUserEdit: (user: UserSummary) => void
    onCancelUserEdit: () => void
    onSaveUserEdit: () => void
    onRemoveUser: (user: UserSummary) => void
  }

  let {
    session,
    isAdmin,
    networkOnline,
    displayUsername,
    settingsTab,
    onSelectTab,
    onClose,
    onSignOut,
    signingOut = false,
    signOutError = '',
    offlineStorageLoading,
    offlineStoragePageCount,
    offlineStorageBytes,
    offlinePolicies,
    offlineStorageQuota,
    offlineLimit,
    offlineStorageBusy,
    offlineStorageError,
    offlineStorageNotice,
    offlineStorageRows,
    onLoadOfflineStorage,
    onSetOfflineLimit,
    onSetOfflinePolicy,
    onRemoveOfflinePage,
    onPruneUnusedOfflinePages,
    onConfirmClearOfflinePages,
    roles,
    inviteRoleDraft = $bindable('member'),
    inviteUsernameDraft = $bindable(''),
    pinInviteUsername = $bindable(false),
    creatingInvitation,
    createdInvitation,
    createdInvitationLink,
    invitationsError,
    invitationNotice,
    invitations,
    invitationsLoading,
    archivingInvitationId,
    onCreateInvitation,
    onCopyCreatedInvitation,
    onCancelInvitation,
    onArchiveInvitation,
    managedUsers,
    usersLoading,
    usersError,
    editingUser,
    savingUser,
    onOpenUserProfile,
    onStartUserEdit,
    onCancelUserEdit,
    onSaveUserEdit,
    onRemoveUser,
  }: Props = $props()

  const uid = $props.id()

  const activeTabId = $derived(
    settingsTab === 'user'
      ? `${uid}-tab-user`
      : settingsTab === 'offline'
        ? `${uid}-tab-offline`
        : isAdmin && settingsTab === 'plugins'
          ? `${uid}-tab-plugins`
          : isAdmin
            ? `${uid}-tab-users`
            : undefined,
  )

  const roleOptions = $derived.by(() => {
    // Keep the built-in roles selectable even before the role list loads, and
    // merge custom roles from the server without duplicating admin/member.
    const merged = new Map<string, RoleSummary>([
      ['admin', { name: 'admin', is_admin: true, builtin: true }],
      ['member', { name: 'member', is_admin: false, builtin: true }],
    ])
    for (const role of roles) merged.set(role.name, role)
    return [...merged.values()].sort((left, right) => {
      if (left.is_admin !== right.is_admin) return left.is_admin ? -1 : 1
      return left.name.localeCompare(right.name)
    })
  })

  // FR-MEMBER-007, FR-ACCESS-005: any role at level `admin` administers, not
  // only the role named `admin`.
  const adminRoles = $derived(
    new Set(
      roleOptions.filter((role) => role.is_admin).map((role) => role.name),
    ),
  )

  const activeInvitations = $derived(
    invitations.filter(
      (invitation) => invitationStatus(invitation) === 'Active',
    ),
  )

  // FR-MEMBER-011: active invitations also hold a role so it cannot be deleted.
  const invitedRoles = $derived(
    new Set(activeInvitations.map((invitation) => invitation.role)),
  )
</script>

<section class="settings-page" aria-label="Settings">
  <header class="settings-header">
    <div>
      <h2>Settings</h2>
      <p class="muted small">
        Manage your account, offline pages, and workspace access.
      </p>
    </div>
    <button
      type="button"
      class="settings-back"
      title="Back to workspace"
      onclick={onClose}
    >
      <Icon name="arrow-left" />
      <span>Back</span>
    </button>
  </header>
  <div class="settings-tabs" role="tablist" aria-label="Settings sections">
    <button
      type="button"
      id={`${uid}-tab-user`}
      role="tab"
      aria-selected={settingsTab === 'user'}
      class:active={settingsTab === 'user'}
      onclick={() => onSelectTab('user')}
    >
      User
    </button>
    <button
      type="button"
      id={`${uid}-tab-offline`}
      role="tab"
      aria-selected={settingsTab === 'offline'}
      class:active={settingsTab === 'offline'}
      onclick={() => onSelectTab('offline')}
    >
      Offline
    </button>
    {#if isAdmin}
      <button
        type="button"
        id={`${uid}-tab-users`}
        role="tab"
        aria-selected={settingsTab === 'users'}
        class:active={settingsTab === 'users'}
        onclick={() => onSelectTab('users')}
      >
        Members
      </button>
      <!-- DR-0072: plugins are an administrator's. -->
      <button
        type="button"
        id={`${uid}-tab-plugins`}
        role="tab"
        aria-selected={settingsTab === 'plugins'}
        class:active={settingsTab === 'plugins'}
        onclick={() => onSelectTab('plugins')}
      >
        Plugins
      </button>
    {/if}
  </div>
  <div
    class="settings-content settings-page-content"
    role="tabpanel"
    aria-labelledby={activeTabId}
  >
    {#if settingsTab === 'user' && session}
      <SettingsGeneralTab
        {session}
        {isAdmin}
        {networkOnline}
        {displayUsername}
        {adminRoles}
        {signingOut}
        {signOutError}
        {onOpenUserProfile}
        {onSelectTab}
        {onSignOut}
      />
    {:else if settingsTab === 'offline'}
      <SettingsOfflineTab
        {offlineStorageLoading}
        {offlineStoragePageCount}
        {offlineStorageBytes}
        {offlinePolicies}
        {offlineStorageQuota}
        {offlineLimit}
        {offlineStorageBusy}
        {offlineStorageError}
        {offlineStorageNotice}
        {offlineStorageRows}
        {onLoadOfflineStorage}
        {onSetOfflineLimit}
        {onSetOfflinePolicy}
        {onRemoveOfflinePage}
        {onPruneUnusedOfflinePages}
        {onConfirmClearOfflinePages}
      />
    {:else if settingsTab === 'plugins' && isAdmin}
      <PluginsTab online={networkOnline} />
    {:else if isAdmin}
      <SettingsInvitationsTab
        {roleOptions}
        bind:inviteRoleDraft
        bind:inviteUsernameDraft
        bind:pinInviteUsername
        {creatingInvitation}
        {createdInvitation}
        {createdInvitationLink}
        {invitationsError}
        {invitationNotice}
        {invitations}
        {activeInvitations}
        {invitationsLoading}
        {archivingInvitationId}
        {onCreateInvitation}
        {onCopyCreatedInvitation}
        {onCancelInvitation}
        {onArchiveInvitation}
      />
      <SettingsMembersTab
        {session}
        {networkOnline}
        {roleOptions}
        {adminRoles}
        {invitedRoles}
        {managedUsers}
        {usersLoading}
        {usersError}
        {editingUser}
        {savingUser}
        {onOpenUserProfile}
        {onStartUserEdit}
        {onCancelUserEdit}
        {onSaveUserEdit}
        {onRemoveUser}
      />
    {/if}
  </div>
</section>
