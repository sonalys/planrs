<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import PluginsTab from '@/lib/components/app/plugins/PluginsTab.svelte'
  import InvitationRow from '@/lib/components/auth/InvitationRow.svelte'
  import RoleManager from '@/lib/components/auth/RoleManager.svelte'
  import { authState } from '@/lib/app/core/auth.svelte'
  import Select from '@/lib/components/forms/Select.svelte'
  import {
    createRole,
    deleteRole,
    membersState,
    roleMemberCounts,
    setRoleLevel,
  } from '@/lib/app/workspace/members.svelte'
  import { setThemePreference, themeState } from '@/lib/app/core/theme.svelte'
  import { avatarColor } from '@/lib/utils/avatar'
  import { formatBytes, formatTime } from '@/lib/utils/format'
  import {
    OFFLINE_DOCUMENT_LIMIT_OPTIONS,
    type OfflineDocumentUsage,
    type OfflinePagePolicy,
    type ThemePreference,
  } from '@/lib/storage/jsonCache'
  import type { SettingsTab } from '@/lib/navigation/router'
  import type {
    CreatedInvitation,
    InvitationSummary,
    RoleSummary,
    UserSummary,
    WhoAmI,
  } from '@/lib/models/types'
  import {
    hasFullName,
    invitationStatus,
    memberDisplayName,
    roleLabel,
    type UserEditState,
  } from '@/lib/models/workspace/users'

  interface OfflineStorageRow extends OfflineDocumentUsage {
    accessedAt: number
    inRotation: boolean
    isIndex: boolean
    policy: OfflinePagePolicy
    title: string
  }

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
  const signOutNoteId = `${uid}-sign-out-note`

  /** FR-SESSION-002: an unavailable Sign out stays focusable but does nothing. */
  function handleSignOut(): void {
    if (!networkOnline || signingOut) return
    onSignOut()
  }

  const settingsUsers = $derived(
    managedUsers.toSorted((left, right) => {
      const leftSelf = left.id === session?.user_id
      const rightSelf = right.id === session?.user_id
      if (leftSelf !== rightSelf) return leftSelf ? -1 : 1
      return left.username.localeCompare(right.username)
    }),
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
    new Set(roleOptions.filter((role) => role.is_admin).map((role) => role.name)),
  )
  // FR-OIDC-061: with password sign-in disabled, people join through single
  // sign-on and invitations cannot be accepted.
  const invitationsOpen = $derived(authState.authMethods.password)

  const activeInvitations = $derived(
    invitations.filter(
      (invitation) => invitationStatus(invitation) === 'Active',
    ),
  )
  const pastInvitations = $derived(
    invitations.filter(
      (invitation) => invitationStatus(invitation) !== 'Active',
    ),
  )

  // FR-MEMBER-011: what holds each role, so the role list can say why a role
  // in use cannot be deleted.
  const memberCounts = $derived(roleMemberCounts(managedUsers))
  const invitedRoles = $derived(
    new Set(activeInvitations.map((invitation) => invitation.role)),
  )

  // FR-PROFILE-060: the user tab names the signed-in member by their full
  // name when the account has one.
  const sessionUsername = $derived(session?.username?.trim() ?? '')
  const sessionName = $derived(
    session
      ? memberDisplayName({ ...session, username: sessionUsername }) ||
          displayUsername()
      : '',
  )

  // FR-ASSISTIVE-016: three-state appearance control in Settings > User.
  const themeOptions = $derived<
    readonly { value: ThemePreference; label: string }[]
  >([
    { value: 'system', label: `System (${themeState.systemTheme})` },
    { value: 'light', label: 'Light' },
    { value: 'dark', label: 'Dark' },
  ])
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
        role="tab"
        aria-selected={settingsTab === 'user'}
        class:active={settingsTab === 'user'}
        onclick={() => onSelectTab('user')}
      >
        User
      </button>
      <button
        type="button"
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
          role="tab"
          aria-selected={settingsTab === 'plugins'}
          class:active={settingsTab === 'plugins'}
          onclick={() => onSelectTab('plugins')}
        >
          Plugins
        </button>
      {/if}
    </div>
    <div class="settings-content settings-page-content">
      {#if settingsTab === 'user' && session}
        <section class="settings-profile">
          <span
            class="settings-avatar"
            style={`--avatar-color: ${avatarColor(session.user_id)}`}
            aria-hidden="true"
          >
            <MemberAvatar name={sessionName} avatarUrl={session.avatar_url} />
          </span>
          <div class="settings-profile-info">
            <h3>{sessionName}</h3>
            <div class="settings-profile-meta">
              {#if sessionUsername !== '' && sessionName !== sessionUsername}
                <span class="muted small">@{sessionUsername}</span>
              {/if}
              <span
                class="role-badge"
                class:admin={adminRoles.has(session.role ?? '')}
              >
                {session.role ?? 'member'}
              </span>
            </div>
            <p class="muted small settings-profile-note">
              Your username and password live on your profile.
            </p>
          </div>
          <div class="settings-profile-actions">
            <button
              type="button"
              class="secondary small button-with-icon settings-profile-action"
              onclick={() => session && onOpenUserProfile(session.user_id)}
            >
              <Icon name="user" size={13} />
              Edit profile
            </button>
            <!-- FR-SESSION-001, FR-SESSION-002: offline, Sign out stays
                 reachable and says why it does nothing. -->
            <button
              type="button"
              class="secondary small button-with-icon settings-profile-action"
              aria-disabled={!networkOnline || signingOut ? 'true' : undefined}
              aria-describedby={networkOnline ? undefined : signOutNoteId}
              onclick={handleSignOut}
            >
              <Icon name="log-out" size={13} />
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
            {#if !networkOnline}
              <p id={signOutNoteId} class="muted small settings-profile-hint">
                Signing out needs a connection.
              </p>
            {/if}
            {#if signOutError}
              <p class="error small settings-profile-hint" role="alert">
                {signOutError}
              </p>
            {/if}
          </div>
        </section>

        <!-- FR-ASSISTIVE-016: three-state Appearance control in Settings > User. -->
        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Appearance</h3>
              <p class="muted small">Choose how planrs looks on this device.</p>
            </div>
            <div
              class="theme-selector"
              role="group"
              aria-label="Color theme"
            >
              {#each themeOptions as option (option.value)}
                <button
                  type="button"
                  aria-pressed={themeState.preference === option.value}
                  onclick={() => setThemePreference(option.value)}
                >
                  {option.label}
                </button>
              {/each}
            </div>
          </div>
        </section>

        <section class="card settings-card">
          <div class="settings-card-head">
            <h3>Workspace</h3>
            {#if isAdmin}
              <button
                class="secondary small"
                onclick={() => onSelectTab('users')}
              >
                Manage members
              </button>
            {/if}
          </div>
          <div class="settings-rows">
            <div class="settings-row">
              <span>Role</span>
              <span
                class="role-badge"
                class:admin={adminRoles.has(session.role ?? '')}
              >
                {session.role ?? 'member'}
              </span>
            </div>
            <div class="settings-row">
              <span>Connection</span>
              <span class="settings-status" class:online={networkOnline}>
                {networkOnline ? 'Online' : 'Offline — edits sync later'}
              </span>
            </div>
          </div>
          {#if isAdmin}
            <p class="muted small">
              Remove users and change roles from the Members tab. Removing a
              user keeps document history.
            </p>
          {/if}
        </section>
      {:else if settingsTab === 'offline'}
        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Offline storage</h3>
              <p class="muted small">
                Recently opened pages stay on this device, up to your limit.
              </p>
            </div>
            <button
              class="secondary small"
              onclick={() => void onLoadOfflineStorage()}
              disabled={offlineStorageLoading}
            >
              {offlineStorageLoading ? 'Checking…' : 'Refresh'}
            </button>
          </div>
          <div class="settings-rows">
            <div class="settings-row">
              <span>Pages cached</span>
              <strong>{offlineStoragePageCount}</strong>
            </div>
            <div class="settings-row">
              <span>Offline data</span>
              <strong>{formatBytes(offlineStorageBytes)}</strong>
            </div>
            {#if Object.keys(offlinePolicies).length > 0}
              <div class="settings-row">
                <span>Page rules</span>
                <strong>{Object.keys(offlinePolicies).length}</strong>
              </div>
            {/if}
            {#if offlineStorageQuota && offlineStorageQuota.quota > 0}
              <div class="settings-row">
                <span>Site storage</span>
                <strong>
                  {formatBytes(offlineStorageQuota.usage)} of {formatBytes(
                    offlineStorageQuota.quota,
                  )}
                </strong>
              </div>
            {/if}
          </div>
          <div class="settings-limit">
            <label for={`${uid}-offline-limit`}>Keep the last</label>
            <Select
              id={`${uid}-offline-limit`}
              ariaLabel="Rotating offline pages limit"
              value={String(offlineLimit)}
              options={[
                ...OFFLINE_DOCUMENT_LIMIT_OPTIONS.map((option) => ({
                  value: String(option),
                  label: `${option} pages`,
                })),
                ...(!(OFFLINE_DOCUMENT_LIMIT_OPTIONS as readonly number[]).includes(
                  offlineLimit,
                )
                  ? [{ value: String(offlineLimit), label: `${offlineLimit} pages` }]
                  : []),
              ]}
              onchange={onSetOfflineLimit}
            />
            <span>rotating pages offline</span>
          </div>
          <p class="muted small">
            “Always keep” pages are not counted toward the limit. Pages with
            unsynced edits stay until they reach the server, and the workspace
            index is kept so offline startup still works.
          </p>
        </section>

        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Offline pages</h3>
              <p class="muted small">
                Most recently opened first. Set a rule per page.
              </p>
            </div>
            <button
              class="secondary small"
              onclick={() => void onPruneUnusedOfflinePages()}
              disabled={offlineStorageBusy !== null}
            >
              {offlineStorageBusy === 'prune' ? 'Pruning…' : 'Prune unused'}
            </button>
          </div>
          {#if offlineStorageError}
            <p class="error small" role="alert">{offlineStorageError}</p>
          {/if}
          {#if offlineStorageNotice}
            <p class="muted small" role="status" aria-live="polite">
              {offlineStorageNotice}
            </p>
          {/if}
          {#if offlineStorageLoading}
            <p class="muted small">Checking local storage…</p>
          {:else if offlineStorageRows.length === 0}
            <p class="settings-empty">No pages cached offline yet.</p>
          {:else}
            <ul class="offline-pages">
              {#each offlineStorageRows as entry (entry.id)}
                <li class="offline-page-row">
                  <div class="offline-page-info">
                    <span class="offline-page-title">{entry.title}</span>
                    <span class="offline-page-meta">
                      <span>
                        {formatBytes(entry.stateBytes + entry.pendingBytes)}
                      </span>
                      {#if entry.pendingCount > 0}
                        <span class="settings-status">
                          {entry.pendingCount} unsynced
                        </span>
                      {:else if entry.isIndex}
                        <span>Kept for offline startup</span>
                      {:else if entry.policy === 'excluded'}
                        <span>Never cached</span>
                      {:else if entry.policy === 'pinned'}
                        <span>Always kept</span>
                      {:else if entry.inRotation}
                        <span>
                          Last opened {formatTime(
                            new Date(entry.accessedAt).toISOString(),
                          )}
                        </span>
                      {:else}
                        <span>Not in rotation</span>
                      {/if}
                    </span>
                  </div>
                  {#if !entry.isIndex}
                    <div class="offline-page-actions">
                      <Select
                        ariaLabel={`Offline policy for ${entry.title}`}
                        value={entry.policy}
                        disabled={offlineStorageBusy !== null}
                        options={[
                          { value: 'auto', label: 'Rotate' },
                          { value: 'pinned', label: 'Always keep' },
                          { value: 'excluded', label: 'Never cache' },
                        ]}
                        onchange={(value) => onSetOfflinePolicy(entry.id, value)}
                      />
                      {#if entry.stateBytes > 0 || entry.pendingBytes > 0}
                        <button
                          class="secondary small"
                          disabled={offlineStorageBusy !== null}
                          aria-label={`Remove offline copy of ${entry.title}`}
                          onclick={() => void onRemoveOfflinePage(entry.id)}
                        >
                          {offlineStorageBusy === entry.id
                            ? 'Removing…'
                            : 'Remove copy'}
                        </button>
                      {/if}
                    </div>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </section>

        <section class="card settings-card">
          <div class="settings-card-head">
            <div>
              <h3>Clear offline copies</h3>
              <p class="muted small">
                Resets page rules. Pages with unsynced edits are kept so no
                work is lost.
              </p>
            </div>
            <button
              class="secondary small danger-text"
              onclick={onConfirmClearOfflinePages}
              disabled={offlineStorageBusy !== null}
            >
              {offlineStorageBusy === 'clear'
                ? 'Clearing…'
                : 'Clear offline pages'}
            </button>
          </div>
        </section>
      {:else if settingsTab === 'plugins' && isAdmin}
        <PluginsTab online={networkOnline} />
      {:else if isAdmin}
        {#if !invitationsOpen}
          <section class="card settings-card">
            <div class="settings-card-head">
              <div>
                <h3>Invite member</h3>
                <p class="muted small">
                  Password sign-in is turned off, so invitation links are too.
                  People join by signing in with {authState.authMethods.oidc
                    ?.name ?? 'single sign-on'}.
                </p>
              </div>
            </div>
          </section>
        {:else}
          <section class="card settings-card">
            <div class="settings-card-head">
              <div>
                <h3>Invite member</h3>
                <p class="muted small">
                  Create a single-use link. Choose the role before sharing it.
                </p>
              </div>
            </div>
            <form
              class="settings-password-form"
              onsubmit={(event) => {
                event.preventDefault()
                void onCreateInvitation()
              }}
            >
              <div class="settings-form-grid">
                <label>
                  Role
                  <Select
                    ariaLabel="Invitation role"
                    value={inviteRoleDraft}
                    options={roleOptions.map((role) => ({
                      value: role.name,
                      label:
                        role.is_admin && role.name !== 'admin'
                          ? `${role.name} (admin)`
                          : role.name,
                    }))}
                    onchange={(value) => (inviteRoleDraft = value)}
                  />
                </label>
                <label>
                  Username
                  <input
                    bind:value={inviteUsernameDraft}
                    autocomplete="off"
                    placeholder="Suggest a username (optional)"
                  />
                </label>
              </div>
              <label class="settings-checkbox">
                <input type="checkbox" bind:checked={pinInviteUsername} />
                <span>Pin username (cannot be changed when they register)</span>
              </label>
              <div class="settings-form-actions">
                <button type="submit" disabled={creatingInvitation}>
                  {creatingInvitation ? 'Creating…' : 'Create invitation link'}
                </button>
              </div>
            </form>
            {#if createdInvitation}
              <div class="invitation-created">
                <p class="muted small">
                  Share this link ({createdInvitation.invitation.role}, expires
                  {formatTime(createdInvitation.invitation.expires_at)}). It can
                  be used once.
                </p>
                <div class="invite-link-row">
                  <input
                    readonly
                    value={createdInvitationLink}
                    aria-label="Invitation link"
                    onfocus={(event) => event.currentTarget.select()}
                  />
                  <button
                    type="button"
                    class="secondary small"
                    onclick={() => void onCopyCreatedInvitation()}
                  >
                    Copy link
                  </button>
                </div>
              </div>
            {/if}
            {#if invitationsError}
              <p class="error small" role="alert">{invitationsError}</p>
            {/if}
            {#if invitationNotice}
              <p class="muted small" role="status">{invitationNotice}</p>
            {/if}
          </section>
        {/if}

        <section class="card settings-card settings-members">
          <div class="settings-card-head">
            <h3>
              Invitations
              <span class="count-pill">{invitations.length}</span>
            </h3>
            {#if invitationsLoading}
              <span class="muted small">Loading…</span>
            {/if}
          </div>
          {#if !invitationsLoading && invitations.length === 0}
            <p class="settings-empty">No invitations yet.</p>
          {:else if activeInvitations.length === 0}
            <p class="settings-empty">No active invitations.</p>
          {:else}
            <details class="invitation-group">
              <summary>
                <span>Active invitations</span>
                <span class="count-pill">{activeInvitations.length}</span>
              </summary>
              <ul class="invitation-list">
                {#each activeInvitations as invitation (invitation.id)}
                  <InvitationRow
                    {invitation}
                    status={invitationStatus(invitation)}
                    archiving={archivingInvitationId === invitation.id}
                    onCancel={onCancelInvitation}
                    onArchive={onArchiveInvitation}
                  />
                {/each}
              </ul>
            </details>
          {/if}
          {#if pastInvitations.length > 0}
            <details class="invitation-group">
              <summary>
                <span>Past invitations</span>
                <span class="count-pill">{pastInvitations.length}</span>
              </summary>
              <ul class="invitation-list">
                {#each pastInvitations as invitation (invitation.id)}
                  <InvitationRow
                    {invitation}
                    status={invitationStatus(invitation)}
                    archiving={archivingInvitationId === invitation.id}
                    onCancel={onCancelInvitation}
                    onArchive={onArchiveInvitation}
                  />
                {/each}
              </ul>
            </details>
          {/if}
        </section>

        <section class="card settings-card settings-members">
          <div class="settings-card-head">
            <h3>
              Members
              <span class="count-pill">{managedUsers.length}</span>
            </h3>
            {#if usersLoading}
              <span class="muted small">Loading…</span>
            {/if}
          </div>
          {#if usersError}
            <p class="error small">{usersError}</p>
          {/if}
          {#if !usersLoading && managedUsers.length === 0}
            <p class="settings-empty">No members yet.</p>
          {:else}
            <ul class="user-list">
              {#each settingsUsers as user (user.id)}
                {@const isSelf = user.id === session?.user_id}
                <li
                  class="user-row"
                  class:editing={editingUser?.id === user.id}
                >
                  <div class="user-main">
                    <span
                      class="user-avatar"
                      style={`--avatar-color: ${avatarColor(user.id)}`}
                      aria-hidden="true"
                    >
                      <MemberAvatar
                        name={memberDisplayName(user)}
                        avatarUrl={user.avatar_url}
                      />
                    </span>
                    <div class="user-identity">
                      <div class="user-name-line">
                        <button
                          type="button"
                          class="inline-user-link user-name-link"
                          onclick={() => onOpenUserProfile(user.id)}
                        >
                          {memberDisplayName(user)}
                        </button>
                        {#if isSelf}
                          <span class="you-pill">You</span>
                        {/if}
                        <span
                          class="role-badge"
                          class:admin={adminRoles.has(user.role)}
                        >
                          {roleLabel(user.role)}
                        </span>
                      </div>
                      {#if hasFullName(user)}
                        <span class="muted small">@{user.username}</span>
                      {/if}
                    </div>
                    {#if editingUser?.id !== user.id}
                      <div class="user-actions">
                        <button
                          class="secondary small button-with-icon"
                          onclick={() => onStartUserEdit(user)}
                        >
                          <Icon name="pencil" />
                          Edit
                        </button>
                        <button
                          class="secondary small danger-text"
                          onclick={() => onRemoveUser(user)}
                          disabled={isSelf || managedUsers.length <= 1}
                        >
                          Remove
                        </button>
                      </div>
                    {/if}
                  </div>
                  {#if editingUser && editingUser.id === user.id}
                    <div class="user-edit">
                      <div class="settings-form-grid">
                        <label>
                          Username
                          <input bind:value={editingUser.username} />
                        </label>
                        <label>
                          New password
                          <input
                            bind:value={editingUser.password}
                            type="password"
                            autocomplete="new-password"
                            placeholder="Leave blank to keep"
                          />
                        </label>
                        <label>
                          Role
                          <Select
                            ariaLabel={`Role for ${user.username}`}
                            value={editingUser.role}
                            disabled={isSelf}
                            options={roleOptions.map((role) => ({
                              value: role.name,
                              label: role.name,
                            }))}
                            onchange={(value) => {
                              if (editingUser) editingUser.role = value
                            }}
                          />
                        </label>
                      </div>
                      <div class="user-actions">
                        <button
                          class="small"
                          onclick={() => void onSaveUserEdit()}
                          disabled={savingUser}
                        >
                          {savingUser ? 'Saving…' : 'Save changes'}
                        </button>
                        <button
                          class="secondary small"
                          onclick={onCancelUserEdit}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </section>

        <RoleManager
          roles={roleOptions}
          {memberCounts}
          {invitedRoles}
          online={networkOnline}
          busy={membersState.roleBusy}
          error={membersState.rolesError}
          notice={membersState.roleNotice}
          onCreate={createRole}
          onSetLevel={(role, isAdmin) => void setRoleLevel(role, isAdmin)}
          onDelete={deleteRole}
        />
      {/if}
    </div>
  </section>

<style>
  .theme-selector {
    display: inline-flex;
    flex: none;
    flex-wrap: wrap;
    gap: 2px;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--bg);
  }

  .theme-selector button {
    min-block-size: 26px;
    min-inline-size: 24px;
    padding: 4px 10px;
    border: 0;
    border-radius: calc(var(--radius-md) - 2px);
    background: transparent;
    color: var(--muted);
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1.2;
  }

  .theme-selector button[aria-pressed='true'] {
    background: var(--accent-soft);
    color: var(--accent);
  }

  .theme-selector button:hover:not(:disabled):not([aria-pressed='true']) {
    background: var(--hover);
    color: var(--text);
    filter: none;
  }

  .theme-selector button[aria-pressed='true']:hover:not(:disabled) {
    filter: none;
  }

  .theme-selector button:focus-visible {
    position: relative;
    z-index: 1;
  }

  @media (pointer: coarse) {
    .theme-selector button {
      min-block-size: 36px;
      padding: 6px 12px;
    }
  }

  @media (forced-colors: active) {
    .theme-selector button[aria-pressed='true'] {
      background: SelectedItem;
      color: SelectedItemText;
    }
  }
</style>
