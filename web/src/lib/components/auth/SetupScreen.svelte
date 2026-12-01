<script lang="ts">
  import { focusFirstInvalidField } from './authForm'

  interface Props {
    setupUsername: string
    setupPassword: string
    setupPasswordConfirm: string
    setupUsernameError: string
    setupPasswordError: string
    setupPasswordConfirmError: string
    setupBusy: boolean
    /** The single sign-on provider's name, or `null` without single sign-on. */
    ssoName: string | null
    /** Whether the server accepts password setup (FR-OIDC-063). */
    passwordSignIn: boolean
    /** Why the last single sign-on failed (FR-OIDC-042). */
    ssoError: string
    onsubmit: () => void
    onsso: () => void
  }

  let {
    setupUsername = $bindable(),
    setupPassword = $bindable(),
    setupPasswordConfirm = $bindable(),
    setupUsernameError = $bindable(),
    setupPasswordError = $bindable(),
    setupPasswordConfirmError = $bindable(),
    setupBusy,
    ssoName,
    passwordSignIn,
    ssoError,
    onsubmit,
    onsso,
  }: Props = $props()
</script>

{#if !passwordSignIn && ssoName}
  <!-- FR-OIDC-062, FR-OIDC-063: the first single sign-on becomes the administrator. -->
  <section class="login-card">
    <div class="splash-mark">p</div>
    <h1>Set up your workspace</h1>
    <p class="muted">
      This workspace is brand new. The first person to sign in with {ssoName}
      becomes the administrator and can let everyone else in.
    </p>
    {#if ssoError}
      <p class="error" role="alert">{ssoError}</p>
    {/if}
    <button type="button" onclick={onsso}>Set up with {ssoName}</button>
  </section>
{:else}
<section class="login-card">
  <div class="splash-mark">p</div>
  <h1>Create your admin account</h1>
  <p class="muted">
    This workspace is brand new. The first account becomes its administrator and
    can invite everyone else.
  </p>
  <form
    novalidate
    onsubmit={(event) => {
      event.preventDefault()
      onsubmit()
      void focusFirstInvalidField(event.currentTarget)
    }}
  >
    <label>
      Username
      <input
        aria-label="Username"
        bind:value={setupUsername}
        autocomplete="username"
        placeholder="admin"
        class:invalid={setupUsernameError !== ''}
        aria-invalid={setupUsernameError !== ''}
        aria-describedby={setupUsernameError ? 'setup-username-error' : undefined}
        oninput={() => (setupUsernameError = '')}
      />
      <span class="field-error" id="setup-username-error">
        {setupUsernameError}
      </span>
    </label>
    <label>
      Password
      <input
        aria-label="Password"
        bind:value={setupPassword}
        type="password"
        autocomplete="new-password"
        class:invalid={setupPasswordError !== ''}
        aria-invalid={setupPasswordError !== ''}
        aria-describedby={setupPasswordError ? 'setup-password-error' : undefined}
        oninput={(event) => {
          const value = event.currentTarget.value
          setupPasswordError = ''
          if (setupPasswordConfirm !== '') {
            setupPasswordConfirmError =
              value !== setupPasswordConfirm ? 'Passwords do not match.' : ''
          }
        }}
      />
      <progress
        class="password-progress"
        class:ready={setupPassword.length >= 8}
        aria-label="Password length"
        max={8}
        value={Math.min(setupPassword.length, 8)}
      ></progress>
      <span class="field-error" id="setup-password-error">
        {setupPasswordError}
      </span>
    </label>
    <label>
      Confirm password
      <input
        aria-label="Confirm password"
        bind:value={setupPasswordConfirm}
        type="password"
        autocomplete="new-password"
        class:invalid={setupPasswordConfirmError !== ''}
        aria-invalid={setupPasswordConfirmError !== ''}
        aria-describedby={setupPasswordConfirmError
          ? 'setup-password-confirm-error'
          : undefined}
        oninput={(event) => {
          const value = event.currentTarget.value
          setupPasswordConfirmError =
            value !== '' && value !== setupPassword
              ? 'Passwords do not match.'
              : ''
        }}
      />
      <span class="field-error" id="setup-password-confirm-error">
        {setupPasswordConfirmError}
      </span>
    </label>
    <button type="submit" class="button-spinner" disabled={setupBusy}>
      {#if setupBusy}<span class="spinner" aria-hidden="true"></span>{/if}
      {setupBusy ? 'Creating account…' : 'Create admin account'}
    </button>
  </form>
</section>
{/if}
