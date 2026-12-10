<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import TabList, { type TabItem } from '@/lib/components/common/TabList.svelte'
  import PluginsTab from '@/lib/components/app/plugins/PluginsTab.svelte'
  import SettingsGeneralTab from '@/lib/components/app/settings/SettingsGeneralTab.svelte'
  import SettingsInvitationsTab from '@/lib/components/app/settings/SettingsInvitationsTab.svelte'
  import SettingsMembersTab from '@/lib/components/app/settings/SettingsMembersTab.svelte'
  import SettingsOfflineTab, {
    type OfflineStorageRow,
  } from '@/lib/components/app/settings/SettingsOfflineTab.svelte'
  import type { OfflinePagePolicy } from '@/lib/storage/jsonCache'
  import type { PluginsRoute, SettingsTab } from '@/lib/navigation/router'
  import type {
    CreatedInvitation,
    GroupSummary,
    InvitationSummary,
    UserSummary,
    WhoAmI,
  } from '@/lib/models/types'
  import {
    ADMIN_GROUP,
    invitationStatus,
    MEMBER_GROUP,
    type UserEditState,
  } from '@/lib/models/workspace/users'

  interface Props {
    session: WhoAmI | null
    isAdmin: boolean
    networkOnline: boolean
    displayUsername: () => string
    settingsTab: SettingsTab
    pluginsRoute?: PluginsRoute
    onSelectTab: (tab: SettingsTab) => void
    onSelectPluginsRoute?: (
      route: PluginsRoute,
      options?: { replace?: boolean },
    ) => void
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

    groups: GroupSummary[]
    inviteGroupsDraft: string[]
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
    editingUser?: UserEditState | null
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
    pluginsRoute,
    onSelectTab,
    onSelectPluginsRoute,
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
    groups,
    inviteGroupsDraft = $bindable([MEMBER_GROUP]),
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
    editingUser = $bindable<UserEditState | null>(null),
    savingUser,
    onOpenUserProfile,
    onStartUserEdit,
    onCancelUserEdit,
    onSaveUserEdit,
    onRemoveUser,
  }: Props = $props()

  const uid = $props.id()

  /** Sub-view back handler registered by tabs with nested detail views (e.g. Plugins). */
  let subviewBack = $state<{ label: string; action: () => void } | null>(null)

  $effect(() => {
    if (settingsTab !== 'plugins') subviewBack = null
  })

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

  const tabItems = $derived.by<readonly TabItem<SettingsTab>[]>(() => {
    const items: TabItem<SettingsTab>[] = [
      { value: 'user', label: 'User', id: `${uid}-tab-user` },
      { value: 'offline', label: 'Offline', id: `${uid}-tab-offline` },
    ]
    if (isAdmin) {
      // DR-0072: plugins are an administrator's.
      items.push(
        { value: 'users', label: 'Members', id: `${uid}-tab-users` },
        { value: 'plugins', label: 'Plugins', id: `${uid}-tab-plugins` },
      )
    }
    return items
  })

  const groupOptions = $derived.by(() => {
    // Keep the built-in groups selectable even before the group list loads, and
    // merge custom groups from the server without duplicating admin/member.
    const merged = new Map<string, GroupSummary>([
      [ADMIN_GROUP, { name: ADMIN_GROUP, builtin: true }],
      [MEMBER_GROUP, { name: MEMBER_GROUP, builtin: true }],
    ])
    for (const group of groups) merged.set(group.name, group)
    return [...merged.values()].sort((left, right) => {
      if (left.builtin !== right.builtin) return left.builtin ? -1 : 1
      if (left.name === ADMIN_GROUP) return -1
      if (right.name === ADMIN_GROUP) return 1
      return left.name.localeCompare(right.name)
    })
  })

  const activeInvitations = $derived(
    invitations.filter(
      (invitation) => invitationStatus(invitation) === 'Active',
    ),
  )

  // FR-MEMBER-011: active invitations also hold groups so they cannot be deleted.
  const invitedGroups = $derived(
    new Set(activeInvitations.flatMap((invitation) => invitation.groups)),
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
      title={subviewBack ? subviewBack.label : 'Back to workspace'}
      onclick={() => (subviewBack ? subviewBack.action() : onClose())}
    >
      <Icon name="arrow-left" />
      <span>Back</span>
    </button>
  </header>
  <TabList
    value={settingsTab}
    items={tabItems}
    ariaLabel="Settings sections"
    onchange={onSelectTab}
  />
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
      <PluginsTab
        online={networkOnline}
        {pluginsRoute}
        {onSelectPluginsRoute}
        onDetailBack={(back) => (subviewBack = back)}
      />
    {:else if isAdmin}
      <SettingsInvitationsTab
        {groupOptions}
        bind:inviteGroupsDraft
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
        {groupOptions}
        {invitedGroups}
        {managedUsers}
        {usersLoading}
        {usersError}
        bind:editingUser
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
