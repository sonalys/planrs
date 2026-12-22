<script lang="ts">
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import AccountSettings from "@/lib/components/auth/AccountSettings.svelte";
  import {
    androidAppState,
    checkForAndroidRelease,
    installAndroidApkUpdate,
    isAndroidBrowser,
    switchAndroidServer,
  } from "@/lib/app/core/androidApp.svelte";
  import { promptInstall, pwaState } from "@/lib/app/core/pwa.svelte";
  import { avatarColor } from "@/lib/utils/avatar";
  import type { UserSummary, WhoAmI } from "@/lib/models/types";
  import {
    memberDisplayName,
    type AccountControls,
  } from "@/lib/models/workspace/users";

  interface Props {
    session: WhoAmI;
    account?: AccountControls | null;
    networkOnline: boolean;
    displayUsername: () => string;
    signingOut?: boolean;
    signOutError?: string;
    onOpenUserProfile: (id: UserSummary["id"]) => void;
    onSignOut: () => void;
  }

  let {
    session,
    account = null,
    networkOnline,
    displayUsername,
    signingOut = false,
    signOutError = "",
    onOpenUserProfile,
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

  $effect(() => {
    if (
      networkOnline &&
      (androidAppState.native || isAndroidBrowser()) &&
      !androidAppState.latestRelease
    ) {
      void checkForAndroidRelease(false);
    }
  });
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
    {#if sessionUsername !== "" && sessionName !== sessionUsername}
      <div class="settings-profile-meta">
        <span class="muted small">@{sessionUsername}</span>
      </div>
    {/if}
  </div>
  <div class="settings-profile-actions">
    <button
      type="button"
      class="secondary small button-with-icon settings-profile-action"
      onclick={() => onOpenUserProfile(session.user_id)}
    >
      <Icon name="user" size={13} />
      Open profile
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

{#if account}
  <AccountSettings
    userId={session.user_id}
    username={sessionUsername || session.user_id}
    firstName={session.first_name ?? null}
    lastName={session.last_name ?? null}
    avatarUrl={session.avatar_url ?? null}
    groups={account.groups}
    online={account.online}
    oidcManaged={account.oidcManaged ?? session.oidc_managed === true}
    ssoName={account.ssoName ?? null}
    onSaveUsername={account.onSaveUsername}
    onSavePassword={account.onSavePassword}
    onSaveName={account.onSaveName}
    onSaveAvatarUrl={account.onSaveAvatarUrl}
    onUploadAvatar={account.onUploadAvatar}
    onRemoveAvatar={account.onRemoveAvatar}
  />
{/if}

{#if androidAppState.native}
  <section class="card settings-card">
    <div class="settings-card-head">
      <div>
        <h3>Android app</h3>
        <p class="muted small">
          {#if androidAppState.versionName}
            Installed version v{androidAppState.versionName}
          {:else}
            Connected to {androidAppState.serverOrigin || "this server"}
          {/if}
          {#if androidAppState.updateStatus === "downloading"}
            · Downloading v{androidAppState.latestRelease?.version_name} ({androidAppState.updatePercent}%)
          {:else if androidAppState.updateStatus === "verifying"}
            · Verifying APK…
          {:else if androidAppState.updateStatus === "permission_required"}
            · Allow app installs from planrs in Android settings, then return
          {:else if androidAppState.updateAvailable && androidAppState.latestRelease}
            · Update v{androidAppState.latestRelease.version_name} available
          {/if}
        </p>
        {#if androidAppState.updateError}
          <p class="error small" role="alert">{androidAppState.updateError}</p>
        {/if}
      </div>
      <div class="settings-profile-actions">
        {#if androidAppState.updateAvailable && androidAppState.latestRelease}
          <button
            type="button"
            class="secondary small button-with-icon"
            onclick={() => void installAndroidApkUpdate()}
            disabled={androidAppState.updateStatus === "downloading" ||
              androidAppState.updateStatus === "verifying"}
          >
            <Icon name="download" size={13} />
            {androidAppState.updateStatus === "downloading"
              ? `Downloading ${androidAppState.updatePercent}%`
              : `Update to v${androidAppState.latestRelease.version_name}`}
          </button>
        {:else}
          <button
            type="button"
            class="secondary small"
            onclick={() => void checkForAndroidRelease(true)}
            disabled={!networkOnline || androidAppState.updateChecking}
          >
            {androidAppState.updateChecking ? "Checking…" : "Check for updates"}
          </button>
        {/if}
        <button
          type="button"
          class="secondary small"
          onclick={() => void switchAndroidServer()}
        >
          Switch server
        </button>
      </div>
    </div>
  </section>
{:else if androidAppState.latestRelease}
  <section class="card settings-card">
    <div class="settings-card-head">
      <div>
        <h3>Android app</h3>
        <p class="muted small">
          Download planrs v{androidAppState.latestRelease.version_name} for
          Android preconfigured for this server.
        </p>
      </div>
      <a
        class="secondary small button-with-icon"
        href={androidAppState.latestRelease.download_url}
        download={`planrs-${androidAppState.latestRelease.version_name}.apk`}
      >
        <Icon name="download" size={13} />
        Download APK
      </a>
    </div>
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
