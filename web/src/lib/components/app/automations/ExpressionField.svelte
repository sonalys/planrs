<script lang="ts">
  import "@/styles/automations.css";
  import { onDestroy, tick, untrack } from "svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import type {
    Checked,
    Completion,
    Diagnostic,
    DslType,
  } from "@/lib/models/automations/automations";
  import {
    expressionSegments,
    mentionQueryAt,
    userCall,
  } from "@/lib/models/automations/expressionDocument";
  import {
    hasFullName,
    type MentionUser,
    memberDisplayName,
    userMentionOptions,
  } from "@/lib/models/workspace/users";
  import type { ExpressionEditor } from "./expressionEditor";
  import { loadExpressionEditor } from "./expressionEditorLoader";

  interface Props {
    value: string;

    env: Record<string, DslType>;

    expected: DslType | null;

    prefer?: DslType | null;
    ariaLabel: string;
    placeholder?: string;
    disabled?: boolean;

    problems?: readonly string[];

    users?: readonly MentionUser[];

    currentUser?: MentionUser | null;
    check: (
      expression: string,
      env: Record<string, DslType>,
      expected: DslType | null,
    ) => Checked;
    complete: (
      expression: string,
      cursor: number,
      env: Record<string, DslType>,
      expected: DslType | null,
    ) => Completion[];
    onchange: (value: string) => void;
  }

  let {
    value,
    env,
    expected,
    prefer = null,
    ariaLabel,
    placeholder = "",
    disabled = false,
    problems = [],
    users = [],
    currentUser = null,
    check,
    complete,
    onchange,
  }: Props = $props();
  const uid = $props.id();

  type Suggestion =
    | { kind: "completion"; item: Completion }
    | { kind: "user"; user: MentionUser };

  let host = $state<HTMLElement | null>(null);
  let field = $state.raw<ExpressionEditor | null>(null);
  let suggestions = $state.raw<Suggestion[]>([]);
  let open = $state(false);
  let active = $state(0);

  let picking = $state<{ from: number; to: number } | null>(null);

  let settled = $state(untrack(() => value.trim() !== ""));
  let settle: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  let loadFailed = $state(false);

  let failures = $state(0);

  let retrying = $state(false);
  let loading = false;

  let accepting = false;

  const checked = $derived(
    value.trim() === "" ? null : check(value, env, expected),
  );
  const diagnostics: Diagnostic[] = $derived(
    settled && checked ? checked.diagnostics : [],
  );
  const errors = $derived(
    diagnostics.filter((entry) => entry.severity === "error"),
  );
  const invalid = $derived(errors.length > 0 || problems.length > 0);
  const savedProblems = $derived(
    problems.filter(
      (message) => !diagnostics.some((entry) => entry.message === message),
    ),
  );
  const hasFindings = $derived(
    diagnostics.length > 0 || savedProblems.length > 0,
  );
  const describedBy = $derived(
    hasFindings ? `${uid}-type ${uid}-findings` : `${uid}-type`,
  );
  const segments = $derived(expressionSegments(value));

  const loadTrouble = $derived((loadFailed || retrying) && !disabled);

  const reloadNeeded = $derived(failures >= 2);

  function mentionLabel(id: string): string {
    const username = users.find((user) => user.id === id)?.username;
    return username ? `@${username}` : "@unknown user";
  }
  $effect(() => {
    if (disabled || !host || field || loadFailed) return;
    load(host);
  });

  function load(element: HTMLElement): void {
    if (loading) return;
    loading = true;
    loadExpressionEditor().then(
      ({ createExpressionEditor }) => {
        loading = false;
        const focus = retrying;
        retrying = false;
        if (destroyed || field || disabled) return;
        loadFailed = false;
        failures = 0;
        field = createExpressionEditor({
          element,
          value: untrack(() => value),
          users: untrack(() => users),
          onChange: handleChange,
          onSelect: () => refresh(),
          onKeyDown: handleKeydown,
          onBlur: handleBlur,
        });
        if (focus) void tick().then(() => field?.focus());
      },
      () => {
        loading = false;
        retrying = false;
        if (destroyed || disabled) return;
        failures += 1;
        loadFailed = true;
      },
    );
  }

  function retry(pressed: boolean): void {
    if (retrying || disabled) return;
    retrying = pressed;
    loadFailed = false;
  }

  function pressRetry(): void {
    if (reloadNeeded) window.location.reload();
    else retry(true);
  }

  $effect(() => {
    if (!disabled) return;
    loadFailed = false;
    retrying = false;
    failures = 0;
    if (field) {
      field.destroy();
      field = null;
      open = false;
    }
  });
  $effect(() => {
    const [target, next] = [field, value];
    untrack(() => target?.setValue(next));
  });
  $effect(() => {
    const [target, next] = [field, users];
    untrack(() => target?.setUsers(next));
  });
  $effect(() => {
    const [target, shown] = [field, diagnostics];
    untrack(() => target?.setDiagnostics(shown));
  });
  const listed = $derived(open && suggestions.length > 0);
  const shownInfo = $derived.by(() => {
    const current = suggestions[active];
    return current?.kind === "completion" ? current.item.info : "";
  });
  $effect(() => {
    field?.setAttributes({
      role: "textbox",
      "aria-multiline": "true",
      "aria-label": ariaLabel,
      "aria-placeholder": placeholder || undefined,
      "aria-autocomplete": "list",
      "aria-controls": listed ? `${uid}-suggestions` : undefined,
      "aria-activedescendant": listed ? `${uid}-option-${active}` : undefined,
      "aria-invalid": invalid ? "true" : "false",
      "aria-describedby": describedBy,
      "data-placeholder": placeholder || undefined,
      autocapitalize: "none",
      autocorrect: "off",
      spellcheck: "false",
    });
  });

  onDestroy(() => {
    destroyed = true;
    if (settle) clearTimeout(settle);
    field?.destroy();
  });

  function settleLater(): void {
    settled = false;
    if (settle) clearTimeout(settle);
    settle = setTimeout(() => {
      if (!picking) settled = true;
    }, 500);
  }

  function refresh(show: boolean | "auto" = open): void {
    if (!field || disabled) return;
    const text = field.value();
    const cursor = field.caret();
    active = 0;
    const mention = mentionQueryAt(text, cursor);
    if (mention && show !== false) {
      picking = { from: mention.from, to: cursor };
      suggestions = userMentionOptions(users, mention.query, currentUser, {
        writerFirst: true,
        ids: false,
      }).map((user) => ({ kind: "user", user }));
      open = true;
      return;
    }
    picking = null;
    const items = complete(text, cursor, env, prefer ?? expected);
    suggestions = items.map((item) => ({ kind: "completion", item }));
    const first = items[0];
    const word = first ? text.slice(first.from, cursor) : "";
    const wanted =
      show === "auto"
        ? word !== "" || text.slice(0, cursor).trimEnd().endsWith(".")
        : show;
    open =
      wanted &&
      items.length > 0 &&
      !(items.length === 1 && first.insert === word);
  }

  function handleChange(next: string): void {
    onchange(next);
    settleLater();
    if (!accepting) void tick().then(() => refresh("auto"));
  }

  function write(from: number, to: number, insert: string): void {
    accepting = true;
    try {
      field?.replace(from, to, insert);
    } finally {
      accepting = false;
    }
  }

  async function accept(suggestion: Suggestion | undefined): Promise<void> {
    if (!field || !suggestion) return;
    if (suggestion.kind === "user") {
      const range = picking ?? { from: field.caret(), to: field.caret() };
      const text = field.value();
      const swallow = /(?:^|[^A-Za-z0-9_.])user\($/.test(
        text.slice(0, range.from),
      );
      const from = swallow ? range.from - "user(".length : range.from;
      const to = swallow && text[range.to] === ")" ? range.to + 1 : range.to;
      picking = null;
      open = false;
      write(from, to, userCall(suggestion.user.id));
      field.focus();
      return;
    }
    const { item } = suggestion;
    const picksUser = item.insert === "user(";
    write(item.from, item.to, picksUser ? "@" : item.insert);
    field.focus();
    await tick();
    refresh(
      picksUser || item.insert.endsWith("(") || item.insert.endsWith("."),
    );
  }

  function handleKeydown(event: KeyboardEvent): boolean {
    if (event.isComposing || event.keyCode === 229) return false;
    if (event.key === " " && event.ctrlKey) {
      event.preventDefault();
      refresh(true);
      return true;
    }
    if (!open) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (suggestions.length === 0) return false;
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      active = (active + step + suggestions.length) % suggestions.length;
      document
        .getElementById(`${uid}-option-${active}`)
        ?.scrollIntoView?.({ block: "nearest" });
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      if (suggestions.length === 0) return false;
      event.preventDefault();
      void accept(suggestions[active]);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      open = false;
      if (picking) {
        picking = null;
        settleLater();
      }
      return true;
    }
    return false;
  }

  function handleBlur(): void {
    open = false;
    picking = null;
    settled = true;
  }
</script>

<svelte:window
  ononline={() => {
    if (loadFailed) retry(false);
  }}
/>

<div class="expression-field" class:invalid>
  <div class="expression-input">
    {#if !field}
      <div
        class="expression-text expression-static"
        class:is-empty={value === ""}
        role="textbox"
        aria-label={ariaLabel}
        aria-multiline="true"
        aria-readonly="true"
        aria-disabled={disabled ? "true" : undefined}
        aria-invalid={invalid ? "true" : "false"}
        aria-describedby={describedBy}
        aria-placeholder={placeholder || undefined}
        data-placeholder={placeholder || undefined}
      >
        {#each segments as segment, index (index)}{#if segment.kind === "text"}{segment.text}{:else}<span
              class="user-mention"
              data-user-id={segment.id}
            >
              {mentionLabel(segment.id)}
            </span>{/if}{/each}
      </div>
    {/if}
    <div class="expression-editor" bind:this={host} hidden={!field}></div>
        <span class="visually-hidden" role="status">
      {open && field && suggestions.length === 0 ? "No users found" : ""}
    </span>
    {#if open && field}
      <div class="expression-popup">
        {#if suggestions.length === 0}
          <p class="muted small expression-info">No users found</p>
        {:else}
          <ul
            class="expression-suggestions"
            role="listbox"
            id={`${uid}-suggestions`}
            aria-label={picking ? "Users" : "Suggestions"}
          >
            {#each suggestions as suggestion, index (index)}
                            <li
                role="option"
                id={`${uid}-option-${index}`}
                class="expression-suggestion"
                class:active={index === active}
                aria-selected={index === active}
                onpointerdown={(event) => {
                  event.preventDefault();
                  void accept(suggestion);
                }}
              >
                {#if suggestion.kind === "user"}
                  {@const user = suggestion.user}
                  <span class="mention-picker-avatar" aria-hidden="true">
                    <MemberAvatar
                      name={memberDisplayName(user) || user.username}
                      avatarUrl={user.avatar_url}
                    />
                  </span>
                  {#if hasFullName(user)}
                    <span class="mention-picker-name">
                      {memberDisplayName(user)}
                    </span>
                    <span class="muted small">@{user.username}</span>
                  {:else}
                    <span class="mention-picker-name">@{user.username}</span>
                  {/if}
                  {#if currentUser?.id === user.id}
                    <span class="mention-picker-you">you</span>
                  {/if}
                {:else}
                  <span class="expression-suggestion-label">
                    {suggestion.item.label}
                  </span>
                  <span class="expression-suggestion-kind">
                    {suggestion.item.kind}
                  </span>
                  <span class="muted small expression-suggestion-detail">
                    {suggestion.item.detail}
                  </span>
                {/if}
              </li>
            {/each}
          </ul>
          {#if shownInfo}
            <p class="muted small expression-info">{shownInfo}</p>
          {/if}
        {/if}
      </div>
    {/if}
  </div>

  <p class="muted small expression-type" id={`${uid}-type`}>
    {#if value.trim() === "" && !disabled && !loadTrouble}Ctrl+Space lists what
      you can write; @ picks a user.{/if}
  </p>

  <div class="expression-load">
    <p class="muted small" role="status">
      {#if loadTrouble}{reloadNeeded
          ? "The editor didn't load. Reload the page to edit."
          : "The editor didn't load."}{/if}
    </p>
    {#if loadTrouble}
      <button
        type="button"
        class="secondary small"
        aria-disabled={retrying ? "true" : undefined}
        onclick={pressRetry}
      >
        {reloadNeeded ? "Reload" : "Retry"}
      </button>
    {/if}
  </div>

  <ul class="expression-findings" id={`${uid}-findings`} aria-live="polite">
    {#each diagnostics as entry, index (index)}
      <li
        class={entry.severity === "error"
          ? "automation-problem"
          : "expression-warning"}
      >
        {entry.message}
      </li>
    {/each}
    {#each savedProblems as message (message)}
      <li class="automation-problem">{message}</li>
    {/each}
  </ul>
</div>
