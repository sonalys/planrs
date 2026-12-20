<script lang="ts">
  import FloatingMenu from "./FloatingMenu.svelte";
  import Icon from "./Icon.svelte";
  import Select, { type SelectOption } from "@/lib/components/forms/Select.svelte";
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
  const operatorOptions = $derived<SelectOption[]>(
    operators.map((op) => ({ value: op, label: operatorLabel(op) })),
  );
  const booleanOptions: SelectOption[] = [
    { value: "", label: "Choose value…" },
    { value: "true", label: "True" },
    { value: "false", label: "False" },
  ];
  const valueOptions = $derived.by<SelectOption[]>(() => {
    if (kind === "boolean") return booleanOptions;
    if (kind === "enum" && options.length > 0) {
      return [
        { value: "", label: "Choose value…" },
        ...options.map((option) => ({ value: option, label: option })),
      ];
    }
    if (kind === "folder") {
      return [
        { value: "", label: "Choose folder…" },
        ...folderOptions.map((folder) => ({
          value: folder.key,
          label: folder.label,
        })),
      ];
    }
    if (kind === "user") {
      return [
        { value: "", label: "Choose member…" },
        ...userOptions.map((user) => ({
          value: user.id,
          label: `@${user.username}`,
        })),
      ];
    }
    if (kind === "reference") {
      return [
        { value: "", label: "Choose document…" },
        ...documentOptions.map((doc) => ({ value: doc.id, label: doc.title })),
      ];
    }
    return [];
  });
  const usesSelectValue = $derived(
    kind === "boolean" ||
      (kind === "enum" && options.length > 0) ||
      kind === "folder" ||
      kind === "user" ||
      kind === "reference",
  );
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
      <div class="column-filter-field">
        <Select
          value={draftOp}
          options={operatorOptions}
          ariaLabel={`${label} condition`}
          onchange={(next) => {
            draftOp = next as CollectionFilterOperator;
          }}
        />
      </div>

      {#if needsValue}
        <div class="column-filter-field">
          {#if usesSelectValue}
            <Select
              value={draftValue}
              options={valueOptions}
              ariaLabel={`${label} value`}
              onchange={(next) => {
                draftValue = next;
              }}
            />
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
        </div>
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
      background: transparent;
      color: var(--text);
      opacity: 1;
      filter: none;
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

  .column-filter-field :global(.select-control) {
    inline-size: 100%;
  }

  .column-filter-field :global(.select-control select) {
    min-block-size: 28px;
    padding: 3px 28px 3px 8px;
    font-size: var(--text-sm);
  }

  .column-filter-field :global(.select-chevron) {
    right: 8px;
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
      inline-size: 22px;
      block-size: 22px;
      min-inline-size: 22px;
      min-block-size: 22px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .column-filter-trigger {
      transition: none;
    }
  }
</style>
