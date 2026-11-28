<script lang="ts">
  interface Props {
    loginUsername: string
    loginPassword: string
    loginError: string
    loggingIn: boolean
    offlineLoginAvailable: boolean
    localAuth: { username: string } | null
    onsubmit: () => void
  }

  let {
    loginUsername = $bindable(),
    loginPassword = $bindable(),
    loginError,
    loggingIn,
    offlineLoginAvailable,
    localAuth,
    onsubmit,
  }: Props = $props()
</script>

<section class="login-card">
  <div class="splash-mark">p</div>
  <h1>Sign in to planrs</h1>
  <p class="muted">
    Use your account, or ask an administrator for an invitation link.
  </p>
  {#if offlineLoginAvailable && localAuth}
    <p class="offline-login-note">
      Offline sign-in for <strong>{localAuth.username}</strong> uses the password
      last verified on this device. The API revalidates the session when the
      connection returns.
    </p>
  {/if}
  <form
    onsubmit={(event) => {
      event.preventDefault()
      onsubmit()
    }}
  >
    <label>
      Username
      <input bind:value={loginUsername} autocomplete="username" required />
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
      {loggingIn ? 'Signing in…' : 'Continue'}
    </button>
  </form>
  {#if loginError}
    <p class="error">{loginError}</p>
  {/if}
</section>
