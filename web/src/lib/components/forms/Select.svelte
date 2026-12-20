<script lang="ts">
  import type { Attachment } from "svelte/attachments";
  import Icon from "@/lib/components/common/Icon.svelte";

  export interface SelectOption {
    value: string;
    label: string;
    disabled?: boolean;
    group?: string;
  }

  interface Props {
    value: string;
    options: SelectOption[];

    ariaLabel?: string;

    id?: string;
    name?: string;
    required?: boolean;
    disabled?: boolean;
    dataLabel?: string;
    ariaDescribedby?: string;
    ariaInvalid?: "true" | "false";
    variant?: "default" | "inline";
    onchange: (value: string) => void;
  }

  let {
    value,
    options,
    ariaLabel,
    id,
    name,
    required = false,
    disabled = false,
    dataLabel,
    ariaDescribedby,
    ariaInvalid,
    variant = "default",
    onchange,
  }: Props = $props();

  type SelectRenderBlock =
    | { kind: "option"; option: SelectOption }
    | { kind: "group"; label: string; options: SelectOption[] };

  let renderBlocks = $derived.by((): SelectRenderBlock[] => {
    const blocks: SelectRenderBlock[] = [];
    const groupsByLabel = new Map<string, SelectOption[]>();
    for (const option of options) {
      if (!option.group) {
        blocks.push({ kind: "option", option });
        continue;
      }
      let groupList = groupsByLabel.get(option.group);
      if (!groupList) {
        groupList = [];
        groupsByLabel.set(option.group, groupList);
        blocks.push({ kind: "group", label: option.group, options: groupList });
      }
      groupList.push(option);
    }
    return blocks;
  });

  function isSelectOpen(select: HTMLSelectElement): boolean {
    try {
      return select.matches(":open");
    } catch {
      return false;
    }
  }

  const keepOpenEscape: Attachment<HTMLSelectElement> = (node) => {
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!isSelectOpen(node)) return;
      event.stopPropagation();
    };
    node.addEventListener("keydown", onKeydown);
    return () => node.removeEventListener("keydown", onKeydown);
  };
</script>

<div class="select-control" class:disabled class:inline={variant === "inline"}>
  <select
    {id}
    {name}
    {value}
    {disabled}
    {required}
    data-label={dataLabel}
    aria-label={ariaLabel}
    aria-describedby={ariaDescribedby}
    aria-invalid={ariaInvalid}
    {@attach keepOpenEscape}
    onchange={(event) => onchange(event.currentTarget.value)}
  >
    {#each renderBlocks as block (block.kind === "group" ? `g:${block.label}` : `o:${block.option.value}`)}
      {#if block.kind === "group"}
        <optgroup label={block.label}>
          {#each block.options as option (option.value)}
            <option
              value={option.value}
              selected={option.value === value}
              disabled={option.disabled}
            >
              {option.label}
            </option>
          {/each}
        </optgroup>
      {:else}
        <option
          value={block.option.value}
          selected={block.option.value === value}
          disabled={block.option.disabled}
        >
          {block.option.label}
        </option>
      {/if}
    {/each}
  </select>
  <Icon name="chevron-down" class="select-chevron" />
</div>

<style>
  .select-control {
    position: relative;
    display: inline-flex;
    min-width: 0;
    max-width: 100%;
  }

  .select-control select {
    width: 100%;
    min-width: 0;
    -webkit-appearance: none;
    -moz-appearance: none;
    appearance: none;
    padding-right: 34px;
    background-image: none;
    text-overflow: ellipsis;
    transition: border-color 120ms ease;
  }

  @media (hover: hover) {
    .select-control select:hover:not(:disabled):not(:focus) {
      border-color: color-mix(in oklab, var(--muted) 60%, var(--border-strong));

    }
  }

  .select-control select::-ms-expand {
    display: none;
  }

  .select-control.inline select {
    padding-left: 0;
  }

  .select-control.disabled {
    cursor: not-allowed;
  }

  .select-control.disabled :global(.select-chevron) {
    opacity: 0.45;
  }

  :global(.select-chevron) {
    position: absolute;
    top: 50%;
    right: 12px;
    width: 12px;
    height: 12px;
    color: var(--muted);
    pointer-events: none;
    transform: translateY(-50%);
    transition: transform 150ms ease;
  }

  .select-control select:open + :global(.select-chevron) {
    transform: translateY(-50%) rotate(180deg);
  }

  @supports (appearance: base-select) {
    .select-control select,
    .select-control select::picker(select) {
      appearance: base-select;
    }

    .select-control select {
      align-items: center;
    }

    .select-control select::picker-icon {
      display: none;
    }

    .select-control select::picker(select) {
      padding: 4px;
      margin-block: 4px;
      border: 1px solid var(--popover-border);
      border-radius: var(--radius-lg, 8px);
      background: var(--popover-bg);
      backdrop-filter: var(--popover-backdrop);
      color: var(--text);
      box-shadow: var(--popover-shadow);
    }

    .select-control optgroup {
      padding: 4px 0 2px;
      color: var(--muted);
      font-size: var(--text-xs, 11px);
      font-weight: 600;
    }

    .select-control optgroup option {
      font-size: var(--text-sm, 13px);
      font-weight: 400;
    }

    .select-control option {
      padding: 6px 10px;
      border-radius: 0;
      background: transparent;
      color: var(--text);
      cursor: pointer;
    }

    .select-control option:first-child {
      border-start-start-radius: var(--radius-menu-end, 4px);
      border-start-end-radius: var(--radius-menu-end, 4px);
    }

    .select-control option:last-child {
      border-end-start-radius: var(--radius-menu-end, 4px);
      border-end-end-radius: var(--radius-menu-end, 4px);
    }

    @media (hover: hover) {
      .select-control option:hover:not(:disabled) {
        background: var(--hover);

      }
    }

    .select-control option:checked {
      background: var(--accent-soft);
      color: var(--accent);
    }

    .select-control option:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: -2px;
    }

    .select-control option:disabled {
      color: var(--muted);
      cursor: not-allowed;
    }

    .select-control option::checkmark {
      color: var(--accent);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .select-control select,
    :global(.select-chevron) {
      transition: none;
    }
  }
</style>
