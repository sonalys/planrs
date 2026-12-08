<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import { setThemePreference, themeState } from '@/lib/app/core/theme.svelte'
  import { avatarColor } from '@/lib/utils/avatar'
  import type { ThemePreference } from '@/lib/storage/jsonCache'
  import type { SettingsTab } from '@/lib/navigation/router'
  import type { UserSummary, WhoAmI } from '@/lib/models/types'
  import { memberDisplayName } from '@/lib/models/workspace/users'

  interface Props {
    session: WhoAmI
    isAdmin: boolean
    networkOnline: boolean
    displayUsername: () => string
    adminRoles: ReadonlySet<string>
    signingOut?: boolean
    signOutError?: string
    onOpenUserProfile: (id: UserSummary['id']) => void
    onSelectTab: (tab: SettingsTab) => void
    onSignOut: () => void
  }

  let {
    session,
    isAdmin,
    networkOnline,
    displayUsername,
    adminRoles,
    signingOut = false,
    signOutError = '',
    onOpenUserProfile,
    onSelectTab,
    onSignOut,
  }: Props = $props()

  const uid = $props.id()
  const signOutNoteId = `${uid}-sign-out-note`

  /** FR-SESSION-002: an unavailable Sign out stays focusable but does nothing. */
  function handleSignOut(): void {
    if (!networkOnline || signingOut) return
    onSignOut()
  }

  // FR-PROFILE-060: the user tab names the signed-in member by their full
  // name when the account has one.
  const sessionUsername = $derived(session.username?.trim() ?? '')
  const sessionName = $derived(
    memberDisplayName({ ...session, username: sessionUsername }) ||
      displayUsername(),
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
      onclick={() => onOpenUserProfile(session.user_id)}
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
    <div class="theme-selector" role="group" aria-label="Color theme">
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
        type="button"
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
      Remove users and change roles from the Members tab. Removing a user keeps
      document history.
    </p>
  {/if}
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
