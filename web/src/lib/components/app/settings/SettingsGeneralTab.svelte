<script lang="ts">
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import SegmentedControl, {
    type SegmentedOption,
  } from "@/lib/components/forms/SegmentedControl.svelte";
  import { promptInstall, pwaState } from "@/lib/app/core/pwa.svelte";
  import {
    disablePushNotifications,
    enablePushNotifications,
    pushState,
    sendTestPushNotification,
  } from "@/lib/app/core/pushNotifications.svelte";
  import { setThemePreference, themeState } from "@/lib/app/core/theme.svelte";
  import { avatarColor } from "@/lib/utils/avatar";
  import type { ThemePreference } from "@/lib/storage/jsonCache";
  import type { SettingsTab } from "@/lib/navigation/router";
  import type { UserSummary, WhoAmI } from "@/lib/models/types";
  import {
    groupLabel,
    isAdminGroup,
    MEMBER_GROUP,
    memberDisplayName,
    sortGroups,
  } from "@/lib/models/workspace/users";

  interface Props {
    session: WhoAmI;
    isAdmin: boolean;
    networkOnline: boolean;
    displayUsername: () => string;
    signingOut?: boolean;
    signOutError?: string;
    onOpenUserProfile: (id: UserSummary["id"]) => void;
    onSelectTab: (tab: SettingsTab) => void;
    onSignOut: () => void;
  }

  let {
    session,
    isAdmin,
    networkOnline,
    displayUsername,
    signingOut = false,
    signOutError = "",
    onOpenUserProfile,
    onSelectTab,
    onSignOut,
  }: Props = $props();

  const uid = $props.id();
  const signOutNoteId = `${uid}-sign-out-note`;

  function handleSignOut(): void {
    if (!networkOnline || signingOut) return;
    onSignOut();
  }
  const sessionUsername = $derived(session.username?.trim() ?? "");
  const sessionName = $derived(
    memberDisplayName({ ...session, username: sessionUsername }) ||
      displayUsername(),
  );
  const sessionGroups = $derived.by(() => {
    const groups = sortGroups(session.groups ?? []);
    return groups.length > 0 ? groups : [MEMBER_GROUP];
  });
  const themeOptions = $derived<readonly SegmentedOption<ThemePreference>[]>([
    { value: "system", label: `System (${themeState.systemTheme})` },
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" },
  ]);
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
      {#if sessionUsername !== "" && sessionName !== sessionUsername}
        <span class="muted small">@{sessionUsername}</span>
      {/if}
      {#each sessionGroups as group (group)}
        <Chip
          tone={isAdminGroup(group) ? "accent" : "neutral"}
          size="sm"
          uppercase
          class={isAdminGroup(group) ? "group-badge admin" : "group-badge"}
        >
          {groupLabel(group)}
        </Chip>
      {/each}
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
    <button
      type="button"
      class="secondary small button-with-icon settings-profile-action"
      aria-disabled={!networkOnline || signingOut ? "true" : undefined}
      aria-describedby={networkOnline ? undefined : signOutNoteId}
      onclick={handleSignOut}
    >
      <Icon name="log-out" size={13} />
      {signingOut ? "Signing out…" : "Sign out"}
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

<section class="card settings-card">
  <div class="settings-card-head">
    <div>
      <h3>Appearance</h3>
      <p class="muted small">
        {#if themeState.schemeLocked}
          The active theme pins this view to {themeState.schemeLocked} mode; your
          preference ({themeState.preference}) stays saved.
        {:else}
          Choose how planrs looks on this device.
        {/if}
      </p>
    </div>
    <div class="appearance-actions">
      <SegmentedControl
        value={themeState.preference}
        options={themeOptions}
        ariaLabel="Color theme"
        onchange={setThemePreference}
      />
      <button
        type="button"
        class="secondary small"
        onclick={() => onSelectTab("appearance")}
      >
        Themes
      </button>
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
        onclick={() => onSelectTab("users")}
      >
        Manage members
      </button>
    {/if}
  </div>
  <div class="settings-rows">
    <div class="settings-row">
      <span>Groups</span>
      <div class="settings-group-chips">
        {#each sessionGroups as group (group)}
          <Chip
            tone={isAdminGroup(group) ? "accent" : "neutral"}
            size="sm"
            uppercase
            class={isAdminGroup(group) ? "group-badge admin" : "group-badge"}
          >
            {groupLabel(group)}
          </Chip>
        {/each}
      </div>
    </div>
    <div class="settings-row">
      <span>Connection</span>
      <span class="settings-status" class:online={networkOnline}>
        {networkOnline ? "Online" : "Offline — edits sync later"}
      </span>
    </div>
  </div>
  {#if isAdmin}
    <p class="muted small">
      Remove users and manage groups from the Members tab. Removing a user keeps
      document history.
    </p>
  {/if}
</section>

{#if pushState.supported || pushState.iosRequiresInstall}
  <section class="card settings-card">
    <div class="settings-card-head">
      <div>
        <h3>Mobile notifications</h3>
        <p class="muted small">
          {#if pushState.iosRequiresInstall}
            Add planrs to your Home Screen to enable mobile notifications on iOS.
          {:else if pushState.serverEnabled === false}
            Push notifications are disabled on this server.
          {:else if pushState.permission === "denied"}
            Notifications are blocked in your browser settings for this site.
          {:else if pushState.subscribed}
            This device receives notifications for mentions, replies, automations, and due recurring tasks.
          {:else}
            Get notified on this device even when planrs is in the background.
          {/if}
        </p>
      </div>
      {#if pushState.supported && pushState.serverEnabled !== false && pushState.permission !== "denied"}
        {#if pushState.subscribed}
          <div class="appearance-actions">
            <button
              type="button"
              class="secondary small"
              onclick={() => void sendTestPushNotification()}
              disabled={pushState.busy || pushState.testBusy}
            >
              {pushState.testBusy ? "Sending…" : "Send test"}
            </button>
            <button
              type="button"
              class="secondary small"
              onclick={() => void disablePushNotifications()}
              disabled={pushState.busy || pushState.testBusy}
            >
              {pushState.busy ? "Updating…" : "Disable"}
            </button>
          </div>
        {:else}
          <button
            type="button"
            class="secondary small"
            onclick={() => void enablePushNotifications()}
            disabled={pushState.busy}
          >
            {pushState.busy ? "Enabling…" : "Enable"}
          </button>
        {/if}
      {/if}
    </div>
    {#if pushState.notice}
      <p class="appearance-notice small" role="status">{pushState.notice}</p>
    {/if}
    {#if pushState.error}
      <p class="error small" role="alert">{pushState.error}</p>
    {/if}
  </section>
{/if}

{#if pwaState.canInstall || (!pwaState.installed && pwaState.manualInstallPlatform)}
  <section class="card settings-card">
    <div class="settings-card-head">
      <div>
        <h3>Install app</h3>
        <p class="muted small">
          {#if pwaState.canInstall}
            Install planrs on this device for offline launch in its own window.
          {:else if pwaState.manualInstallPlatform === "firefox-android"}
            Open Firefox's menu and choose Add app to Home screen to launch
            planrs in its own window.
          {:else}
            Open Share and choose Add to Home Screen to launch planrs in its own
            window.
          {/if}
        </p>
      </div>
      {#if pwaState.canInstall}
        <button
          type="button"
          class="secondary small"
          onclick={() => void promptInstall()}
          disabled={pwaState.installing}
        >
          {pwaState.installing ? "Installing…" : "Install"}
        </button>
      {/if}
    </div>
  </section>
{/if}
