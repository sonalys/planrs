<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import Chip, { type ChipTone } from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import {
    groupSubject,
    isGroupSubject,
    tryUserId,
    type UserId,
  } from "@/lib/models/ids";
  import type { GroupSummary, UserDirectoryEntry } from "@/lib/models/types";
  import {
    ADMIN_GROUP,
    groupLabel,
    hasFullName,
    isAdminGroup,
    isDeletedUser,
    MEMBER_GROUP,
    memberDisplayName,
    sortGroups,
  } from "@/lib/models/workspace/users";
  import { fuzzyScore } from "@/lib/navigation/search";
  import { isEnterKey, suppressNextEnterChar } from "@/lib/utils/enterGuard";

  export interface InheritedSubjectHint {
    relation: string;
    folderLabel: string;
  }

  interface Props {
    id?: string;
    label: string;
    hint?: string;
    tone?: ChipTone;
    users: readonly UserDirectoryEntry[];
    groups: readonly GroupSummary[];
    selected: readonly string[];
    excludedSubjects?: ReadonlySet<string>;
    otherBucketLabels?: ReadonlyMap<string, string>;
    inheritedHints?: ReadonlyMap<string, InheritedSubjectHint>;
    disabled?: boolean;
    placeholder?: string;
    onadd: (subject: string) => void;
    onremove: (subject: string) => void;
  }

  const EMPTY_SET: ReadonlySet<string> = new Set();
  const EMPTY_LABELS: ReadonlyMap<string, string> = new Map();
  const EMPTY_HINTS: ReadonlyMap<string, InheritedSubjectHint> = new Map();

  let {
    id,
    label,
    hint = "",
    tone = "neutral",
    users,
    groups,
    selected,
    excludedSubjects = EMPTY_SET,
    otherBucketLabels = EMPTY_LABELS,
    inheritedHints = EMPTY_HINTS,
    disabled = false,
    placeholder = "Add people or groups…",
    onadd,
    onremove,
  }: Props = $props();

  const uid = $props.id();
  const inputId = $derived(id ?? `${uid}-input`);
  const listboxId = $derived(`${uid}-listbox`);
  const hintId = $derived(`${uid}-hint`);
  const anchorName = $derived(
    `--subject-chip-${uid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
  );

  let query = $state("");
  let open = $state(false);
  let activeIndex = $state(0);
  let root = $state<HTMLDivElement | null>(null);
  let controlEl = $state<HTMLDivElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listboxEl = $state<HTMLDivElement | null>(null);
  let suppressNextFocusOpen = false;

  const usersById = $derived(
    new Map(users.map((user) => [user.id, user] as const)),
  );

  function displayGroupName(name: string): string {
    if (name === ADMIN_GROUP) return "Admins";
    if (name === MEMBER_GROUP) return "Members";
    return groupLabel(name);
  }

  interface SelectedChip {
    subject: string;
    kind: "group" | "user";
    label: string;
    title: string;
    deleted: boolean;
    overridesInherited: boolean;
  }

  const selectedChips = $derived.by<SelectedChip[]>(() => {
    const groupChips: Array<SelectedChip & { groupName: string }> = [];
    const userChips: SelectedChip[] = [];
    const seen = new Set<string>();
    for (const subject of selected) {
      if (seen.has(subject)) continue;
      seen.add(subject);
      const inherited = inheritedHints.get(subject);
      if (isGroupSubject(subject)) {
        const groupName = subject.slice("group:".length);
        const display = displayGroupName(groupName);
        const detail = inherited
          ? `Group · overrides ${inherited.relation} from ${inherited.folderLabel}`
          : `Group (${groupName})`;
        groupChips.push({
          subject,
          groupName,
          kind: "group",
          label: display,
          title: detail,
          deleted: false,
          overridesInherited: Boolean(inherited),
        });
      } else {
        const userId = tryUserId(subject);
        const user = userId ? usersById.get(userId) : undefined;
        const display = user
          ? memberDisplayName(user) || user.username
          : `Unknown user ${subject.slice(0, 8)}`;
        const deleted = isDeletedUser(user);
        const parts: string[] = [];
        if (user && hasFullName(user)) parts.push(`@${user.username.trim()}`);
        if (deleted) parts.push("removed");
        if (inherited) {
          parts.push(
            `overrides ${inherited.relation} from ${inherited.folderLabel}`,
          );
        }
        userChips.push({
          subject,
          kind: "user",
          label: display,
          title: parts.join(" · ") || display,
          deleted,
          overridesInherited: Boolean(inherited),
        });
      }
    }
    const orderedGroupNames = sortGroups(
      groupChips.map((chip) => chip.groupName),
    );
    const groupRank = new Map(
      orderedGroupNames.map((name, index) => [name, index]),
    );
    groupChips.sort(
      (left, right) =>
        (groupRank.get(left.groupName) ?? 0) -
        (groupRank.get(right.groupName) ?? 0),
    );
    userChips.sort((left, right) => left.label.localeCompare(right.label));
    return [...groupChips, ...userChips];
  });

  const selectedSet = $derived(new Set(selectedChips.map((c) => c.subject)));

  interface CandidateOption {
    subject: string;
    kind: "group" | "user";
    label: string;
    detail: string;
    tag: string;
    moveFrom: string | null;
    searchTerms: string[];
    builtin: boolean;
    userId?: UserId;
  }

  const availableOptions = $derived.by<CandidateOption[]>(() => {
    const groupOptions: CandidateOption[] = [];
    const seenGroups = new Set<string>();
    const sortedGroupList = [...groups].sort((left, right) => {
      if (left.builtin !== right.builtin) return left.builtin ? -1 : 1;
      if (isAdminGroup(left.name)) return -1;
      if (isAdminGroup(right.name)) return 1;
      if (left.name === MEMBER_GROUP) return -1;
      if (right.name === MEMBER_GROUP) return 1;
      return left.name.localeCompare(right.name);
    });
    for (const group of sortedGroupList) {
      if (seenGroups.has(group.name)) continue;
      seenGroups.add(group.name);
      const subject = groupSubject(group.name);
      if (selectedSet.has(subject) || excludedSubjects.has(subject)) continue;
      const display = displayGroupName(group.name);
      const inherited = inheritedHints.get(subject);
      const detail = inherited
        ? `Inherits ${inherited.relation} from ${inherited.folderLabel}`
        : `Everyone in the ${group.name} group`;
      groupOptions.push({
        subject,
        kind: "group",
        label: display,
        detail,
        tag: group.builtin ? "Built-in group" : "Group",
        moveFrom: otherBucketLabels.get(subject) ?? null,
        searchTerms: [display, group.name, "group"],
        builtin: group.builtin,
      });
    }

    const userOptions: CandidateOption[] = [];
    for (const user of users) {
      if (isDeletedUser(user)) continue;
      if (selectedSet.has(user.id) || excludedSubjects.has(user.id)) continue;
      const display = memberDisplayName(user) || user.username;
      const handle = hasFullName(user) ? `@${user.username.trim()}` : "";
      const userGroups = sortGroups(user.groups ?? []).join(", ");
      const inherited = inheritedHints.get(user.id);
      const detail = [
        handle,
        inherited
          ? `Inherits ${inherited.relation} from ${inherited.folderLabel}`
          : userGroups,
      ]
        .filter((part) => part !== "")
        .join(" · ");
      userOptions.push({
        subject: user.id,
        kind: "user",
        label: display,
        detail,
        tag: "Person",
        moveFrom: otherBucketLabels.get(user.id) ?? null,
        searchTerms: [
          display,
          user.username,
          `@${user.username}`,
          ...(user.groups ?? []),
        ],
        builtin: false,
        userId: user.id,
      });
    }
    userOptions.sort((left, right) => left.label.localeCompare(right.label));
    return [...groupOptions, ...userOptions];
  });

  function bestScore(terms: readonly string[], needle: string): number | null {
    let best: number | null = null;
    for (const term of terms) {
      const score = fuzzyScore(term, needle);
      if (score !== null && (best === null || score > best)) {
        best = score;
      }
    }
    return best;
  }

  const filtered = $derived.by(() => {
    const text = query.trim();
    if (text === "") return availableOptions;
    return availableOptions
      .map((option) => ({
        option,
        score: bestScore(option.searchTerms, text),
      }))
      .filter((entry) => entry.score !== null)
      .sort(
        (left, right) =>
          (right.score ?? 0) - (left.score ?? 0) ||
          left.option.label.localeCompare(right.option.label),
      )
      .map((entry) => entry.option);
  });

  const safeActiveIndex = $derived(
    filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1),
  );

  const activeOption = $derived(
    open && filtered.length > 0 ? filtered[safeActiveIndex] : null,
  );

  const inputPlaceholder = $derived(
    availableOptions.length === 0
      ? selectedChips.length === 0
        ? "No people or groups available"
        : ""
      : placeholder,
  );

  function optionId(subject: string): string {
    return `${uid}-opt-${subject.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  }

  function supportsAnchorPositioning(): boolean {
    return (
      typeof CSS !== "undefined" && CSS.supports("position-area: block-end")
    );
  }

  function positionFallback(): void {
    const listbox = listboxEl;
    const control = controlEl;
    if (!listbox || !control) return;
    const hasPopoverApi = typeof listbox.showPopover === "function";
    if (!hasPopoverApi) return;
    if (supportsAnchorPositioning()) return;

    const rect = control.getBoundingClientRect();
    const gap = 4;
    const maxHeight = 260;
    const contentHeight = Math.min(
      maxHeight,
      listbox.scrollHeight || maxHeight,
    );
    const spaceBelow = window.innerHeight - rect.bottom - gap - 8;
    const spaceAbove = rect.top - gap - 8;
    const flipAbove = spaceBelow < contentHeight && spaceAbove > spaceBelow;

    listbox.style.position = "fixed";
    listbox.style.inset = "auto";
    listbox.style.margin = "0";
    listbox.style.left = `${Math.max(8, Math.min(window.innerWidth - rect.width - 8, rect.left))}px`;
    listbox.style.width = `${rect.width}px`;
    if (flipAbove) {
      const top = Math.max(
        8,
        rect.top - Math.min(contentHeight, spaceAbove) - gap,
      );
      listbox.style.top = `${top}px`;
      listbox.style.maxHeight = `${Math.max(80, Math.min(maxHeight, spaceAbove))}px`;
    } else {
      listbox.style.top = `${rect.bottom + gap}px`;
      listbox.style.maxHeight = `${Math.max(80, Math.min(maxHeight, spaceBelow))}px`;
    }
  }

  function openDropdown(initial: "first" | "last" = "first"): void {
    if (disabled) return;
    open = true;
    activeIndex =
      initial === "last" && filtered.length > 0 ? filtered.length - 1 : 0;
  }

  function closeDropdown(): void {
    if (!open) return;
    open = false;
    activeIndex = 0;
  }

  function selectSubject(subject: string): void {
    if (disabled || selectedSet.has(subject)) return;
    onadd(subject);
    query = "";
    activeIndex = 0;
    closeDropdown();
    void tick().then(() => {
      suppressNextFocusOpen = true;
      inputEl?.focus();
    });
  }

  function removeSubject(subject: string): void {
    if (disabled) return;
    onremove(subject);
    void tick().then(() => {
      suppressNextFocusOpen = true;
      inputEl?.focus();
    });
  }

  function handleControlMouseDown(event: MouseEvent): void {
    if (disabled) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest("button")) return;
    if (target !== inputEl) {
      event.preventDefault();
      inputEl?.focus();
      openDropdown();
    }
  }

  function handleInputFocus(): void {
    if (disabled) return;
    if (suppressNextFocusOpen) {
      suppressNextFocusOpen = false;
      return;
    }
    openDropdown();
  }

  function handleInputClick(): void {
    if (disabled) return;
    openDropdown();
  }

  function handleInputChange(): void {
    if (disabled) return;
    activeIndex = 0;
    if (!open) open = true;
  }

  function handleInputKeydown(event: KeyboardEvent): void {
    if (disabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        openDropdown("first");
      } else if (filtered.length > 0) {
        activeIndex = (safeActiveIndex + 1) % filtered.length;
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openDropdown("last");
      } else if (filtered.length > 0) {
        activeIndex = (safeActiveIndex - 1 + filtered.length) % filtered.length;
      }
      return;
    }
    if (event.key === "Backspace" && query === "") {
      const last = selectedChips.at(-1);
      if (last) {
        event.preventDefault();
        removeSubject(last.subject);
      }
      return;
    }
    if (isEnterKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      suppressNextEnterChar();
      if (open) {
        const target = filtered[safeActiveIndex];
        if (target) selectSubject(target.subject);
      } else if (query.trim() !== "") {
        openDropdown("first");
      }
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      closeDropdown();
    }
  }

  function handleFocusOut(event: FocusEvent): void {
    if (!open) return;
    const next = event.relatedTarget;
    if (
      next instanceof Node &&
      (root?.contains(next) || listboxEl?.contains(next))
    ) {
      return;
    }
    closeDropdown();
  }

  function handleWindowPointerDown(event: PointerEvent): void {
    if (!open) return;
    const target = event.target;
    if (
      target instanceof Node &&
      (root?.contains(target) || listboxEl?.contains(target))
    ) {
      return;
    }
    closeDropdown();
  }

  function handleCaptureEscape(event: KeyboardEvent): void {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault();
    event.stopPropagation();
    closeDropdown();
  }

  $effect(() => {
    if (!open) return;
    window.addEventListener("keydown", handleCaptureEscape, true);
    return () => {
      window.removeEventListener("keydown", handleCaptureEscape, true);
    };
  });

  $effect(() => {
    const listbox = listboxEl;
    if (!open || !listbox) return;
    const hasPopoverApi = typeof listbox.showPopover === "function";
    if (hasPopoverApi) {
      if (!listbox.matches(":popover-open")) {
        try {
          listbox.showPopover();
        } catch {}
      }
    } else {
      listbox.style.display = "flex";
    }
    positionFallback();

    const reposition = () => positionFallback();
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    void tick().then(reposition);

    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
      if (hasPopoverApi) {
        if (listbox.matches(":popover-open")) {
          try {
            listbox.hidePopover();
          } catch {}
        }
      } else {
        listbox.style.display = "";
      }
    };
  });

  onDestroy(() => {
    window.removeEventListener("keydown", handleCaptureEscape, true);
  });
</script>

<svelte:window onpointerdown={handleWindowPointerDown} />

<div
  bind:this={root}
  class="subject-chip-field"
  class:disabled
  data-tone={tone}
  onfocusout={handleFocusOut}
>
  <div class="subject-chip-header">
    <label class="subject-chip-label" for={inputId}>
      <span class="subject-chip-dot" aria-hidden="true"></span>
      <span>{label}</span>
    </label>
    {#if selectedChips.length > 0}
      <span class="subject-chip-count muted small tabular">
        {selectedChips.length}
      </span>
    {/if}
  </div>
  {#if hint}
    <p id={hintId} class="subject-chip-hint muted small">{hint}</p>
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={controlEl}
    class="subject-chip-control"
    class:open
    style:anchor-name={anchorName}
    onmousedown={handleControlMouseDown}
  >
    {#each selectedChips as chip (chip.subject)}
      <Chip
        {tone}
        size="md"
        icon={chip.kind === "group" ? "users" : "user"}
        title={chip.title}
        class={`subject-chip-token ${chip.deleted ? "deleted" : ""}`.trim()}
      >
        <span class="subject-chip-token-text">{chip.label}</span>
        {#if !disabled}
          <button
            type="button"
            class="subject-chip-remove"
            aria-label={`Remove ${chip.label} from ${label}`}
            onclick={() => removeSubject(chip.subject)}
          >
            <Icon name="close" size={11} />
          </button>
        {/if}
      </Chip>
    {/each}
    <input
      bind:this={inputEl}
      bind:value={query}
      id={inputId}
      type="text"
      class="subject-chip-input"
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={open}
      aria-controls={listboxId}
      aria-activedescendant={activeOption
        ? optionId(activeOption.subject)
        : undefined}
      aria-describedby={hint ? hintId : undefined}
      autocomplete="off"
      autocorrect="off"
      autocapitalize="none"
      spellcheck={false}
      placeholder={inputPlaceholder}
      {disabled}
      onfocus={handleInputFocus}
      onclick={handleInputClick}
      oninput={handleInputChange}
      onkeydowncapture={handleInputKeydown}
      onkeypress={(event) => {
        if (isEnterKey(event)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    />
  </div>
  {#if open}
    <div
      bind:this={listboxEl}
      id={listboxId}
      class="subject-chip-listbox"
      role="listbox"
      aria-label={`${label} options`}
      popover="manual"
      style:position-anchor={anchorName}
    >
      {#if filtered.length === 0}
        <p class="subject-chip-empty">
          {availableOptions.length === 0
            ? "Everyone available is already assigned here."
            : "No matching people or groups."}
        </p>
      {:else}
        {#each filtered as option, index (option.subject)}
          <button
            type="button"
            tabindex="-1"
            id={optionId(option.subject)}
            role="option"
            aria-selected={index === safeActiveIndex}
            class="subject-chip-option"
            class:active={index === safeActiveIndex}
            onmousedown={(event) => event.preventDefault()}
            onmouseenter={() => (activeIndex = index)}
            onclick={() => selectSubject(option.subject)}
          >
            <span class="subject-chip-option-main">
              <span class="subject-chip-option-icon" aria-hidden="true">
                <Icon
                  name={option.kind === "group" ? "users" : "user"}
                  size={13}
                />
              </span>
              <span class="subject-chip-option-text">
                <span class="subject-chip-option-name">{option.label}</span>
                {#if option.detail}
                  <span class="subject-chip-option-detail">{option.detail}</span>
                {/if}
              </span>
            </span>
            <span class="subject-chip-option-meta">
              {#if option.moveFrom}
                <span class="subject-chip-option-move">
                  From {option.moveFrom}
                </span>
              {/if}
              <span class="subject-chip-option-tag">{option.tag}</span>
            </span>
          </button>
        {/each}
      {/if}
    </div>
  {/if}
</div>

<style>
  .subject-chip-field {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }

  .subject-chip-field.disabled {
    opacity: 0.65;
  }

  .subject-chip-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .subject-chip-header label.subject-chip-label {
    display: inline-flex;
    flex-direction: row;
    align-items: center;
    gap: 7px;
    margin: 0;
    color: var(--text);
    font-size: var(--text-sm);
    font-weight: 600;
  }

  .subject-chip-dot {
    inline-size: 8px;
    block-size: 8px;
    border-radius: 50%;
    background: var(--muted);
    flex-shrink: 0;
  }

  .subject-chip-field[data-tone="accent"] .subject-chip-dot {
    background: var(--accent);
  }

  .subject-chip-field[data-tone="good"] .subject-chip-dot {
    background: var(--good);
  }

  .subject-chip-field[data-tone="warn"] .subject-chip-dot {
    background: var(--warn);
  }

  .subject-chip-field[data-tone="bad"] .subject-chip-dot {
    background: var(--bad);
  }

  .subject-chip-count {
    font-weight: 600;
  }

  .subject-chip-hint {
    margin: 0;
  }

  .subject-chip-control {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-block-size: 40px;
    padding: 5px 9px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--page);
    cursor: text;
    transition: border-color 120ms ease;
  }

  @media (hover: hover) {
    .subject-chip-field:not(.disabled) .subject-chip-control:hover {
      border-color: color-mix(in oklab, var(--muted) 60%, var(--border-strong));
    }
  }

  .subject-chip-control:focus-within {
    border-color: var(--accent);
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  @media (prefers-reduced-motion: reduce) {
    .subject-chip-control {
      transition: none;
    }
  }

  .subject-chip-control :global(.subject-chip-token) {
    align-items: center;
    gap: 4px;
    padding: 2px 4px 2px 8px;
    font-size: var(--text-xs);
    line-height: 1.2;
  }

  .subject-chip-control :global(.subject-chip-token.deleted) {
    opacity: 0.78;
    border-style: dashed;
  }

  .subject-chip-control
    :global(.subject-chip-token:not(:has(.subject-chip-remove))) {
    padding-inline: 8px;
  }

  .subject-chip-control :global(.subject-chip-token svg) {
    transform: none;
  }

  .subject-chip-token-text {
    line-height: 1.2;
  }

  .subject-chip-remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-inline-size: 20px;
    min-block-size: 20px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: currentColor;
    opacity: 0.72;
    cursor: pointer;
  }

  @media (hover: hover) {
    .subject-chip-remove:hover {
      background: color-mix(in srgb, currentColor 14%, transparent);
      opacity: 1;
      filter: none;
    }
  }

  .subject-chip-remove:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
    opacity: 1;
  }

  @media (pointer: coarse) {
    .subject-chip-remove {
      min-inline-size: 24px;
      min-block-size: 24px;
    }
  }

  .subject-chip-control .subject-chip-input {
    flex: 1 1 140px;
    min-inline-size: 110px;
    width: auto;
    height: 28px;
    padding: 0 2px;
    border: 0;
    border-radius: 0;
    background: transparent;
    backdrop-filter: none;
    color: var(--text);
    font: inherit;
    font-size: var(--text-md);
    line-height: 1.4;
    outline: none;
  }

  .subject-chip-control .subject-chip-input:focus-visible {
    border: 0;
    outline: none;
  }

  @media (hover: hover) {
    .subject-chip-control .subject-chip-input:hover {
      border: 0;
      outline: none;
    }
  }

  .subject-chip-input::placeholder {
    color: var(--muted);
  }

  .subject-chip-listbox {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-block-size: 260px;
    padding: 4px;
    overflow-y: auto;
    border: 1px solid var(--popover-border);
    border-radius: var(--radius-md, 6px);
    background: var(--popover-bg);
    backdrop-filter: var(--popover-backdrop);
    box-shadow: var(--popover-shadow);
    z-index: 40;
  }

  @supports not selector(:popover-open) {
    .subject-chip-listbox {
      position: absolute;
      inset-block-start: calc(100% + 4px);
      inset-inline: 0;
    }
  }

  @supports (position-area: block-end) {
    .subject-chip-listbox[popover] {
      inset: auto;
      margin: 0;
      margin-block: 4px;
      position-area: block-end span-inline-end;
      position-try-fallbacks: flip-block;
      min-inline-size: anchor-size(width);
      max-inline-size: min(anchor-size(width), calc(100vw - 16px));
    }
  }

  .subject-chip-option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    min-block-size: 34px;
    padding: 6px 9px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--text-sm);
    text-align: left;
    cursor: pointer;
  }

  .subject-chip-option.active {
    background: var(--accent-soft);
    color: var(--accent);
    filter: none;
  }

  @media (hover: hover) {
    .subject-chip-option:hover {
      background: var(--accent-soft);
      color: var(--accent);
      filter: none;
    }
  }

  .subject-chip-option-main {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .subject-chip-option-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
    flex-shrink: 0;
  }

  .subject-chip-option.active .subject-chip-option-icon {
    color: var(--accent);
  }

  .subject-chip-option-text {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }

  .subject-chip-option-name {
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .subject-chip-option-detail {
    color: var(--muted);
    font-size: var(--text-xs);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .subject-chip-option-meta {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .subject-chip-option-move {
    padding: 1px 6px;
    border-radius: var(--radius-pill);
    background: var(--warn-bg);
    color: var(--warn);
    font-size: var(--text-2xs);
    font-weight: 600;
  }

  .subject-chip-option-tag {
    color: var(--muted);
    font-size: var(--text-2xs);
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
  }

  .subject-chip-empty {
    margin: 0;
    padding: 7px 9px;
    color: var(--muted);
    font-size: var(--text-xs);
  }

  @media (forced-colors: active) {
    .subject-chip-control:focus-within {
      outline: 2px solid Highlight;
    }

    .subject-chip-option.active {
      outline: 1px solid Highlight;
    }
  }
</style>
