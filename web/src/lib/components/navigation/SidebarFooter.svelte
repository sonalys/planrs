<script lang="ts">
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import { avatarColor } from "@/lib/utils/avatar";
  import type { UserId } from "@/lib/models/ids";
  import type { WhoAmI } from "@/lib/models/types";
  import type { SettingsTab } from "@/lib/navigation/router";
  import type { ResolvedTheme } from "@/lib/storage/jsonCache";

  interface Props {
    session: WhoAmI | null;
    displayUsername: () => string;
    resolvedTheme?: ResolvedTheme;
    onToggleTheme?: () => void;
    signOutAvailable: boolean;
    signingOut?: boolean;
    signOutError?: string;
    openUserProfile: (userId: UserId | null | undefined) => void;
    openSettings: (tab: SettingsTab) => void;
    onSignOut: () => void;
    leavePublicMode: () => void;
  }

  let {
    session,
    displayUsername,
    resolvedTheme = "light",
    onToggleTheme,
    signOutAvailable,
    signingOut = false,
    signOutError = "",
    openUserProfile,
    openSettings,
    onSignOut,
    leavePublicMode,
  }: Props = $props();

  const uid = $props.id();
  const signOutNoteId = `${uid}-sign-out-note`;

  function handleSignOut(): void {
    if (!signOutAvailable || signingOut) return;
    onSignOut();
  }
</script>

<div class="sidebar-footer">
  <div class="sidebar-user-row">
    <button
      type="button"
      class="sidebar-user"
      title={session ? "Your profile and account" : undefined}
      disabled={!session}
      onclick={() => openUserProfile(session?.user_id)}
    >
      <span
        class="avatar"
        aria-hidden="true"
        style:background={session ? avatarColor(session.user_id) : null}
        style:color={session ? "#fff" : null}
      >
        <MemberAvatar
          name={displayUsername()}
          avatarUrl={session?.avatar_url}
        />
      </span>
      <span class="sidebar-user-name">
        {displayUsername()}
      </span>
    </button>
  </div>
  {#if session}
    <button
      type="button"
      class="sidebar-action with-icon"
      onclick={() => openSettings("user")}
    >
      <Icon name="settings" size={14} />
      <span>Settings</span>
    </button>
    <button
      type="button"
      class="sidebar-action with-icon"
      aria-disabled={!signOutAvailable || signingOut ? "true" : undefined}
      aria-describedby={signOutAvailable ? undefined : signOutNoteId}
      onclick={handleSignOut}
    >
      <Icon name="log-out" size={14} />
      <span>{signingOut ? "Signing out…" : "Sign out"}</span>
    </button>
    {#if !signOutAvailable}
      <p id={signOutNoteId} class="muted small sidebar-sign-out-note">
        Signing out needs a connection.
      </p>
    {/if}
    {#if signOutError}
      <p class="error small" role="alert">{signOutError}</p>
    {/if}
  {:else}
    <button
      type="button"
      class="sidebar-action with-icon"
      onclick={() => onToggleTheme?.()}
    >
      <Icon name={resolvedTheme === "dark" ? "sun" : "moon"} size={14} />
      <span>{resolvedTheme === "dark" ? "Light theme" : "Dark theme"}</span>
    </button>
    <button
      type="button"
      class="sidebar-action with-icon"
      onclick={leavePublicMode}
    >
      <Icon name="log-in" size={14} />
      <span>Sign in</span>
    </button>
  {/if}
</div>
