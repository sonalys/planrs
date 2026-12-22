<script lang="ts">
  import { tick } from "svelte";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import { avatarColor } from "@/lib/utils/avatar";
  import {
    AVATAR_ACCEPT,
    groupLabel,
    isAdminGroup,
    isUploadedAvatarUrl,
    MAX_PROFILE_NAME_CHARS,
    MEMBER_GROUP,
    memberDisplayName,
    safeAvatarUrl,
    sortGroups,
    validateAvatarFile,
    validateAvatarUrlInput,
    validateProfileName,
    validUsername,
    type AccountControls,
  } from "@/lib/models/workspace/users";
  import { focusFirstInvalidField } from "./authForm";

  interface Props extends AccountControls {
    userId?: string;
    username: string;
    firstName?: string | null;
    lastName?: string | null;
    avatarUrl?: string | null;
  }

  type Panel = "name" | "avatar" | "username" | "password";
  type AvatarBusy = "upload" | "remove" | "url" | null;

  let {
    userId = "",
    username,
    firstName = null,
    lastName = null,
    avatarUrl = null,
    groups,
    online,
    oidcManaged = false,
    ssoName = null,
    onSaveUsername,
    onSavePassword,
    onSaveName,
    onSaveAvatarUrl,
    onUploadAvatar,
    onRemoveAvatar,
  }: Props = $props();

  const uid = $props.id();
  const MIN_PASSWORD_LENGTH = 8;
  const accountGroups = $derived.by(() => {
    const ordered = sortGroups(groups);
    return ordered.length > 0 ? ordered : [MEMBER_GROUP];
  });
  const trimmedFirstName = $derived(firstName?.trim() ?? "");
  const trimmedLastName = $derived(lastName?.trim() ?? "");
  const fullName = $derived(
    [trimmedFirstName, trimmedLastName].filter((part) => part !== "").join(" "),
  );
  const shownName = $derived(
    memberDisplayName({
      username,
      first_name: firstName,
      last_name: lastName,
    }) || username,
  );
  const resolvedAvatarUrl = $derived(safeAvatarUrl(avatarUrl));
  const hasAvatar = $derived(resolvedAvatarUrl !== null);
  const ssoLabel = $derived(ssoName?.trim() || "single sign-on");
  const showNameRow = $derived(oidcManaged || onSaveName !== undefined);
  const showAvatarRow = $derived(
    oidcManaged ||
      onUploadAvatar !== undefined ||
      onSaveAvatarUrl !== undefined,
  );
  const colorKey = $derived(userId || username);

  let openPanel = $state<Panel | null>(null);
  let saving = $state(false);
  let avatarBusy = $state<AvatarBusy>(null);
  let confirmed = $state<{ panel: Panel; message: string } | null>(null);
  let formError = $state("");

  let firstNameDraft = $state("");
  let lastNameDraft = $state("");
  let firstNameError = $state("");
  let lastNameError = $state("");

  let avatarUrlDraft = $state("");
  let avatarUrlError = $state("");

  let usernameDraft = $state("");
  let usernameError = $state("");
  let password = $state("");
  let passwordConfirm = $state("");
  let passwordError = $state("");
  let passwordConfirmError = $state("");
  let passwordVisible = $state(false);

  let nameTrigger = $state<HTMLButtonElement>();
  let avatarTrigger = $state<HTMLButtonElement>();
  let usernameTrigger = $state<HTMLButtonElement>();
  let passwordTrigger = $state<HTMLButtonElement>();
  let firstNameInput = $state<HTMLInputElement>();
  let avatarUploadButton = $state<HTMLButtonElement>();
  let avatarFileInput = $state<HTMLInputElement>();
  let avatarUrlInput = $state<HTMLInputElement>();
  let usernameInput = $state<HTMLInputElement>();
  let passwordInput = $state<HTMLInputElement>();

  const previewAvatarUrl = $derived.by(() => {
    const draft = avatarUrlDraft.trim();
    if (draft !== "") {
      const safe = safeAvatarUrl(draft);
      if (safe) return safe;
    }
    return avatarUrl;
  });

  function resetDrafts(): void {
    formError = "";
    avatarBusy = null;
    firstNameDraft = trimmedFirstName;
    lastNameDraft = trimmedLastName;
    firstNameError = "";
    lastNameError = "";
    avatarUrlDraft =
      resolvedAvatarUrl && !isUploadedAvatarUrl(resolvedAvatarUrl)
        ? resolvedAvatarUrl
        : "";
    avatarUrlError = "";
    usernameDraft = username;
    usernameError = "";
    password = "";
    passwordConfirm = "";
    passwordError = "";
    passwordConfirmError = "";
    passwordVisible = false;
  }

  async function open(panel: Panel): Promise<void> {
    if (saving) return;
    resetDrafts();
    confirmed = null;
    openPanel = panel;
    await tick();
    if (panel === "name") {
      firstNameInput?.focus();
      firstNameInput?.select();
    } else if (panel === "avatar") {
      if (avatarUploadButton) avatarUploadButton.focus();
      else avatarUrlInput?.focus();
    } else if (panel === "username") {
      usernameInput?.focus();
      usernameInput?.select();
    } else {
      passwordInput?.focus();
    }
  }

  async function close(): Promise<void> {
    if (saving) return;
    const panel = openPanel;
    const active = document.activeElement;
    const focusWouldBeLost =
      active === null ||
      active === document.body ||
      active.closest(".account-form") !== null;
    openPanel = null;
    resetDrafts();
    await tick();
    if (!focusWouldBeLost) return;
    if (panel === "name") nameTrigger?.focus();
    else if (panel === "avatar") avatarTrigger?.focus();
    else if (panel === "username") usernameTrigger?.focus();
    else if (panel === "password") passwordTrigger?.focus();
  }

  function toggle(panel: Panel): void {
    void (openPanel === panel ? close() : open(panel));
  }

  function escapeCancels(form: HTMLFormElement): { destroy: () => void } {
    const onKeydown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      void close();
    };
    form.addEventListener("keydown", onKeydown);
    return { destroy: () => form.removeEventListener("keydown", onKeydown) };
  }

  async function save(
    panel: Panel,
    message: string,
    request: () => Promise<string | null>,
  ): Promise<void> {
    saving = true;
    formError = "";
    let reason: string | null;
    try {
      reason = await request();
    } catch {
      reason = "Something went wrong. Try again.";
    }
    saving = false;
    avatarBusy = null;
    if (reason !== null) {
      formError = reason;
      return;
    }
    await close();
    confirmed = { panel, message };
  }

  async function submitName(form: HTMLFormElement): Promise<void> {
    if (saving || !onSaveName) return;
    const nextFirst = firstNameDraft.trim();
    const nextLast = lastNameDraft.trim();
    firstNameError = validateProfileName(nextFirst) ?? "";
    lastNameError = validateProfileName(nextLast) ?? "";
    if (firstNameError !== "" || lastNameError !== "") {
      await focusFirstInvalidField(form);
      return;
    }
    if (nextFirst === trimmedFirstName && nextLast === trimmedLastName) {
      await close();
      return;
    }
    await save("name", "Name updated.", () =>
      onSaveName({
        first_name: nextFirst === "" ? null : nextFirst,
        last_name: nextLast === "" ? null : nextLast,
      }),
    );
  }

  async function handleAvatarFileChange(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file || saving || !onUploadAvatar) return;
    const problem = validateAvatarFile(file);
    if (problem !== null) {
      formError = problem;
      return;
    }
    avatarBusy = "upload";
    await save("avatar", "Avatar updated.", () => onUploadAvatar(file));
  }

  async function handleRemoveAvatar(): Promise<void> {
    if (saving || !hasAvatar) return;
    const remove = onRemoveAvatar
      ? () => onRemoveAvatar()
      : onSaveAvatarUrl
        ? () => onSaveAvatarUrl(null)
        : null;
    if (!remove) return;
    avatarBusy = "remove";
    await save("avatar", "Avatar removed.", remove);
  }

  async function submitAvatarUrl(form: HTMLFormElement): Promise<void> {
    if (saving || !onSaveAvatarUrl) return;
    const next = avatarUrlDraft.trim();
    avatarUrlError = validateAvatarUrlInput(next) ?? "";
    if (avatarUrlError !== "") {
      await focusFirstInvalidField(form);
      return;
    }
    if (next === "") {
      if (resolvedAvatarUrl && !isUploadedAvatarUrl(resolvedAvatarUrl)) {
        avatarBusy = "url";
        await save("avatar", "Avatar removed.", () => onSaveAvatarUrl(null));
      } else {
        await close();
      }
      return;
    }
    const normalized = safeAvatarUrl(next);
    if (normalized === null) {
      avatarUrlError = "Enter an http or https image URL.";
      await focusFirstInvalidField(form);
      return;
    }
    if (normalized === resolvedAvatarUrl) {
      await close();
      return;
    }
    avatarBusy = "url";
    await save("avatar", "Avatar updated.", () => onSaveAvatarUrl(normalized));
  }

  async function submitUsername(form: HTMLFormElement): Promise<void> {
    if (saving) return;
    const next = usernameDraft.trim();
    usernameError =
      next === ""
        ? "Enter a username."
        : validUsername(next)
          ? ""
          : "Use only letters, numbers, hyphens, and underscores.";
    if (usernameError !== "") {
      await focusFirstInvalidField(form);
      return;
    }
    if (next === username) {
      await close();
      return;
    }
    await save("username", "Username updated.", () => onSaveUsername(next));
  }

  async function submitPassword(form: HTMLFormElement): Promise<void> {
    if (saving) return;
    passwordError =
      password.length < MIN_PASSWORD_LENGTH
        ? `Use at least ${MIN_PASSWORD_LENGTH} characters.`
        : "";
    passwordConfirmError =
      password !== passwordConfirm ? "Passwords do not match." : "";
    if (passwordError !== "" || passwordConfirmError !== "") {
      await focusFirstInvalidField(form);
      return;
    }
    await save("password", "Password updated.", () => onSavePassword(password));
  }
</script>

<section class="account" aria-labelledby={`${uid}-title`}>
  <header class="account-head">
    <h3 id={`${uid}-title`}>Account</h3>
  </header>

  <div class="account-card">
    {#if showNameRow}
      <div class="account-row" class:open={openPanel === "name"}>
        <div class="account-row-main">
          <span class="account-row-icon" aria-hidden="true">
            <Icon name="user" size={16} />
          </span>
          <div class="account-row-text">
            <span class="account-row-label">Name</span>
            <span class="account-row-value">
              {#if oidcManaged}
                {#if fullName !== ""}
                  {fullName} · Managed by {ssoLabel}.
                {:else}
                  Managed by {ssoLabel}.
                {/if}
              {:else if fullName !== ""}
                {fullName}
              {:else}
                Not set — your username is shown instead.
              {/if}
            </span>
          </div>
          {#if !oidcManaged}
            <span class="account-row-status" role="status">
              {#if confirmed?.panel === "name"}
                <Icon name="check" size={13} />
                {confirmed.message}
              {/if}
            </span>
            <button
              bind:this={nameTrigger}
              type="button"
              class="secondary small"
              aria-label="Change name"
              aria-expanded={openPanel === "name"}
              aria-controls={openPanel === "name"
                ? `${uid}-name-form`
                : undefined}
              aria-describedby={online ? undefined : `${uid}-offline`}
              disabled={!online}
              onclick={() => toggle("name")}
            >
              Change
            </button>
          {/if}
        </div>
        {#if !oidcManaged && openPanel === "name"}
          <form
            id={`${uid}-name-form`}
            class="account-form"
            aria-label="Change name"
            novalidate
            use:escapeCancels
            onsubmit={(event) => {
              event.preventDefault();
              void submitName(event.currentTarget);
            }}
          >
            <p class="account-hint" id={`${uid}-name-hint`}>
              Shown on your profile, mentions, comments, and live cursors. Leave
              blank to show your username.
            </p>
            <div class="account-field">
              <label for={`${uid}-first-name`}>First name</label>
              <input
                bind:this={firstNameInput}
                bind:value={firstNameDraft}
                id={`${uid}-first-name`}
                name="given-name"
                type="text"
                autocomplete="given-name"
                maxlength={MAX_PROFILE_NAME_CHARS}
                enterkeyhint="next"
                readonly={saving}
                class:invalid={firstNameError !== ""}
                aria-invalid={firstNameError !== ""}
                aria-describedby={firstNameError
                  ? `${uid}-name-hint ${uid}-first-name-error`
                  : `${uid}-name-hint`}
                oninput={() => (firstNameError = "")}
              />
              <p class="field-error" id={`${uid}-first-name-error`}>
                {firstNameError}
              </p>
            </div>
            <div class="account-field">
              <label for={`${uid}-last-name`}>Last name</label>
              <input
                bind:value={lastNameDraft}
                id={`${uid}-last-name`}
                name="family-name"
                type="text"
                autocomplete="family-name"
                maxlength={MAX_PROFILE_NAME_CHARS}
                enterkeyhint="done"
                readonly={saving}
                class:invalid={lastNameError !== ""}
                aria-invalid={lastNameError !== ""}
                aria-describedby={lastNameError
                  ? `${uid}-last-name-error`
                  : undefined}
                oninput={() => (lastNameError = "")}
              />
              <p class="field-error" id={`${uid}-last-name-error`}>
                {lastNameError}
              </p>
            </div>
            {#if formError}
              <p class="account-form-error" role="alert">{formError}</p>
            {/if}
            <div class="account-actions">
              <button type="submit" class="small" disabled={saving}>
                {saving ? "Saving…" : "Save name"}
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
    {/if}

    {#if showAvatarRow}
      <div class="account-row" class:open={openPanel === "avatar"}>
        <div class="account-row-main">
          <span
            class="account-row-icon account-row-avatar"
            style={`--avatar-color: ${avatarColor(colorKey)}`}
            aria-hidden="true"
          >
            <MemberAvatar name={shownName} {avatarUrl} />
          </span>
          <div class="account-row-text">
            <span class="account-row-label">Avatar</span>
            <span class="account-row-value">
              {#if oidcManaged}
                Managed by {ssoLabel}.
              {:else if hasAvatar}
                Custom avatar
              {:else}
                Using your initial
              {/if}
            </span>
          </div>
          {#if !oidcManaged}
            <span class="account-row-status" role="status">
              {#if confirmed?.panel === "avatar"}
                <Icon name="check" size={13} />
                {confirmed.message}
              {/if}
            </span>
            <button
              bind:this={avatarTrigger}
              type="button"
              class="secondary small"
              aria-label="Change avatar"
              aria-expanded={openPanel === "avatar"}
              aria-controls={openPanel === "avatar"
                ? `${uid}-avatar-form`
                : undefined}
              aria-describedby={online ? undefined : `${uid}-offline`}
              disabled={!online}
              onclick={() => toggle("avatar")}
            >
              Change
            </button>
          {/if}
        </div>
        {#if !oidcManaged && openPanel === "avatar"}
          <form
            id={`${uid}-avatar-form`}
            class="account-form"
            aria-label="Change avatar"
            novalidate
            use:escapeCancels
            onsubmit={(event) => {
              event.preventDefault();
              void submitAvatarUrl(event.currentTarget);
            }}
          >
            {#if onUploadAvatar}
              <div class="account-avatar-editor">
                <span
                  class="account-avatar-preview"
                  style={`--avatar-color: ${avatarColor(colorKey)}`}
                  aria-hidden="true"
                >
                  <MemberAvatar name={shownName} avatarUrl={previewAvatarUrl} />
                </span>
                <div class="account-avatar-controls">
                  <input
                    bind:this={avatarFileInput}
                    id={`${uid}-avatar-file`}
                    class="visually-hidden"
                    type="file"
                    accept={AVATAR_ACCEPT}
                    aria-label="Upload avatar image"
                    tabindex="-1"
                    disabled={saving}
                    onchange={(event) => void handleAvatarFileChange(event)}
                  />
                  <div class="account-avatar-buttons">
                    <button
                      bind:this={avatarUploadButton}
                      type="button"
                      class="secondary small button-with-icon"
                      disabled={saving}
                      onclick={() => avatarFileInput?.click()}
                    >
                      <Icon name="upload" size={14} />
                      {avatarBusy === "upload" ? "Uploading…" : "Upload image"}
                    </button>
                    {#if hasAvatar && (onRemoveAvatar || onSaveAvatarUrl)}
                      <button
                        type="button"
                        class="secondary small danger-text"
                        disabled={saving}
                        onclick={() => void handleRemoveAvatar()}
                      >
                        {avatarBusy === "remove" ? "Removing…" : "Remove"}
                      </button>
                    {/if}
                  </div>
                  <p class="account-hint">
                    PNG, JPEG, GIF, WebP, or AVIF up to 5 MiB.
                  </p>
                </div>
              </div>
            {/if}
            {#if onSaveAvatarUrl}
              <div class="account-field">
                <label for={`${uid}-avatar-url`}>
                  {onUploadAvatar ? "Or image URL" : "Image URL"}
                </label>
                <p class="account-hint" id={`${uid}-avatar-url-hint`}>
                  Link an image over http or https.
                </p>
                <input
                  bind:this={avatarUrlInput}
                  bind:value={avatarUrlDraft}
                  id={`${uid}-avatar-url`}
                  name="avatar-url"
                  type="url"
                  inputmode="url"
                  autocomplete="url"
                  autocapitalize="none"
                  autocorrect="off"
                  spellcheck="false"
                  enterkeyhint="done"
                  placeholder="https://example.com/avatar.png"
                  readonly={saving}
                  class:invalid={avatarUrlError !== ""}
                  aria-invalid={avatarUrlError !== ""}
                  aria-describedby={avatarUrlError
                    ? `${uid}-avatar-url-hint ${uid}-avatar-url-error`
                    : `${uid}-avatar-url-hint`}
                  oninput={() => (avatarUrlError = "")}
                />
                <p class="field-error" id={`${uid}-avatar-url-error`}>
                  {avatarUrlError}
                </p>
              </div>
            {/if}
            {#if formError}
              <p class="account-form-error" role="alert">{formError}</p>
            {/if}
            <div class="account-actions">
              {#if onSaveAvatarUrl}
                <button type="submit" class="small" disabled={saving}>
                  {avatarBusy === "url" ? "Saving…" : "Save URL"}
                </button>
              {/if}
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
    {/if}

    <div class="account-row" class:open={openPanel === "username"}>
      <div class="account-row-main">
        <span class="account-row-icon" aria-hidden="true">
          <Icon name="user" size={16} />
        </span>
        <div class="account-row-text">
          <span class="account-row-label">Username</span>
          <span class="account-row-value">{username}</span>
        </div>
        <span class="account-row-status" role="status">
          {#if confirmed?.panel === "username"}
            <Icon name="check" size={13} />
            {confirmed.message}
          {/if}
        </span>
        <button
          bind:this={usernameTrigger}
          type="button"
          class="secondary small"
          aria-label="Change username"
          aria-expanded={openPanel === "username"}
          aria-controls={openPanel === "username"
            ? `${uid}-username-form`
            : undefined}
          aria-describedby={online ? undefined : `${uid}-offline`}
          disabled={!online}
          onclick={() => toggle("username")}
        >
          Change
        </button>
      </div>
      {#if openPanel === "username"}
        <form
          id={`${uid}-username-form`}
          class="account-form"
          aria-label="Change username"
          novalidate
          use:escapeCancels
          onsubmit={(event) => {
            event.preventDefault();
            void submitUsername(event.currentTarget);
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
              class:invalid={usernameError !== ""}
              aria-invalid={usernameError !== ""}
              aria-describedby={usernameError
                ? `${uid}-username-hint ${uid}-username-error`
                : `${uid}-username-hint`}
              oninput={() => (usernameError = "")}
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
              {saving ? "Saving…" : "Save username"}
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

    <div class="account-row" class:open={openPanel === "password"}>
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
          {#if confirmed?.panel === "password"}
            <Icon name="check" size={13} />
            {confirmed.message}
          {/if}
        </span>
        <button
          bind:this={passwordTrigger}
          type="button"
          class="secondary small"
          aria-label="Change password"
          aria-expanded={openPanel === "password"}
          aria-controls={openPanel === "password"
            ? `${uid}-password-form`
            : undefined}
          aria-describedby={online ? undefined : `${uid}-offline`}
          disabled={!online}
          onclick={() => toggle("password")}
        >
          Change
        </button>
      </div>
      {#if openPanel === "password"}
        <form
          id={`${uid}-password-form`}
          class="account-form"
          aria-label="Change password"
          novalidate
          use:escapeCancels
          onsubmit={(event) => {
            event.preventDefault();
            void submitPassword(event.currentTarget);
          }}
        >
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
                type={passwordVisible ? "text" : "password"}
                autocomplete="new-password"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                enterkeyhint="next"
                readonly={saving}
                class:invalid={passwordError !== ""}
                aria-invalid={passwordError !== ""}
                aria-describedby={passwordError
                  ? `${uid}-password-hint ${uid}-password-error`
                  : `${uid}-password-hint`}
                oninput={(event) => {
                  passwordError = "";
                  if (event.currentTarget.value === passwordConfirm) {
                    passwordConfirmError = "";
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
                <Icon name={passwordVisible ? "eye-off" : "eye"} size={16} />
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
              type={passwordVisible ? "text" : "password"}
              autocomplete="new-password"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              enterkeyhint="done"
              readonly={saving}
              class:invalid={passwordConfirmError !== ""}
              aria-invalid={passwordConfirmError !== ""}
              aria-describedby={passwordConfirmError
                ? `${uid}-password-confirm-error`
                : undefined}
              oninput={() => (passwordConfirmError = "")}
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
              {saving ? "Updating…" : "Update password"}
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
              tone={isAdminGroup(group) ? "accent" : "neutral"}
              size="sm"
              uppercase
              class={isAdminGroup(group) ? "group-badge admin" : "group-badge"}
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
        You’re offline. Changing your account details needs a connection.
      </p>
    {/if}
  </div>
</section>

<style>
  .account {
    margin-bottom: 0;
  }

  .account-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 8px;
  }

  .account-head h3 {
    margin: 0;
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .account-card {
    display: grid;
    grid-template-columns: 16px 32px 12px minmax(0, 1fr) auto auto 16px;
    overflow: hidden;
    border: 1px solid var(--card-border, var(--border));
    border-radius: var(--radius-card, 12px);
    background: var(--card-bg, var(--surface));
    box-shadow: var(--card-shadow);
  }

  .account-row {
    display: grid;
    grid-template-columns: subgrid;
    grid-column: 1 / -1;
  }

  .account-row + .account-row {
    border-top: 1px solid var(--border);
  }

  .account-row-main {
    display: grid;
    grid-template-columns: subgrid;
    grid-column: 1 / -1;
    align-items: center;
    padding: 13px 0;
  }

  .account-row-icon {
    grid-column: 2;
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

  .account-row-icon.account-row-avatar {
    overflow: hidden;
    border-radius: 50%;
    background: var(--avatar-color, var(--accent));
    color: #fff;
    font-size: 13px;
    font-weight: 700;
    line-height: 1;
    text-transform: uppercase;
  }

  .account-row.open .account-row-icon:not(.account-row-avatar) {
    background: var(--accent-soft);
    color: var(--accent);
  }

  .account-row-text {
    grid-column: 4;
    display: flex;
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
    grid-column: 5;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding-inline-start: 12px;
    color: var(--good);
    font-size: 12px;
    font-weight: 500;
  }

  .account-row-status:empty {
    padding-inline-start: 0;
  }

  .account-row-main > button,
  .account-row-main > .account-group-chips {
    grid-column: 6;
    justify-self: end;
    margin-inline-start: 12px;
  }

  .account-form {
    grid-column: 4 / 7;
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-width: 460px;
    padding: 2px 0 16px;
    animation: account-form-in 160ms ease-out;
  }

  @keyframes account-form-in {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
  }

  .account-avatar-editor {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
  }

  .account-avatar-preview {
    display: grid;
    place-items: center;
    flex: none;
    inline-size: 56px;
    block-size: 56px;
    overflow: hidden;
    border-radius: 50%;
    background: var(--avatar-color, var(--accent));
    color: #fff;
    font-size: 22px;
    font-weight: 700;
    line-height: 1;
    text-transform: uppercase;
  }

  .account-avatar-controls {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-inline-size: 0;
    flex: 1;
  }

  .account-avatar-buttons {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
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

  .account-reveal[aria-pressed="true"] {
    background: var(--hover);
    color: var(--text);
  }

  @media (hover: hover) {
    .account-reveal:hover {
      background: var(--hover);
      color: var(--text);
    }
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
    grid-column: 1 / -1;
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
      grid-column: 2 / 7;
      max-width: none;
      padding-left: 0;
    }

    .account-row-value {
      white-space: normal;
    }

    .account-row-status {
      grid-column: 4 / 7;
      grid-row: 2;
      padding-inline-start: 0;
    }

    .account-row-status:not(:empty) {
      padding-block-start: 6px;
    }

    .account-row-status:empty {
      padding-block-start: 0;
    }
  }

  @media (pointer: coarse) {
    .account-field input {
      height: 44px;
      font-size: 16px;
    }

    .account-row-main > button,
    .account-actions button,
    .account-avatar-buttons button {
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
