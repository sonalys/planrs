<script lang="ts">
  import "@/styles/automations.css";
  import { onDestroy, tick, untrack } from "svelte";
  import {
    type ExpressionContext,
    type ExpressionLabels,
    type ExpressionPmNode,
    type ExpressionRule,
    expressionPmFromXml,
  } from "@/lib/api/wasm";
  import { announceStatus, clearStatus } from "@/lib/app/core/notices.svelte";
  import { pluginCatalogState } from "@/lib/app/plugins/pluginCatalog.svelte";
  import MemberAvatar from "@/lib/components/common/MemberAvatar.svelte";
  import type {
    Completion,
    Diagnostic,
    DslType,
  } from "@/lib/models/automations/automations";
  import {
    hasFullName,
    type MentionUser,
    memberDisplayName,
    userMentionOptions,
  } from "@/lib/models/workspace/users";
  import type {
    ExpressionDocumentEditor,
    ValueQuery,
  } from "./expressionDocumentEditor";
  import { loadExpressionDocumentEditor } from "./expressionDocumentEditorLoader";
  import type {
    ExpressionNames,
    NodeAttrs,
  } from "@/lib/models/automations/expressionSchema";
  import {
    type ExpressionValue,
    type ExpressionValues,
    matchingValues,
  } from "@/lib/models/automations/expressionValues";
  import ValueTreePicker from "./ValueTreePicker.svelte";

  interface Props {
    value: string;

    env: Record<string, DslType>;

    expected: DslType | null;

    item?: string;

    labels?: ExpressionLabels;

    names?: Partial<Pick<ExpressionNames, "value" | "column" | "plugin">>;
    ariaLabel: string;
    placeholder?: string;
    disabled?: boolean;

    users?: readonly MentionUser[];

    currentUser?: MentionUser | null;

    values?: ExpressionValues | null;

    rule?: ExpressionRule | null;

    onchange: (xml: string) => void;
  }

  let {
    value,
    env,
    expected,
    item = "",
    labels = {},
    names = {},
    ariaLabel,
    placeholder = "",
    disabled = false,
    users = [],
    currentUser = null,
    values = null,
    rule = null,
    onchange,
  }: Props = $props();
  const uid = $props.id();

  type Suggestion =
    | { kind: "completion"; item: Completion }
    | { kind: "user"; user: MentionUser }
    | { kind: "value"; value: ExpressionValue }
    | { kind: "browse" };

  const EMPTY: ExpressionPmNode = {
    type: "doc",
    content: [{ type: "paragraph" }],
  };

  const SAY_LATER_MS = 500;

  function read(xml: string): { doc: ExpressionPmNode } | { wording: string } {
    if (xml === "") return { doc: EMPTY };
    const answer = expressionPmFromXml(xml);
    if ("doc" in answer) return answer;
    return {
      wording:
        "wording" in answer
          ? answer.wording
          : "This expression is too long to read.",
    };
  }

  let host = $state<HTMLElement | null>(null);
  let field = $state.raw<ExpressionDocumentEditor | null>(null);
  let loadFailed = $state(false);
  let failures = $state(0);
  let retrying = $state(false);
  let loading = false;
  let destroyed = false;

  let written = untrack(() => value);
  const first = untrack(() => read(value));

  let opening: ExpressionPmNode | null = "doc" in first ? first.doc : null;

  let unread = $state<string | null>("wording" in first ? first.wording : null);

  let findings = $state.raw<Diagnostic[]>([]);

  let settled = $state(untrack(() => value !== ""));
  let settle: ReturnType<typeof setTimeout> | null = null;

  let refusal = $state("");

  let announced = "";

  let said = 0;

  let saying: ReturnType<typeof setTimeout> | null = null;

  let suggestions = $state.raw<Suggestion[]>([]);
  let open = $state(false);
  let active = $state(0);

  let picking = $state<{
    from: number;
    to: number;
    kind: "user" | "value";
  } | null>(null);

  let browsing: { from: number; to: number } | null = null;
  let tree = $state<ValueTreePicker | null>(null);

  let valuesFound = 0;
  let accepting = false;

  const shown = $derived(settled ? findings : []);
  const errors = $derived(shown.filter((entry) => entry.severity === "error"));
  const invalid = $derived(errors.length > 0 || refusal !== "");
  const loadTrouble = $derived((loadFailed || retrying) && !disabled);
  const reloadNeeded = $derived(failures >= 2);
  const describedBy = $derived(
    shown.length > 0 || refusal ? `${uid}-help ${uid}-findings` : `${uid}-help`,
  );
  const listed = $derived(open && suggestions.length > 0);
  const shownInfo = $derived.by(() => {
    const current = suggestions[active];
    return current?.kind === "completion" ? current.item.info : "";
  });

  const context = (): ExpressionContext => ({
    env,
    expected,
    item,
    labels,
    rule,
  });
  const drawnNames = (): ExpressionNames => ({
    value: (attrs: NodeAttrs) => names.value?.(attrs) ?? null,
    column: (id: string) => names.column?.(id) ?? null,
    user: (id: string) =>
      users.find((user) => user.id === id)?.username ?? null,
    plugin: (id: string) =>
      names.plugin?.(id) ??
      pluginCatalogState.catalog?.plugins.find((entry) => entry.id === id)
        ?.name ??
      null,
    item: () => item,
  });

  $effect(() => {
    if (disabled) {
      loadFailed = false;
      retrying = false;
      failures = 0;
    }
  });

  $effect(() => {
    if (!host || field || loadFailed || unread !== null || disabled) return;
    load(host);
  });

  function load(element: HTMLElement): void {
    if (loading) return;
    loading = true;
    loadExpressionDocumentEditor().then(
      ({ createExpressionDocumentEditor }) => {
        loading = false;
        const focus = retrying;
        retrying = false;
        if (destroyed || field || !opening || disabled) return;
        try {
          field = createExpressionDocumentEditor({
            element,
            doc: opening,
            context,
            names: drawnNames,
            onChange: handleChange,
            onSelect: () => refresh(open),
            onKeyDown: handleKeydown,
            onBlur: handleBlur,
            onRefused: (message) => {
              refusal = message;
              announced = "";
              say(message);
            },
          });
        } catch {
          element.replaceChildren();
          failures += 1;
          loadFailed = true;
          return;
        }
        loadFailed = false;
        failures = 0;
        findings = field.findings().diagnostics;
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
    const [target, next] = [field, value];
    untrack(() => {
      if (next === written) return;
      written = next;
      const shownNext = read(next);
      if ("wording" in shownNext) {
        unread = shownNext.wording;
        target?.destroy();
        field = null;
        return;
      }
      unread = null;
      opening = shownNext.doc;
      if (!target) return;
      if (!target.setDoc(shownNext.doc)) {
        target.destroy();
        field = null;
        return;
      }
      findings = target.findings().diagnostics;
    });
  });
  $effect(() => {
    const target = field;
    void [env, expected, item, labels, rule, pluginCatalogState.catalog];
    untrack(() => {
      target?.recheck();
      if (target) findings = target.findings().diagnostics;
    });
  });
  $effect(() => {
    const target = field;
    void [users, names, item, pluginCatalogState.catalog];
    untrack(() => target?.redraw());
  });
  $effect(() => {
    field?.editor.setEditable(!disabled, false);
  });
  $effect(() => {
    field?.setAttributes({
      role: "textbox",
      "aria-multiline": "true",
      "aria-label": ariaLabel,
      "aria-placeholder": placeholder || undefined,
      "aria-readonly": disabled ? "true" : undefined,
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
    withdraw();
    field?.destroy();
  });

  function say(message: string, later = false): void {
    withdraw();
    if (!later) {
      said = announceStatus(message);
      return;
    }
    saying = setTimeout(() => {
      saying = null;
      said = announceStatus(message);
    }, SAY_LATER_MS);
  }

  function withdraw(): void {
    if (saying) clearTimeout(saying);
    saying = null;
    clearStatus(said);
    said = 0;
  }

  function sayFindings(later = false): void {
    const problems = findings.filter((entry) => entry.severity === "error");
    const summary =
      problems.length === 0
        ? ""
        : `${problems.length === 1 ? "1 problem" : `${problems.length} problems`}: ${problems[0]?.message}`;
    if (summary === announced) return;
    announced = summary;
    if (summary) say(summary, later);
    else withdraw();
  }

  function settleLater(): void {
    settled = false;
    if (settle) clearTimeout(settle);
    settle = setTimeout(() => {
      if (picking) return;
      settled = true;
      sayFindings();
    }, 500);
  }

  function handleChange(): void {
    if (!field) return;
    const now = field.findings();
    findings = now.diagnostics;
    if (refusal) withdraw();
    refusal = "";
    if (now.xml !== null) {
      written = now.xml;
      onchange(now.xml);
    }
    settleLater();
    if (!accepting) void tick().then(() => refresh("auto"));
  }

  function refresh(show: boolean | "auto"): void {
    if (!field || disabled) return;
    active = 0;
    const wasOpen = open;
    const mention = field.mentionQuery();
    if (mention && show !== false) {
      picking = { from: mention.from, to: mention.to, kind: "user" };
      suggestions = userMentionOptions(users, mention.query, currentUser, {
        writerFirst: true,
        ids: false,
      }).map((user) => ({ kind: "user", user }));
      open = true;
      if (suggestions.length === 0) say("No users found");
      else if (!wasOpen) say(counted(suggestions.length, "user"));
      return;
    }
    const hash = values && show !== false ? field.valueQuery() : null;
    if (values && hash) {
      showValues(values, hash, wasOpen);
      return;
    }
    picking = null;
    const { state } = field.editor;
    const caret = state.selection.head;
    const afterDot =
      caret > 1 && state.doc.textBetween(caret - 1, caret) === ".";
    if (show === false || (show === "auto" && !open && !afterDot)) {
      open = false;
      return;
    }
    const items = field.completions()?.completions ?? [];
    suggestions = items.map((entry) => ({ kind: "completion", item: entry }));
    open = items.length > 0;
    if (open && !wasOpen) say(counted(items.length, "suggestion"));
  }

  function showValues(
    from: ExpressionValues,
    hash: ValueQuery,
    wasOpen: boolean,
  ): void {
    picking = { from: hash.from, to: hash.to, kind: "value" };
    const table =
      typeof hash.before?.block === "string" ? hash.before.block : null;
    const own = table
      ? from.columns.filter((column) => column.table === table)
      : [];
    const pool = hash.column
      ? own.length > 0
        ? own
        : from.columns
      : from.values;
    const found = matchingValues(pool, hash.query);
    suggestions = [
      ...found.map((value): Suggestion => ({ kind: "value", value })),
      ...(hash.column ? [] : [{ kind: "browse" } as const]),
    ];
    open = true;
    if (found.length === 0 && (!wasOpen || valuesFound > 0))
      say("No values found");
    else if (found.length > 0 && !wasOpen) say(counted(found.length, "value"));
    valuesFound = found.length;
  }

  function valueLabel(value: ExpressionValue): string {
    return value.node === "item"
      ? `${item || "item"}.${value.name}`
      : `#${value.name}`;
  }

  function pickFromTree(key: string): void {
    const value = values?.values.find((entry) => entry.key === key);
    const range = browsing;
    if (!field || !value || !range) return;
    accepting = true;
    try {
      field.insertValue(range.from, range.to, value.node, value.attrs);
    } finally {
      accepting = false;
    }
  }

  function treeClosed(): void {
    browsing = null;
    field?.focus();
  }

  function counted(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? "" : "s"}`;
  }

  async function accept(suggestion: Suggestion | undefined): Promise<void> {
    if (!field || !suggestion) return;
    if (suggestion.kind === "browse") {
      browsing = picking ?? { from: field.caret(), to: field.caret() };
      picking = null;
      open = false;
      await tick();
      await tree?.show();
      return;
    }
    accepting = true;
    try {
      if (suggestion.kind === "user" || suggestion.kind === "value") {
        const range = picking ?? { from: field.caret(), to: field.caret() };
        picking = null;
        open = false;
        if (suggestion.kind === "user")
          field.insertUser(range.from, range.to, suggestion.user.id);
        else
          field.insertValue(
            range.from,
            range.to,
            suggestion.value.node,
            suggestion.value.attrs,
          );
      } else {
        field.acceptCompletion(suggestion.item);
      }
    } finally {
      accepting = false;
    }
    field.focus();
    if (suggestion.kind === "completion") {
      await tick();
      const insert = suggestion.item.insert;
      refresh(insert.endsWith("(") || insert.endsWith("."));
    }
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
      picking = null;
      return true;
    }
    return false;
  }

  function handleBlur(): void {
    open = false;
    picking = null;
    if (browsing) return;
    if (settle) clearTimeout(settle);
    settled = true;
    sayFindings(true);
  }
</script>

<svelte:window
  ononline={() => {
    if (loadFailed) retry(false);
  }}
/>

<div class="expression-field" class:invalid>
  <div class="expression-input">
    {#if unread !== null}
      <p class="automation-problem" role="status">{unread}</p>
    {:else}
      <div class="expression-editor" bind:this={host}></div>
    {/if}
    {#if open && field}
      <div class="expression-popup">
        {#if suggestions.length === 0}
          <p class="muted small expression-info">
            {picking?.kind === "value" ? "No values found" : "No users found"}
          </p>
        {:else}
          <ul
            class="expression-suggestions"
            role="listbox"
            id={`${uid}-suggestions`}
            aria-label={picking
              ? picking.kind === "value"
                ? "Values"
                : "Users"
              : "Suggestions"}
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
                {:else if suggestion.kind === "value"}
                  {@const found = suggestion.value}
                  <span class="expression-suggestion-label">
                    {valueLabel(found)}
                  </span>
                  <span class="expression-suggestion-kind">{found.type}</span>
                  <span class="muted small expression-suggestion-detail">
                    {found.path.join(" › ")}
                  </span>
                {:else if suggestion.kind === "browse"}
                  <span class="expression-suggestion-label">
                    Browse all values…
                  </span>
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

  <p class="muted small expression-type" id={`${uid}-help`}>
    {#if value === "" && !disabled}Ctrl+Space lists what you can write;{" "}{#if values}#
        picks a value;{" "}{/if}@ picks a user.{/if}
  </p>
  {#if values}
    <ValueTreePicker
      bind:this={tree}
      buttonless
      variables={values.variables}
      onpick={pickFromTree}
      onclose={treeClosed}
    />
  {/if}
  {#if loadTrouble}
    <div class="expression-load">
      <p class="muted small" role="status">
        {reloadNeeded
          ? "The editor didn't load. Reload the page to edit."
          : "The editor didn't load."}
      </p>
      <button
        type="button"
        class="secondary small"
        aria-disabled={retrying ? "true" : undefined}
        onclick={pressRetry}
      >
        {reloadNeeded ? "Reload" : "Retry"}
      </button>
    </div>
  {/if}

  <ul class="expression-findings" id={`${uid}-findings`}>
    {#if refusal}
      <li class="automation-problem">{refusal}</li>
    {/if}
    {#each shown as entry, index (index)}
      <li
        class={entry.severity === "error"
          ? "automation-problem"
          : "expression-warning"}
      >
        {entry.message}
      </li>
    {/each}
  </ul>
</div>
