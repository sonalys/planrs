<script lang="ts">
  import FloatingMenu from "./FloatingMenu.svelte";
  import Icon from "./Icon.svelte";
  import type {
    CollectionFilterOperator,
    CollectionFilterRule,
  } from "@/lib/models/types";
  import {
    isCompleteFilterRule,
    operatorLabel,
    operatorNeedsValue,
    operatorsForPropertyKind,
    type CollectionPropertyKind,
  } from "@/lib/models/workspace/collectionRules";

  interface Props {
    propertyKey: string;
    label: string;
    kind: CollectionPropertyKind;
    options?: readonly string[];
    rules: readonly CollectionFilterRule[];
    folderOptions?: ReadonlyArray<{ key: string; label: string }>;
    userOptions?: ReadonlyArray<{ id: string; username: string }>;
    documentOptions?: ReadonlyArray<{ id: string; title: string }>;
    onUpdateRules: (next: CollectionFilterRule[]) => void;
  }

  let {
    propertyKey,
    label,
    kind,
    options = [],
    rules,
    folderOptions = [],
    userOptions = [],
    documentOptions = [],
    onUpdateRules,
  }: Props = $props();

  const uid = $props.id();
  let open = $state(false);
  let btnEl = $state<HTMLButtonElement | null>(null);

  const normalizedKey = $derived(propertyKey.trim().toLowerCase());
  const activeRule = $derived(
    rules.find(
      (rule) =>
        rule.property.trim().toLowerCase() === normalizedKey &&
        isCompleteFilterRule(rule),
    ) ?? null,
  );
  const operators = $derived(operatorsForPropertyKind(kind));
  const isActive = $derived(activeRule !== null);

  let draftOp = $state<CollectionFilterOperator>("contains");
  let draftValue = $state("");

  const needsValue = $derived(operatorNeedsValue(draftOp));

  const activeSummary = $derived.by(() => {
    if (!activeRule) return "";
    const opText = operatorLabel(activeRule.operator);
    if (!operatorNeedsValue(activeRule.operator)) return `${label} ${opText}`;
    const raw = (activeRule.value ?? "").trim();
    if (kind === "folder") {
      return `${label} ${opText} ${folderOptions.find((f) => f.key === raw)?.label ?? raw}`;
    }
    if (kind === "user") {
      const user = userOptions.find((u) => u.id === raw);
      return `${label} ${opText} ${user ? `@${user.username}` : raw}`;
    }
    if (kind === "reference") {
      const doc = documentOptions.find((d) => d.id === raw);
      return `${label} ${opText} ${doc ? doc.title : raw}`;
    }
    return `${label} ${opText} ${raw}`;
  });

  function openMenu(): void {
    if (open) {
      open = false;
      return;
    }
    const existing = rules.find(
      (rule) => rule.property.trim().toLowerCase() === normalizedKey,
    );
    const defaultOp = operators[0] ?? "contains";
    draftOp =
      existing && operators.includes(existing.operator)
        ? existing.operator
        : defaultOp;
    draftValue = existing?.value ?? "";
    open = true;
  }

  function applyFilter(): void {
    const rule: CollectionFilterRule = operatorNeedsValue(draftOp)
      ? { property: propertyKey, operator: draftOp, value: draftValue.trim() }
      : { property: propertyKey, operator: draftOp };
    const without = rules.filter(
      (entry) => entry.property.trim().toLowerCase() !== normalizedKey,
    );
    if (isCompleteFilterRule(rule)) {
      onUpdateRules([...without, rule]);
    } else {
      onUpdateRules(without);
    }
    open = false;
  }

  function clearFilter(): void {
    onUpdateRules(
      rules.filter(
        (entry) => entry.property.trim().toLowerCase() !== normalizedKey,
      ),
    );
    draftValue = "";
    open = false;
  }

  const canApply = $derived(!needsValue || draftValue.trim() !== "");
</script>

<button
  bind:this={btnEl}
  type="button"
  class="column-filter-trigger"
  class:is-active={isActive}
  data-touch-drag-ignore
  draggable="false"
  aria-haspopup="true"
  aria-expanded={open}
  aria-controls={open ? `${uid}-menu` : undefined}
  aria-label={isActive ? `Filter ${label} (active)` : `Filter ${label}`}
  title={isActive ? `Filtered: ${activeSummary}` : `Filter ${label}`}
  onpointerdown={(event) => event.stopPropagation()}
  ondragstart={(event) => {
    event.preventDefault();
    event.stopPropagation();
  }}
  onclick={(event) => {
    event.stopPropagation();
    openMenu();
  }}
>
  <Icon name="filter" size={12} />
</button>

{#if open}
  <FloatingMenu
    id={`${uid}-menu`}
    class="column-filter-menu"
    anchor={btnEl}
    placement="bottom-end"
    gap={4}
    mode="group"
    initialFocus="first"
    restoreFocus="escape"
    ariaLabel={`Filter ${label}`}
    onclose={() => {
      open = false;
    }}
  >
    <form
      class="column-filter-form"
      onsubmit={(event) => {
        event.preventDefault();
        if (canApply) applyFilter();
      }}
    >
      <div class="column-filter-heading">{label}</div>
      <label class="column-filter-field">
        <span class="visually-hidden">Condition</span>
        <select
          bind:value={draftOp}
          aria-label={`${label} condition`}
        >
          {#each operators as op (op)}
            <option value={op}>{operatorLabel(op)}</option>
          {/each}
        </select>
      </label>

      {#if needsValue}
        <label class="column-filter-field">
          <span class="visually-hidden">Value</span>
          {#if kind === "boolean"}
            <select bind:value={draftValue} aria-label={`${label} value`}>
              <option value="">Choose value…</option>
              <option value="true">True</option>
              <option value="false">False</option>
            </select>
          {:else if kind === "enum" && options.length > 0}
            <select bind:value={draftValue} aria-label={`${label} value`}>
              <option value="">Choose value…</option>
              {#each options as option (option)}
                <option value={option}>{option}</option>
              {/each}
            </select>
          {:else if kind === "folder"}
            <select bind:value={draftValue} aria-label={`${label} value`}>
              <option value="">Choose folder…</option>
              {#each folderOptions as folder (folder.key)}
                <option value={folder.key}>{folder.label}</option>
              {/each}
            </select>
          {:else if kind === "user"}
            <select bind:value={draftValue} aria-label={`${label} value`}>
              <option value="">Choose member…</option>
              {#each userOptions as user (user.id)}
                <option value={user.id}>@{user.username}</option>
              {/each}
            </select>
          {:else if kind === "reference"}
            <select bind:value={draftValue} aria-label={`${label} value`}>
              <option value="">Choose document…</option>
              {#each documentOptions as doc (doc.id)}
                <option value={doc.id}>{doc.title}</option>
              {/each}
            </select>
          {:else if kind === "date" || kind === "timestamp"}
            <input
              type="date"
              bind:value={draftValue}
              aria-label={`${label} value`}
            />
          {:else if kind === "integer" || kind === "float"}
            <input
              type="number"
              step={kind === "float" ? "any" : "1"}
              bind:value={draftValue}
              placeholder="Value"
              aria-label={`${label} value`}
            />
          {:else}
            <input
              type="text"
              bind:value={draftValue}
              placeholder="Filter value…"
              aria-label={`${label} value`}
            />
          {/if}
        </label>
      {/if}

      <div class="column-filter-actions">
        {#if isActive}
          <button type="button" class="column-filter-clear" onclick={clearFilter}>
            Clear
          </button>
        {/if}
        <button type="submit" class="primary" disabled={!canApply}>
          Apply
        </button>
      </div>
    </form>
  </FloatingMenu>
{/if}

<style>
  .column-filter-trigger {
    position: relative;
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    inline-size: 20px;
    block-size: 20px;
    min-inline-size: 20px;
    min-block-size: 20px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: var(--radius-xs);
    background: transparent;
    color: var(--muted);
    opacity: 0.48;
    cursor: pointer;
    transition: opacity 120ms ease, color 120ms ease,
      background-color 120ms ease, border-color 120ms ease;
  }

  .column-filter-trigger.is-active {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
    opacity: 1;
  }

  .column-filter-trigger[aria-expanded="true"] {
    background: var(--hover);
    color: var(--text);
    opacity: 1;
  }

  .column-filter-trigger.is-active[aria-expanded="true"] {
    background: var(--accent-soft);
    color: var(--accent);
  }

  @media (hover: hover) {
    .column-filter-trigger:hover {
      background: var(--hover);
      color: var(--text);
      opacity: 1;
    }

    .column-filter-trigger.is-active:hover {
      background: var(--accent-soft);
      color: var(--accent);
    }
  }

  .column-filter-trigger:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
    opacity: 1;
  }

  :global(.floating-menu.column-filter-menu) {
    min-inline-size: 210px;
    padding: 8px;
  }

  .column-filter-form {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .column-filter-heading {
    color: var(--muted);
    font-size: var(--text-xs);
    font-weight: 600;
  }

  .column-filter-field select,
  .column-filter-field input {
    inline-size: 100%;
    box-sizing: border-box;
    min-block-size: 28px;
    padding: 4px 7px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--page);
    color: var(--text);
    font: inherit;
    font-size: var(--text-sm);
  }

  .column-filter-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    padding-block-start: 2px;
  }

  .column-filter-clear {
    margin-inline-end: auto;
    padding: 3px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: var(--text-xs);
    cursor: pointer;
  }

  @media (hover: hover) {
    .column-filter-clear:hover {
      background: var(--hover);
      color: var(--text);
    }
  }

  @media (pointer: coarse) {
    .column-filter-trigger {
      inline-size: 28px;
      block-size: 28px;
      min-inline-size: 28px;
      min-block-size: 28px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .column-filter-trigger {
      transition: none;
    }
  }
</style>
