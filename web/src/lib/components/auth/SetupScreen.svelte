<script lang="ts">
  interface Props {
    setupUsername: string
    setupPassword: string
    setupPasswordConfirm: string
    setupUsernameError: string
    setupPasswordError: string
    setupPasswordConfirmError: string
    setupBusy: boolean
    onsubmit: () => void
  }

  let {
    setupUsername = $bindable(),
    setupPassword = $bindable(),
    setupPasswordConfirm = $bindable(),
    setupUsernameError = $bindable(),
    setupPasswordError = $bindable(),
    setupPasswordConfirmError = $bindable(),
    setupBusy,
    onsubmit,
  }: Props = $props()
</script>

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
    }}
  >
    <label>
      Username
      <input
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
      <div
        class="password-progress"
        role="progressbar"
        aria-label="Password length"
        aria-valuemin={0}
        aria-valuemax={8}
        aria-valuenow={Math.min(setupPassword.length, 8)}
      >
        <span
          class:ready={setupPassword.length >= 8}
          style={`width: ${Math.min(100, (setupPassword.length / 8) * 100)}%`}
        ></span>
      </div>
      <span class="field-error" id="setup-password-error">
        {setupPasswordError}
      </span>
    </label>
    <label>
      Confirm password
      <input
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
