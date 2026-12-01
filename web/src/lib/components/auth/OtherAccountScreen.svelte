<script lang="ts">
  /*
   * FR-SESSION-021: another account signed in on a device that holds the
   * device owner's unsent changes. The person either signs out, keeping the
   * owner's data, or deletes it and continues.
   */
  interface Props {
    ownerUsername: string
    /** `null` when the device could not count them. */
    unsentCount: number | null
    /** Why the last sign-out failed (FR-SESSION-005), or empty. */
    signOutError: string
    onSignOut: () => Promise<unknown>
    onDiscard: () => Promise<unknown>
  }

  let {
    ownerUsername,
    unsentCount,
    signOutError,
    onSignOut,
    onDiscard,
  }: Props = $props()

  let busy = $state(false)
  let actionError = $state('')

  const holding = $derived(
    unsentCount === null
      ? 'may have unsent changes'
      : unsentCount === 1
        ? 'has 1 unsent change'
        : `has ${unsentCount} unsent changes`,
  )

  async function run(action: () => Promise<unknown>, failure: string) {
    if (busy) return
    busy = true
    actionError = ''
    try {
      await action()
    } catch {
      actionError = failure
    } finally {
      busy = false
    }
  }
</script>

<section class="login-card" aria-labelledby="other-account-title">
  <div class="splash-mark">p</div>
  <h1 id="other-account-title">Unsent changes from {ownerUsername}</h1>
  <p class="muted">
    This device {holding} from {ownerUsername}. Discard them to continue, or
    sign out so {ownerUsername} can sign in and sync them.
  </p>
  {#if signOutError || actionError}
    <p class="error" role="alert">{signOutError || actionError}</p>
  {/if}
  <div class="other-account-actions">
    <!-- The safe action comes first and takes focus. -->
    <!-- svelte-ignore a11y_autofocus -->
    <button
      type="button"
      autofocus
      disabled={busy}
      onclick={() => void run(onSignOut, 'Signing out failed. Try again.')}
    >
      Sign out
    </button>
    <button
      type="button"
      class="secondary danger-text"
      disabled={busy}
      onclick={() =>
        void run(onDiscard, "Deleting this device's data failed. Try again.")}
    >
      Discard and continue
    </button>
  </div>
</section>

<style>
  .other-account-actions {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
</style>
