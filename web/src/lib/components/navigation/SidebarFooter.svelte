<script lang="ts">
  import Icon from '@/lib/components/common/Icon.svelte'
  import MemberAvatar from '@/lib/components/common/MemberAvatar.svelte'
  import { avatarColor } from '@/lib/utils/avatar'
  import type { UserId } from '@/lib/models/ids'
  import type { WhoAmI } from '@/lib/models/types'
  import type { SettingsTab } from '@/lib/navigation/router'
  import type { ResolvedTheme } from '@/lib/storage/jsonCache'

  interface Props {
    session: WhoAmI | null
    displayUsername: () => string
    connectionDetail: string
    connectionLabel: string
    connectionMenuOpen: boolean
    connectionOnline: boolean
    pendingSyncLabel: string
    /**
     * The popover's live status: the unsent-change label once it has
     * settled (FR-SIDEBAR-074).
     */
    pendingSyncStatus: string
    /**
     * Whether the sync indicator is a ring because unsent changes are
     * waiting (FR-SIDEBAR-067), rather than the dot.
     */
    syncRing?: boolean
    /** How far the sync ring is filled, from 0 to 1 (FR-SIDEBAR-068). */
    syncProgress?: number
    transportDetail: string
    /** Currently rendered color scheme for the guest theme toggle (FR-SIDEBAR-085). */
    resolvedTheme?: ResolvedTheme
    /** Toggle between the current scheme and its opposite (FR-SIDEBAR-085). */
    onToggleTheme?: () => void
    /** Whether the device can reach the server to sign out (FR-SESSION-002). */
    signOutAvailable: boolean
    signingOut?: boolean
    /** Why the last sign-out failed (FR-SESSION-005), or empty. */
    signOutError?: string
    handleConnectionToggle: (event: Event) => void
    openUserProfile: (userId: UserId | null | undefined) => void
    openSettings: (tab: SettingsTab) => void
    onSignOut: () => void
    leavePublicMode: () => void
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
    resolvedTheme = 'light',
    onToggleTheme,
    signOutAvailable,
    signingOut = false,
    signOutError = '',
    handleConnectionToggle,
    openUserProfile,
    openSettings,
    onSignOut,
    leavePublicMode,
  }: Props = $props()

  const uid = $props.id()
  const signOutNoteId = `${uid}-sign-out-note`
  let connectionMenuEl = $state<HTMLDetailsElement | null>(null)
  let pointerInsideConnection = false

  function closeConnectionMenu(): void {
    if (connectionMenuEl?.open) {
      connectionMenuEl.open = false
    }
  }

  // FR-SIDEBAR-088: dismiss the connection status popover on outside click, Escape, or blur.
  $effect(() => {
    if (!connectionMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && connectionMenuEl?.contains(target)) {
        pointerInsideConnection = true
        return
      }
      pointerInsideConnection = false
      closeConnectionMenu()
    }
    const onPointerUp = () => {
      pointerInsideConnection = false
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const focusInside = Boolean(
        document.activeElement && connectionMenuEl?.contains(document.activeElement),
      )
      closeConnectionMenu()
      if (focusInside) {
        connectionMenuEl
          ?.querySelector<HTMLElement>('.connection-trigger')
          ?.focus({ preventScroll: true })
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onPointerUp, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      pointerInsideConnection = false
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onPointerUp, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  })

  function handleConnectionFocusOut(event: FocusEvent): void {
    if (!connectionMenuEl?.open) return
    const next = event.relatedTarget as Node | null
    if (next && connectionMenuEl.contains(next)) return
    if (next === null && pointerInsideConnection) return
    closeConnectionMenu()
  }

  /** FR-SESSION-002: an unavailable Sign out stays focusable but does nothing. */
  function handleSignOut(): void {
    if (!signOutAvailable || signingOut) return
    onSignOut()
  }
</script>

<div class="sidebar-footer">
  <div class="sidebar-user-row">
    <button
      type="button"
      class="sidebar-user"
      title={session ? 'Your profile and account' : undefined}
      disabled={!session}
      onclick={() => openUserProfile(session?.user_id)}
    >
      <!-- FR-PROFILE-060, FR-PROFILE-061: the shown name, and the
           picture or its initial on the member's colour. -->
      <span
        class="avatar"
        aria-hidden="true"
        style:background={session ? avatarColor(session.user_id) : null}
        style:color={session ? '#fff' : null}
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
    <details
      bind:this={connectionMenuEl}
      class="connection-menu"
      open={connectionMenuOpen}
      ontoggle={handleConnectionToggle}
      onfocusout={handleConnectionFocusOut}
    >
      <summary
        class="connection-trigger"
        title={transportDetail || connectionDetail || connectionLabel}
        aria-label={`${connectionLabel}. ${pendingSyncLabel}`}
      >
        <!-- FR-SIDEBAR-066–FR-SIDEBAR-069: a dot, or a ring filling as
             unsent changes reach the server; the summary's name carries
             the count (FR-SIDEBAR-073). -->
        <span
          class="connection-dot"
          class:online={connectionOnline}
          class:syncing={syncRing}
          style:--sync-progress={syncProgress}
          aria-hidden="true"
        ></span>
      </summary>
      <div class="connection-popover" role="status" aria-live="polite" tabindex="-1">
        <strong>{connectionLabel}</strong>
        <p>{pendingSyncStatus}</p>
        {#if transportDetail || connectionDetail}
          <p class="muted small">{transportDetail || connectionDetail}</p>
        {/if}
      </div>
    </details>
  </div>
  {#if session}
    <button
      type="button"
      class="sidebar-action with-icon"
      onclick={() => openSettings('user')}
    >
      <Icon name="settings" size={14} />
      <span>Settings</span>
    </button>
    <!-- FR-SESSION-001, FR-SESSION-002: offline, Sign out stays reachable
         and says why it does nothing. -->
    <button
      type="button"
      class="sidebar-action with-icon"
      aria-disabled={!signOutAvailable || signingOut ? 'true' : undefined}
      aria-describedby={signOutAvailable ? undefined : signOutNoteId}
      onclick={handleSignOut}
    >
      <Icon name="log-out" size={14} />
      <span>{signingOut ? 'Signing out…' : 'Sign out'}</span>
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
    <!-- FR-SIDEBAR-085: two-state appearance toggle for guests without Settings. -->
    <button
      type="button"
      class="sidebar-action with-icon"
      onclick={() => onToggleTheme?.()}
    >
      <Icon name={resolvedTheme === 'dark' ? 'sun' : 'moon'} size={14} />
      <span>{resolvedTheme === 'dark' ? 'Light theme' : 'Dark theme'}</span>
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
