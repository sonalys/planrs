<script lang="ts">
  import { focusFirstInvalidField } from './authForm'

  interface Props {
    invitationUsername: string
    invitationPassword: string
    invitationPasswordConfirm: string
    invitationUsernameError: string
    invitationPasswordError: string
    invitationPasswordConfirmError: string
    invitationUsernamePinned: boolean
    invitationLoading: boolean
    invitationError: string
    invitationBusy: boolean
    onjoin: () => void
    onleave: () => void
  }

  let {
    invitationUsername = $bindable(),
    invitationPassword = $bindable(),
    invitationPasswordConfirm = $bindable(),
    invitationUsernameError = $bindable(),
    invitationPasswordError = $bindable(),
    invitationPasswordConfirmError = $bindable(),
    invitationUsernamePinned,
    invitationLoading,
    invitationError,
    invitationBusy,
    onjoin,
    onleave,
  }: Props = $props()
</script>

<section class="login-card">
  <div class="splash-mark">p</div>
  <h1>Join planrs</h1>
  {#if invitationLoading}
    <p class="muted">Checking your invitation…</p>
  {:else if invitationError}
    <p class="error">{invitationError}</p>
    <button class="secondary" onclick={onleave}>Back to sign in</button>
  {:else}
    <p class="muted">Create your account to accept the invitation.</p>
    <form
      novalidate
      onsubmit={(event) => {
        event.preventDefault()
        onjoin()
        void focusFirstInvalidField(event.currentTarget)
      }}
    >
      <label>
        Username
        <input
          aria-label="Username"
          bind:value={invitationUsername}
          autocomplete="username"
          placeholder="your-name"
          disabled={invitationUsernamePinned}
          title={invitationUsernamePinned
            ? 'Username is fixed by this invitation'
            : undefined}
          class:invalid={invitationUsernameError !== ''}
          aria-invalid={invitationUsernameError !== ''}
          aria-describedby={invitationUsernameError
            ? 'invitation-username-error'
            : undefined}
          oninput={() => (invitationUsernameError = '')}
        />
        <span class="field-error" id="invitation-username-error">
          {invitationUsernameError}
        </span>
      </label>
      <label>
        Password
        <input
          aria-label="Password"
          bind:value={invitationPassword}
          type="password"
          autocomplete="new-password"
          class:invalid={invitationPasswordError !== ''}
          aria-invalid={invitationPasswordError !== ''}
          aria-describedby={invitationPasswordError
            ? 'invitation-password-error'
            : undefined}
          oninput={(event) => {
            const value = event.currentTarget.value
            invitationPasswordError = ''
            if (invitationPasswordConfirm !== '') {
              invitationPasswordConfirmError =
                value !== invitationPasswordConfirm
                  ? 'Passwords do not match.'
                  : ''
            }
          }}
        />
        <progress
          class="password-progress"
          class:ready={invitationPassword.length >= 8}
          aria-label="Password length"
          max={8}
          value={Math.min(invitationPassword.length, 8)}
        ></progress>
        <span class="field-error" id="invitation-password-error">
          {invitationPasswordError}
        </span>
      </label>
      <label>
        Confirm password
        <input
          aria-label="Confirm password"
          bind:value={invitationPasswordConfirm}
          type="password"
          autocomplete="new-password"
          class:invalid={invitationPasswordConfirmError !== ''}
          aria-invalid={invitationPasswordConfirmError !== ''}
          aria-describedby={invitationPasswordConfirmError
            ? 'invitation-password-confirm-error'
            : undefined}
          oninput={(event) => {
            const value = event.currentTarget.value
            invitationPasswordConfirmError =
              value !== '' && value !== invitationPassword
                ? 'Passwords do not match.'
                : ''
          }}
        />
        <span class="field-error" id="invitation-password-confirm-error">
          {invitationPasswordConfirmError}
        </span>
      </label>
      <button type="submit" class="button-spinner" disabled={invitationBusy}>
        {#if invitationBusy}
          <span class="spinner" aria-hidden="true"></span>
        {/if}
        {invitationBusy ? 'Registering…' : 'Register'}
      </button>
    </form>
  {/if}
</section>
