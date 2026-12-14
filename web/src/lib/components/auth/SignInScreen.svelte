<script lang="ts">
  interface Props {
    loginUsername: string;
    loginPassword: string;
    loginError: string;
    loggingIn: boolean;
    offlineLoginAvailable: boolean;
    localAuth: { username: string } | null;

    ssoName: string | null;

    passwordSignIn: boolean;

    ssoError: string;

    endedNotice?: string;

    oncancel?: (() => void) | null;
    onsubmit: () => void;
    onsso: () => void;
  }

  let {
    loginUsername = $bindable(),
    loginPassword = $bindable(),
    loginError,
    loggingIn,
    offlineLoginAvailable,
    localAuth,
    ssoName,
    passwordSignIn,
    ssoError,
    endedNotice = "",
    oncancel = null,
    onsubmit,
    onsso,
  }: Props = $props();
</script>

<section class="login-card">
  <div class="splash-mark">p</div>
  <h1>Sign in to planrs</h1>
  <p class="muted">
    {#if passwordSignIn || !ssoName}
      Use your account, or ask an administrator for an invitation link.
    {:else}
      Use your {ssoName} account.
    {/if}
  </p>
  {#if endedNotice}
    <p class="notice" role="status">{endedNotice}</p>
  {/if}
  {#if ssoError}
    <p class="error" role="alert">{ssoError}</p>
  {/if}
  {#if ssoName}
        <button type="button" class="sso-button" onclick={onsso}>
      Sign in with {ssoName}
    </button>
  {/if}
  {#if passwordSignIn}
    {#if ssoName}
      <div class="sso-divider"><span>or</span></div>
    {/if}
    {#if offlineLoginAvailable && localAuth}
      <p class="offline-login-note">
        Offline sign-in for <strong>{localAuth.username}</strong> uses the password
        last verified on this device. The API revalidates the session when the connection
        returns.
      </p>
    {/if}
    <form
      onsubmit={(event) => {
        event.preventDefault();
        onsubmit();
      }}
    >
      <label>
        Username
        <input
          bind:value={loginUsername}
          autocomplete="username"
          autocorrect="off"
          autocapitalize="none"
          spellcheck="false"
          required
        />
      </label>
      <label>
        Password
        <input
          bind:value={loginPassword}
          type="password"
          autocomplete="current-password"
          required
        />
      </label>
      <button type="submit" disabled={loggingIn}>
        {loggingIn ? "Signing in…" : "Continue"}
      </button>
    </form>
  {/if}
  {#if loginError}
    <p class="error">{loginError}</p>
  {/if}
  {#if oncancel}
        <button
      type="button"
      class="secondary"
      disabled={loggingIn}
      onclick={oncancel}
    >
      Back
    </button>
  {/if}
</section>

<style>
  .notice {
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--accent-soft);
    font-size: 13px;
  }

  .sso-button {
    padding: 9px 12px;
    font-size: 14px;
  }

  .sso-divider {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--muted);
    font-size: 12px;
  }

  .sso-divider::before,
  .sso-divider::after {
    content: "";
    flex: 1;
    border-top: 1px solid var(--border);
  }
</style>
