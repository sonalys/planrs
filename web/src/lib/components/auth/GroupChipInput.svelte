<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import Chip from "@/lib/components/common/Chip.svelte";
  import Icon from "@/lib/components/common/Icon.svelte";
  import type { GroupSummary } from "@/lib/models/types";
  import {
    groupLabel,
    isAdminGroup,
    sortGroups,
  } from "@/lib/models/workspace/users";
  import { fuzzyScore } from "@/lib/navigation/search";
  import { isEnterKey, suppressNextEnterChar } from "@/lib/utils/enterGuard";

  interface Props {
    id?: string;
    label?: string;
    hint?: string;
    groups: readonly GroupSummary[];
    selected: readonly string[];
    lockedGroups?: ReadonlySet<string>;
    disabled?: boolean;
    placeholder?: string;
    onchange: (groups: string[]) => void;
  }

  let {
    id,
    label = "Groups",
    hint = "",
    groups,
    selected,
    lockedGroups = new Set<string>(),
    disabled = false,
    placeholder = "Add a group…",
    onchange,
  }: Props = $props();

  const uid = $props.id();
  const inputId = $derived(id ?? `${uid}-input`);
  const listboxId = $derived(`${uid}-listbox`);
  const hintId = $derived(`${uid}-hint`);
  const anchorName = $derived(
    `--group-chip-${uid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
  );

  let query = $state("");
  let open = $state(false);
  let activeIndex = $state(0);
  let root = $state<HTMLDivElement | null>(null);
  let controlEl = $state<HTMLDivElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listboxEl = $state<HTMLDivElement | null>(null);
  let suppressNextFocusOpen = false;

  const sortedSelected = $derived(sortGroups(selected));
  const selectedSet = $derived(new Set(sortedSelected));

  const availableGroups = $derived.by(() =>
    groups
      .filter((group) => !selectedSet.has(group.name))
      .toSorted((left, right) => {
        if (left.builtin !== right.builtin) return left.builtin ? -1 : 1;
        if (isAdminGroup(left.name)) return -1;
        if (isAdminGroup(right.name)) return 1;
        return left.name.localeCompare(right.name);
      }),
  );

  function bestScore(left: number | null, right: number | null): number | null {
    if (left === null) return right;
    if (right === null) return left;
    return Math.max(left, right);
  }

  const filtered = $derived.by(() => {
    const text = query.trim();
    if (text === "") return availableGroups;
    return availableGroups
      .map((group) => ({
        group,
        score: bestScore(
          fuzzyScore(group.name, text),
          fuzzyScore(groupLabel(group.name), text),
        ),
      }))
      .filter((entry) => entry.score !== null)
      .sort(
        (left, right) =>
          (right.score ?? 0) - (left.score ?? 0) ||
          left.group.name.localeCompare(right.group.name),
      )
      .map((entry) => entry.group);
  });

  const safeActiveIndex = $derived(
    filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1),
  );

  const activeOption = $derived(
    open && filtered.length > 0 ? filtered[safeActiveIndex] : null,
  );

  const inputPlaceholder = $derived(
    availableGroups.length === 0
      ? sortedSelected.length === 0
        ? "No groups available"
        : ""
      : placeholder,
  );

  function optionId(name: string): string {
    return `${uid}-opt-${name.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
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
    const maxHeight = 220;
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

  function selectGroup(name: string): void {
    if (disabled || selectedSet.has(name)) return;
    onchange(sortGroups([...sortedSelected, name]));
    query = "";
    activeIndex = 0;
    closeDropdown();
    void tick().then(() => {
      suppressNextFocusOpen = true;
      inputEl?.focus();
    });
  }

  function removeGroup(name: string): void {
    if (disabled || lockedGroups.has(name)) return;
    onchange(sortedSelected.filter((entry) => entry !== name));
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
      for (let index = sortedSelected.length - 1; index >= 0; index -= 1) {
        const name = sortedSelected[index];
        if (!lockedGroups.has(name)) {
          event.preventDefault();
          removeGroup(name);
          break;
        }
      }
      return;
    }
    if (isEnterKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      suppressNextEnterChar();
      if (open) {
        const target = filtered[safeActiveIndex];
        if (target) selectGroup(target.name);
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
  class="group-chip-field"
  class:disabled
  onfocusout={handleFocusOut}
>
  <label class="group-chip-label" for={inputId}>{label}</label>
  {#if hint}
    <p id={hintId} class="group-chip-hint muted small">{hint}</p>
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={controlEl}
    class="group-chip-control"
    class:open
    style:anchor-name={anchorName}
    onmousedown={handleControlMouseDown}
  >
    {#each sortedSelected as group (group)}
      {@const locked = lockedGroups.has(group)}
      <Chip
        tone={isAdminGroup(group) ? "accent" : "neutral"}
        size="md"
        icon={locked ? "lock" : undefined}
        class="group-chip-token"
      >
        <span class="group-chip-token-text">{group}</span>
        {#if !locked && !disabled}
          <button
            type="button"
            class="group-chip-remove"
            aria-label={`Remove ${group} group`}
            onclick={() => removeGroup(group)}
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
      class="group-chip-input"
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={open}
      aria-controls={listboxId}
      aria-activedescendant={activeOption
        ? optionId(activeOption.name)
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
      class="group-chip-listbox"
      role="listbox"
      aria-label={`${label} options`}
      popover="manual"
      style:position-anchor={anchorName}
    >
      {#if filtered.length === 0}
        <p class="group-chip-empty">
          {availableGroups.length === 0
            ? "All groups are selected."
            : "No matching groups."}
        </p>
      {:else}
        {#each filtered as group, index (group.name)}
          <button
            type="button"
            tabindex="-1"
            id={optionId(group.name)}
            role="option"
            aria-selected={index === safeActiveIndex}
            class="group-chip-option"
            class:active={index === safeActiveIndex}
            onmousedown={(event) => event.preventDefault()}
            onmouseenter={() => (activeIndex = index)}
            onclick={() => selectGroup(group.name)}
          >
            <span class="group-chip-option-name">{group.name}</span>
            {#if group.builtin}
              <span class="group-chip-option-tag">Built in</span>
            {/if}
          </button>
        {/each}
      {/if}
    </div>
  {/if}
</div>

<style>
  .group-chip-field {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }

  .group-chip-field.disabled {
    opacity: 0.65;
  }

  .group-chip-label {
    color: var(--muted);
    font-size: var(--text-xs);
    font-weight: 600;
  }

  .group-chip-hint {
    margin: 0;
  }

  .group-chip-control {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    min-block-size: 35px;
    padding: 3px 8px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: var(--page);
    cursor: text;
    transition: border-color 120ms ease;
  }

  @media (hover: hover) {
    .group-chip-field:not(.disabled) .group-chip-control:hover {
      border-color: color-mix(in oklab, var(--muted) 60%, var(--border-strong));

    }
  }

  .group-chip-control:focus-within {
    border-color: var(--accent);
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  @media (prefers-reduced-motion: reduce) {
    .group-chip-control {
      transition: none;
    }
  }

  .group-chip-control :global(.group-chip-token) {
    align-items: center;
    gap: 4px;
    padding: 2px 4px 2px 8px;
    font-size: var(--text-xs);
    line-height: 1.2;
  }

  .group-chip-control :global(.group-chip-token:not(:has(.group-chip-remove))) {
    padding-inline: 8px;
  }

  .group-chip-control :global(.group-chip-token svg) {
    transform: none;
  }

  .group-chip-token-text {
    line-height: 1.2;
  }

  .group-chip-remove {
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
    .group-chip-remove:hover {
      background: color-mix(in srgb, currentColor 14%, transparent);
      opacity: 1;
      filter: none;

    }
  }

  .group-chip-remove:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
    opacity: 1;
  }

  @media (pointer: coarse) {
    .group-chip-remove {
      min-inline-size: 24px;
      min-block-size: 24px;
    }
  }

  .group-chip-control .group-chip-input {
    flex: 1 1 110px;
    min-inline-size: 90px;
    width: auto;
    height: 27px;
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

  .group-chip-control .group-chip-input:focus-visible {
    border: 0;
    outline: none;
  }

  @media (hover: hover) {
    .group-chip-control .group-chip-input:hover {
      border: 0;
      outline: none;

    }
  }

  .group-chip-input::placeholder {
    color: var(--muted);
  }

  .group-chip-listbox {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-block-size: 220px;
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
    .group-chip-listbox {
      position: absolute;
      inset-block-start: calc(100% + 4px);
      inset-inline: 0;
    }
  }

  @supports (position-area: block-end) {
    .group-chip-listbox[popover] {
      inset: auto;
      margin: 0;
      margin-block: 4px;
      position-area: block-end span-inline-end;
      position-try-fallbacks: flip-block;
      min-inline-size: anchor-size(width);
      max-inline-size: min(anchor-size(width), calc(100vw - 16px));
    }
  }

  .group-chip-option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    min-block-size: 30px;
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

  .group-chip-option.active {
    background: var(--accent-soft);
    color: var(--accent);
    filter: none;
  }

  @media (hover: hover) {
    .group-chip-option:hover {
      background: var(--accent-soft);
      color: var(--accent);
      filter: none;

    }
  }

  .group-chip-option-name {
    font-weight: 500;
  }

  .group-chip-option-tag {
    color: var(--muted);
    font-size: var(--text-2xs);
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
  }

  .group-chip-empty {
    margin: 0;
    padding: 7px 9px;
    color: var(--muted);
    font-size: var(--text-xs);
  }

  @media (forced-colors: active) {
    .group-chip-control:focus-within {
      outline: 2px solid Highlight;
    }

    .group-chip-option.active {
      outline: 1px solid Highlight;
    }
  }
</style>
