<script lang="ts">
  import { tick } from 'svelte'
  import Chip from '@/lib/components/common/Chip.svelte'
  import Icon from '@/lib/components/common/Icon.svelte'
  import {
    groupLabel,
    isAdminGroup,
    MEMBER_GROUP,
    sortGroups,
    validUsername,
    type AccountControls,
  } from '@/lib/models/workspace/users'
  import { focusFirstInvalidField } from './authForm'

  interface Props extends AccountControls {
    username: string
  }

  type Panel = 'username' | 'password'

  let { username, groups, online, onSaveUsername, onSavePassword }: Props =
    $props()

  const uid = $props.id()
  const MIN_PASSWORD_LENGTH = 8
  const accountGroups = $derived.by(() => {
    const ordered = sortGroups(groups)
    return ordered.length > 0 ? ordered : [MEMBER_GROUP]
  })

  let openPanel = $state<Panel | null>(null)
  let saving = $state(false)
  // The confirmation stays in its row until the next change starts, so the
  // live region it sits in is updated rather than inserted.
  let confirmed = $state<Panel | null>(null)
  let formError = $state('')

  let usernameDraft = $state('')
  let usernameError = $state('')
  let password = $state('')
  let passwordConfirm = $state('')
  let passwordError = $state('')
  let passwordConfirmError = $state('')
  let passwordVisible = $state(false)

  let usernameTrigger = $state<HTMLButtonElement>()
  let passwordTrigger = $state<HTMLButtonElement>()
  let usernameInput = $state<HTMLInputElement>()
  let passwordInput = $state<HTMLInputElement>()

  function resetDrafts(): void {
    formError = ''
    usernameDraft = username
    usernameError = ''
    password = ''
    passwordConfirm = ''
    passwordError = ''
    passwordConfirmError = ''
    passwordVisible = false
  }

  async function open(panel: Panel): Promise<void> {
    if (saving) return
    resetDrafts()
    confirmed = null
    openPanel = panel
    await tick()
    if (panel === 'username') {
      usernameInput?.focus()
      usernameInput?.select()
    } else {
      passwordInput?.focus()
    }
  }

  async function close(): Promise<void> {
    if (saving) return
    const panel = openPanel
    // Only take focus back when closing would otherwise drop it: the user may
    // have moved on to something else while a save was pending.
    const active = document.activeElement
    const focusWouldBeLost =
      active === null ||
      active === document.body ||
      active.closest('.account-form') !== null
    openPanel = null
    resetDrafts()
    await tick()
    if (!focusWouldBeLost) return
    if (panel === 'username') usernameTrigger?.focus()
    else if (panel === 'password') passwordTrigger?.focus()
  }

  function toggle(panel: Panel): void {
    void (openPanel === panel ? close() : open(panel))
  }

  /** Escape anywhere inside a change form cancels it (FR-PROFILE-013). */
  function escapeCancels(form: HTMLFormElement): { destroy: () => void } {
    const onKeydown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      void close()
    }
    form.addEventListener('keydown', onKeydown)
    return { destroy: () => form.removeEventListener('keydown', onKeydown) }
  }

  async function save(
    panel: Panel,
    request: () => Promise<string | null>,
  ): Promise<void> {
    saving = true
    formError = ''
    let reason: string | null
    try {
      reason = await request()
    } catch {
      reason = 'Something went wrong. Try again.'
    }
    saving = false
    if (reason !== null) {
      formError = reason
      return
    }
    await close()
    confirmed = panel
  }

  async function submitUsername(form: HTMLFormElement): Promise<void> {
    if (saving) return
    const next = usernameDraft.trim()
    usernameError =
      next === ''
        ? 'Enter a username.'
        : validUsername(next)
          ? ''
          : 'Use only letters, numbers, hyphens, and underscores.'
    if (usernameError !== '') {
      await focusFirstInvalidField(form)
      return
    }
    if (next === username) {
      await close()
      return
    }
    await save('username', () => onSaveUsername(next))
  }

  async function submitPassword(form: HTMLFormElement): Promise<void> {
    if (saving) return
    passwordError =
      password.length < MIN_PASSWORD_LENGTH
        ? `Use at least ${MIN_PASSWORD_LENGTH} characters.`
        : ''
    passwordConfirmError =
      password !== passwordConfirm ? 'Passwords do not match.' : ''
    if (passwordError !== '' || passwordConfirmError !== '') {
      await focusFirstInvalidField(form)
      return
    }
    await save('password', () => onSavePassword(password))
  }
</script>

<section class="account" aria-labelledby={`${uid}-title`}>
  <header class="account-head">
    <h2 id={`${uid}-title`}>Account</h2>
    <span class="account-head-note">Only you can see this</span>
  </header>

  <div class="account-card">
    <div class="account-row" class:open={openPanel === 'username'}>
      <div class="account-row-main">
        <span class="account-row-icon" aria-hidden="true">
          <Icon name="user" size={16} />
        </span>
        <div class="account-row-text">
          <span class="account-row-label">Username</span>
          <span class="account-row-value">{username}</span>
        </div>
        <span class="account-row-status" role="status">
          {#if confirmed === 'username'}
            <Icon name="check" size={13} />
            Username updated.
          {/if}
        </span>
        <button
          bind:this={usernameTrigger}
          type="button"
          class="secondary small"
          aria-label="Change username"
          aria-expanded={openPanel === 'username'}
          aria-controls={openPanel === 'username'
            ? `${uid}-username-form`
            : undefined}
          aria-describedby={online ? undefined : `${uid}-offline`}
          disabled={!online}
          onclick={() => toggle('username')}
        >
          Change
        </button>
      </div>
      {#if openPanel === 'username'}
        <form
          id={`${uid}-username-form`}
          class="account-form"
          aria-label="Change username"
          novalidate
          use:escapeCancels
          onsubmit={(event) => {
            event.preventDefault()
            void submitUsername(event.currentTarget)
          }}
        >
          <div class="account-field">
            <label for={`${uid}-username`}>New username</label>
            <p class="account-hint" id={`${uid}-username-hint`}>
              Letters, numbers, hyphens, and underscores. You sign in with it,
              and others see it on your cursor, mentions, and activity.
            </p>
            <input
              bind:this={usernameInput}
              bind:value={usernameDraft}
              id={`${uid}-username`}
              name="username"
              autocomplete="username"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              enterkeyhint="done"
              readonly={saving}
              class:invalid={usernameError !== ''}
              aria-invalid={usernameError !== ''}
              aria-describedby={usernameError
                ? `${uid}-username-hint ${uid}-username-error`
                : `${uid}-username-hint`}
              oninput={() => (usernameError = '')}
            />
            <p class="field-error" id={`${uid}-username-error`}>
              {usernameError}
            </p>
          </div>
          {#if formError}
            <p class="account-form-error" role="alert">{formError}</p>
          {/if}
          <div class="account-actions">
            <button type="submit" class="small" disabled={saving}>
              {saving ? 'Saving…' : 'Save username'}
            </button>
            <button
              type="button"
              class="secondary small"
              disabled={saving}
              onclick={() => void close()}
            >
              Cancel
            </button>
          </div>
        </form>
      {/if}
    </div>

    <div class="account-row" class:open={openPanel === 'password'}>
      <div class="account-row-main">
        <span class="account-row-icon" aria-hidden="true">
          <Icon name="lock" size={16} />
        </span>
        <div class="account-row-text">
          <span class="account-row-label">Password</span>
          <span class="account-row-value">
            Signs you in online, and offline on this device.
          </span>
        </div>
        <span class="account-row-status" role="status">
          {#if confirmed === 'password'}
            <Icon name="check" size={13} />
            Password updated.
          {/if}
        </span>
        <button
          bind:this={passwordTrigger}
          type="button"
          class="secondary small"
          aria-label="Change password"
          aria-expanded={openPanel === 'password'}
          aria-controls={openPanel === 'password'
            ? `${uid}-password-form`
            : undefined}
          aria-describedby={online ? undefined : `${uid}-offline`}
          disabled={!online}
          onclick={() => toggle('password')}
        >
          Change
        </button>
      </div>
      {#if openPanel === 'password'}
        <form
          id={`${uid}-password-form`}
          class="account-form"
          aria-label="Change password"
          novalidate
          use:escapeCancels
          onsubmit={(event) => {
            event.preventDefault()
            void submitPassword(event.currentTarget)
          }}
        >
          <!-- Lets a password manager file the new password under this account. -->
          <input
            class="account-autofill-anchor"
            type="text"
            name="username"
            autocomplete="username"
            value={username}
            tabindex="-1"
            aria-hidden="true"
            readonly
          />
          <div class="account-field">
            <label for={`${uid}-password`}>New password</label>
            <p class="account-hint" id={`${uid}-password-hint`}>
              At least {MIN_PASSWORD_LENGTH} characters.
            </p>
            <div class="account-password">
              <input
                bind:this={passwordInput}
                bind:value={password}
                id={`${uid}-password`}
                name="new-password"
                type={passwordVisible ? 'text' : 'password'}
                autocomplete="new-password"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                enterkeyhint="next"
                readonly={saving}
                class:invalid={passwordError !== ''}
                aria-invalid={passwordError !== ''}
                aria-describedby={passwordError
                  ? `${uid}-password-hint ${uid}-password-error`
                  : `${uid}-password-hint`}
                oninput={(event) => {
                  passwordError = ''
                  if (event.currentTarget.value === passwordConfirm) {
                    passwordConfirmError = ''
                  }
                }}
              />
              <button
                type="button"
                class="account-reveal"
                aria-label="Show password"
                aria-pressed={passwordVisible}
                disabled={saving}
                onclick={() => (passwordVisible = !passwordVisible)}
              >
                <Icon name={passwordVisible ? 'eye-off' : 'eye'} size={16} />
              </button>
            </div>
            <progress
              class="password-progress"
              class:ready={password.length >= MIN_PASSWORD_LENGTH}
              aria-label="Password length"
              max={MIN_PASSWORD_LENGTH}
              value={Math.min(password.length, MIN_PASSWORD_LENGTH)}
            ></progress>
            <p class="field-error" id={`${uid}-password-error`}>
              {passwordError}
            </p>
          </div>
          <div class="account-field">
            <label for={`${uid}-password-confirm`}>Confirm new password</label>
            <input
              bind:value={passwordConfirm}
              id={`${uid}-password-confirm`}
              name="confirm-password"
              type={passwordVisible ? 'text' : 'password'}
              autocomplete="new-password"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              enterkeyhint="done"
              readonly={saving}
              class:invalid={passwordConfirmError !== ''}
              aria-invalid={passwordConfirmError !== ''}
              aria-describedby={passwordConfirmError
                ? `${uid}-password-confirm-error`
                : undefined}
              oninput={() => (passwordConfirmError = '')}
            />
            <p class="field-error" id={`${uid}-password-confirm-error`}>
              {passwordConfirmError}
            </p>
          </div>
          {#if formError}
            <p class="account-form-error" role="alert">{formError}</p>
          {/if}
          <div class="account-actions">
            <button type="submit" class="small" disabled={saving}>
              {saving ? 'Updating…' : 'Update password'}
            </button>
            <button
              type="button"
              class="secondary small"
              disabled={saving}
              onclick={() => void close()}
            >
              Cancel
            </button>
          </div>
        </form>
      {/if}
    </div>

    <div class="account-row">
      <div class="account-row-main">
        <span class="account-row-icon" aria-hidden="true">
          <Icon name="shield" size={16} />
        </span>
        <div class="account-row-text">
          <span class="account-row-label">Groups</span>
          <span class="account-row-value">
            Set by a workspace administrator.
          </span>
        </div>
        <div class="account-group-chips">
          {#each accountGroups as group (group)}
            <Chip
              tone={isAdminGroup(group) ? 'accent' : 'neutral'}
              size="sm"
              uppercase
              class={isAdminGroup(group) ? 'group-badge admin' : 'group-badge'}
            >
              {groupLabel(group)}
            </Chip>
          {/each}
        </div>
      </div>
    </div>

    {#if !online}
      <p class="account-offline" id={`${uid}-offline`}>
        <Icon name="cloud-off" size={14} />
        You’re offline. Changing your username or password needs a connection.
      </p>
    {/if}
  </div>
</section>

<style>
  .account {
    margin-bottom: 34px;
  }

  .account-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 8px;
  }

  .account-head h2 {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .account-head-note {
    color: var(--muted);
    font-size: 11px;
  }

  .account-card {
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: var(--radius-xl, 12px);
    background: var(--surface);
  }

  .account-row + .account-row {
    border-top: 1px solid var(--border);
  }

  .account-row-main {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 13px 16px;
  }

  .account-row-icon {
    display: grid;
    flex: none;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: 9px;
    background: var(--hover);
    color: var(--muted);
    transition:
      background-color 140ms ease,
      color 140ms ease;
  }

  .account-row.open .account-row-icon {
    background: var(--accent-soft);
    color: var(--accent);
  }

  .account-row-text {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }

  .account-row-label {
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
  }

  .account-row-value {
    overflow: hidden;
    color: var(--muted);
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .account-row-status {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 4px;
    color: var(--good);
    font-size: 12px;
    font-weight: 500;
  }

  /* An empty status stays in the accessibility tree so its text is announced
     when it arrives; this only cancels the flex gap it would add. */
  .account-row-status:empty {
    margin-inline-start: -12px;
  }

  .account-row-main > button {
    flex: none;
  }

  .account-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-width: 460px;
    /* Lines the fields up with the row text, past the icon column. */
    padding: 2px 16px 16px 60px;
    animation: account-form-in 160ms ease-out;
  }

  @keyframes account-form-in {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
  }

  .account-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .account-field label {
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
  }

  .account-hint {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.4;
  }

  .account-field input {
    width: 100%;
    height: 36px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md, 6px);
    background: var(--page);
    font-size: 13px;
  }

  .account-field input.invalid {
    border-color: var(--bad);
  }

  .account-field .field-error {
    margin: 0;
  }

  .account-password {
    position: relative;
    display: flex;
  }

  .account-password input {
    padding-right: 40px;
  }

  .account-reveal {
    position: absolute;
    top: 3px;
    right: 3px;
    bottom: 3px;
    display: grid;
    place-items: center;
    width: 32px;
    padding: 0;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
  }

  .account-reveal:hover,
  .account-reveal[aria-pressed='true'] {
    background: var(--hover);
    color: var(--text);
  }

  .account-autofill-anchor {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    border: 0;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .account-form-error {
    margin: 0;
    padding: 8px 10px;
    border-radius: 7px;
    background: var(--bad-bg);
    color: var(--bad);
    font-size: 12px;
  }

  .account-actions {
    display: flex;
    gap: 8px;
    padding-top: 2px;
  }

  .account-actions button {
    padding: 6px 11px;
    font-size: 12px;
  }

  .account-offline {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 10px 16px;
    border-top: 1px solid var(--border);
    background: var(--warn-bg);
    color: var(--warn);
    font-size: 12px;
  }

  @media (max-width: 640px) {
    .account-form {
      max-width: none;
      padding-left: 16px;
    }

    .account-row-value {
      white-space: normal;
    }

    /* The confirmation takes its own line under the text instead of
       squeezing it against the button. */
    .account-row-main {
      flex-wrap: wrap;
      row-gap: 0;
    }

    .account-row-status {
      order: 1;
      flex-basis: 100%;
      padding-inline-start: 44px;
    }

    .account-row-status:not(:empty) {
      padding-block-start: 6px;
    }

    .account-row-status:empty {
      margin: 0;
    }
  }

  /* iOS zooms the page when a focused field's text is under 16px. */
  @media (pointer: coarse) {
    .account-field input {
      height: 44px;
      font-size: 16px;
    }

    .account-row-main > button,
    .account-actions button {
      min-height: 36px;
      padding-inline: 14px;
    }
  }

  .account-group-chips {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 4px;
  }

  @media (prefers-reduced-motion: reduce) {
    .account-form {
      animation: none;
    }

    .account-row-icon {
      transition: none;
    }
  }
</style>
