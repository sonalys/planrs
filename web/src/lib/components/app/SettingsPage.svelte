<script lang="ts">
  import TabList, { type TabItem } from '@/lib/components/common/TabList.svelte'
  import ViewLayout from '@/lib/components/common/ViewLayout.svelte'
  import AppearanceTab from '@/lib/components/app/appearance/AppearanceTab.svelte'
  import PluginsTab from '@/lib/components/app/plugins/PluginsTab.svelte'
  import SettingsGeneralTab from '@/lib/components/app/settings/SettingsGeneralTab.svelte'
  import SettingsInvitationsTab from '@/lib/components/app/settings/SettingsInvitationsTab.svelte'
  import SettingsMembersTab from '@/lib/components/app/settings/SettingsMembersTab.svelte'
  import SettingsOfflineTab, {
    type OfflineStorageRow,
  } from '@/lib/components/app/settings/SettingsOfflineTab.svelte'
  import type { OfflinePagePolicy } from '@/lib/storage/jsonCache'
  import type {
    AppearanceRoute,
    PluginsRoute,
    SettingsTab,
  } from '@/lib/navigation/router'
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
    appearanceRoute?: AppearanceRoute
    onSelectTab: (tab: SettingsTab) => void
    onSelectPluginsRoute?: (
      route: PluginsRoute,
      options?: { replace?: boolean },
    ) => void
    onSelectAppearanceRoute?: (
      route: AppearanceRoute,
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
    appearanceRoute,
    onSelectTab,
    onSelectPluginsRoute,
    onSelectAppearanceRoute,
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

  // FR-SYNC-047: never render an empty tabpanel if a non-admin lands on an
  // admin-only tab (e.g. after offline route restore or permission change).
  const effectiveTab = $derived<SettingsTab>(
    !isAdmin && (settingsTab === 'users' || settingsTab === 'plugins')
      ? 'user'
      : settingsTab,
  )

  const activeTabId = $derived(
    effectiveTab === 'user'
      ? `${uid}-tab-user`
      : effectiveTab === 'appearance'
        ? `${uid}-tab-appearance`
        : effectiveTab === 'offline'
          ? `${uid}-tab-offline`
          : effectiveTab === 'plugins'
            ? `${uid}-tab-plugins`
            : `${uid}-tab-users`,
  )

  const activeTabLabel = $derived(
    effectiveTab === 'user'
      ? 'User'
      : effectiveTab === 'appearance'
        ? 'Appearance'
        : effectiveTab === 'offline'
          ? 'Offline'
          : effectiveTab === 'plugins'
            ? 'Plugins'
            : 'Members',
  )

  const tabItems = $derived.by<readonly TabItem<SettingsTab>[]>(() => {
    const items: TabItem<SettingsTab>[] = [
      { value: 'user', label: 'User', id: `${uid}-tab-user` },
      { value: 'appearance', label: 'Appearance', id: `${uid}-tab-appearance` },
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

<ViewLayout
  width="wide"
  title="Settings"
  subtitle="Manage your account, appearance, offline pages, and workspace access."
  back={{ title: 'Back to workspace', action: onClose, escape: true }}
  bodyClass="settings-content"
  bodyRole="tabpanel"
  bodyAriaLabelledBy={activeTabId}
>
  {#snippet tabs()}
    <TabList
      value={effectiveTab}
      items={tabItems}
      ariaLabel="Settings sections"
      onchange={onSelectTab}
    />
  {/snippet}

  <h2 class="visually-hidden">{activeTabLabel} settings</h2>

  {#if effectiveTab === 'user' && session}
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
  {:else if effectiveTab === 'appearance'}
    <AppearanceTab
      {isAdmin}
      online={networkOnline}
      {appearanceRoute}
      {onSelectAppearanceRoute}
    />
  {:else if effectiveTab === 'offline'}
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
  {:else if effectiveTab === 'plugins' && isAdmin}
    <PluginsTab
      online={networkOnline}
      {pluginsRoute}
      {onSelectPluginsRoute}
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
</ViewLayout>
