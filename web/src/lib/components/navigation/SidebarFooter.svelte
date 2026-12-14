<script lang="ts">
  import FloatingMenu from "@/lib/components/common/FloatingMenu.svelte";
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
    connectionDetail: string;
    connectionLabel: string;
    connectionMenuOpen: boolean;
    connectionOnline: boolean;
    pendingSyncLabel: string;

    pendingSyncStatus: string;

    syncRing?: boolean;

    syncProgress?: number;
    transportDetail: string;

    resolvedTheme?: ResolvedTheme;

    onToggleTheme?: () => void;

    signOutAvailable: boolean;
    signingOut?: boolean;

    signOutError?: string;
    handleConnectionToggle: (next: boolean | Event) => void;
    openUserProfile: (userId: UserId | null | undefined) => void;
    openSettings: (tab: SettingsTab) => void;
    onSignOut: () => void;
    leavePublicMode: () => void;
  }

  let {
    session,
    displayUsername,
    connectionDetail,
    connectionLabel,
    connectionMenuOpen,
    connectionOnline,
    pendingSyncLabel,
    pendingSyncStatus,
    syncRing = false,
    syncProgress = 0,
    transportDetail,
    resolvedTheme = "light",
    onToggleTheme,
    signOutAvailable,
    signingOut = false,
    signOutError = "",
    handleConnectionToggle,
    openUserProfile,
    openSettings,
    onSignOut,
    leavePublicMode,
  }: Props = $props();

  const uid = $props.id();
  const signOutNoteId = `${uid}-sign-out-note`;
  const connectionPopoverId = `${uid}-connection-popover`;
  let connectionTrigger = $state<HTMLButtonElement | null>(null);
  let connectionPopoverEl = $state<HTMLDivElement | null>(null);

  function toggleConnectionMenu(): void {
    handleConnectionToggle(!connectionMenuOpen);
  }

  function closeConnectionMenu(): void {
    if (connectionMenuOpen) {
      handleConnectionToggle(false);
    }
  }

  function handleTriggerFocusOut(event: FocusEvent): void {
    if (!connectionMenuOpen) return;
    const next = event.relatedTarget as Node | null;
    if (next && connectionPopoverEl?.contains(next)) return;
    if (next === null) return;
    closeConnectionMenu();
  }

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
    <div class="connection-menu">
      <button
        bind:this={connectionTrigger}
        type="button"
        class="connection-trigger"
        title={transportDetail || connectionDetail || connectionLabel}
        aria-label={`${connectionLabel}. ${pendingSyncLabel}`}
        aria-haspopup="dialog"
        aria-expanded={connectionMenuOpen}
        aria-controls={connectionMenuOpen ? connectionPopoverId : undefined}
        onclick={toggleConnectionMenu}
        onfocusout={handleTriggerFocusOut}
      >
        <span
          class="connection-dot"
          class:online={connectionOnline}
          class:syncing={syncRing}
          style:--sync-progress={syncProgress}
          aria-hidden="true"
        ></span>
      </button>
      {#if connectionMenuOpen}
        <FloatingMenu
          bind:element={connectionPopoverEl}
          id={connectionPopoverId}
          class="connection-popover"
          anchor={connectionTrigger}
          placement="top-end"
          gap={8}
          mode="dialog"
          initialFocus="none"
          restoreFocus="escape"
          ariaLabel="Connection status"
          onclose={closeConnectionMenu}
        >
          <div role="status" aria-live="polite">
            <strong>{connectionLabel}</strong>
            <p>{pendingSyncStatus}</p>
            {#if transportDetail || connectionDetail}
              <p class="muted small">{transportDetail || connectionDetail}</p>
            {/if}
          </div>
        </FloatingMenu>
      {/if}
    </div>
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
